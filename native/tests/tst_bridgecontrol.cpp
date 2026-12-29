// BridgeControl on a private session bus (run-tests.sh starts one): requests arrive from a
// second connection, as they would from another process. audio_open comes from a real libmpv that
// outputs nothing (vo=null, ao=null).
#include "bridgecontrol.h"
#include "mpvcontroller.h"
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusPendingCall>
#include <QDBusPendingReply>
#include <QDeadlineTimer>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSignalSpy>
#include <QTest>
#include <clocale>
#include <limits>

namespace {
QDBusConnection client() {
    return QDBusConnection::connectToBus(QDBusConnection::SessionBus, QStringLiteral("client"));
}

QString text(const QJsonObject &request) {
    return QString::fromUtf8(QJsonDocument(request).toJson(QJsonDocument::Compact));
}

QDBusPendingCall send(const QString &payload) {
    auto call = QDBusMessage::createMethodCall(QDBusConnection::sessionBus().baseService(),
        BridgeControl::objectPath(), BridgeControl::serviceName(), QStringLiteral("Execute"));
    call << payload;
    return client().asyncCall(call, 30000);
}

// Waits for the reply while the server side runs in this thread's event loop.
QJsonObject await(QDBusPendingCall call, int ms = 5000) {
    const QDeadlineTimer deadline(ms);
    while (!call.isFinished() && !deadline.hasExpired()) QTest::qWait(5);
    if (!call.isFinished() || call.isError()) return {{"transport", call.error().message()}};
    QDBusPendingReply<QString> reply = call;
    return QJsonDocument::fromJson(reply.value().toUtf8()).object();
}

QString code(const QJsonObject &response) {
    return response.value("error").toObject().value("code").toString();
}
}

// Counts StateChanged signals arriving over the bus.
class Listener : public QObject {
    Q_OBJECT
public:
    int count = 0;
public slots:
    void hit() { ++count; }
};

