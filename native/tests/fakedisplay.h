#pragma once
// The other side of Dolby Vision playback: the session service that hands over the display
// (org.bigscreen.ExclusiveDisplay) and the external player behind its socket. Both speak the real
// protocols and refuse what the real ones refuse; no display changes hands. The film runs on a
// clock: a position each kTick, as the real player reports one each second.
// It keeps the pictures it is handed for the film, as the player would show them: overlays, and
// picture() with all of them over the film, or on black.
#include <QColor>
#include <QDBusConnection>
#include <QDBusContext>
#include <QDBusMessage>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QImage>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLocalServer>
#include <QMap>
#include <QPainter>
#include <QPointer>
#include <QRect>
#include <QSocketNotifier>
#include <QStandardPaths>
#include <QTimer>
#include <algorithm>
#include <cerrno>
#include <cstring>
#include <fcntl.h>
#include <functional>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
#include <utility>

// A connection as the player has it: lines, and the files that came with them.
class FakeClient : public QObject {
public:
    FakeClient(int fd, QObject *parent) : QObject(parent), fd_(fd), readable_(fd, QSocketNotifier::Read), writable_(fd, QSocketNotifier::Write) {
        writable_.setEnabled(false);
        connect(&readable_, &QSocketNotifier::activated, this, [this] { read(); });
        connect(&writable_, &QSocketNotifier::activated, this, [this] { write({}); });
    }
    ~FakeClient() override { close(); }
    std::function<void(const QByteArray &line)> line;
    std::function<void()> over;
    QList<int> files;

    void write(const QByteArray &bytes) {
        if (fd_ < 0) return;
        unsent_ += bytes;
        const ssize_t n = ::send(fd_, unsent_.constData(), size_t(unsent_.size()), MSG_NOSIGNAL | MSG_DONTWAIT);
        if (n > 0) unsent_.remove(0, n);
        writable_.setEnabled(!unsent_.isEmpty() && (n >= 0 || errno == EAGAIN));
    }
    void close() {
        readable_.setEnabled(false);
        writable_.setEnabled(false);
        for (const int file : std::as_const(files)) ::close(file);
        files.clear();
        if (fd_ >= 0) ::close(std::exchange(fd_, -1));
    }
    void setReads(bool on) { readable_.setEnabled(on); }

private:
    void read() {
        char bytes[4096];
        alignas(cmsghdr) char control[CMSG_SPACE(8 * sizeof(int))];
        iovec part{bytes, sizeof bytes};
        msghdr message{};
        message.msg_iov = &part;
        message.msg_iovlen = 1;
        message.msg_control = control;
        message.msg_controllen = sizeof control;
        const ssize_t n = ::recvmsg(fd_, &message, MSG_DONTWAIT | MSG_CMSG_CLOEXEC);
        if (n < 0 && errno == EAGAIN) return;
        if (n <= 0) {
            close();
            if (over) over();
            return;
        }
        for (cmsghdr *h = CMSG_FIRSTHDR(&message); h; h = CMSG_NXTHDR(&message, h)) {
            for (size_t i = 0; i < (h->cmsg_len - CMSG_LEN(0)) / sizeof(int); ++i) {
                int file;
                memcpy(&file, CMSG_DATA(h) + i * sizeof file, sizeof file);
                files << file;
            }
        }
        buffer_.append(bytes, n);
        const QPointer<FakeClient> self(this);
        for (qsizetype i; self && fd_ >= 0 && (i = buffer_.indexOf('\n')) >= 0;) {
            const QByteArray next = buffer_.left(i);
            buffer_.remove(0, i + 1);
            line(next);
        }
    }
    int fd_;
    QSocketNotifier readable_, writable_;
    QByteArray buffer_, unsent_;
};

class FakeListener : public QLocalServer {
public:
    std::function<void(int fd)> arrived;

protected:
    void incomingConnection(quintptr fd) override { arrived(int(fd)); }
};

class FakeDvPlayer : public QObject {
    Q_OBJECT
public:
    static constexpr int kTick = 200;

