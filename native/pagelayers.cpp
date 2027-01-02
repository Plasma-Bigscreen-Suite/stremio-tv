#include "pagelayers.h"
#include <utility>

namespace {
constexpr int kBits = 16;
constexpr int kLongestId = 63;
constexpr int kMostPending = 8;
// A picture that comes a little early counts as the one that was due.
constexpr int kEarlyMs = 5;

QRect toRect(const QVariant &value) {
    const QVariantList n = value.toList();
    return n.size() == 4 ? QRect(n.at(0).toInt(), n.at(1).toInt(), n.at(2).toInt(), n.at(3).toInt()) : QRect();
}

void add(QList<PictureWindow::Part> &parts, const QRect &at) {
    for (const PictureWindow::Part &part : std::as_const(parts)) if (part.at.contains(at)) return;
    parts << PictureWindow::Part{at};
}

// Where a rectangle begins in what was read, and how far its rows are apart. Null: it was not.
std::pair<const uchar *, qsizetype> find(const QList<PictureWindow::Part> &parts, const QRect &at) {
    for (const PictureWindow::Part &part : parts) {
        if (!part.at.contains(at)) continue;
        const qsizetype stride = qsizetype(part.at.width()) * 4;
        return {part.pixels + (at.y() - part.at.y()) * stride + qsizetype(at.x() - part.at.x()) * 4, stride};
    }
    return {nullptr, 0};
}
} // namespace

PageLayers::PageLayers(PlayerOverlays *overlays, QObject *parent) : QObject(parent), overlays_(overlays) { clock_.start(); }

bool PageLayers::parse(const QVariantMap &map, Report &report) {
    const QVariantMap at = map.value(QStringLiteral("markAt")).toMap();
    const int cell = at.value(QStringLiteral("cell")).toInt();
    report.mark = map.value(QStringLiteral("mark")).toInt();
    report.strip = QRect(at.value(QStringLiteral("x")).toInt(), at.value(QStringLiteral("y")).toInt(), cell, cell * kBits);
    if (report.mark < 1 || report.mark >= 1 << kBits || report.strip.isEmpty() || report.strip.x() < 0 || report.strip.y() < 0) return false;
    for (const QVariant &entry : map.value(QStringLiteral("layers")).toList()) {
        const QVariantMap said = entry.toMap();
        Layer layer;
        layer.id = said.value(QStringLiteral("id")).toString();
        layer.kind = said.value(QStringLiteral("kind")).toString();
        layer.as.at = toRect(said.value(QStringLiteral("rect")));
        layer.as.z = said.value(QStringLiteral("z")).toInt();
        layer.as.opacity = qBound(0.0, said.value(QStringLiteral("opacity")).toDouble(), 1.0);
        layer.as.fadeMs = qBound(0, said.value(QStringLiteral("fade")).toInt(), 2000);
        const QByteArray name = layer.id.toUtf8();
        if (name.isEmpty() || name.size() > kLongestId || layer.as.at.isEmpty() || layer.as.z < -1000 || layer.as.z > -1) return false;
        if (said.contains(QStringLiteral("color"))) {
            layer.as.solid = QColor(said.value(QStringLiteral("color")).toString());
            if (!layer.as.solid.isValid()) return false;
        }
        const auto inside = [&](const QVariant &rect) { return toRect(rect) & layer.as.at; };
        for (const auto &[member, parts] : {std::pair("dirty", &layer.dirty), std::pair("check", &layer.check)}) {
            for (const QVariant &rect : said.value(QLatin1String(member)).toList())
                if (const QRect part = inside(rect); !part.isEmpty()) *parts << part;
        }
        for (const QVariant &value : said.value(QStringLiteral("live")).toList()) {
            const QVariantMap live = value.toMap();
            if (const QRect part = inside(live.value(QStringLiteral("rect"))); !part.isEmpty())
                layer.live << Live{part, live.value(QStringLiteral("hz")).toDouble()};
        }
        report.layers << layer;
    }
    return true;
}

void PageLayers::report(const QVariantMap &map) {
    Report report;
    if (!parse(map, report)) {
        qWarning("The page reported layers that make no sense");
        return;
    }
    bool pixels = false, known = report.mark == current_.mark;
    for (const Layer &layer : std::as_const(report.layers)) {
        pixels |= !layer.read().isEmpty();
        known &= layer.as.solid.isValid() || overlays_->has(layer.id);
    }
    if (known) {
        // Its picture was read already: what is new needs none.
        current_ = report;
        place(report);
        overlays_->commit();
    }
    if (!known || pixels) {
        if (pending_.isEmpty()) since_.start();
        // The newest one of a number says all there is to say.
        pending_.removeIf([&](const Report &older) { return older.mark == report.mark; });
        pending_ << report;
        if (pending_.size() > kMostPending) pending_.removeFirst();
    }
    emit stale();
}

