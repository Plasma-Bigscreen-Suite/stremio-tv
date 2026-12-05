#include "mpris.h"
#include <QCryptographicHash>
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDebug>
#include <QtMath>
#include <cmath>

namespace mpris {
QString playbackStatus(const QVariantMap &media) {
    const QString state = media.value("state").toString();
    return state == QLatin1String("playing") ? QStringLiteral("Playing")
         : state == QLatin1String("paused") ? QStringLiteral("Paused") : QStringLiteral("Stopped");
}

qlonglong toMicroseconds(double seconds) {
    return std::isfinite(seconds) && seconds > 0 ? qRound64(seconds * 1000000.0) : 0;
}

QDBusObjectPath trackId(const QVariantMap &media) {
    const QString identity = media.value("content_id").toString() + u'\n' + media.value("video_id").toString()
        + u'\n' + media.value("title").toString();
    return QDBusObjectPath(QStringLiteral("/io/github/shreyasajj/StremioTV/Track/")
        + QString::fromLatin1(QCryptographicHash::hash(identity.toUtf8(), QCryptographicHash::Sha1).toHex()));
}

// A season or episode number the UI published: a whole number up to 100000, else -1.
static int number(const QVariantMap &media, const char *key) {
    const double n = media.value(key, -1.0).toDouble();
    return n >= 0 && n <= 100000 && n == std::floor(n) ? int(n) : -1;
}

QVariantMap metadata(const QVariantMap &media) {
    QVariantMap result;
    if (playbackStatus(media) == QLatin1String("Stopped")) return result;
    const QString title = media.value("title").toString(), episode = media.value("episode").toString();
    const double duration = media.value("duration").toDouble();
    result.insert("mpris:trackid", QVariant::fromValue(trackId(media)));
    if (duration > 0) result.insert("mpris:length", QVariant::fromValue<qlonglong>(toMicroseconds(duration)));
    if (!episode.isEmpty() || !title.isEmpty()) result.insert("xesam:title", episode.isEmpty() ? title : episode);
    if (!episode.isEmpty() && !title.isEmpty()) result.insert("xesam:album", title);
    if (!episode.isEmpty() && number(media, "season") >= 0) result.insert("xesam:discNumber", number(media, "season"));
    if (!episode.isEmpty() && number(media, "episode_number") >= 0) result.insert("xesam:trackNumber", number(media, "episode_number"));
    if (!media.value("poster").toString().isEmpty()) result.insert("mpris:artUrl", media.value("poster").toString());
    return result;
}
}

QString Mpris::serviceName() { return QStringLiteral("org.mpris.MediaPlayer2." STREMIO_TV_APP_ID); }
QString Mpris::objectPath() { return QStringLiteral("/org/mpris/MediaPlayer2"); }

Mpris::Mpris(QObject *parent) : QObject(parent) {
    new MprisRoot(this);
    new MprisPlayer(this);
    auto bus = QDBusConnection::sessionBus();
    // The object first: a client that sees the name appear reads it at once.
    bus.registerObject(objectPath(), this, QDBusConnection::ExportAdaptors);
    if (!bus.registerService(serviceName())) qWarning() << "MPRIS name unavailable:" << bus.lastError().message();
}

void Mpris::setControl(BridgeControl *control) {
    if (control == control_) return;
    if (control_) disconnect(control_, nullptr, this, nullptr);
    control_ = control;
    if (control_) connect(control_, &BridgeControl::mediaChanged, this, &Mpris::sync);
    emit controlChanged();
    sync();
}

void Mpris::setPlayer(MpvController *player) {
    if (player == player_) return;
    if (player_) disconnect(player_, nullptr, this, nullptr);
    player_ = player;
    if (player_) connect(player_, &MpvController::propertyChanged, this, &Mpris::playerPropertyChanged);
    emit playerChanged();
    sync();
}

void Mpris::playerPropertyChanged(const QString &name, const QVariant &value) {
    if (name == QLatin1String("speed")) sync();
    if (name == QLatin1String("seeking") && !value.toBool() && hasTrack()) emit seeked(position());
}

QVariantMap Mpris::media() const { return control_ ? control_->media() : QVariantMap(); }

qlonglong Mpris::position() const {
    if (!hasTrack()) return 0;
    const QVariant live = player_ ? player_->getProperty(QStringLiteral("time-pos")) : QVariant();
    return mpris::toMicroseconds(live.isValid() ? live.toDouble() : media().value("position").toDouble());
}

double Mpris::rate() const {
    const double speed = player_ ? player_->getProperty(QStringLiteral("speed")).toDouble() : 0.0;
    return speed > 0 ? speed : 1.0;
}

bool Mpris::hasTrack() const { return mpris::playbackStatus(media()) != QLatin1String("Stopped"); }

bool Mpris::canSeek() const { return hasTrack() && media().value("duration").toDouble() > 0; }

void Mpris::command(const QString &name) {
    if (!control_ || (name != QLatin1String("focus") && !hasTrack())) return;
    control_->dispatch(name);
}

void Mpris::playPause() {
    command(mpris::playbackStatus(media()) == QLatin1String("Playing") ? QStringLiteral("pause") : QStringLiteral("play"));
}

void Mpris::seek(qlonglong offset) { seekTo(position() + offset); }

void Mpris::setPosition(const QDBusObjectPath &track, qlonglong position) {
    const QVariantMap media = this->media();
    if (track.path() != mpris::trackId(media).path() || position < 0) return;
    if (position > mpris::toMicroseconds(media.value("duration").toDouble())) return;
    seekTo(position);
}

void Mpris::seekTo(qlonglong microseconds) {
    if (!canSeek()) return;
    control_->dispatch(QStringLiteral("seek"), {{"position", qMax<qlonglong>(0, microseconds) / 1000000.0}});
}

// Announces what changed since the last call; Position never (the specification forbids it).
void Mpris::sync() {
    const QVariantMap media = this->media();
    const QVariantMap now{{"PlaybackStatus", mpris::playbackStatus(media)}, {"Metadata", mpris::metadata(media)},
                          {"Rate", rate()}, {"CanPlay", hasTrack()}, {"CanPause", hasTrack()}, {"CanSeek", canSeek()}};
    QVariantMap changed;
    for (auto it = now.cbegin(); it != now.cend(); ++it)
        if (!announced_.contains(it.key()) || announced_.value(it.key()) != it.value()) changed.insert(it.key(), it.value());
    announced_ = now;
    if (changed.isEmpty()) return;
    auto signal = QDBusMessage::createSignal(objectPath(), QStringLiteral("org.freedesktop.DBus.Properties"),
                                             QStringLiteral("PropertiesChanged"));
    signal << QStringLiteral("org.mpris.MediaPlayer2.Player") << changed << QStringList();
    QDBusConnection::sessionBus().send(signal);
}
