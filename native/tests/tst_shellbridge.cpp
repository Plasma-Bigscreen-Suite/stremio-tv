// ShellBridge in an offscreen QGuiApplication on a private session bus: fetches from a local
// HTTP server, machine load from /proc, the screensaver inhibit against a fake
// org.freedesktop.ScreenSaver, screenshots and quitting.
#include "shellbridge.h"
#include "support.h"
#include <QClipboard>
#include <QDBusConnection>
#include <QDBusConnectionInterface>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QGuiApplication>
#include <QImage>
#include <QQuickWindow>
#include <QSGRendererInterface>
#include <QSignalSpy>
#include <QTimer>

namespace {
const char *const kScreenSaver = "org.freedesktop.ScreenSaver";

// The desktop's screensaver, on its own connection: Inhibit hands out cookie 42.
class FakeScreenSaver : public QObject {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.freedesktop.ScreenSaver")
public:
    QStringList inhibits;
    QList<uint> released;
public slots:
    uint Inhibit(const QString &application, const QString &reason) {
        inhibits << application + QLatin1Char('|') + reason;
        return 42;
    }
    void UnInhibit(uint cookie) { released << cookie; }
};

// Answers every request with the status and body chosen by its path; /auth answers with
// the Authorization header it was sent and whether an X-Injected header arrived.
class HttpServer : public QObject {
public:
    QTcpServer server;
    HttpServer() {
        server.listen(QHostAddress::LocalHost, 0);
        connect(&server, &QTcpServer::newConnection, this, [this] {
            while (QTcpSocket *s = server.nextPendingConnection()) {
                connect(s, &QTcpSocket::disconnected, s, &QObject::deleteLater);
                connect(s, &QTcpSocket::readyRead, s, [s] {
                    const QByteArray request = s->readAll();
                    const bool auth = request.startsWith("GET /auth ");
                    const bool found = auth || request.startsWith("GET /subs.srt ");
                    QByteArray body = found ? QByteArray("1\n00:00:01,000 --> 00:00:02,000\nHallo\n") : "missing";
                    if (auth) {
                        const QByteArray lower = request.toLower();
                        const qsizetype at = lower.indexOf("\r\nauthorization: ");
                        const qsizetype from = at + 17;
                        body = (at < 0 ? QByteArray("none") : request.mid(from, request.indexOf("\r\n", from) - from))
                               + (lower.contains("x-injected") ? "|injected" : "|clean");
                    }
                    s->write((found ? "HTTP/1.1 200 OK\r\n" : "HTTP/1.1 404 Not Found\r\n")
                             + QByteArray("Content-Type: text/plain; charset=utf-8\r\nContent-Length: ")
                             + QByteArray::number(body.size()) + "\r\nConnection: close\r\n\r\n" + body);
                    s->disconnectFromHost();
                });
            }
        });
    }
    QString url(const char *path) const { return QStringLiteral("http://127.0.0.1:%1%2").arg(server.serverPort()).arg(QLatin1String(path)); }
};

QVariantMap fetch(ShellBridge &bridge, const QString &url, int id) {
    QSignalSpy done(&bridge, &ShellBridge::proxyFetchDone);
    bridge.proxyFetch(url, id);
    if (done.isEmpty() && !done.wait(5000)) return {{"timeout", true}};
    if (done.at(0).at(0).toInt() != id) return {{"wrong id", true}};
    return done.at(0).at(1).toMap();
}
}

class TestShellBridge : public QObject {
    Q_OBJECT
    QDBusConnection desktop = QDBusConnection::connectToBus(QDBusConnection::SessionBus, QStringLiteral("desktop"));
    FakeScreenSaver screensaver;

    bool screensaverOnBus() {
        return QDBusConnection::sessionBus().interface()->isServiceRegistered(QLatin1String(kScreenSaver));
    }

private slots:
    void initTestCase() {
        QVERIFY2(qEnvironmentVariableIsSet("DBUS_SESSION_BUS_ADDRESS"), "run under dbus-run-session");
        QVERIFY(desktop.isConnected());
        qunsetenv("STREMIO_TV_TEST");
        qunsetenv("STREMIO_TV_UI");
        qunsetenv("STREMIO_TV_WINDOWED");
    }