    int protocol = 1;
    bool busy = false;                   // it has another client
    bool starts = true;                  // a loaded film gets going by itself
    double length = 5400;
    int profile = 5;                     // Dolby Vision, as it finds the stream; 0 without
    bool setsMode = false;               // the next film has another resolution or rate
    bool setsUpAnew = false;             // and the driver wants the display to go back for that
    bool takesDelay = true;              // false: from before it had a sound delay
    QHash<QString, QString> refusals;    // command -> error, instead of doing it
    QJsonArray tracks{
        QJsonObject{{"id", 1}, {"type", "video"}, {"codec", "hevc"}, {"selected", true}},
        QJsonObject{{"id", 1}, {"type", "audio"}, {"language", "eng"}, {"codec", "truehd"}, {"channels", 8}, {"default", true}, {"selected", true}},
        QJsonObject{{"id", 2}, {"type", "audio"}, {"language", "fre"}, {"codec", "ac3"}, {"channels", 6}, {"selected", false}},
        QJsonObject{{"id", 1}, {"type", "subtitle"}, {"language", "eng"}, {"codec", "subrip"}, {"selected", false}},
    };

    bool takesPictures = true;           // one from before it had overlays and forwarded keys: false
    bool takenSaid = true;               // it says when a batch is in the picture
    QSize screen{3840, 2160};
    double refresh = 23.976;
    int silenceMs = 1500;                // without `alive`
    double flipsShort = 0;               // of all frames, the part that comes too late

    // ---- what happened ----
    QList<QJsonObject> requests;         // all but those of the next two
    int alives = 0;
    QList<QJsonObject> batches;          // that were done
    qint64 bytesSent = 0;                // of pixels
    struct Overlay { QRect at; QImage pixels; QColor solid; double opacity = 1; int z = 0, fadeMs = 0; };
    QMap<QString, Overlay> overlays;
    QImage film;                         // below them; black without one
    bool forward = false;                // the client has the keys
    QStringList refused;                 // batches, by their error
    qint64 roomFor = 2 * 3840 * 2160;    // pixels
    double position = 0;
    int soundDelay = 0;                  // ms
    bool held = false;                   // it has the display, for a film or for black
    QString state = QStringLiteral("idle");

    FakeDvPlayer() {
        server_.arrived = [this](int fd) { greet(fd); };
        silence_.setSingleShot(true);
        connect(&silence_, &QTimer::timeout, this, [this] { takeKeys(QStringLiteral("silent")); });
        clock_.setInterval(kTick);
        connect(&clock_, &QTimer::timeout, this, [this] {
            if (state != QLatin1String("playing")) return;
            position += kTick / 1000.0;
            tellPosition();
        });
    }
    static QString path() {
        return QStandardPaths::writableLocation(QStandardPaths::RuntimeLocation) + QStringLiteral("/dvplayer/ipc");
    }
    void listen() {
        QDir().mkpath(QFileInfo(path()).path());
        QLocalServer::removeServer(path());
        server_.listen(path());
    }
    bool connected() const { return client_; }
    // The last request of that name; empty without one.
    QJsonObject last(const QString &command) const {
        for (auto it = requests.crbegin(); it != requests.crend(); ++it)
            if (it->value("cmd").toString() == command) return *it;
        return {};
    }

