#include "playeroverlays.h"
#include "dvplayerlink.h"
#include <QDebug>
#include <QJsonArray>
#include <algorithm>
#include <cstring>
#include <iterator>
#include <limits>

namespace {
constexpr int kOps = 8;            // in one batch
constexpr int kParts = 3;          // of one layer, each a change of its own
constexpr int kScattered = 16;     // changes that are not worth telling apart
constexpr int kNits = 440;         // white
constexpr int kRounding = 2;       // steps of a colour that are no change
constexpr int kBusyMs = 20;        // until the player may have room again
constexpr int kRefusedMs = 1000;
constexpr int kOverdueMs = 1000;

QRect whole(const QRect &at) { return QRect(QPoint(0, 0), at.size()); }

qint64 bytesOf(const QRect &part) { return qint64(part.width()) * part.height() * 4; }

// At most so many rectangles around a region, with as little as possible beside it.
QList<QRect> cover(const QRegion &region, int most) {
    QList<QRect> parts(region.begin(), region.end());
    if (parts.size() > kScattered) return {region.boundingRect()};
    while (parts.size() > most) {
        int a = 0, b = 1;
        qint64 least = std::numeric_limits<qint64>::max();
        for (int i = 0; i < parts.size(); ++i) {
            for (int j = i + 1; j < parts.size(); ++j) {
                const qint64 waste = bytesOf(parts.at(i) | parts.at(j)) - bytesOf(parts.at(i)) - bytesOf(parts.at(j));
                if (waste >= least) continue;
                least = waste;
                a = i;
                b = j;
            }
        }
        parts[a] |= parts.at(b);
        parts.removeAt(b);
    }
    return parts;
}

bool near(quint32 a, quint32 b) {
    for (int shift = 0; shift < 32; shift += 8)
        if (qAbs(int(a >> shift & 0xff) - int(b >> shift & 0xff)) > kRounding) return false;
    return true;
}

// Where two pictures of the same size differ. loosely: by more than rounding.
QRect difference(const QImage &have, const QRect &part, const uchar *pixels, qsizetype stride, bool loosely) {
    const auto same = [loosely](quint32 a, quint32 b) { return a == b || (loosely && near(a, b)); };
    const qsizetype row = qsizetype(part.width()) * 4;
    int top = -1, bottom = -1, left = part.width(), right = -1;
    for (int y = 0; y < part.height(); ++y) {
        const auto *a = reinterpret_cast<const quint32 *>(have.constScanLine(part.y() + y)) + part.x();
        const auto *b = reinterpret_cast<const quint32 *>(pixels + y * stride);
        if (std::memcmp(a, b, size_t(row)) == 0) continue;
        int first = 0, last = part.width() - 1;
        while (first <= last && same(a[first], b[first])) ++first;
        if (first > last) continue;
        while (same(a[last], b[last])) --last;
        if (top < 0) top = y;
        bottom = y;
        left = qMin(left, first);
        right = qMax(right, last);
    }
    return top < 0 ? QRect() : QRect(QPoint(left, top), QPoint(right, bottom)).translated(part.topLeft());
}
} // namespace

PlayerOverlays::PlayerOverlays(DvPlayerLink *link, QObject *parent) : QObject(parent), link_(link) {
    for (QTimer *timer : {&again_, &overdue_}) timer->setSingleShot(true);
    overdue_.setInterval(kOverdueMs);
    connect(&again_, &QTimer::timeout, this, &PlayerOverlays::send);
    connect(&overdue_, &QTimer::timeout, this, [this] { done(false); });
    connect(link_, &DvPlayerLink::answered, this, &PlayerOverlays::onAnswer);
    connect(link_, &DvPlayerLink::received, this, &PlayerOverlays::onEvent);
}

void PlayerOverlays::setLayers(const QMap<QString, Layer> &layers) {
    for (auto it = layers_.begin(); it != layers_.end();) {
        if (layers.contains(it.key())) { ++it; continue; }
        if (it->shown.there) gone_ << it.key();
        it = layers_.erase(it);
    }
    for (auto it = layers.cbegin(); it != layers.cend(); ++it) {
        Held &held = layers_[it.key()];
        const bool pixels = !it->solid.isValid();
        if (pixels && held.pixels.size() != it->at.size()) {
            held.pixels = QImage(it->at.size(), QImage::Format_RGBA8888_Premultiplied);
            held.pixels.fill(Qt::transparent);
            held.shown.unsent = whole(it->at);
        }
        if (!pixels) held.pixels = QImage();
        held.want = *it;
        // The name is in use again before the player heard that it was not.
        gone_.removeAll(it.key());
    }
}