// The number is not known before the picture has been read, so this is for every report that may be
// the one, newest first: as each repeats what the page has not heard of as read, that is hardly
// more than for the newest alone.
QList<PictureWindow::Part> PageLayers::wanted() {
    QList<PictureWindow::Part> parts;
    for (auto report = pending_.crbegin(); report != pending_.crend(); ++report) {
        add(parts, report->strip);
        for (const Layer &layer : report->layers) {
            for (const QRect &at : layer.read()) add(parts, at);
            for (const Live &live : layer.live) add(parts, live.at);
        }
    }
    const qint64 now = clock_.elapsed();
    for (const Layer &layer : std::as_const(current_.layers)) {
        for (qsizetype i = 0; i < layer.live.size(); ++i) {
            const Live &live = layer.live.at(i);
            if (live.hz > 0) {
                const QString key = layer.id + u'/' + QString::number(i);
                if (liveAt_.contains(key) && now - liveAt_.value(key) < 1000 / live.hz - kEarlyMs) continue;
                liveAt_.insert(key, now);
            }
            add(parts, current_.strip);
            add(parts, live.at);
        }
    }
    return parts;
}

int PageLayers::number(const Report &report, const QList<PictureWindow::Part> &parts) {
    const auto [pixels, stride] = find(parts, report.strip);
    if (!pixels) return 0;
    const int cell = report.strip.width();
    int number = 0;
    for (int bit = 0; bit < kBits; ++bit) {
        const uchar *pixel = pixels + (bit * cell + cell / 2) * stride + cell / 2 * 4;
        if (pixel[3] < 255) return 0;
        number = number << 1 | (pixel[0] >= 128);
    }
    return number;
}

void PageLayers::copy(const Layer &layer, const QRect &at, const QList<PictureWindow::Part> &parts, bool loosely) {
    if (const auto [pixels, stride] = find(parts, at); pixels)
        overlays_->setPixels(layer.id, at.translated(-layer.as.at.topLeft()), pixels, stride, loosely);
}

void PageLayers::place(const Report &report) {
    QMap<QString, PlayerOverlays::Layer> layers;
    for (const Layer &layer : report.layers) {
        layers.insert(layer.id, layer.as);
        layers[layer.id].sliced = sliced_.contains(layer.kind);
        kinds_.insert(layer.id, layer.kind);
    }
    overlays_->setLayers(layers);
}

void PageLayers::arrived(const QList<PictureWindow::Part> &parts) {
    // The newest report that this is the picture of.
    for (qsizetype i = pending_.size() - 1; i >= 0; --i) {
        if (number(pending_.at(i), parts) != pending_.at(i).mark) continue;
        // It may have come, or come again, only after the picture was drawn.
        for (const Layer &layer : pending_.at(i).layers)
            for (const QRect &at : layer.read())
                if (!find(parts, at).first) return emit stale();
        current_ = pending_.at(i);
        pending_.remove(0, i + 1);
        if (!pending_.isEmpty()) since_.start();
        place(current_);
        for (const Layer &layer : std::as_const(current_.layers)) {
            for (const QRect &at : layer.dirty) copy(layer, at, parts);
            for (const QRect &at : layer.check) copy(layer, at, parts, true);
            for (const Live &live : layer.live) copy(layer, live.at, parts);
        }
        overlays_->commit();
        emit taken(current_.mark);
        return;
    }
    if (!current_.mark || number(current_, parts) != current_.mark) return;
    for (const Layer &layer : std::as_const(current_.layers))
        for (const Live &live : layer.live) copy(layer, live.at, parts);
    overlays_->commit();
}

void PageLayers::reset() {
    pending_.clear();
    current_ = {};
    liveAt_.clear();
    overlays_->setLayers({});
}

QHash<QString, qint64> PageLayers::takeSent() {
    QHash<QString, qint64> kinds;
    const QMap<QString, qint64> sent = overlays_->takeSent();
    for (auto it = sent.cbegin(); it != sent.cend(); ++it) kinds[kinds_.value(it.key())] += it.value();
    kinds_.removeIf([this](const QHash<QString, QString>::iterator it) { return !overlays_->has(it.key()); });
    return kinds;
}
