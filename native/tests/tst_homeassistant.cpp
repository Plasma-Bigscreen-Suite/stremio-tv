// HomeAssistant against a real Mosquitto broker on 127.0.0.1 (topics read back with
// mosquitto_sub, commands sent with mosquitto_pub), and the connection test against a fake
// broker that answers whatever the case needs.
#include "homeassistant.h"
#include "support.h"
#include <QJsonDocument>
#include <QJsonObject>
#include <QSignalSpy>
#include <cerrno>
#include <cstring>
#include <mosquitto.h>

using support::Broker;
using support::FakeBroker;
using support::waitFor;

namespace {
const QString kLocal = QStringLiteral("127.0.0.1");

MqttSettings at(quint16 port, const QString &host = kLocal) {
    MqttSettings s;
    s.host = host;
    s.port = port;
    return s;
}

// The connection test's answer: "" when it worked, "<none>" if it never answered.
QString runTest(const MqttSettings &s, int ms = 15000) {
    QObject context;
    QString result = QStringLiteral("<none>");
    bool called = false;
    HomeAssistant::runTest(s, &context, [&](const QString &error) { called = true; result = error; });
    waitFor([&] { return called; }, ms);
    return result;
}

// Retained messages under `filter`, topic to payload.
QMap<QString, QByteArray> retained(quint16 port, const QString &filter) {
    QProcess sub;
    sub.start(support::clientTool("mosquitto_sub"), {"-h", kLocal, "-p", QString::number(port), "-t", filter,
                                                     "-v", "--retained-only", "-W", "1"});
    sub.waitForFinished(5000);
    QMap<QString, QByteArray> out;
    for (const QByteArray &line : sub.readAllStandardOutput().split('\n')) {
        const int space = line.indexOf(' ');
        if (space > 0) out.insert(QString::fromUtf8(line.left(space)), line.mid(space + 1));
    }
    return out;
}

bool sendCommand(quint16 port, const QString &topic, const QByteArray &payload) {
    return QProcess::execute(support::clientTool("mosquitto_pub"),
                             {"-h", kLocal, "-p", QString::number(port), "-t", topic, "-m", QString::fromUtf8(payload)}) == 0;
}

QVariantMap enabled(quint16 port, const QString &box, const QVariantMap &extra = {}) {
    QVariantMap map{{"enabled", true}, {"host", kLocal}, {"port", port}, {"box", box}};
    map.insert(extra);
    return map;
}

QString state(const HomeAssistant &ha) { return ha.status().value("state").toString(); }
QString error(const HomeAssistant &ha) { return ha.status().value("error").toString(); }
}

class TestHomeAssistant : public QObject {
    Q_OBJECT
    Broker broker;

private slots:
    void initTestCase() {
        REQUIRE(!support::clientTool("mosquitto_sub").isEmpty() && !support::clientTool("mosquitto_pub").isEmpty(),
                "needs mosquitto-clients");
        QVERIFY2(broker.start(), qPrintable(broker.process.readAll()));
    }

    void connectionTestAnswers_data() {
        QTest::addColumn<int>("mode");
        QTest::addColumn<QString>("expected");
        QTest::newRow("accepted") << 0 << QString();
        QTest::newRow("bad login") << 4 << QStringLiteral("The broker rejected the username or password");
        QTest::newRow("not authorised") << 5 << QStringLiteral("Not authorised: check the username and password");
        QTest::newRow("identifier rejected") << 2 << QString::fromUtf8(mosquitto_connack_string(2));
        QTest::newRow("hangs up") << -1 << QStringLiteral("Lost the connection to 127.0.0.1:%1");
        QTest::newRow("bad answer") << -2 << QStringLiteral("<library>");
    }
    void connectionTestAnswers() {
        QFETCH(int, mode);
        QFETCH(QString, expected);
        FakeBroker fake;
        if (mode >= 0) fake.code = mode;
        if (mode == -1) fake.hangUp = true;
        // A CONNACK one byte short.
        if (mode == -2) fake.reply = QByteArray("\x20\x01\x00", 3);
        auto s = at(fake.port());
        s.username = QStringLiteral("tv");
        s.password = mode == 4 ? QString() : QStringLiteral("secret");
        const QString answer = runTest(s);
        QCOMPARE(fake.connects, 1);
        if (mode == -2) {
            QVERIFY2(answer == QString::fromUtf8(mosquitto_strerror(MOSQ_ERR_PROTOCOL))
                     || answer == QString::fromUtf8(mosquitto_strerror(MOSQ_ERR_MALFORMED_PACKET)), qPrintable(answer));
        } else {
            QCOMPARE(answer, expected.contains("%1") ? expected.arg(fake.port()) : expected);
        }
    }