class TestBridgeControl : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        QVERIFY2(qEnvironmentVariableIsSet("DBUS_SESSION_BUS_ADDRESS"), "run under dbus-run-session");
        QVERIFY(QDBusConnection::sessionBus().isConnected());
        QVERIFY(client().isConnected());
    }

    void names() {
        QCOMPARE(BridgeControl::serviceName(), QStringLiteral("io.github.shreyasajj.StremioTV.Control"));
        QCOMPARE(BridgeControl::objectPath(), QStringLiteral("/io/github/shreyasajj/StremioTV/Control"));
    }

    void rejected_data() {
        QTest::addColumn<QString>("payload");
        QTest::addColumn<QString>("expected");
        const QString big = QString(16385, QLatin1Char(' '));
        QTest::newRow("not json") << "{" << "invalid_request";
        QTest::newRow("array") << "[1]" << "invalid_request";
        QTest::newRow("no id") << text({{"command", "get_state"}}) << "invalid_request";
        QTest::newRow("long id") << text({{"id", QString(129, 'x')}, {"command", "get_state"}}) << "invalid_request";
        QTest::newRow("too big") << text({{"id", "a"}, {"command", big}}) << "invalid_request";
        QTest::newRow("unknown command") << text({{"id", "a"}, {"command", "reboot"}}) << "unsupported";
        QTest::newRow("unknown field") << text({{"id", "a"}, {"command", "play"}, {"url", "x"}}) << "invalid_request";
        QTest::newRow("seek field on play") << text({{"id", "a"}, {"command", "play"}, {"position", 1}}) << "invalid_request";
        QTest::newRow("release_audio not bool") << text({{"id", "a"}, {"command", "pause"}, {"release_audio", 1}}) << "invalid_request";
        QTest::newRow("release_audio on play") << text({{"id", "a"}, {"command", "play"}, {"release_audio", true}}) << "invalid_request";
        QTest::newRow("content type") << text({{"id", "a"}, {"command", "open"}, {"content_type", "channel"}, {"content_id", "tt1"}}) << "unsupported";
        QTest::newRow("resume not bool") << text({{"id", "a"}, {"command", "open"}, {"content_type", "movie"}, {"content_id", "tt1"}, {"resume", 1}}) << "invalid_request";
        QTest::newRow("movie id") << text({{"id", "a"}, {"command", "open"}, {"content_type", "movie"}, {"content_id", "-tt1"}}) << "invalid_request";
        QTest::newRow("movie id not string") << text({{"id", "a"}, {"command", "open"}, {"content_type", "movie"}, {"content_id", 7}}) << "invalid_request";
        QTest::newRow("episode string") << text({{"id", "a"}, {"command", "open"}, {"content_type", "episode"}, {"content_id", "tt1:1:1"}}) << "invalid_request";
        QTest::newRow("episode extra key") << text({{"id", "a"}, {"command", "open"}, {"content_type", "episode"},
            {"content_id", QJsonObject{{"series_id", "tt1"}, {"video_id", "tt1:1:1"}, {"x", "y"}}}}) << "invalid_request";
        QTest::newRow("episode bad video") << text({{"id", "a"}, {"command", "open"}, {"content_type", "episode"},
            {"content_id", QJsonObject{{"series_id", "tt1"}, {"video_id", "tt 1"}}}}) << "invalid_request";
        QTest::newRow("seek missing") << text({{"id", "a"}, {"command", "seek"}}) << "invalid_request";
        QTest::newRow("seek string") << text({{"id", "a"}, {"command", "seek"}, {"position", "10"}}) << "invalid_request";
        QTest::newRow("seek negative") << text({{"id", "a"}, {"command", "seek"}, {"position", -1}}) << "invalid_request";
        QTest::newRow("browse limit too big") << text({{"id", "a"}, {"command", "browse"}, {"limit", 51}}) << "invalid_request";
        QTest::newRow("browse limit zero") << text({{"id", "a"}, {"command", "browse"}, {"limit", 0}}) << "invalid_request";
        QTest::newRow("browse negative offset") << text({{"id", "a"}, {"command", "browse"}, {"offset", -1}}) << "invalid_request";
        QTest::newRow("browse offset too big") << text({{"id", "a"}, {"command", "browse"}, {"offset", 1000001}}) << "invalid_request";
        QTest::newRow("browse fraction") << text({{"id", "a"}, {"command", "browse"}, {"offset", 1.5}}) << "invalid_request";
        QTest::newRow("browse limit text") << text({{"id", "a"}, {"command", "browse"}, {"limit", "5"}}) << "invalid_request";
        QTest::newRow("browse unknown field") << text({{"id", "a"}, {"command", "browse"}, {"path", "x"}}) << "invalid_request";
    }
    void rejected() {
        QFETCH(QString, payload);
        QFETCH(QString, expected);
        BridgeControl control;
        control.setReady(true);
        QSignalSpy requested(&control, &BridgeControl::requested);
        const auto response = await(send(payload));
        QCOMPARE(response.value("ok").toBool(true), false);
        QCOMPARE(code(response), expected);
        QCOMPARE(requested.count(), 0);
    }

    void stateAndFocusAnswerAtOnce() {
        BridgeControl control;
        QSignalSpy focus(&control, &BridgeControl::focusRequested);
        auto state = await(send(text({{"id", "s1"}, {"command", "get_state"}})));
        QCOMPARE(state.value("ok").toBool(), true);
        QCOMPARE(state.value("id").toString(), QStringLiteral("s1"));
        const auto result = state.value("result").toObject();
        QCOMPARE(result.value("protocol").toInt(), 1);
        QCOMPARE(result.value("ready").toBool(true), false);
        QCOMPARE(result.value("capabilities").toArray(), (QJsonArray{"play", "pause", "stop", "seek", "release_audio"}));
        // No player open, or none at all: nothing holds the output.
        QCOMPARE(result.value("media").toObject(), (QJsonObject{{"audio_open", false}}));
        QCOMPARE(result.value("browse").toBool(), true);

        const auto focused = await(send(text({{"id", "f1"}, {"command", "focus"}})));
        QCOMPARE(focused.value("result").toObject().value("focused").toBool(), true);
        QCOMPARE(focus.count(), 1);

        // A repeated request gets the remembered answer and does not act again.
        QCOMPARE(await(send(text({{"id", "f1"}, {"command", "focus"}}))), focused);
        QCOMPARE(focus.count(), 1);
        const auto reused = await(send(text({{"id", "f1"}, {"command", "get_state"}})));
        QCOMPARE(code(reused), QStringLiteral("invalid_request"));
    }

    void notReadyBusyAndInProcess() {
        BridgeControl control;
        const auto play = text({{"id", "p1"}, {"command", "play"}});
        QCOMPARE(code(await(send(play))), QStringLiteral("not_ready"));

        control.setReady(true);
        // In-process callers use dispatch(); Execute only serves the bus.
        QCOMPARE(code(QJsonDocument::fromJson(control.Execute(play).toUtf8()).object()),
                 QStringLiteral("invalid_request"));

        QSignalSpy requested(&control, &BridgeControl::requested);
        auto first = send(play);
        QTRY_COMPARE(requested.count(), 1);
        QCOMPARE(code(await(send(text({{"id", "p2"}, {"command", "pause"}})))), QStringLiteral("busy"));
        control.complete(QStringLiteral("p1"), {{"ok", true}});
        QCOMPARE(await(first).value("ok").toBool(), true);
        control.complete(QStringLiteral("p1"), {{"ok", false}});
    }

    void repeatedWhilePending() {
        BridgeControl control;
        control.setReady(true);
        QSignalSpy requested(&control, &BridgeControl::requested);
        const QJsonObject open{{"id", "o1"}, {"command", "open"}, {"content_type", "episode"},
            {"content_id", QJsonObject{{"series_id", "tt1"}, {"video_id", "tt1:2:3"}}}, {"resume", true}};
        auto first = send(text(open));
        QTRY_COMPARE(requested.count(), 1);
        const auto request = requested.at(0).at(0).toMap();
        QCOMPARE(request.value("command").toString(), QStringLiteral("open"));
        QCOMPARE(request.value("content_id").toMap().value("video_id").toString(), QStringLiteral("tt1:2:3"));

        auto again = send(text(open));
        auto changed = open;
        changed.insert("resume", false);
        QCOMPARE(code(await(send(text(changed)))), QStringLiteral("invalid_request"));
        QTest::qWait(50);
        QVERIFY(!again.isFinished());
        // The in-process repeat joins nobody: it has no reply to wait for.
        QVERIFY(control.Execute(text(open)).isEmpty());

        control.complete(QStringLiteral("o1"), {{"ok", true}, {"result", QVariantMap{{"opened", true}}}});
        const auto one = await(first);
        QCOMPARE(one.value("result").toObject().value("opened").toBool(), true);
        QCOMPARE(await(again), one);
        QCOMPARE(requested.count(), 1);
    }

    void becomingUnavailableCancels() {
        BridgeControl control;
        control.setReady(true);
        control.publish({{"title", "Film"}, {"state", "playing"}});
        QSignalSpy requested(&control, &BridgeControl::requested);
        QSignalSpy cancelled(&control, &BridgeControl::cancelled);
        QSignalSpy changed(&control, &BridgeControl::mediaChanged);
        auto seek = send(text({{"id", "k1"}, {"command", "seek"}, {"position", 12.5}}));
        QTRY_COMPARE(requested.count(), 1);
        QCOMPARE(requested.at(0).at(0).toMap().value("position").toDouble(), 12.5);
        control.setReady(false);
        QCOMPARE(cancelled.count(), 1);
        QCOMPARE(cancelled.at(0).at(0).toString(), QStringLiteral("k1"));
        QCOMPARE(code(await(seek)), QStringLiteral("not_ready"));
        QVERIFY(control.media().isEmpty());
        QCOMPARE(changed.count(), 1);
    }

    void unansweredCommandTimesOut() {
        BridgeControl control;
        control.setReady(true);
        QSignalSpy cancelled(&control, &BridgeControl::cancelled);
        auto stop = send(text({{"id", "t1"}, {"command", "stop"}}));
        const auto response = await(stop, 25000);
        QCOMPARE(code(response), QStringLiteral("command_timeout"));
        QCOMPARE(cancelled.count(), 1);
    }

    void dispatchFromInsideTheProcess() {
        BridgeControl control;
        QSignalSpy focus(&control, &BridgeControl::focusRequested);
        QSignalSpy requested(&control, &BridgeControl::requested);
        control.dispatch(QStringLiteral("focus"));
        QCOMPARE(focus.count(), 1);
        control.dispatch(QStringLiteral("play"));
        QCOMPARE(requested.count(), 0);

        control.setReady(true);
        control.dispatch(QStringLiteral("seek"), {{"position", 30}});
        QCOMPARE(requested.count(), 1);
        const auto request = requested.at(0).at(0).toMap();
        QCOMPARE(request.value("command").toString(), QStringLiteral("seek"));
        QCOMPARE(request.value("position").toInt(), 30);
        QVERIFY(!request.value("id").toString().isEmpty());
        control.dispatch(QStringLiteral("pause"));
        QCOMPARE(requested.count(), 1);
        // A bus caller sees the dispatched command as the one in progress.
        QCOMPARE(code(await(send(text({{"id", "b1"}, {"command", "play"}})))), QStringLiteral("busy"));
        control.complete(request.value("id").toString(), {{"ok", true}});
        control.dispatch(QStringLiteral("pause"));
        QCOMPARE(requested.count(), 2);
    }

    void publishKeepsOnlyKnownFields() {
        BridgeControl control;
        QSignalSpy changed(&control, &BridgeControl::mediaChanged);
        control.publish({{"title", "Film"}, {"poster", QString(2049, 'p')}, {"state", "buffering"},
                         {"position", 12.5}, {"duration", -1}, {"season", QVariant()},
                         {"episode_number", std::numeric_limits<double>::infinity()},
                         {"imdb_id", "tt1"}, {"secret", "x"}});
        QCOMPARE(changed.count(), 1);
        const auto &media = control.media();
        QCOMPARE(media.value("title").toString(), QStringLiteral("Film"));
        QVERIFY(!media.contains("poster"));
        QVERIFY(!media.contains("secret"));
        QCOMPARE(media.value("state").toString(), QStringLiteral("idle"));
        QCOMPARE(media.value("position").toDouble(), 12.5);
        QVERIFY(!media.contains("duration"));
        QVERIFY(!media.contains("season"));
        QVERIFY(!media.contains("episode_number"));
        QVERIFY(media.contains("updated_at"));
        control.publish({{"state", "paused"}});
        QCOMPARE(control.media().value("state").toString(), QStringLiteral("paused"));
    }

    // A browse within bounds goes to the renderer like any other command.
    void browseReachesTheRenderer() {
        BridgeControl control;
        control.setReady(true);
        QSignalSpy requested(&control, &BridgeControl::requested);
        auto first = send(text({{"id", "w1"}, {"command", "browse"}}));
        QTRY_COMPARE(requested.count(), 1);
        control.complete(QStringLiteral("w1"), {{"ok", true}});
        QCOMPARE(await(first).value("ok").toBool(), true);
        auto paged = send(text({{"id", "w2"}, {"command", "browse"}, {"offset", 1000000}, {"limit", 50}}));
        QTRY_COMPARE(requested.count(), 2);
        const auto request = requested.at(1).at(0).toMap();
        QCOMPARE(request.value("offset").toInt(), 1000000);
        QCOMPARE(request.value("limit").toInt(), 50);
        control.complete(QStringLiteral("w2"), {{"ok", true}});
        QCOMPARE(await(paged).value("ok").toBool(), true);
    }

    void releaseAudioReachesTheRenderer() {
        BridgeControl control;
        control.setReady(true);
        QSignalSpy requested(&control, &BridgeControl::requested);
        auto call = send(text({{"id", "r1"}, {"command", "pause"}, {"release_audio", true}}));
        QTRY_COMPARE(requested.count(), 1);
        QCOMPARE(requested.at(0).at(0).toMap().value("release_audio"), QVariant(true));
        control.complete(QStringLiteral("r1"), {{"ok", true}, {"result", QVariantMap{{"command", "pause"}, {"audio_open", false}}}});
        QCOMPARE(await(call).value("result").toObject().value("audio_open"), QJsonValue(false));
    }

    // audio_open is libmpv's own answer, whatever the page published, and its changes are news.
    void audioOpenFollowsLibmpv() {
        std::setlocale(LC_NUMERIC, "C");
        qputenv("STREMIO_TV_MPV_OPTIONS", "vo=null,ao=null");
        BridgeControl control;
        MpvController mpv, other;
        QSignalSpy players(&control, &BridgeControl::playerChanged);
        control.setPlayer(&other);
        control.setPlayer(&mpv);
        control.setPlayer(&mpv);
        QCOMPARE(players.count(), 2);
        QCOMPARE(control.player(), &mpv);
        int n = 0;
        auto audioOpen = [&] {
            const auto state = await(send(text({{"id", QStringLiteral("a%1").arg(++n)}, {"command", "get_state"}})));
            return state.value("result").toObject().value("media").toObject().value("audio_open");
        };
        control.setReady(true);
        control.publish({{"state", "playing"}, {"audio_open", true}});
        QCOMPARE(audioOpen(), QJsonValue(false));

        QSignalSpy changed(&control, &BridgeControl::StateChanged);
        mpv.command({"loadfile", QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample.webm")});
        QTRY_COMPARE_WITH_TIMEOUT(changed.count(), 1, 10000);
        QCOMPARE(audioOpen(), QJsonValue(true));
        mpv.setOption("pause", true);
        QTRY_VERIFY(mpv.getProperty("pause").toBool());
        QCOMPARE(audioOpen(), QJsonValue(true));
        mpv.setOption("aid", "no");
        QTRY_COMPARE(changed.count(), 2);
        QCOMPARE(audioOpen(), QJsonValue(false));
        mpv.setOption("aid", "1");
        mpv.setOption("pause", false);
        QTRY_COMPARE(changed.count(), 3);
        QCOMPARE(audioOpen(), QJsonValue(true));
        mpv.command({"stop"});
        QTRY_COMPARE(changed.count(), 4);
        QCOMPARE(audioOpen(), QJsonValue(false));
    }

    // StateChanged tells bus listeners to read the state again; ordinary progress is not news.
    void stateChangesAreAnnounced() {
        BridgeControl control;
        Listener listener;
        QVERIFY(client().connect(QDBusConnection::sessionBus().baseService(), BridgeControl::objectPath(),
                                 BridgeControl::serviceName(), QStringLiteral("StateChanged"), &listener, SLOT(hit())));
        QSignalSpy changed(&control, &BridgeControl::StateChanged);
        control.setReady(true);
        QCOMPARE(changed.count(), 1);
        control.setReady(true);
        QCOMPARE(changed.count(), 1);

        control.publish({{"title", "Film"}, {"state", "paused"}, {"position", 10}});
        QCOMPARE(changed.count(), 2);
        // Paused at the same place: nothing new.
        control.publish({{"title", "Film"}, {"state", "paused"}, {"position", 10.5}});
        QCOMPARE(changed.count(), 2);
        // A seek is news.
        control.publish({{"title", "Film"}, {"state", "paused"}, {"position", 60}});
        QCOMPARE(changed.count(), 3);
        // Playing on from there, as fast as time passes: not news.
        control.publish({{"title", "Film"}, {"state", "playing"}, {"position", 60}});
        QCOMPARE(changed.count(), 4);
        QTest::qWait(1000);
        control.publish({{"title", "Film"}, {"state", "playing"}, {"position", 61}});
        QCOMPARE(changed.count(), 4);
        // Another title is news.
        control.publish({{"title", "Other"}, {"state", "playing"}, {"position", 61}});
        QCOMPARE(changed.count(), 5);

        control.setReady(false);
        QCOMPARE(changed.count(), 6);
        QTRY_COMPARE(listener.count, 6);
    }

    void oldAnswersAreForgotten() {
        BridgeControl control;
        const auto first = await(send(text({{"id", "c0"}, {"command", "get_state"}})));
        for (int i = 1; i <= 128; ++i)
            QCOMPARE(await(send(text({{"id", QStringLiteral("c%1").arg(i)}, {"command", "focus"}}))).value("ok").toBool(), true);
        // c0 dropped out of the 128 remembered answers, so the ID can be used again.
        const auto reused = await(send(text({{"id", "c0"}, {"command", "focus"}})));
        QCOMPARE(reused.value("ok").toBool(), true);
        QVERIFY(first.value("result").toObject().contains("protocol"));
    }
};

QTEST_GUILESS_MAIN(TestBridgeControl)
#include "tst_bridgecontrol.moc"
