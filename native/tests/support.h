#pragma once
// Helpers shared by the component tests. Everything listens on 127.0.0.1 only.
#include <QDeadlineTimer>
#include <QFile>
#include <QHostAddress>
#include <QNetworkInterface>
#include <QPointer>
#include <QProcess>
#include <QStandardPaths>
#include <QTcpServer>
#include <QTcpSocket>
#include <QTemporaryDir>
#include <QTest>
#include <QThread>
#include <QUrl>
#include <memory>
#include <unistd.h>

namespace support {

// STREMIO_TV_TEST_STRICT=1 (CI) turns a missing test prerequisite into a failure.
inline bool strict() { return qEnvironmentVariableIntValue("STREMIO_TV_TEST_STRICT") == 1; }

// STREMIO_TV_TEST_NETWORK=1: the network belongs to the test (CI's container), so a test may
// send multicast and use a public-range address of its own.
inline bool privateNetwork() { return qEnvironmentVariableIntValue("STREMIO_TV_TEST_NETWORK") == 1; }

// Waits until pred() holds, running the event loop; false on timeout.
template <typename Pred>
bool waitFor(Pred pred, int ms = 5000) {
    const QDeadlineTimer deadline(ms);
    while (!pred()) {
        if (deadline.hasExpired()) return false;
        QTest::qWait(5);
    }
    return true;
}

// One raw HTTP exchange: connects, writes each part in turn (letting the server read between
// them), and collects the answer until the server closes the connection.
struct Http {
    QTcpSocket socket;
    QByteArray response;
    bool closed = false;

    explicit Http(const QHostAddress &host, quint16 port) {
        QObject::connect(&socket, &QTcpSocket::readyRead, &socket, [this] { response += socket.readAll(); });
        QObject::connect(&socket, &QTcpSocket::disconnected, &socket, [this] { closed = true; });
        socket.connectToHost(host, port);
    }
    bool connected() { return waitFor([this] { return socket.state() == QAbstractSocket::ConnectedState; }); }
    void write(const QByteArray &part) {
        socket.write(part);
        socket.flush();
        QTest::qWait(50);
    }
    bool finish(int ms = 5000) { return waitFor([this] { return closed; }, ms); }
    int status() const { return response.mid(9, 3).toInt(); }
    QByteArray body() const { return response.mid(response.indexOf("\r\n\r\n") + 4); }
};

inline QByteArray get(const QByteArray &target) {
    return "GET " + target + " HTTP/1.1\r\nHost: tv\r\n\r\n";
}

inline QByteArray post(const QByteArray &target, const QByteArray &body) {
    return "POST " + target + " HTTP/1.1\r\nHost: tv\r\nContent-Type: application/x-www-form-urlencoded\r\n"
           "Content-Length: " + QByteArray::number(body.size()) + "\r\n\r\n" + body;
}

// Files of this machine over HTTP, for libmpv: with byte ranges, and on a thread of its own, since
// libmpv may keep the test's thread waiting for it. The path of an address is the file's.
class FileServer {
public:
    FileServer() {
        thread_.start();
        server_.moveToThread(&thread_);
        QObject::connect(&server_, &QTcpServer::newConnection, &server_, [this] {
            while (QTcpSocket *socket = server_.nextPendingConnection()) {
                QObject::connect(socket, &QTcpSocket::disconnected, socket, &QObject::deleteLater);
                QObject::connect(socket, &QTcpSocket::readyRead, socket, [socket] { answer(socket); });
            }
        });
        QMetaObject::invokeMethod(&server_, [this] { server_.listen(QHostAddress::LocalHost, 0); port_ = server_.serverPort(); },
                                  Qt::BlockingQueuedConnection);
    }
    ~FileServer() {
        QMetaObject::invokeMethod(&server_, [this] {
            qDeleteAll(server_.findChildren<QTcpSocket *>());
            server_.close();
            server_.moveToThread(nullptr);
        }, Qt::BlockingQueuedConnection);
        thread_.quit();
        thread_.wait();
    }
    QString url(const QString &file) const { return QStringLiteral("http://127.0.0.1:%1%2").arg(port_).arg(file); }

private:
    static void answer(QTcpSocket *socket) {
        QByteArray request = socket->property("request").toByteArray() + socket->readAll();
        socket->setProperty("request", request);
        if (!request.contains("\r\n\r\n")) return;
        QFile file(QUrl(QString::fromLatin1(request.split(' ').value(1))).path());
        if (!file.open(QIODevice::ReadOnly)) {
            socket->write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        } else {
            const QByteArray body = file.readAll(), size = QByteArray::number(body.size());
            const qsizetype range = request.toLower().indexOf("range: bytes=");
            const QList<QByteArray> ends = request.mid(range + 13, request.indexOf('\r', range) - range - 13).split('-');
            const qint64 first = range < 0 ? 0 : ends.value(0).toLongLong();
            const qint64 last = range < 0 || ends.value(1).isEmpty() ? body.size() - 1 : ends.value(1).toLongLong();
            const QByteArray part = body.mid(first, last - first + 1);
            socket->write((range < 0 ? "HTTP/1.1 200 OK\r\n" : "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes "
                                                              + QByteArray::number(first) + '-' + QByteArray::number(last) + '/' + size + "\r\n")
                          + QByteArray("Accept-Ranges: bytes\r\nConnection: close\r\nContent-Length: ") + QByteArray::number(part.size()) + "\r\n\r\n" + part);
        }
        socket->disconnectFromHost();
    }
    QThread thread_;
    QTcpServer server_;
    quint16 port_ = 0;
};

// Answers MQTT CONNECT with a CONNACK carrying `code`, or not at all while `silent`.
class FakeBroker : public QObject {
public:
    int code = 0;
    bool silent = false;
    bool hangUp = false;           // close the connection instead of answering
    QByteArray reply;              // sent instead of a CONNACK when set
    int connects = 0;
    QTcpServer server;