    void connectionTestFailsEarly() {
        QCOMPARE(runTest(at(0, QString())), QStringLiteral("Enter the broker address first"));
        const quint16 closed = support::freePort();
        QCOMPARE(runTest(at(closed)), QStringLiteral("Cannot reach 127.0.0.1:%1: %2")
                                          .arg(closed).arg(QString::fromLocal8Bit(strerror(ECONNREFUSED))));
        // .invalid never resolves (RFC 6761).
        QCOMPARE(runTest(at(1883, QStringLiteral("broker.invalid"))),
                 QStringLiteral("Cannot find the broker address broker.invalid"));
        // libmosquitto refuses a client ID that is not valid MQTT text; the UI's box names never
        // are (sanitizeBox), so only a direct caller reaches this.
        auto bad = at(broker.port);
        bad.box = QStringLiteral("\x01");
        QCOMPARE(runTest(bad), QStringLiteral("Could not start the MQTT client"));
    }

    void connectionTestOutlivedByItsCaller() {
        FakeBroker fake;
        fake.silent = true;
        bool called = false;
        auto *context = new QObject;
        HomeAssistant::runTest(at(fake.port()), context, [&](const QString &) { called = true; });
        QVERIFY(waitFor([&] { return fake.connects == 1; }));
        delete context;
        fake.drop();
        QTest::qWait(1000);
        QVERIFY(!called);
    }

    void testConnectionSignal() {
        HomeAssistant ha;
        QSignalSpy done(&ha, &HomeAssistant::testDone);
        ha.testConnection({{"host", kLocal}, {"port", broker.port}}, 7);
        QVERIFY(done.wait(15000));
        QCOMPARE(done.at(0).at(0).toInt(), 7);
        QCOMPARE(done.at(0).at(1).toMap(), (QVariantMap{{"ok", true}, {"error", QString()}}));
    }

    void linkPublishesAndTakesCommands() {
        HomeAssistant ha;
        QCOMPARE(state(ha), QStringLiteral("off"));
        // Published before the link exists: sent once it is up.
        ha.publish({{"state", "playing"}, {"title", " Film "}, {"position", 61.6}, {"duration", 7200},
                    {"progress", 0.856}, {"type", "movie"}, {"poster", ""}, {"imdb_id", "tt1"}});
        QSignalSpy statuses(&ha, &HomeAssistant::statusChanged);
        ha.configure(enabled(broker.port, QStringLiteral("Living Room!")));
        QVERIFY(waitFor([&] { return state(ha) == QLatin1String("connected"); }));
        QCOMPARE(statuses.at(0).at(0).toMap().value("state").toString(), QStringLiteral("connecting"));
        QCOMPARE(ha.status().value("box").toString(), QStringLiteral("living_room"));
        QCOMPARE(ha.status().value("port").toInt(), int(broker.port));

        auto topics = retained(broker.port, QStringLiteral("#"));
        QCOMPARE(topics.value("stremio_tv/living_room/availability"), QByteArray("online"));
        const auto config = QJsonDocument::fromJson(topics.value("homeassistant/device/stremio_tv_living_room/config")).object();
        QCOMPARE(config.value("dev").toObject().value("sa").toString(), QStringLiteral("Living room"));
        QCOMPARE(config.value("command_topic").toString(), QStringLiteral("stremio_tv/living_room/command"));
        QCOMPARE(config.value("cmps").toObject().size(), 9);
        auto playing = QJsonDocument::fromJson(topics.value("stremio_tv/living_room/state")).object();
        QCOMPARE(playing.value("state").toString(), QStringLiteral("playing"));
        QCOMPARE(playing.value("title").toString(), QStringLiteral("Film"));
        QCOMPARE(playing.value("position").toInt(), 62);
        QCOMPARE(playing.value("progress").toDouble(), 0.9);
        QVERIFY(playing.value("poster").isNull());

        ha.publish({{"state", "buffering"}, {"position", -5}, {"duration", QVariant()}});
        QVERIFY(waitFor([&] {
            const auto now = QJsonDocument::fromJson(retained(broker.port, "stremio_tv/living_room/state")
                                                         .value("stremio_tv/living_room/state")).object();
            return now.value("state").toString() == QLatin1String("idle") && now.value("position").isNull()
                && now.value("duration").isNull() && now.value("title").isNull();
        }));

        QSignalSpy commands(&ha, &HomeAssistant::command);
        QVERIFY(sendCommand(broker.port, "stremio_tv/living_room/command", QByteArray(65, 'x')));
        QVERIFY(sendCommand(broker.port, "stremio_tv/living_room/command", " PLAY "));
        QVERIFY(commands.wait(3000));
        QCOMPARE(commands.count(), 1);
        QCOMPARE(commands.at(0).at(0).toString(), QStringLiteral("play"));

        // Unchanged settings keep the connection.
        const int before = statuses.count();
        ha.configure(enabled(broker.port, QStringLiteral("living_room")));
        QTest::qWait(300);
        QCOMPARE(statuses.count(), before);

        // A renamed box removes the old box's topics (and so its HA device).
        ha.configure(enabled(broker.port, QStringLiteral("den")));
        QVERIFY(waitFor([&] { return state(ha) == QLatin1String("connected"); }));
        QVERIFY(waitFor([&] {
            topics = retained(broker.port, QStringLiteral("#"));
            return !topics.contains("stremio_tv/living_room/availability")
                && !topics.contains("stremio_tv/living_room/state")
                && !topics.contains("homeassistant/device/stremio_tv_living_room/config")
                && topics.value("stremio_tv/den/availability") == "online";
        }));
        // The last state moved over to the new box.
        QVERIFY(topics.value("stremio_tv/den/state").contains(R"("state":"idle")"));

        // Turned off: HA is told the TV went offline; the topics stay.
        ha.configure({{"enabled", false}, {"host", kLocal}, {"port", broker.port}, {"box", "den"}});
        QCOMPARE(state(ha), QStringLiteral("off"));
        QVERIFY(waitFor([&] {
            return retained(broker.port, "stremio_tv/den/availability").value("stremio_tv/den/availability") == "offline";
        }));
        // Off without a host as well.
        ha.configure({{"enabled", true}});
        QCOMPARE(state(ha), QStringLiteral("off"));
        ha.publish({{"state", "paused"}});
    }

