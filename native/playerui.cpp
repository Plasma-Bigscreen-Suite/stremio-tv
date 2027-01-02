#include "playerui.h"
#include <QCoreApplication>
#include <QDebug>
#include <QGuiApplication>
#include <QScreen>
#include <QtMath>
#include <cmath>
#include <utility>

namespace {
// Up to this rate one picture of the film has room for everything the page shows.
constexpr double kSlowFilm = 30.5;
constexpr qint64 kSlowBytes = 8 * 1000 * 1000, kFastBytes = 1500 * 1000;
// The position comes once a second. A film that is further on, or less far, has been moved.
constexpr double kMoved = 1.5;
} // namespace

bool PlayerUi::isWanted() {
    const QByteArray said = qgetenv("STREMIO_TV_PLAYER_UI");
    return said == "on" || (said != "off" && qgetenv("QSG_RENDER_LOOP") == "basic");
}

void PlayerUi::chooseRenderLoop() {
    const QByteArray loop = qgetenv("STREMIO_TV_RENDER_LOOP");
    if (!loop.isEmpty() && !qEnvironmentVariableIsSet("QSG_RENDER_LOOP")) qputenv("QSG_RENDER_LOOP", loop);
}

PlayerUi::PlayerUi(Times times, QObject *parent) : QObject(parent), times_(times) {
    // Without an output Qt makes up a screen without a size.
    hasOutput = [] {
        const QScreen *screen = QGuiApplication::primaryScreen();
        return screen && !screen->geometry().isEmpty();
    };
    ping_.setInterval(times_.ping);
    again_.setSingleShot(true);
    again_.setInterval(times_.again);
    paceTimer_.setInterval(times_.pace);
    output_.setInterval(times_.output);
    connect(&ping_, &QTimer::timeout, this, [this] { emit channel_->ping(++pings_); });
    connect(&again_, &QTimer::timeout, this, &PlayerUi::begin);
    connect(&paceTimer_, &QTimer::timeout, this, [this] { paceAsked_ = player_->link()->send(QStringLiteral("get-state")); });
    connect(&output_, &QTimer::timeout, this, &PlayerUi::comeBack);
    pictures_.wanted = [this] { return layers_->wanted(); };
    pictures_.arrived = [this](const QList<PictureWindow::Part> &parts) { layers_->arrived(parts); };
    // The view belongs to the window that is shown, and that may be gone before this is.
    connect(qApp, &QCoreApplication::aboutToQuit, this, [this] {
        stop();
        moveBack();
    });
}

PlayerUi::~PlayerUi() {
    stop();
    if (switch_) switch_->toWindow();
}

void PlayerUi::setPlayer(ExternalPlayer *player) {
    if (player_ == player) return;
    if (player_) {
        stop();
        moveBack();
        disconnect(player_, nullptr, this, nullptr);
        disconnect(player_->link(), nullptr, this, nullptr);
    }
    layers_.reset();
    overlays_.reset();
    player_ = player;
    emit changed();
    if (!player || !wanted_) return;
    overlays_ = std::make_unique<PlayerOverlays>(player->link());
    layers_ = std::make_unique<PageLayers>(overlays_.get());
    connect(layers_.get(), &PageLayers::stale, &pictures_, &PictureWindow::draw);
    connect(layers_.get(), &PageLayers::taken, this, [this](int mark) {
        emit channel_->taken(mark);
        // The first picture of the page: no need to wait for the next time.
        if (running_ && !leading_) emit channel_->ping(++pings_);
    });
    connect(player, &ExternalPlayer::heldChanged, this, &PlayerUi::onHeld);
    connect(player, &ExternalPlayer::hungUp, this, &PlayerUi::stop);
    connect(player, &ExternalPlayer::remoteKey, &keys_, &RemoteKeys::press);
    connect(player->link(), &DvPlayerLink::received, this, &PlayerUi::onEvent);
    connect(player->link(), &DvPlayerLink::answered, this, &PlayerUi::onAnswer);
}