    void hdrMode() {
        ShellBridge bridge;
        QSignalSpy changed(&bridge, &ShellBridge::hdrModeChanged);
        QCOMPARE(bridge.hdrMode(), QStringLiteral("auto"));
        bridge.setHdrMode(QStringLiteral("off"));
        QCOMPARE(bridge.hdrMode(), QStringLiteral("off"));
        bridge.setHdrMode(QStringLiteral("off"));
        QCOMPARE(changed.count(), 1);
        bridge.setHdrMode(QStringLiteral("undefined"));
        QCOMPARE(bridge.hdrMode(), QStringLiteral("auto"));
    }

    void dolbyVisionMode() {
        ShellBridge bridge;
        QSignalSpy changed(&bridge, &ShellBridge::dolbyVisionModeChanged);
        QCOMPARE(bridge.dolbyVisionMode(), QStringLiteral("auto"));
        QCOMPARE(bridge.property("dolbyVisionOffered").toBool(), false);
        bridge.setDolbyVisionMode(QStringLiteral("off"));
        bridge.setDolbyVisionMode(QStringLiteral("off"));
        QCOMPARE(bridge.dolbyVisionMode(), QStringLiteral("off"));
        QCOMPARE(changed.count(), 1);
        bridge.setDolbyVisionMode(QStringLiteral("undefined"));
        QCOMPARE(bridge.dolbyVisionMode(), QStringLiteral("auto"));
        QSignalSpy next(&bridge, &ShellBridge::nextAnnounced);
        bridge.prepareNext(QStringLiteral("http://a.example/2.mkv"));
        QCOMPARE(next.count(), 1);
        QCOMPARE(next.at(0).at(0).toString(), QStringLiteral("http://a.example/2.mkv"));
    }

    void dolbyVisionDelay() {
        ShellBridge bridge;
        QSignalSpy changed(&bridge, &ShellBridge::dolbyVisionDelayChanged);
        QCOMPARE(bridge.dolbyVisionDelay(), 0);
        bridge.setDolbyVisionDelay(120);
        bridge.setDolbyVisionDelay(120);
        QCOMPARE(bridge.dolbyVisionDelay(), 120);
        QCOMPARE(changed.count(), 1);
        bridge.setDolbyVisionDelay(1000);
        QCOMPARE(bridge.dolbyVisionDelay(), 300);
        bridge.setDolbyVisionDelay(-10);
        QCOMPARE(bridge.dolbyVisionDelay(), 0);
    }

    void proxyFetch() {
        HttpServer http;
        ShellBridge bridge;
        const auto ok = fetch(bridge, http.url("/subs.srt"), 1);
        QCOMPARE(ok.value("ok").toBool(), true);
        QCOMPARE(ok.value("status").toInt(), 200);
        QCOMPARE(ok.value("contentType").toString(), QStringLiteral("text/plain; charset=utf-8"));
        QVERIFY(ok.value("body").toString().contains(QStringLiteral("Hallo")));
        QVERIFY(!ok.contains("error"));

        const auto missing = fetch(bridge, http.url("/gone.srt"), 2);
        QCOMPARE(missing.value("ok").toBool(), false);
        QCOMPARE(missing.value("status").toInt(), 404);
        QCOMPARE(missing.value("body").toString(), QStringLiteral("missing"));

        const auto refused = fetch(bridge, QStringLiteral("http://127.0.0.1:%1/x").arg(support::freePort()), 3);
        QCOMPARE(refused.value("ok").toBool(), false);
        QCOMPARE(refused.value("status").toInt(), 0);
        QVERIFY(!refused.value("error").toString().isEmpty());

        for (const QString &url : {QStringLiteral("file:///etc/passwd"), QStringLiteral("ftp://127.0.0.1/a"), QString()}) {
            const auto denied = fetch(bridge, url, 4);
            QCOMPARE(denied.value("ok").toBool(), false);
            QCOMPARE(denied.value("error").toString(), QStringLiteral("Only http(s) URLs allowed"));
        }
    }