    // ---- what a test makes it do ----
    void tell(const QJsonObject &event) { write(QJsonDocument(event).toJson(QJsonDocument::Compact) + '\n'); }
    void write(const QByteArray &bytes) {
        if (!client_) return;
        client_->write(bytes);
    }
    // It has the keys again, and the pictures are gone.
    void takeKeys(const QString &reason) {
        silence_.stop();
        if (!std::exchange(forward, false)) return;
        overlays.clear();
        tell({{"event", "keys"}, {"mode", "player"}, {"reason", reason}});
    }
    void stopReading(bool stop) { if (client_) client_->setReads(!stop); }
    // What the television shows.
    QImage picture() const {
        QImage all(screen, QImage::Format_RGBA8888_Premultiplied);
        all.fill(Qt::black);
        QPainter painter(&all);
        if (!film.isNull()) painter.drawImage(0, 0, film);
        for (const Overlay &overlay : ordered()) {
            painter.setOpacity(overlay.opacity);
            if (overlay.solid.isValid()) painter.fillRect(overlay.at, overlay.solid);
            else painter.drawImage(overlay.at.topLeft(), overlay.pixels);
        }
        return all;
    }
    // Bottom to top.
    QList<Overlay> ordered() const {
        QList<Overlay> all = overlays.values();
        std::stable_sort(all.begin(), all.end(), [](const Overlay &a, const Overlay &b) { return a.z < b.z; });
        return all;
    }
    // The names of those that show, bottom to top.
    QStringList showing() const {
        QMap<int, QString> names;
        for (auto it = overlays.cbegin(); it != overlays.cend(); ++it)
            if (it->opacity > 0) names.insert(it->z, it.key());
        return names.values();
    }
    void tellState(const QString &next, bool buffering = false) {
        state = next;
        QJsonObject event{{"event", "state"}, {"state", next}, {"display", held}, {"buffering", buffering}, {"position", position}};
        if (takesPictures) event.insert("keys", forward ? "forward" : "player");
        tell(event);
    }
    void tellPosition() { tell({{"event", "position"}, {"position", position}}); }
    void key(const QString &name, bool handled = false, const QString &action = QStringLiteral("down")) {
        tell({{"event", "key"}, {"key", name}, {"code", 1}, {"action", action}, {"handled", handled}});
    }
    // The film is over: reason eof, stop (by key, client or signal) or error.
    void end(const QString &reason, const QString &by = {}, const QString &error = {}) {
        clock_.stop();
        QJsonObject event{{"event", "end-file"}, {"reason", reason}, {"position", position}};
        if (!by.isEmpty()) event.insert("by", by);
        if (!error.isEmpty()) {
            event.insert("error", error);
            // As the real one does: its messages can name the stream.
            const QString message = QStringLiteral("cannot open ") + last(QStringLiteral("load")).value("url").toString();
            event.insert("message", message);
            tell({{"event", "error"}, {"error", error}, {"message", message}});
        }
        tell(event);
        if (reason == QLatin1String("replaced")) return;
        // After the end of a film it stays black in Dolby Vision, for a moment.
        if (reason == QLatin1String("eof")) tellState(QStringLiteral("idle"));
        else giveBack();
        emit filmOver();
    }
    void giveBack(const QString &next = QStringLiteral("idle")) {
        overlays.clear();
        if (std::exchange(held, false)) tell({{"event", "display-released"}, {"restored", true}, {"how", "console"}});
        tellState(next);
    }
    void home() {
        clock_.stop();
        key(QStringLiteral("KEY_HOMEPAGE"), true);
        // Without a film there is nothing it could take up again.
        giveBack(state == QLatin1String("idle") ? state : QStringLiteral("yielded"));
    }
    void hangUp() {
        clock_.stop();
        held = false;
        state = QStringLiteral("idle");
        leave();
    }
    void start() {
        tell({{"event", "video"}, {"codec", "hevc"}, {"container", "mkv"}, {"width", 3840}, {"height", 2160}, {"dolby_vision_profile", profile},
              {"dolby_vision", profile > 0}});
        if (profile == 0 && dolbyOnly_) return end(QStringLiteral("error"), {}, QStringLiteral("not-dolby-vision"));
        if (held && setsUpAnew) giveBack(QStringLiteral("loading"));
        tell({{"event", "display-acquired"}, {"width", screen.width()}, {"height", screen.height()}, {"refresh", setsMode ? 25.0 : refresh},
              {"kept", held}, {"mode_set", !held || setsMode}});
        held = true;
        tell({{"event", "tracks"}, {"tracks", tracks}});
        tell({{"event", "duration"}, {"duration", length}});
        tell({{"event", "audio-output"}, {"driver", "alsa"}, {"format", "s32"}, {"channels", "7.1"}});
        tellState(paused_ ? QStringLiteral("paused") : QStringLiteral("playing"));
        tellPosition();
        clock_.start();
    }

private:
    void greet(int fd) {
        if (client_) client_->deleteLater();
        client_ = new FakeClient(fd, this);
        // A client that hangs up ends its film.
        client_->over = [this] {
            leave();
            clock_.stop();
            state = QStringLiteral("idle");
            held = false;
        };
        client_->line = [this](const QByteArray &line) { take(QJsonDocument::fromJson(line).object()); };
        if (busy) {
            tell({{"event", "refused"}, {"error", "busy"}, {"message", "another client is connected"}});
            return;
        }
        tell({{"event", "hello"}, {"player", "dvplayer"}, {"protocol", protocol}});
        tellState(QStringLiteral("idle"));
    }
    void leave() {
        silence_.stop();
        forward = false;
        overlays.clear();
        if (!client_) return;
        client_->close();
        client_->deleteLater();
        client_.clear();
    }
    void take(const QJsonObject &request) {
        static const QHash<QString, QStringList> kMembers{
            {"load", {"url", "fd", "title", "start", "paused", "audio_track", "subtitle_track", "subtitle_delay", "audio_mode",
                      "audio_device", "volume", "mute", "headers", "require_dolby_vision", "audio_delay_ms"}},
            {"play", {}}, {"pause", {}}, {"stop", {}}, {"seek", {"to", "by"}},
            {"set", {"audio_track", "subtitle_track", "subtitle_delay", "volume", "mute", "audio_delay_ms",
                     "subtitle_scale", "subtitle_margin_x", "subtitle_margin_y", "subtitle_align_x"}},
            {"get-state", {}},
        };
        const QString command = request.value("cmd").toString();
        if (takesPictures && command == QLatin1String("alive")) {
            ++alives;
            if (forward) silence_.start(silenceMs);
            tell({{"id", request.value("id")}, {"ok", true}});
            return;
        }
        if (takesPictures && command == QLatin1String("overlay-batch")) return takeBatch(request);
        if (takesPictures && command == QLatin1String("overlay-clear")) {
            overlays.clear();
            tell({{"id", request.value("id")}, {"ok", true}});
            return;
        }
        if (command != QLatin1String("get-state")) {
            requests << request;
            emit asked(request);
        }
        QString error = refusals.value(command);
        if (takesPictures && command == QLatin1String("set") && request.contains("keys")) return setKeys(request, error);
        if (command == QLatin1String("get-state")) {
            QJsonObject answer{{"id", request.value("id")}, {"ok", true}, {"state", state}, {"position", position}};
            if (held) answer.insert("flips", flips());
            tell(answer);
            return;
        }
        if (!kMembers.contains(command)) error = QStringLiteral("bad-request");
        else if (command != QLatin1String("load") && state == QLatin1String("idle")) error = QStringLiteral("no-film");
        for (const QString &member : request.keys())
            if (member != QLatin1String("id") && member != QLatin1String("cmd") && !kMembers.value(command).contains(member))
                error = QStringLiteral("bad-value");
        const QJsonValue delay = request.value("audio_delay_ms");
        if (!delay.isUndefined() && (!takesDelay || delay.toInt(1000) < -500 || delay.toInt(1000) > 500)) error = QStringLiteral("bad-value");
        if (error.isEmpty() && command == QLatin1String("load")) error = refusedAddress(request);
        if (!error.isEmpty()) {
            tell({{"id", request.value("id")}, {"ok", false}, {"error", error}, {"message", "no"}});
            return;
        }
        tell({{"id", request.value("id")}, {"ok", true}});
        if (command == QLatin1String("load")) {
            // The film before ends at once, and the display stays.
            if (state != QLatin1String("idle")) end(QStringLiteral("replaced"), QStringLiteral("client"));
            dolbyOnly_ = request.value("require_dolby_vision").toBool(true);
            position = request.value("start").toDouble();
            paused_ = request.value("paused").toBool();
            soundDelay = delay.toInt();
            choose(QStringLiteral("audio"), request.value("audio_track"));
            choose(QStringLiteral("subtitle"), request.value("subtitle_track"));
            tellState(QStringLiteral("loading"));
            if (starts) start();
        } else if (command == QLatin1String("play") || command == QLatin1String("pause")) {
            tellState(command == QLatin1String("play") ? QStringLiteral("playing") : QStringLiteral("paused"));
        } else if (command == QLatin1String("seek")) {
            position = request.contains("to") ? request.value("to").toDouble() : position + request.value("by").toDouble();
            tellPosition();
        } else if (command == QLatin1String("set")) {
            soundDelay = delay.toInt(soundDelay);
            choose(QStringLiteral("audio"), request.value("audio_track"));
            choose(QStringLiteral("subtitle"), request.value("subtitle_track"));
            tell({{"event", "tracks"}, {"tracks", tracks}});
        } else {
            end(QStringLiteral("stop"), QStringLiteral("client"));
        }
    }
    // As long as it has shown pictures of a film that runs.
    int flips() {
        if (state == QLatin1String("playing")) flips_ += flipClock_.isValid() ? flipClock_.elapsed() / 1000.0 * refresh * (1 - flipsShort) : 0;
        flipClock_.start();
        return int(flips_);
    }
    void setKeys(const QJsonObject &request, QString error) {
        const QString keys = request.value("keys").toString();
        if (error.isEmpty() && keys != QLatin1String("forward") && keys != QLatin1String("player")) error = QStringLiteral("bad-value");
        if (!error.isEmpty()) {
            tell({{"id", request.value("id")}, {"ok", false}, {"error", error}, {"message", "no"}});
            return;
        }
        forward = keys == QLatin1String("forward");
        if (forward) silence_.start(silenceMs);
        else silence_.stop();
        tell({{"id", request.value("id")}, {"ok", true}});
    }

