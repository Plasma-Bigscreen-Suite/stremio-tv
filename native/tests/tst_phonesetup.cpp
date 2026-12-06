// The phone setup page over real sockets on 127.0.0.1, with a fake MQTT broker answering the
// login test.
#include "phonesetup.h"
#include "phonesetup_p.h"
#include "support.h"
#include <QNetworkDatagram>
#include <QRegularExpression>
#include <QSignalSpy>
#include <QUdpSocket>
#include <QUrl>
#include <QUrlQuery>

using support::Http;

namespace {
const QHostAddress kLocal(QHostAddress::LocalHost);

struct Page {
    QString url, code;
    quint16 port = 0;
    QByteArray target;
};

Page open(PhoneSetup &setup, const MqttSettings &current = {}) {
    const auto started = setup.start(current);
    Page page;
    page.url = started.value("url").toString();
    page.code = started.value("code").toString();
    const QUrl url(page.url);
    page.port = quint16(url.port());
    page.target = "/setup?code=" + page.code.toUtf8();
    return page;
}

std::unique_ptr<Http> exchange(quint16 port, const QList<QByteArray> &parts, const QHostAddress &host = kLocal) {
    auto http = std::make_unique<Http>(host, port);
    if (!http->connected()) return http;
    for (const auto &part : parts) http->write(part);
    http->finish();
    return http;
}

QByteArray u16(int v) { return QByteArray(1, char(v >> 8)) + char(v & 0xFF); }
QByteArray name(const QByteArray &dotted) {
    QByteArray out;
    for (const QByteArray &label : dotted.split('.')) out += char(label.size()) + label;
    return out + '\0';
}
QByteArray record(const QByteArray &owner, int type, const QByteArray &data) {
    return name(owner) + u16(type) + u16(1) + QByteArray("\0\0\0\x78", 4) + u16(data.size()) + data;
}
QByteArray answer(const QList<QByteArray> &records) {
    QByteArray p = u16(0) + u16(0x8400) + u16(0) + u16(records.size()) + u16(0) + u16(0);
    for (const auto &r : records) p += r;
    return p;
}
}

class TestPhoneSetup : public QObject {
    Q_OBJECT
private slots:
    void startShowsLinkCodeAndQr() {
        PhoneSetup setup(nullptr, 60000, kLocal);
        const auto started = setup.start({});
        const QUrl url(started.value("url").toString());
        QCOMPARE(url.scheme(), QStringLiteral("http"));
        QCOMPARE(url.path(), QStringLiteral("/setup"));
        QVERIFY(!QHostAddress(url.host()).isNull());
        const QString code = started.value("code").toString();
        QCOMPARE(code.size(), 6);
        QVERIFY(!code.contains(QRegularExpression(QStringLiteral("[^A-HJ-NP-Z2-9]"))));
        QCOMPARE(QUrlQuery(url).queryItemValue(QStringLiteral("code")), code);
        QVERIFY(started.value("qrPng").toString().startsWith(QStringLiteral("data:image/png;base64,")));
        const QByteArray png = QByteArray::fromBase64(started.value("qrPng").toString().mid(22).toLatin1());
        QVERIFY(png.startsWith("\x89PNG"));

        // Starting again makes a new code; the old one stops working.
        const auto again = setup.start({});
        QCOMPARE(QUrl(again.value("url").toString()).port(), url.port());
        auto old = exchange(quint16(url.port()), {support::get("/setup?code=" + code.toUtf8())});
        if (again.value("code") != code) QCOMPARE(old->status(), 403);
    }