    void fetchWithHeaders() {
        HttpServer http;
        ShellBridge bridge;
        const auto send = [&](const QVariantMap &headers, int id) {
            QSignalSpy done(&bridge, &ShellBridge::proxyFetchDone);
            bridge.fetchWithHeaders(http.url("/auth"), id, headers);
            if (done.isEmpty() && !done.wait(5000)) return QStringLiteral("timeout");
            if (done.at(0).at(0).toInt() != id) return QStringLiteral("wrong id");
            return done.at(0).at(1).toMap().value("body").toString();
        };
        QCOMPARE(send({{"Authorization", "Basic dXNlcjpwYXNz"}}, 1), QStringLiteral("Basic dXNlcjpwYXNz|clean"));
        QCOMPARE(send({}, 2), QStringLiteral("none|clean"));
        // A header that would start another line is left out; the rest still go.
        QCOMPARE(send({{"Authorization", "Basic ok"}, {"X-Bad", "a\r\nX-Injected: 1"}, {"X-Injected: 1\r\nX-Other", "b"}, {"", "c"}}, 3),
                 QStringLiteral("Basic ok|clean"));
        // The plain form sends no header at all.
        QCOMPARE(fetch(bridge, http.url("/auth"), 4).value("body").toString(), QStringLiteral("none|clean"));

        QSignalSpy done(&bridge, &ShellBridge::proxyFetchDone);
        bridge.fetchWithHeaders(QStringLiteral("file:///etc/passwd"), 5, {{"Authorization", "x"}});
        QCOMPARE(done.count(), 1);
        QCOMPARE(done.at(0).at(1).toMap().value("error").toString(), QStringLiteral("Only http(s) URLs allowed"));
    }

    void systemStats() {
        ShellBridge bridge;
        const auto first = bridge.systemStats();
        const qlonglong cores = first.value("cores").toLongLong();
        QVERIFY(cores >= 1);
        QVERIFY(!first.contains("cpu"));
        QVERIFY(!first.contains("process"));
        // Keep this process busy for a while so the second sample has something to show.
        QElapsedTimer busy;
        busy.start();
        volatile quint64 spin = 0;
        while (busy.elapsed() < 300) spin = spin + 1;
        const auto second = bridge.systemStats();
        QVERIFY(second.contains("cpu"));
        const double cpu = second.value("cpu").toDouble();
        QVERIFY2(cpu >= 0 && cpu <= 100, qPrintable(QString::number(cpu)));
        const double process = second.value("process").toDouble();
        QVERIFY2(process > 0 && process <= 100.0 * double(cores) + 1, qPrintable(QString::number(process)));
        if (second.contains("gpu")) QVERIFY(second.value("gpu").toInt() >= 0);
    }

    void inhibitsTheScreensaverWhilePlaying() {
        QVERIFY(desktop.registerObject(QStringLiteral("/ScreenSaver"), &screensaver, QDBusConnection::ExportAllSlots));
        QVERIFY(desktop.registerService(QLatin1String(kScreenSaver)));
        QVERIFY(screensaverOnBus());
        screensaver.inhibits.clear();
        screensaver.released.clear();
        {
            ShellBridge bridge;
            bridge.setPlaybackActive(true);
            // Asked again before the answer: still one inhibit.
            bridge.setPlaybackActive(true);
            QVERIFY(support::waitFor([&] { return screensaver.inhibits.size() == 1; }));
            QCOMPARE(screensaver.inhibits.at(0), QStringLiteral("Stremio TV|Playing video"));
            QTest::qWait(100);
            bridge.setPlaybackActive(false);
            QVERIFY(support::waitFor([&] { return screensaver.released == QList<uint>{42}; }));

            // Paused before the screensaver answered: released once the cookie arrives.
            bridge.setPlaybackActive(true);
            bridge.setPlaybackActive(false);
            QVERIFY(support::waitFor([&] { return screensaver.released.size() == 2; }));
            QCOMPARE(screensaver.inhibits.size(), 2);

            // Destroyed while inhibiting: released as well.
            bridge.setPlaybackActive(true);
            QVERIFY(support::waitFor([&] { return screensaver.inhibits.size() == 3; }));
            QTest::qWait(100);
        }
        QVERIFY(support::waitFor([&] { return screensaver.released.size() == 3; }));
        QCOMPARE(screensaver.released, (QList<uint>{42, 42, 42}));
        desktop.unregisterService(QLatin1String(kScreenSaver));
        desktop.unregisterObject(QStringLiteral("/ScreenSaver"));
    }