    // All of it, or nothing and why.
    void takeBatch(const QJsonObject &request) {
        const QJsonArray ops = request.value("ops").toArray();
        QMap<QString, Overlay> next = overlays;
        QString error = refusals.value(QStringLiteral("overlay-batch"));
        QList<int> files;
        for (const QJsonValue &op : ops)
            if (op.toObject().value("fd").toBool() && client_ && !client_->files.isEmpty()) files << client_->files.takeFirst();
        QList<int> left = files;
        qint64 bytes = 0;
        if (error.isEmpty() && (ops.isEmpty() || ops.size() > 8)) error = QStringLiteral("bad-value");
        if (error.isEmpty() && !held) error = QStringLiteral("no-film");
        for (int i = 0; error.isEmpty() && i < ops.size(); ++i) {
            error = takeOp(ops.at(i).toObject(), next, left, bytes);
            // Counted after each of them: what leaves later in the batch makes no room yet.
            qint64 pixels = 0;
            for (const Overlay &overlay : std::as_const(next)) pixels += qint64(overlay.pixels.width()) * overlay.pixels.height();
            if (error.isEmpty() && (next.size() > 16 || pixels > roomFor)) error = QStringLiteral("too-many");
        }
        for (const int file : std::as_const(files)) ::close(file);
        if (!error.isEmpty()) {
            refused << error;
            tell({{"id", request.value("id")}, {"ok", false}, {"error", error}, {"message", "ops[0]: no"}});
            return;
        }
        overlays = next;
        bytesSent += bytes;
        batches << request;
        tell({{"id", request.value("id")}, {"ok", true}});
        // With the next picture of the film.
        if (takenSaid) QTimer::singleShot(5, this, [this, request] { tell({{"event", "overlay-taken"}, {"id", request.value("id")}}); });
    }
    QString takeOp(const QJsonObject &op, QMap<QString, Overlay> &all, QList<int> &files, qint64 &bytes) const {
        static const QHash<QString, QStringList> kMembers{
            {"overlay-set", {"width", "height", "stride", "x", "y", "z", "nits", "opacity", "fade_ms", "fd", "solid"}},
            {"overlay-update", {"x", "y", "opacity", "fade_ms", "fd", "rect", "stride"}},
            {"overlay-clear", {}},
        };
        const QString command = op.value("cmd").toString(), name = op.value("overlay").toString();
        if (!kMembers.contains(command) || name.isEmpty()) return QStringLiteral("bad-value");
        for (const QString &member : op.keys())
            if (member != QLatin1String("cmd") && member != QLatin1String("overlay") && !kMembers.value(command).contains(member))
                return QStringLiteral("bad-value");
        const int file = op.value("fd").toBool() ? (files.isEmpty() ? -1 : files.takeFirst()) : -1;
        if (op.value("fd").toBool() && file < 0) return QStringLiteral("bad-file");
        if (command == QLatin1String("overlay-clear")) {
            all.remove(name);
            return {};
        }
        const bool set = command == QLatin1String("overlay-set");
        if (!set && !all.contains(name)) return QStringLiteral("no-overlay");
        Overlay overlay = set ? Overlay() : all.value(name);
        QRect part;
        if (set) {
            overlay.at.setSize({op.value("width").toInt(), op.value("height").toInt()});
            overlay.z = op.value("z").toInt();
            overlay.solid = op.contains("solid") ? QColor(op.value("solid").toString()) : QColor();
            if (overlay.at.width() < 1 || overlay.at.width() > 4096 || overlay.at.height() < 1 || overlay.at.height() > 2304
                || overlay.z < -1000 || overlay.z > -1 || overlay.solid.isValid() == (file >= 0)) return QStringLiteral("bad-value");
            if (file >= 0) overlay.pixels = QImage(overlay.at.size(), QImage::Format_RGBA8888_Premultiplied);
            part = overlay.pixels.rect();
        } else if (op.contains("rect")) {
            const QJsonArray r = op.value("rect").toArray();
            part = QRect(r.at(0).toInt(), r.at(1).toInt(), r.at(2).toInt(), r.at(3).toInt());
            if (r.size() != 4 || part.isEmpty() || !overlay.pixels.rect().contains(part) || file < 0) return QStringLiteral("bad-value");
        } else {
            part = overlay.pixels.rect();
        }
        if (file >= 0 && !fill(overlay.pixels, part, file, bytes)) return QStringLiteral("bad-file");
        if (op.contains("x")) overlay.at.moveLeft(op.value("x").toInt());
        if (op.contains("y")) overlay.at.moveTop(op.value("y").toInt());
        overlay.opacity = op.value("opacity").toDouble(overlay.opacity);
        overlay.fadeMs = op.value("fade_ms").toInt();
        if (overlay.opacity < 0 || overlay.opacity > 1 || overlay.fadeMs < 0 || overlay.fadeMs > 2000 || (op.contains("fade_ms") && !op.contains("opacity")))
            return QStringLiteral("bad-value");
        all.insert(name, overlay);
        return {};
    }
    static bool fill(QImage &pixels, const QRect &part, int file, qint64 &bytes) {
        constexpr int kSeals = F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE;
        struct stat about{};
        const qint64 row = qint64(part.width()) * 4, size = row * part.height();
        if ((::fcntl(file, F_GET_SEALS) & kSeals) != kSeals || ::fstat(file, &about) != 0 || about.st_size < size) return false;
        void *from = ::mmap(nullptr, size_t(size), PROT_READ, MAP_SHARED, file, 0);
        if (from == MAP_FAILED) return false;
        for (int y = 0; y < part.height(); ++y)
            memcpy(pixels.scanLine(part.y() + y) + part.x() * 4, static_cast<const uchar *>(from) + y * row, size_t(row));
        ::munmap(from, size_t(size));
        bytes += size;
        return true;
    }