void PlayerUi::setChannel(PictureChannel *channel) {
    channel_ = channel;
    if (channel && wanted_) {
        channel->reported = [this](const QVariantMap &report) { if (layers_ && switch_ && switch_->inPictures()) layers_->report(report); };
        channel->answered = [this](int n, const QVariantMap &health) { onPong(n, health); };
    }
    emit changed();
}

// ---- the display ----

void PlayerUi::onHeld() {
    if (!player_->held()) {
        if (switch_ && switch_->inPictures()) comeBack();
        return;
    }
    output_.stop();
    if (!view_ || !channel_) return;
    // Still off-screen from the film before, and the window has no size to ask for.
    if (switch_ && switch_->inPictures()) return;
    pace_.reset();
    ready_ = pictures_.prepare();
    keys_.setWindow(pictures_.window());
    if (!switch_) switch_ = std::make_unique<ReparentingSwitch>(view_, &pictures_);
    const QQuickWindow *shown = view_->window();
    window_ = {shown->size(), shown->effectiveDevicePixelRatio()};
}

void PlayerUi::comeBack() {
    if (!hasOutput()) {
        output_.start();
        return;
    }
    moveBack();
}

void PlayerUi::moveBack() {
    output_.stop();
    if (!switch_ || !switch_->inPictures()) return;
    pictures_.setDrawing(false);
    switch_->toWindow();
    tell(false);
    layers_->reset();
}

// The page is laid out as in the window, at a ratio that makes that as large as the film's picture.
void PlayerUi::layOut() {
    PictureWindow::Layout layout = window_;
    if (qAbs(layout.pixels().width() - film_.width()) > 1 || qAbs(layout.pixels().height() - film_.height()) > 1) {
        layout.ratio = double(film_.width()) / layout.units.width();
        layout.units.setHeight(qCeil(film_.height() / layout.ratio));
    }
    pictures_.setLayout(layout);
    pictures_.setRate(refresh_);
    overlays_->setBudget(refresh_ < kSlowFilm ? kSlowBytes : kFastBytes);
    state_.insert(QStringLiteral("width"), film_.width());
    state_.insert(QStringLiteral("height"), film_.height());
    state_.insert(QStringLiteral("scale"), layout.ratio);
}

// ---- the film ----

void PlayerUi::onEvent(const QString &event, const QJsonObject &body) {
    if (event == QLatin1String("state")) {
        // A player from before it took pictures does not say who has the keys.
        takesPictures_ = body.contains(QStringLiteral("keys"));
        const QString state = body.value(event).toString();
        if (state != QLatin1String("playing") || body.value(QStringLiteral("buffering")).toBool()) flips_ = -1;
        if (state == QLatin1String("playing") || state == QLatin1String("paused")) begin();
    } else if (event == QLatin1String("display-acquired")) {
        const QSize film(body.value(QStringLiteral("width")).toInt(), body.value(QStringLiteral("height")).toInt());
        const double refresh = body.value(QStringLiteral("refresh")).toDouble();
        const bool another = film != film_ || refresh != refresh_;
        film_ = film;
        refresh_ = refresh;
        keepsKeys_ = false;
        flips_ = -1;
        // Pictures stay over the next film only where the display did.
        if (!body.value(QStringLiteral("kept")).toBool()) overlays_->forget();
        if (!running_) return;
        if (another) {
            pace_.reset();
            layOut();
            tell(true);
        }
        overlays_->setSending(leading_);
    } else if (event == QLatin1String("display-released")) {
        overlays_->setSending(false);
    } else if (event == QLatin1String("keys") && body.value(QStringLiteral("mode")).toString() == QLatin1String("player")) {
        const QString reason = body.value(QStringLiteral("reason")).toString();
        qInfo().noquote() << "External player: it has taken the keys back:" << reason;
        // Somebody wanted out of what the page shows: not into it again by itself.
        follow(reason == QLatin1String("back"));
    }
}