    void noScreensaverOnTheBus() {
        QVERIFY(support::waitFor([&] { return !screensaverOnBus(); }));
        ShellBridge bridge;
        bridge.setPlaybackActive(true);
        QTest::qWait(300);
        // Nothing to release: the call failed, so no cookie was kept.
        bridge.setPlaybackActive(false);
        QTest::qWait(100);
        QCOMPARE(screensaver.released.size(), 3);
    }

    void screenshotsOnlyInTestMode() {
        ShellBridge bridge;
        QTemporaryDir dir;
        const QString path = dir.filePath(QStringLiteral("shot.png"));
        QCOMPARE(bridge.testMode(), false);
        QCOMPARE(bridge.saveScreenshot(path), false);
        qputenv("STREMIO_TV_TEST", "1");
        QCOMPARE(bridge.testMode(), true);
        // In test mode, but no window to grab.
        QCOMPARE(bridge.saveScreenshot(path), false);

        QQuickWindow::setGraphicsApi(QSGRendererInterface::Software);
        QQuickWindow window;
        window.setColor(Qt::red);
        window.resize(64, 48);
        window.show();
        QVERIFY(QTest::qWaitForWindowExposed(&window));
        QCOMPARE(bridge.saveScreenshot(path), true);
        const QImage shot(path);
        QCOMPARE(shot.size(), QSize(64, 48));
        QCOMPARE(QColor(shot.pixel(10, 10)), QColor(Qt::red));
        qputenv("STREMIO_TV_TEST", "0");
        QCOMPARE(bridge.testMode(), false);
        qunsetenv("STREMIO_TV_TEST");
    }

    // The box's updater, played by the test: it takes the request file and leaves an answer.
    void updatesThroughTheRequestFile() {
        QTemporaryDir cache;
        qputenv("XDG_CACHE_HOME", cache.path().toUtf8());
        qputenv("STREMIO_TV_UPDATE_ACK_MS", "600");
        qputenv("STREMIO_TV_UPDATE_TIMEOUT_MS", "1200");
        const QString request = cache.filePath(QStringLiteral("stremio-tv-update.request"));
        const QString status = cache.filePath(QStringLiteral("stremio-tv-update.status"));
        const auto write = [](const QString &path, const QByteArray &text) {
            QFile f(path);
            return f.open(QIODevice::WriteOnly) && f.write(text) == text.size();
        };
        const auto read = [](const QString &path) {
            QFile f(path);
            return f.open(QIODevice::ReadOnly) ? f.readAll() : QByteArray("unreadable");
        };
        ShellBridge bridge;
        QCOMPARE(bridge.version(), QStringLiteral(STREMIO_TV_VERSION));
        QSignalSpy done(&bridge, &ShellBridge::updateDone);
        const auto answer = [&] { return done.takeFirst().at(0).toMap(); };

        // A new release: an old answer is cleared, the request says "check", and asking again
        // while it runs starts nothing new.
        QVERIFY(write(status, "installed 0.0.1\n"));
        bridge.startUpdate(false);
        QCOMPARE(read(request), QByteArray("check\n"));
        QVERIFY(!QFileInfo::exists(status));
        bridge.startUpdate(true);
        QCOMPARE(read(request), QByteArray("check\n"));
        QVERIFY(QFile::remove(request));
        QTest::qWait(400);
        QCOMPARE(done.count(), 0);
        QVERIFY(write(status, "installed 2.0.0\n"));
        QVERIFY(done.wait(3000));
        QCOMPARE(done.count(), 1);
        QCOMPARE(answer(), (QVariantMap{{"state", "installed"}, {"detail", "2.0.0"}}));

        // Forced, and already the newest.
        bridge.startUpdate(true);
        QCOMPARE(read(request), QByteArray("force\n"));
        QVERIFY(QFile::remove(request));
        QVERIFY(write(status, "current 2.0.0\n"));
        QVERIFY(done.wait(3000));
        QCOMPARE(answer(), (QVariantMap{{"state", "current"}, {"detail", "2.0.0"}}));

        // The updater's own failure, with its reason.
        bridge.startUpdate(false);
        QVERIFY(QFile::remove(request));
        QVERIFY(write(status, "failed Missing or incorrect checksum\n"));
        QVERIFY(done.wait(3000));
        QCOMPARE(answer(), (QVariantMap{{"state", "failed"}, {"detail", "Missing or incorrect checksum"}}));

        // An answer that is none of the three counts as a failure.
        bridge.startUpdate(false);
        QVERIFY(QFile::remove(request));
        QVERIFY(write(status, "whatever\n"));
        QVERIFY(done.wait(3000));
        QCOMPARE(answer(), (QVariantMap{{"state", "failed"}, {"detail", QString()}}));
        QVERIFY(QFile::remove(status));

        // Nobody takes the request: no updater on this box. The request is withdrawn.
        bridge.startUpdate(false);
        QVERIFY(done.wait(3000));
        QCOMPARE(answer(), (QVariantMap{{"state", "unavailable"}, {"detail", QString()}}));
        QVERIFY(!QFileInfo::exists(request));

        // Taken, but never answered.
        bridge.startUpdate(false);
        QVERIFY(QFile::remove(request));
        QVERIFY(done.wait(4000));
        QCOMPARE(answer(), (QVariantMap{{"state", "failed"}, {"detail", "The updater did not report back."}}));

        // A cache folder that cannot be written to.
        QVERIFY(write(cache.filePath(QStringLiteral("file")), "x"));
        qputenv("XDG_CACHE_HOME", cache.filePath(QStringLiteral("file/under")).toUtf8());
        bridge.startUpdate(false);
        QCOMPARE(done.count(), 1);
        QCOMPARE(answer(), (QVariantMap{{"state", "failed"}, {"detail", "Could not write the update request."}}));

        qunsetenv("XDG_CACHE_HOME");
        qunsetenv("STREMIO_TV_UPDATE_ACK_MS");
        qunsetenv("STREMIO_TV_UPDATE_TIMEOUT_MS");
    }