    // Addresses, and files in the player's own folder. (A descriptor is never sent with a line here.)
    static QString refusedAddress(const QJsonObject &load) {
        const QString url = load.value("url").toString();
        if (load.contains("fd")) return QStringLiteral("bad-file");
        if (url.isEmpty()) return QStringLiteral("bad-value");
        const bool taken = url.startsWith("http://") || url.startsWith("https://") || url.startsWith(QFileInfo(path()).path() + u'/');
        return taken ? QString() : QStringLiteral("not-allowed");
    }
    void choose(const QString &type, const QJsonValue &choice) {
        if (choice.isUndefined() || choice.toString() == QLatin1String("auto")) return;
        for (int i = 0; i < tracks.size(); ++i) {
            QJsonObject track = tracks.at(i).toObject();
            if (track.value("type").toString() != type) continue;
            track.insert("selected", track.value("id") == choice);
            tracks.replace(i, track);
        }
    }

    FakeListener server_;
    QPointer<FakeClient> client_;
    QTimer clock_, silence_;
    QElapsedTimer flipClock_;
    double flips_ = 0;
    bool paused_ = false;
    bool dolbyOnly_ = true;

signals:
    void asked(const QJsonObject &request);
    void filmOver();
};

class FakeDisplay : public QObject, protected QDBusContext {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.bigscreen.ExclusiveDisplay")
public:
    FakeDvPlayer player;
    QString refuse;             // the error Acquire answers with, by its short name
    QString answer;             // what Acquire answers instead of the player's socket
    bool waits = false;         // Acquire is answered by letIn()
    bool answersRelease = true;
    QStringList calls;
    bool active = false;