// The page may still be off-screen, from the film before.
void PlayerUi::begin() {
    if (running_ || keepsKeys_ || !takesPictures_ || !ready_ || film_.isEmpty() || !player_->link()->isReady()) return;
    again_.stop();
    layOut();
    switch_->toPictures();
    pictures_.setDrawing(true);
    running_ = true;
    tell(true);
    ping_.start();
}

void PlayerUi::tell(bool on) {
    state_.insert(QStringLiteral("on"), on);
    state_.insert(QStringLiteral("calm"), pace_.calm());
    if (channel_) channel_->setState(state_);
}

// The page lives. Whether it is well: it sees itself as it should be, and what it has announced
// has been found in a picture.
void PlayerUi::onPong(int n, const QVariantMap &health) {
    if (!running_ || (pings_ - n) * times_.ping >= times_.silent) return;
    if (!health.value(QStringLiteral("focused")).toBool()) switch_->focus();
    if (layers_->waiting() >= times_.silent || pictures_.overdue() >= times_.silent) {
        if (!resynced_.isValid() || resynced_.elapsed() >= times_.silent) {
            resynced_.start();
            emit channel_->resync();
        }
        return;
    }
    if (!health.value(QStringLiteral("ready")).toBool()) return;
    if (!leading_ && layers_->hasPicture()) lead();
    else if (leading_) player_->link()->send(QStringLiteral("alive"));
}

void PlayerUi::lead() {
    leading_ = true;
    DvPlayerLink *link = player_->link();
    overlays_->setSending(true);
    player_->setForwarding(true);
    keysAsked_ = link->send(QStringLiteral("set"), {{"keys", "forward"}});
    link->send(QStringLiteral("alive"));
    flips_ = -1;
    paceTimer_.start();
}

// The player has the keys and shows its own controls.
void PlayerUi::follow(bool forThisFilm) {
    stop();
    keepsKeys_ = forThisFilm;
    layers_->reset();
    tell(false);
    if (!forThisFilm) again_.start();
}

// Nothing goes to the player any more. The page stays where it is, and goes on reporting.
void PlayerUi::stop() {
    for (QTimer *timer : {&ping_, &again_, &paceTimer_}) timer->stop();
    running_ = leading_ = keepsKeys_ = false;
    keys_.release();
    if (player_) player_->setForwarding(false);
    if (!overlays_) return;
    overlays_->setSending(false);
    overlays_->forget();
}

void PlayerUi::onAnswer(int request, const QJsonObject &body) {
    if (request == paceAsked_) {
        lookAtPace(body);
    } else if (request == keysAsked_ && leading_ && !body.value(QStringLiteral("ok")).toBool()) {
        qWarning() << "External player: it does not give its keys away";
        player_->link()->send(QStringLiteral("overlay-clear"));
        follow(true);
    }
}

// ---- how the film goes meanwhile ----

void PlayerUi::lookAtPace(const QJsonObject &state) {
    const int flips = state.value(QStringLiteral("flips")).toInt(-1), before = std::exchange(flips_, -1);
    const double position = state.value(QStringLiteral("position")).toDouble(), from = std::exchange(position_, position);
    const double seconds = paced_.isValid() ? paced_.elapsed() / 1000.0 : 0;
    const bool seen = std::exchange(seen_, overlays_->isSeen()) || seen_;
    const QHash<QString, qint64> sent = layers_->takeSent();
    paced_.start();
    if (!leading_ || flips < 0 || state.value(QStringLiteral("state")).toString() != QLatin1String("playing")
        || state.value(QStringLiteral("buffering")).toBool()) return;
    flips_ = flips;
    if (before < 0 || flips < before || seconds <= 0 || std::abs(position - from - seconds) > kMoved) return;
    const QString kind = pace_.judge((flips - before) / seconds, seen, sent);
    if (kind.isEmpty()) return;
    qInfo().noquote() << "External player: late pictures while" << kind << "changes: in its reduced form from now on";
    layers_->setSliced(pace_.calm());
    tell(true);
}