bool PlayerOverlays::isSeen() const {
    return std::any_of(layers_.cbegin(), layers_.cend(), [](const Held &held) { return held.shown.there && held.shown.as.opacity > 0; });
}

void PlayerOverlays::setPixels(const QString &name, const QRect &part, const uchar *pixels, qsizetype stride, bool loosely) {
    const auto it = layers_.find(name);
    // Read before the layer changed its size, or left.
    if (it == layers_.end() || it->pixels.isNull() || !whole(it->want.at).contains(part)) return;
    const QRect changed = difference(it->pixels, part, pixels, stride, loosely);
    for (int y = changed.top(); y <= changed.bottom(); ++y) {
        std::memcpy(it->pixels.scanLine(y) + qsizetype(changed.x()) * 4,
                    pixels + (y - part.y()) * stride + qsizetype(changed.x() - part.x()) * 4, size_t(changed.width()) * 4);
    }
    it->shown.unsent |= changed;
}

void PlayerOverlays::setSending(bool sending) {
    sending_ = sending;
    if (sending) {
        send();
        return;
    }
    again_.stop();
    overdue_.stop();
    request_ = 0;
}

void PlayerOverlays::forget() {
    for (Held &held : layers_) held.shown = {false, {}, whole(held.want.at)};
    gone_.clear();
    before_.clear();
    goneBefore_.clear();
    request_ = 0;
    overdue_.stop();
    again_.stop();
    crowded_ = false;
}

int PlayerOverlays::Batch::room() const { return kOps - int(ops.size()); }

// Off the player, although it may be seen again later.
void PlayerOverlays::leave(const QString &name, Held &held, Batch &batch) {
    if (!held.shown.there) return;
    batch.ops << QJsonObject{{"cmd", "overlay-clear"}, {"overlay", name}};
    before_.insert(name, held.shown);
    held.shown = {false, {}, whole(held.want.at)};
}

// What turns the player's picture of a layer into ours. False: there is more to come for it.
bool PlayerOverlays::put(const QString &name, Held &held, Batch &batch) {
    Shown &shown = held.shown;
    const Layer &want = held.want;
    const bool hidden = !shown.there || shown.as.opacity == 0;
    if (crowded_ && hidden && want.opacity == 0) {
        leave(name, held, batch);
        return true;
    }
    const bool solid = want.solid.isValid();
    const bool anew = !shown.there || shown.as.at.size() != want.at.size() || shown.as.z != want.z || shown.as.solid != want.solid;
    const bool pixels = !solid && (anew || !shown.unsent.isEmpty());
    if (!anew && !pixels && shown.as.at == want.at && shown.as.opacity == want.opacity) return true;

    // Once it is there it takes the small changes one by one; the boxes around them can be large.
    QList<QRect> parts;
    if (pixels) parts = anew ? QList<QRect>{whole(want.at)} : cover(shown.unsent, qMin(kParts, batch.room()));
    qint64 bytes = 0;
    for (const QRect &part : std::as_const(parts)) bytes += bytesOf(part);
    QRegion rest;
    const qint64 left = budget_ - batch.bytes;
    if ((hidden || want.sliced) && bytes > left) {
        // More than goes well with one picture of the film. An image that is not there yet can only
        // come whole.
        QRect part = anew ? parts.first() : shown.unsent.boundingRect();
        const int row = part.width() * 4;
        if (!batch.ops.isEmpty() && (anew || left < row)) return false;
        if (!anew) part.setHeight(qBound(1, int(left / row), part.height()));
        parts = {part};
        rest = anew ? QRegion() : shown.unsent - part;
    }
    const bool complete = rest.isEmpty();

    QJsonObject op{{"cmd", anew ? "overlay-set" : "overlay-update"}, {"overlay", name}};
    QList<QJsonObject> others;
    std::vector<FileHandle> files;
    for (const QRect &part : std::as_const(parts)) {
        files.push_back(sealedImage(held.pixels.constScanLine(part.y()) + qsizetype(part.x()) * 4, held.pixels.bytesPerLine(), part.size()));
        if (!files.back().isValid()) return false;
        QJsonObject next{{"cmd", "overlay-update"}, {"overlay", name}};
        QJsonObject &to = files.size() == 1 ? op : next;
        to.insert(QStringLiteral("fd"), true);
        if (part != whole(want.at)) to.insert(QStringLiteral("rect"), QJsonArray{part.x(), part.y(), part.width(), part.height()});
        if (files.size() > 1) others << next;
    }
    if (anew) {
        if (solid) op.insert(QStringLiteral("solid"), want.solid.name());
        op.insert(QStringLiteral("width"), want.at.width());
        op.insert(QStringLiteral("height"), want.at.height());
        op.insert(QStringLiteral("z"), want.z);
        op.insert(QStringLiteral("nits"), kNits);
    }
    if (anew || shown.as.at.topLeft() != want.at.topLeft()) {
        op.insert(QStringLiteral("x"), want.at.x());
        op.insert(QStringLiteral("y"), want.at.y());
    }
    // Not before all of it is there.
    const double opacity = complete || !hidden ? want.opacity : 0;
    const bool fades = hidden ? opacity > 0 : shown.as.opacity != opacity;
    if (anew || fades) op.insert(QStringLiteral("opacity"), opacity);
    if (fades && want.fadeMs > 0) op.insert(QStringLiteral("fade_ms"), want.fadeMs);
    before_.insert(name, shown);
    batch.ops << op << others;
    std::move(files.begin(), files.end(), std::back_inserter(batch.files));
    for (const QRect &part : std::as_const(parts)) {
        batch.bytes += bytesOf(part);
        sent_[name] += bytesOf(part);
    }
    shown = {true, want, rest};
    shown.as.opacity = opacity;
    return complete;
}