    explicit FakeDisplay(bool present = true) : bus_(QDBusConnection::connectToBus(QDBusConnection::SessionBus, QStringLiteral("display"))) {
        player.listen();
        bus_.registerObject(QStringLiteral("/org/bigscreen/ExclusiveDisplay"), this,
                            QDBusConnection::ExportScriptableSlots | QDBusConnection::ExportScriptableSignals);
        if (present) appear();
        // No film for 3 s: both the player and the service give up waiting.
        idle_.setSingleShot(true);
        idle_.setInterval(3000);
        connect(&player, &FakeDvPlayer::filmOver, &idle_, qOverload<>(&QTimer::start));
        connect(&idle_, &QTimer::timeout, this, [this] {
            if (!active || player.state != QLatin1String("idle")) return;
            player.giveBack();
            player.hangUp();
            over(QStringLiteral("idle"));
        });
    }
    ~FakeDisplay() override {
        disappear();
        bus_.unregisterObject(QStringLiteral("/org/bigscreen/ExclusiveDisplay"));
    }
    bool appear() { return bus_.registerService(QStringLiteral("org.bigscreen.ExclusiveDisplay")); }
    void disappear() { bus_.unregisterService(QStringLiteral("org.bigscreen.ExclusiveDisplay")); }

    // Another application asks for the desktop.
    void yield(bool resume = true) {
        emit Yielded(QStringLiteral("y1"), QStringLiteral("glance"), resume);
        QTimer::singleShot(50, this, [this] {
            player.end(QStringLiteral("stop"), QStringLiteral("signal"));
            player.hangUp();
            over(QStringLiteral("yield"));
        });
    }
    void endYield(bool resume = true) { emit YieldEnded(QStringLiteral("y1"), resume); }
    void over(const QString &reason) {
        active = false;
        emit Ended(reason);
    }
    void letIn() {
        active = true;
        bus_.send(waiting_.createReply(socket()));
    }

public slots:
    Q_SCRIPTABLE QString Acquire(const QString &owner, const QString &options) {
        calls << QStringLiteral("Acquire ") + owner + u' ' + options;
        emit called(calls.last());
        if (!refuse.isEmpty()) {
            // Names from elsewhere, as the bus itself has them, are given whole.
            sendErrorReply(refuse.contains(u'.') ? refuse : QStringLiteral("org.bigscreen.ExclusiveDisplay.Error.") + refuse, QStringLiteral("no"));
            return {};
        }
        if (waits) {
            setDelayedReply(true);
            waiting_ = message();
            return {};
        }
        active = true;
        return socket();
    }
    Q_SCRIPTABLE void Release() { giveBack(QStringLiteral("Release"), QStringLiteral("released")); }
    Q_SCRIPTABLE void GoHome() { giveBack(QStringLiteral("GoHome"), QStringLiteral("home")); }

signals:
    Q_SCRIPTABLE void Yielded(const QString &id, const QString &requester, bool resume);
    Q_SCRIPTABLE void YieldEnded(const QString &id, bool resume);
    Q_SCRIPTABLE void Ended(const QString &reason);
    void called(const QString &call);

private:
    QString socket() const {
        return answer.isEmpty() ? QString::fromUtf8(QJsonDocument(QJsonObject{{"socket", FakeDvPlayer::path()}}).toJson(QJsonDocument::Compact)) : answer;
    }
    void giveBack(const QString &call, const QString &reason) {
        calls << call;
        emit called(call);
        if (!answersRelease) {
            setDelayedReply(true);
            return;
        }
        player.hangUp();
        if (active) over(reason);
    }
    QTimer idle_;
    QDBusConnection bus_;
    QDBusMessage waiting_;
};
