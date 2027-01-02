#pragma once
// The other side of Dolby Vision playback: the session service that hands over the display
// (org.bigscreen.ExclusiveDisplay) and the external player behind its socket. Both speak the real
// protocols and refuse what the real ones refuse; no display changes hands. The film runs on a
// clock: a position each kTick, as the real player reports one each second.
#include <QDBusConnection>
#include <QDBusContext>
#include <QDBusMessage>
#include <QDir>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLocalServer>
#include <QLocalSocket>
#include <QPointer>
#include <QStandardPaths>
#include <QTimer>
#include <utility>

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

    // ---- what happened ----
    QList<QJsonObject> requests;
    double position = 0;
    int soundDelay = 0;                  // ms
    bool held = false;                   // it has the display, for a film or for black
    QString state = QStringLiteral("idle");

    FakeDvPlayer() {
        connect(&server_, &QLocalServer::newConnection, this, &FakeDvPlayer::greet);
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
        client_->flush();
    }
    void tellState(const QString &next, bool buffering = false) {
        state = next;
        tell({{"event", "state"}, {"state", next}, {"display", held},
              {"buffering", buffering}, {"position", position}});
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
        if (client_) client_->disconnectFromServer();
    }
    void start() {
        tell({{"event", "video"}, {"codec", "hevc"}, {"container", "mkv"}, {"width", 3840}, {"height", 2160}, {"dolby_vision_profile", profile},
              {"dolby_vision", profile > 0}});
        if (profile == 0 && dolbyOnly_) return end(QStringLiteral("error"), {}, QStringLiteral("not-dolby-vision"));
        if (held && setsUpAnew) giveBack(QStringLiteral("loading"));
        tell({{"event", "display-acquired"}, {"width", 3840}, {"height", 2160}, {"refresh", setsMode ? 25.0 : 23.976},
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
    void greet() {
        QLocalSocket *next = server_.nextPendingConnection();
        connect(next, &QLocalSocket::disconnected, next, &QObject::deleteLater);
        // A client that hangs up ends its film.
        connect(next, &QLocalSocket::disconnected, this, [this, next] {
            if (client_ && client_ != next) return;
            clock_.stop();
            state = QStringLiteral("idle");
            held = false;
        });
        client_ = next;
        buffer_.clear();
        connect(next, &QLocalSocket::readyRead, this, [this, next] {
            buffer_ += next->readAll();
            for (qsizetype i; (i = buffer_.indexOf('\n')) >= 0;) {
                const auto request = QJsonDocument::fromJson(buffer_.left(i)).object();
                buffer_.remove(0, i + 1);
                take(request);
            }
        });
        if (busy) {
            tell({{"event", "refused"}, {"error", "busy"}, {"message", "another client is connected"}});
            return;
        }
        tell({{"event", "hello"}, {"player", "dvplayer"}, {"protocol", protocol}});
        tellState(QStringLiteral("idle"));
    }
    void take(const QJsonObject &request) {
        static const QHash<QString, QStringList> kMembers{
            {"load", {"url", "fd", "title", "start", "paused", "audio_track", "subtitle_track", "subtitle_delay", "audio_mode",
                      "audio_device", "volume", "mute", "headers", "require_dolby_vision", "audio_delay_ms"}},
            {"play", {}}, {"pause", {}}, {"stop", {}}, {"seek", {"to", "by"}},
            {"set", {"audio_track", "subtitle_track", "subtitle_delay", "volume", "mute", "audio_delay_ms"}},
        };
        requests << request;
        emit asked(request);
        const QString command = request.value("cmd").toString();
        QString error = refusals.value(command);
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

    QLocalServer server_;
    QPointer<QLocalSocket> client_;
    QByteArray buffer_;
    QTimer clock_;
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