void PlayerOverlays::send() {
    if (!sending_ || request_ || again_.isActive() || !link_->isReady()) return;
    Batch batch;
    before_.clear();
    goneBefore_ = gone_;
    while (!gone_.isEmpty() && batch.room() > 0) batch.ops << QJsonObject{{"cmd", "overlay-clear"}, {"overlay", gone_.takeFirst()}};
    // What is seen comes first, and all of it together; then what is made ready for later.
    QStringList seen, later;
    for (auto it = layers_.cbegin(); it != layers_.cend(); ++it)
        (it->want.opacity > 0 || it->shown.as.opacity > 0 ? seen : later) << it.key();
    bool more = false;
    // The player counts what it has change by change: room is made before it is used.
    for (const QString &name : crowded_ ? later + seen : seen + later)
        if (batch.room() == 0 || !put(name, layers_[name], batch)) more = true;
    if (batch.ops.isEmpty()) {
        // No memory for a picture: perhaps later.
        if (more) again_.start(kRefusedMs);
        return;
    }
    QJsonArray ops;
    for (const QJsonObject &op : std::as_const(batch.ops)) ops << op;
    since_.start();
    overdue_.start();
    request_ = link_->send(QStringLiteral("overlay-batch"), {{"ops", ops}}, std::move(batch.files));
}

void PlayerOverlays::done(bool said) {
    request_ = 0;
    overdue_.stop();
    if (said) emit taken(int(since_.elapsed()));
    send();
}

void PlayerOverlays::onAnswer(int request, const QJsonObject &body) {
    if (!request_ || request != request_ || body.value(QStringLiteral("ok")).toBool()) return;
    // Nothing of it was done.
    request_ = 0;
    overdue_.stop();
    for (auto it = before_.cbegin(); it != before_.cend(); ++it) {
        const auto held = layers_.find(it.key());
        if (held == layers_.end()) {
            if (it->there) gone_ << it.key();
            continue;
        }
        const QRegion unsent = held->shown.unsent | it->unsent;
        held->shown = *it;
        held->shown.unsent = unsent & whole(held->want.at);
    }
    for (const QString &name : std::as_const(goneBefore_))
        if (!gone_.contains(name) && !layers_.contains(name)) gone_ << name;
    const QString error = body.value(QStringLiteral("error")).toString();
    if (error == QLatin1String("too-many") && !crowded_) {
        crowded_ = true;
    } else if (error != QLatin1String("busy")) {
        qWarning().noquote() << "External player: pictures refused:" << error;
        again_.start(kRefusedMs);
        return;
    }
    again_.start(kBusyMs);
}

void PlayerOverlays::onEvent(const QString &event, const QJsonObject &body) {
    if (event == QLatin1String("overlay-taken")) {
        if (request_ && body.value(QStringLiteral("id")).toInt() == request_) done(true);
    } else if (event == QLatin1String("overlay-failed")) {
        const auto held = layers_.find(body.value(QStringLiteral("overlay")).toString());
        if (held == layers_.end()) return;
        held->shown = {false, {}, whole(held->want.at)};
        again_.start(kRefusedMs);
    }
}