    void settingsFromTheEnvironment() {
        ShellBridge bridge;
        QCOMPARE(bridge.windowed(), false);
        qputenv("STREMIO_TV_WINDOWED", "1");
        QCOMPARE(bridge.windowed(), true);
        qunsetenv("STREMIO_TV_WINDOWED");

        qputenv("STREMIO_TV_UI", "some/where/index.html");
        QCOMPARE(bridge.uiUrl(), QUrl::fromLocalFile(QFileInfo(QStringLiteral("some/where/index.html")).absoluteFilePath()));
        qunsetenv("STREMIO_TV_UI");
        QCOMPARE(bridge.uiUrl(), QUrl::fromLocalFile(QStringLiteral(STREMIO_TV_SOURCE_UI "/index.html")));

        // Without the app's QML resources only the source name is left.
        QVERIFY(bridge.injectScript().endsWith(QStringLiteral("\n//# sourceURL=stremio-tv-bridge.js\n")));
    }

    void videoLayerChangesOnce() {
        ShellBridge bridge;
        QSignalSpy changed(&bridge, &ShellBridge::videoLayerChanged);
        bridge.setVideoLayer(true);
        bridge.setVideoLayer(true);
        QCOMPARE(bridge.videoLayer(), true);
        bridge.setVideoLayer(false);
        QCOMPARE(changed.count(), 2);
    }

    void readsTheClipboard() {
        ShellBridge bridge;
        QGuiApplication::clipboard()->setText(QStringLiteral("magnet:?xt=urn:btih:abc"));
        QCOMPARE(bridge.readClipboard(), QStringLiteral("magnet:?xt=urn:btih:abc"));
    }

    void quitEndsTheEventLoop() {
        ShellBridge bridge;
        QTimer::singleShot(0, &bridge, &ShellBridge::quit);
        QTimer guard;
        guard.setSingleShot(true);
        connect(&guard, &QTimer::timeout, qApp, [] { QCoreApplication::exit(7); });
        guard.start(5000);
        QCOMPARE(QCoreApplication::exec(), 0);
    }
};

QTEST_MAIN(TestShellBridge)
#include "tst_shellbridge.moc"