    void formIsPrefilledAndEscaped() {
        PhoneSetup setup(nullptr, 60000, kLocal);
        MqttSettings current;
        current.host = QStringLiteral("ha'<b>.lan");
        current.port = 8883;
        current.username = QStringLiteral("tv&\"user\"");
        const auto page = open(setup, current);
        // The code is accepted in lower case and with blanks around it.
        auto http = exchange(page.port, {support::get("/setup?code=%20" + page.code.toLower().toUtf8())});
        QCOMPARE(http->status(), 200);
        QVERIFY(http->response.contains("Content-Type: text/html; charset=utf-8"));
        QVERIFY(http->response.contains("X-Frame-Options: DENY"));
        const QByteArray body = http->body();
        QVERIFY(body.contains(R"(value="ha&#39;&lt;b&gt;.lan")"));
        QVERIFY(body.contains(R"(value="8883")"));
        QVERIFY(body.contains(R"(value="tv&amp;&quot;user&quot;")"));
        QVERIFY(!body.contains("@HOST@"));
    }

    void wrongRequests() {
        PhoneSetup setup(nullptr, 60000, kLocal);
        QSignalSpy events(&setup, &PhoneSetup::event);
        const auto page = open(setup);
        QCOMPARE(exchange(page.port, {support::get("/")})->status(), 404);
        QCOMPARE(exchange(page.port, {support::get("/setup?code=WRONG1")})->status(), 403);
        QVERIFY(exchange(page.port, {support::get("/setup")})->body().contains("Link expired"));
        QCOMPARE(exchange(page.port, {"PUT " + page.target + " HTTP/1.1\r\n\r\n"})->status(), 405);
        // One byte over 16 KiB without the end of the headers: the answer comes once all of it
        // was read, so closing does not reset the connection under the answer.
        QByteArray tooLarge = "GET " + page.target + " HTTP/1.1\r\nX: ";
        tooLarge += QByteArray(16385 - tooLarge.size(), 'x');
        auto big = exchange(page.port, {tooLarge});
        QCOMPARE(big->status(), 413);
        QCOMPARE(events.count(), 0);
    }

    void requestsArriveInPieces() {
        PhoneSetup setup(nullptr, 60000, kLocal);
        const auto page = open(setup);
        const QByteArray body = "host=&port=1";
        const QByteArray head = "POST " + page.target + " HTTP/1.1\r\nContent-Length: "
            + QByteArray::number(body.size()) + "\r\n\r\n";
        auto http = exchange(page.port, {head.left(10), head.mid(10), body.left(4), body.mid(4)});
        QCOMPARE(http->status(), 400);
        QVERIFY(http->body().contains("Enter the broker address"));
        // A length that does not fit the request limit, or is negative, reads no body.
        for (const QByteArray &length : {QByteArray("-5"), QByteArray("99999")}) {
            auto odd = exchange(page.port, {"POST " + page.target + " HTTP/1.1\r\nContent-Length: " + length
                                            + "\r\n\r\nhost=broker"});
            QCOMPARE(odd->status(), 400);
        }
    }

    void tooManyWrongCodesClosesThePage() {
        PhoneSetup setup(nullptr, 60000, kLocal);
        QSignalSpy events(&setup, &PhoneSetup::event);
        const auto page = open(setup);
        for (int i = 0; i < 20; ++i)
            QCOMPARE(exchange(page.port, {support::get("/setup?code=NOPE")})->status(), 403);
        QCOMPARE(events.count(), 1);
        QCOMPARE(events.at(0).at(0).toMap().value("phase").toString(), QStringLiteral("expired"));
        Http after(kLocal, page.port);
        QVERIFY(support::waitFor([&] { return after.socket.state() == QAbstractSocket::UnconnectedState; }));
        QVERIFY(after.response.isEmpty());
    }

    void expiresAfterItsLifetime() {
        PhoneSetup setup(nullptr, 200, kLocal);
        QSignalSpy events(&setup, &PhoneSetup::event);
        const auto page = open(setup);
        QVERIFY(events.wait(2000));
        QCOMPARE(events.at(0).at(0).toMap().value("phase").toString(), QStringLiteral("expired"));
        // Stopped twice is harmless.
        setup.stop();
    }

    void successfulLoginClosesThePage() {
        support::FakeBroker broker;
        PhoneSetup setup(nullptr, 60000, kLocal);
        QSignalSpy events(&setup, &PhoneSetup::event);
        MqttSettings current;
        current.box = QStringLiteral("den");
        const auto page = open(setup, current);
        const QByteArray form = "host=+127.0.0.1+&port=" + QByteArray::number(broker.port())
            + "&username=tv+user&password=p%26ss+word";
        auto http = exchange(page.port, {support::post(page.target, form)});
        QCOMPARE(http->status(), 200);
        QCOMPARE(http->body(), QByteArray(R"({"error":"","ok":true})"));
        QCOMPARE(broker.connects, 1);
        QCOMPARE(events.count(), 2);
        QCOMPARE(events.at(0).at(0).toMap().value("phase").toString(), QStringLiteral("testing"));
        const auto done = events.at(1).at(0).toMap();
        QCOMPARE(done.value("phase").toString(), QStringLiteral("done"));
        QCOMPARE(done.value("ok").toBool(), true);
        const auto settings = done.value("settings").toMap();
        QCOMPARE(settings.value("host").toString(), QStringLiteral("127.0.0.1"));
        QCOMPARE(settings.value("port").toInt(), int(broker.port()));
        QCOMPARE(settings.value("username").toString(), QStringLiteral("tv user"));
        QCOMPARE(settings.value("password").toString(), QStringLiteral("p&ss word"));
        // The page is gone after one success.
        QCOMPARE(exchange(page.port, {support::get(page.target)})->response, QByteArray());
    }

    void refusedLoginKeepsThePageOpen() {
        support::FakeBroker broker;
        broker.code = 5;
        PhoneSetup setup(nullptr, 60000, kLocal);
        const auto page = open(setup);
        const QByteArray form = "host=127.0.0.1&port=" + QByteArray::number(broker.port()) + "&username=u";
        auto http = exchange(page.port, {support::post(page.target, form)});
        QCOMPARE(http->status(), 200);
        QVERIFY(http->body().contains(R"("ok":false)"));
        QVERIFY(http->body().contains("Not authorised"));
        QCOMPARE(exchange(page.port, {support::get(page.target)})->status(), 200);
    }

    // A login test in flight blocks a second one; a request that never completes is dropped
    // after 30 s. Both run together to share the wait.
    void slowPaths() {
        support::FakeBroker broker;
        broker.silent = true;
        PhoneSetup setup(nullptr, 120000, kLocal);
        QSignalSpy events(&setup, &PhoneSetup::event);
        const auto page = open(setup);
        Http stalled(kLocal, page.port);
        QVERIFY(stalled.connected());
        stalled.write("GET /setup");

        const QByteArray form = "host=127.0.0.1&port=" + QByteArray::number(broker.port());
        Http first(kLocal, page.port);
        QVERIFY(first.connected());
        first.write(support::post(page.target, form));
        QVERIFY(support::waitFor([&] { return broker.connects == 1; }));
        auto second = exchange(page.port, {support::post(page.target, form)});
        QCOMPARE(second->status(), 409);
        QVERIFY(second->body().contains("Still testing"));

        QVERIFY(first.finish(15000));
        QCOMPARE(first.status(), 200);
        QVERIFY(first.body().contains("No answer from 127.0.0.1:" + QByteArray::number(broker.port())));
        QCOMPARE(events.last().at(0).toMap().value("ok").toBool(), false);

        QVERIFY(stalled.finish(35000));
        QVERIFY(stalled.response.isEmpty());
    }

    // The phone closed its page before the answer: the result still reaches the TV.
    void phoneGoneBeforeTheAnswer() {
        support::FakeBroker broker;
        broker.silent = true;
        PhoneSetup setup(nullptr, 60000, kLocal);
        QSignalSpy events(&setup, &PhoneSetup::event);
        const auto page = open(setup);
        const QByteArray form = "host=127.0.0.1&port=" + QByteArray::number(broker.port());
        {
            Http phone(kLocal, page.port);
            QVERIFY(phone.connected());
            phone.write(support::post(page.target, form));
            QVERIFY(support::waitFor([&] { return broker.connects == 1; }));
            phone.socket.abort();
        }
        QVERIFY(support::waitFor([&] { return events.count() == 2; }, 15000));
        QCOMPARE(events.at(1).at(0).toMap().value("phase").toString(), QStringLiteral("done"));
    }

    // Deleted while a login test runs (the TV screen closed): the late answer goes nowhere.
    void destroyedWhileTesting() {
        support::FakeBroker broker;
        broker.silent = true;
        auto *setup = new PhoneSetup(nullptr, 60000, kLocal);
        const auto page = open(*setup);
        Http phone(kLocal, page.port);
        QVERIFY(phone.connected());
        phone.write(support::post(page.target, "host=127.0.0.1&port=" + QByteArray::number(broker.port())));
        QVERIFY(support::waitFor([&] { return broker.connects == 1; }));
        delete setup;
        QVERIFY(phone.finish(15000));
        QVERIFY(phone.response.isEmpty());
        // Ends the login test now rather than after its 10 s timeout.
        broker.drop();
        QTest::qWait(500);
    }

    void secondPageTakesAnotherPort() {
        PhoneSetup one(nullptr, 60000, kLocal), two(nullptr, 60000, kLocal);
        const auto a = open(one), b = open(two);
        QVERIFY(a.port != 0 && b.port != 0);
        QVERIFY(a.port != b.port);
        QCOMPARE(exchange(b.port, {support::get(b.target)})->status(), 200);
    }

    void listenFailureIsReported() {
        // 192.0.2.1 (TEST-NET-1) is never an address of this machine.
        PhoneSetup setup(nullptr, 60000, QHostAddress(QStringLiteral("192.0.2.1")));
        const auto started = setup.start({});
        QVERIFY(started.value("error").toString().startsWith(QStringLiteral("Could not start the setup page")));
        QVERIFY(!started.contains("url"));
    }

    // Only machines on the home network may open the page.
    void outsideTheLanIsForbidden() {
        const QHostAddress outside = support::publicLocalAddress(&phonesetup::isLanAddress);
        REQUIRE(support::privateNetwork() && !outside.isNull(),
                "needs a public-range address of its own (STREMIO_TV_TEST_NETWORK=1)");
        PhoneSetup setup(nullptr, 60000, outside);
        const auto page = open(setup);
        auto http = exchange(page.port, {support::get(page.target)}, outside);
        QCOMPARE(http->status(), 403);
        QVERIFY(http->body().contains("Only reachable from your home network"));
    }

    // Home Assistant answers the mDNS query; its address becomes the form's default host.
    void findsHomeAssistantOverMdns() {
        REQUIRE(support::privateNetwork(), "sends multicast (STREMIO_TV_TEST_NETWORK=1)");
        QUdpSocket responder;
        QVERIFY(responder.bind(QHostAddress::AnyIPv4, 5353, QUdpSocket::ShareAddress | QUdpSocket::ReuseAddressHint));
        QVERIFY(responder.joinMulticastGroup(QHostAddress(QStringLiteral("224.0.0.251"))));
        int queries = 0;
        connect(&responder, &QUdpSocket::readyRead, this, [&] {
            while (responder.hasPendingDatagrams()) {
                const QNetworkDatagram d = responder.receiveDatagram();
                if (d.data() != phonesetup::mdnsQuery()) continue;
                ++queries;
                // First something that is not Home Assistant, then the answer.
                responder.writeDatagram(answer({record("_printer._tcp.local", 12, name("p._printer._tcp.local"))}),
                                        d.senderAddress(), quint16(d.senderPort()));
                responder.writeDatagram(answer({record("_home-assistant._tcp.local", 12, name("Home._home-assistant._tcp.local")),
                                                record("ha.local", 1, QByteArray("\xCB\x00\x71\x4D", 4))}),
                                        d.senderAddress(), quint16(d.senderPort()));
            }
        });
        PhoneSetup setup(nullptr, 60000, kLocal);
        const auto page = open(setup);
        QVERIFY(support::waitFor([&] { return !setup.discoveredHost().isEmpty(); }));
        QCOMPARE(setup.discoveredHost(), QStringLiteral("203.0.113.77"));
        QVERIFY(exchange(page.port, {support::get(page.target)})->body().contains(R"(value="203.0.113.77")"));
        // The repeated queries at 1 s and 3 s are not sent once HA was found.
        QTest::qWait(3500);
        QCOMPARE(queries, 1);
    }
};

QTEST_GUILESS_MAIN(TestPhoneSetup)
#include "tst_phonesetup.moc"