    FakeBroker() {
        server.listen(QHostAddress::LocalHost, 0);
        QObject::connect(&server, &QTcpServer::newConnection, this, [this] {
            while (QTcpSocket *s = server.nextPendingConnection()) {
                QObject::connect(s, &QTcpSocket::disconnected, s, &QObject::deleteLater);
                QObject::connect(s, &QTcpSocket::readyRead, s, [this, s] {
                    const QByteArray data = s->readAll();
                    // CONNECT is packet type 1; DISCONNECT (14) and the rest need no answer.
                    if (data.isEmpty() || (quint8(data[0]) >> 4) != 1) return;
                    ++connects;
                    if (hangUp) s->disconnectFromHost();
                    else if (!reply.isEmpty()) s->write(reply);
                    else if (!silent) s->write(QByteArray("\x20\x02\x00", 3) + char(code));
                });
            }
        });
    }
    quint16 port() const { return server.serverPort(); }
    // Closes every client connection.
    void drop() { qDeleteAll(server.findChildren<QTcpSocket *>()); }
};

// A free TCP port on 127.0.0.1 (nothing listens on it once this returns).
inline quint16 freePort() {
    QTcpServer probe;
    probe.listen(QHostAddress::LocalHost, 0);
    return probe.serverPort();
}

// A local IPv4 address outside the private ranges, if the machine has one.
inline QHostAddress publicLocalAddress(bool (*isLan)(QHostAddress)) {
    for (const QHostAddress &a : QNetworkInterface::allAddresses())
        if (a.protocol() == QAbstractSocket::IPv4Protocol && !isLan(a)) return a;
    return {};
}

// A real Mosquitto broker on 127.0.0.1 with its own config and an optional password file.
class Broker {
public:
    QTemporaryDir dir;
    QProcess process;
    quint16 port = 0;

    // users: "name:password" pairs; empty allows anonymous clients. A port of 0 picks a free one;
    // a restarted broker passes its old port.
    bool start(const QStringList &users = {}, quint16 fixedPort = 0) {
        const QString mosquitto = QStandardPaths::findExecutable(QStringLiteral("mosquitto"),
            {QStringLiteral("/usr/sbin"), QStringLiteral("/usr/local/sbin")});
        const QString passwd = QStandardPaths::findExecutable(QStringLiteral("mosquitto_passwd"));
        const QString fromPath = QStandardPaths::findExecutable(QStringLiteral("mosquitto"));
        const QString program = fromPath.isEmpty() ? mosquitto : fromPath;
        if (program.isEmpty() || !dir.isValid()) return false;
        port = fixedPort ? fixedPort : freePort();
        QByteArray conf = "listener " + QByteArray::number(port) + " 127.0.0.1\npersistence false\n";
        // Started as root (the CI container), mosquitto switches to its own user, which cannot
        // read a password file in a private temporary directory.
        if (::geteuid() == 0) conf += "user root\n";
        if (users.isEmpty()) {
            conf += "allow_anonymous true\n";
        } else {
            if (passwd.isEmpty()) return false;
            const QString file = dir.filePath(QStringLiteral("passwd"));
            QFile created(file);
            if (!created.open(QIODevice::WriteOnly)) return false;
            created.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner);
            created.close();
            for (const QString &user : users) {
                const auto parts = user.split(QLatin1Char(':'));
                if (QProcess::execute(passwd, {QStringLiteral("-b"), file, parts.value(0), parts.value(1)}) != 0) return false;
            }
            conf += "allow_anonymous false\npassword_file " + file.toUtf8() + "\n";
        }
        QFile config(dir.filePath(QStringLiteral("mosquitto.conf")));
        if (!config.open(QIODevice::WriteOnly)) return false;
        config.write(conf);
        config.close();
        process.setProcessChannelMode(QProcess::MergedChannels);
        process.start(program, {QStringLiteral("-c"), config.fileName()});
        if (!process.waitForStarted()) return false;
        return waitFor([this] {
            QTcpSocket probe;
            probe.connectToHost(QHostAddress::LocalHost, port);
            return probe.waitForConnected(100);
        });
    }
    void stop() {
        if (process.state() == QProcess::NotRunning) return;
        process.terminate();
        if (!process.waitForFinished(3000)) process.kill();
        process.waitForFinished(1000);
    }
    ~Broker() { stop(); }
};

// mosquitto_sub/mosquitto_pub against a Broker.
inline QString clientTool(const char *name) {
    return QStandardPaths::findExecutable(QLatin1String(name));
}

} // namespace support

// Prerequisite checks: fail under STREMIO_TV_TEST_STRICT, skip otherwise.
#define REQUIRE(cond, why)                                       \
    do {                                                         \
        if (!(cond)) {                                           \
            if (support::strict()) QFAIL(why);                   \
            QSKIP(why);                                          \
        }                                                        \
    } while (0)