    void destroyedWhileConnectedSaysOffline() {
        {
            HomeAssistant ha;
            ha.configure(enabled(broker.port, QStringLiteral("kitchen")));
            QVERIFY(waitFor([&] { return state(ha) == QLatin1String("connected"); }));
            QCOMPARE(retained(broker.port, "stremio_tv/kitchen/availability").value("stremio_tv/kitchen/availability"),
                     QByteArray("online"));
        }
        QCOMPARE(retained(broker.port, "stremio_tv/kitchen/availability").value("stremio_tv/kitchen/availability"),
                 QByteArray("offline"));
    }

    void reconnectsWhenTheBrokerReturns() {
        Broker own;
        QVERIFY(own.start());
        HomeAssistant ha;
        ha.configure(enabled(own.port, QStringLiteral("attic")));
        QVERIFY(waitFor([&] { return state(ha) == QLatin1String("connected"); }));
        own.stop();
        QVERIFY(waitFor([&] { return state(ha) == QLatin1String("error"); }));
        QCOMPARE(error(ha), QStringLiteral("Lost the connection to 127.0.0.1:%1").arg(own.port));
        // The next attempt, 2 s later, is refused.
        QVERIFY(waitFor([&] { return error(ha).startsWith(QLatin1String("Cannot reach")); }, 5000));
        QVERIFY(own.start({}, own.port));
        QVERIFY(waitFor([&] { return state(ha) == QLatin1String("connected"); }, 15000));
        QCOMPARE(retained(own.port, "stremio_tv/attic/availability").value("stremio_tv/attic/availability"),
                 QByteArray("online"));
    }

    void stoppedWhileWaitingToRetry() {
        HomeAssistant ha;
        ha.configure(enabled(support::freePort(), QStringLiteral("hall")));
        QVERIFY(waitFor([&] { return state(ha) == QLatin1String("error"); }));
        QVERIFY(error(ha).startsWith(QLatin1String("Cannot reach 127.0.0.1:")));
        QSignalSpy statuses(&ha, &HomeAssistant::statusChanged);
        ha.configure({{"enabled", false}});
        QCOMPARE(state(ha), QStringLiteral("off"));
        // The old link reports nothing after it was let go.
        QTest::qWait(2500);
        QCOMPARE(statuses.count(), 1);
    }

    void refusedLogin() {
        Broker secured;
        QVERIFY(secured.start({QStringLiteral("tv:secret")}));
        HomeAssistant ha;
        ha.configure(enabled(secured.port, QStringLiteral("study"), {{"username", "tv"}, {"password", "wrong"}}));
        QVERIFY(waitFor([&] { return state(ha) == QLatin1String("error"); }));
        QCOMPARE(error(ha), QStringLiteral("Not authorised: check the username and password"));
        // The broker then closes the connection; the refusal stays on screen.
        QTest::qWait(1000);
        QCOMPARE(error(ha), QStringLiteral("Not authorised: check the username and password"));

        ha.configure(enabled(secured.port, QStringLiteral("study"), {{"username", "tv"}, {"password", "secret"}}));
        QVERIFY(waitFor([&] { return state(ha) == QLatin1String("connected"); }));
        // A user without a password is sent as such.
        ha.configure(enabled(secured.port, QStringLiteral("study"), {{"username", "tv"}}));
        QVERIFY(waitFor([&] { return state(ha) == QLatin1String("error"); }));
        auto right = at(secured.port);
        right.username = QStringLiteral("tv");
        right.password = QStringLiteral("secret");
        QCOMPARE(runTest(right), QString());
    }
};

QTEST_GUILESS_MAIN(TestHomeAssistant)
#include "tst_homeassistant.moc"
