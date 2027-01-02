// Unit tests: the shell's pure functions (no sockets, no bus, no player).
#include "dynamicrange.h"
#include "filmpace.h"
#include "homeassistant.h"
#include "mpvcontroller.h"
#include "mpvrenderer.h"
#include "phonesetup_p.h"
#include <QtTest>

namespace {
// ---- mDNS packets, written out the way responders send them ----
QByteArray u16(int v) { return QByteArray(1, char(v >> 8)) + char(v & 0xFF); }
QByteArray name(const char *dotted) {
    QByteArray out;
    for (const QByteArray &label : QByteArray(dotted).split('.')) out += char(label.size()) + label;
    return out + '\0';
}
QByteArray header(int questions, int answers, int authority = 0, int additional = 0, bool response = true) {
    return u16(0) + QByteArray(1, response ? char(0x84) : char(0)) + '\0' + u16(questions) + u16(answers)
        + u16(authority) + u16(additional);
}
QByteArray record(const QByteArray &owner, int type, const QByteArray &data) {
    return owner + u16(type) + u16(1) + u16(0) + u16(120) + u16(int(data.size())) + data;
}
const char *const kService = "_home-assistant._tcp.local";
const QByteArray kA = QByteArray("\x0a\x01\x02\x03", 4); // 10.1.2.3

mpv_node stringNode(const char *s, mpv_format format = MPV_FORMAT_STRING) {
    mpv_node n {};
    n.format = format;
    n.u.string = const_cast<char *>(s);
    return n;
}
} // namespace

class TestPure : public QObject {
    Q_OBJECT
private slots:
    void lanAddresses_data() {
        QTest::addColumn<QString>("address");
        QTest::addColumn<bool>("lan");
        QTest::newRow("loopback") << "127.0.0.1" << true;
        QTest::newRow("10/8") << "10.200.3.4" << true;
        QTest::newRow("172.16/12 low") << "172.16.0.1" << true;
        QTest::newRow("172.16/12 high") << "172.31.255.254" << true;
        QTest::newRow("just past 172.16/12") << "172.32.0.1" << false;
        QTest::newRow("192.168/16") << "192.168.1.20" << true;
        QTest::newRow("link-local") << "169.254.10.1" << true;
        QTest::newRow("public") << "8.8.8.8" << false;
        QTest::newRow("documentation") << "203.0.113.5" << false;
        QTest::newRow("mapped private") << "::ffff:192.168.1.5" << true;
        QTest::newRow("mapped public") << "::ffff:8.8.4.4" << false;
        QTest::newRow("IPv6 loopback") << "::1" << true;
        QTest::newRow("unique local fd") << "fd12:3456::1" << true;
        QTest::newRow("unique local fc") << "fc00::1" << true;
        QTest::newRow("IPv6 link-local") << "fe80::1" << true;
        QTest::newRow("fec0 is not link-local") << "fec0::1" << false;
        QTest::newRow("global IPv6") << "2001:db8::1" << false;
    }
    void lanAddresses() {
        QFETCH(QString, address);
        QFETCH(bool, lan);
        QCOMPARE(phonesetup::isLanAddress(QHostAddress(address)), lan);
    }

    void pickLanAddressPrefersTheLan() {
        QCOMPARE(phonesetup::pickLanAddress({ QHostAddress("203.0.113.5"), QHostAddress("192.168.1.20") }),
                 QStringLiteral("192.168.1.20"));
    }
    void pickLanAddressFallsBackToTheFirst() {
        QCOMPARE(phonesetup::pickLanAddress({ QHostAddress("203.0.113.5"), QHostAddress("198.51.100.7") }),
                 QStringLiteral("203.0.113.5"));
    }
    void pickLanAddressFallsBackToLoopback() {
        QCOMPARE(phonesetup::pickLanAddress({}), QStringLiteral("127.0.0.1"));
    }

    void mdnsQueryAsksOnePtrQuestion() {
        const QByteArray expected = QByteArray(12, '\0').replace(5, 1, "\x01") + name(kService) + u16(12) + u16(1);
        QCOMPARE(phonesetup::mdnsQuery(), expected);
    }

    void mdnsAnswerWithARecord() {
        const QByteArray p = header(0, 2) + record(name(kService), 12, name("Home._home-assistant._tcp.local"))
            + record(name("homeassistant.local"), 1, kA);
        QCOMPARE(phonesetup::parseMdnsAnswer(p, QHostAddress("192.168.1.9")), QStringLiteral("10.1.2.3"));
    }
    void mdnsAnswerKeepsTheFirstARecord() {
        const QByteArray p = header(0, 3) + record(name("a.local"), 1, kA) + record(name(kService), 12, name("x.local"))
            + record(name("b.local"), 1, QByteArray("\x0a\x09\x09\x09", 4));
        QCOMPARE(phonesetup::parseMdnsAnswer(p, QHostAddress("192.168.1.9")), QStringLiteral("10.1.2.3"));
    }
    void mdnsAnswerWithoutARecordUsesTheSender_data() {
        QTest::addColumn<QString>("sender");
        QTest::addColumn<QString>("host");
        QTest::newRow("IPv4") << "192.168.1.9" << "192.168.1.9";
        QTest::newRow("mapped IPv4") << "::ffff:192.168.1.9" << "192.168.1.9";
        QTest::newRow("IPv6") << "fe80::1234" << "fe80::1234";
    }
    void mdnsAnswerWithoutARecordUsesTheSender() {
        QFETCH(QString, sender);
        QFETCH(QString, host);
        const QByteArray p = header(0, 1) + record(name(kService), 12, name("Home._home-assistant._tcp.local"));
        QCOMPARE(phonesetup::parseMdnsAnswer(p, QHostAddress(sender)), host);
    }
    void mdnsAnswerSkipsTheQuestionAndFollowsPointers() {
        // The question's name sits at offset 12; the answer and the A record point back to it.
        const QByteArray question = name(kService) + u16(12) + u16(1);
        const QByteArray pointer("\xc0\x0c", 2);
        const QByteArray p = header(1, 2) + question + record(pointer, 12, name("x.local")) + record(pointer, 1, kA);
        QCOMPARE(phonesetup::parseMdnsAnswer(p, QHostAddress("192.168.1.9")), QStringLiteral("10.1.2.3"));
    }
    void mdnsAnswerForAnotherServiceIsIgnored() {
        const QByteArray p = header(0, 2) + record(name("_http._tcp.local"), 12, name("x.local")) + record(name("x.local"), 1, kA);
        QCOMPARE(phonesetup::parseMdnsAnswer(p, QHostAddress("192.168.1.9")), QString());
    }
    void mdnsServiceNameIgnoresCase() {
        const QByteArray p = header(0, 1) + record(name("_Home-Assistant._TCP.local"), 12, name("x.local"));
        QCOMPARE(phonesetup::parseMdnsAnswer(p, QHostAddress("192.168.1.9")), QStringLiteral("192.168.1.9"));
    }
    void mdnsPacketsThatCannotBeRead_data() {
        QTest::addColumn<QByteArray>("packet");
        const QByteArray ptr = record(name(kService), 12, name("x.local"));
        QTest::newRow("shorter than a header") << QByteArray(11, '\0');
        QTest::newRow("a query, not a response") << header(0, 1, 0, 0, false) + ptr;
        QTest::newRow("pointer loop") << header(0, 1) + QByteArray("\xc0\x0c", 2) + u16(12) + u16(1) + u16(0) + u16(0) + u16(0);
        QTest::newRow("pointer cut off") << header(0, 1) + QByteArray("\xc0", 1);
        QTest::newRow("label past the end") << header(0, 1) + QByteArray("\x3f" "abc", 4);
        QTest::newRow("name without its end") << header(0, 1) + QByteArray("\x03" "abc", 4);
        QTest::newRow("question cut off") << header(1, 0) + QByteArray("\x05" "ab", 3);
        QTest::newRow("record header cut off") << header(0, 1) + name(kService) + u16(12);
        QTest::newRow("record data cut off") << header(0, 1) + name(kService) + u16(12) + u16(1) + u16(0) + u16(0) + u16(40) + "x";
        QTest::newRow("fewer records than counted") << header(0, 2) + ptr;
    }
    void mdnsPacketsThatCannotBeRead() {
        QFETCH(QByteArray, packet);
        QCOMPARE(phonesetup::parseMdnsAnswer(packet, QHostAddress("192.168.1.9")), QString());
    }

    void sanitizeBox_data() {
        QTest::addColumn<QString>("in");
        QTest::addColumn<QString>("out");
        QTest::newRow("spaces and case") << "  Living Room " << "living_room";
        QTest::newRow("punctuation runs") << "Den!!/2" << "den_2";
        QTest::newRow("edges trimmed") << "__attic__" << "attic";
        QTest::newRow("non-ASCII") << "Küche" << "k_che";
        QTest::newRow("empty") << "" << "living_room";
        QTest::newRow("nothing left") << "!!!" << "living_room";
        QTest::newRow("capped at 64") << QString(80, QLatin1Char('a')) << QString(64, QLatin1Char('a'));
    }
    void sanitizeBox() {
        QFETCH(QString, in);
        QFETCH(QString, out);
        QCOMPARE(HomeAssistant::sanitizeBox(in), out);
    }

    void mqttSettingsFromVariant() {
        const auto s = MqttSettings::fromVariant({ { "host", " broker.lan " }, { "port", 1884 }, { "username", " u " },
                                                   { "password", " p w " }, { "box", "Den" } });
        QCOMPARE(s.host, QStringLiteral("broker.lan"));
        QCOMPARE(s.port, 1884);
        QCOMPARE(s.username, QStringLiteral(" u "));
        QCOMPARE(s.password, QStringLiteral(" p w "));
        QCOMPARE(s.box, QStringLiteral("den"));
    }
    void mqttSettingsPortBounds_data() {
        QTest::addColumn<QVariant>("port");
        QTest::addColumn<int>("expected");
        QTest::newRow("missing") << QVariant() << 1883;
        QTest::newRow("zero") << QVariant(0) << 1883;
        QTest::newRow("negative") << QVariant(-5) << 1883;
        QTest::newRow("lowest") << QVariant(1) << 1;
        QTest::newRow("highest") << QVariant(65535) << 65535;
        QTest::newRow("too high") << QVariant(65536) << 1883;
        QTest::newRow("text") << QVariant("8883") << 8883;
    }
    void mqttSettingsPortBounds() {
        QFETCH(QVariant, port);
        QFETCH(int, expected);
        QCOMPARE(MqttSettings::fromVariant({ { "host", "h" }, { "port", port } }).port, expected);
    }
    void mqttSettingsEquality() {
        const MqttSettings a = MqttSettings::fromVariant({ { "host", "h" }, { "username", "u" }, { "password", "p" } });
        MqttSettings b = a;
        QVERIFY(a == b);
        QVERIFY(!(a != b));
        for (int field = 0; field < 5; ++field) {
            b = a;
            switch (field) {
            case 0: b.host = "other"; break;
            case 1: b.port = 1; break;
            case 2: b.username = "other"; break;
            case 3: b.password = "other"; break;
            default: b.box = "other"; break;
            }
            QVERIFY2(a != b, qPrintable(QString::number(field)));
            QVERIFY(!(a == b));
        }
    }

    void mpvNodeScalars() {
        mpv_node s = stringNode("hello");
        QCOMPARE(mpvNodeToVariant(&s), QVariant(QStringLiteral("hello")));
        mpv_node osd = stringNode("01:02", MPV_FORMAT_OSD_STRING);
        QCOMPARE(mpvNodeToVariant(&osd), QVariant(QStringLiteral("01:02")));
        mpv_node flag {};
        flag.format = MPV_FORMAT_FLAG;
        flag.u.flag = 1;
        QCOMPARE(mpvNodeToVariant(&flag), QVariant(true));
        mpv_node integer {};
        integer.format = MPV_FORMAT_INT64;
        integer.u.int64 = 1LL << 40;
        QCOMPARE(mpvNodeToVariant(&integer), QVariant::fromValue<qlonglong>(1LL << 40));
        mpv_node real {};
        real.format = MPV_FORMAT_DOUBLE;
        real.u.double_ = 2.5;
        QCOMPARE(mpvNodeToVariant(&real), QVariant(2.5));
    }
    void mpvNodeNested() {
        mpv_node inner[2] = { stringNode("eng"), {} };
        inner[1].format = MPV_FORMAT_INT64;
        inner[1].u.int64 = 6;
        char *keys[2] = { const_cast<char *>("lang"), const_cast<char *>("channels") };
        mpv_node_list innerList { 2, inner, keys };
        mpv_node track {};
        track.format = MPV_FORMAT_NODE_MAP;
        track.u.list = &innerList;
        mpv_node items[2] = { track, stringNode("x") };
        mpv_node_list list { 2, items, nullptr };
        mpv_node array {};
        array.format = MPV_FORMAT_NODE_ARRAY;
        array.u.list = &list;
        const QVariantList expected { QVariantMap { { "lang", "eng" }, { "channels", qlonglong(6) } }, QStringLiteral("x") };
        QCOMPARE(mpvNodeToVariant(&array), QVariant(expected));
    }
    void mpvNodeOtherFormatsAreInvalid() {
        mpv_node none {};
        none.format = MPV_FORMAT_NONE;
        QVERIFY(!mpvNodeToVariant(&none).isValid());
        mpv_node bytes {};
        bytes.format = MPV_FORMAT_BYTE_ARRAY;
        QVERIFY(!mpvNodeToVariant(&bytes).isValid());
    }

    // ---- dynamicrange: what a stream is, and what is said about it ----
    // Before mpv has chosen a track the first video counts; a cover picture never does.
    void dolbyVisionProfiles() {
        const QVariantMap audio{{"type", "audio"}, {"selected", true}, {"dolby-vision-profile", 9}};
        const QVariantMap cover{{"type", "video"}, {"image", true}, {"dolby-vision-profile", 9}};
        const QVariantMap plain{{"type", "video"}, {"selected", false}};
        const QVariantMap dolby{{"type", "video"}, {"selected", false}, {"dolby-vision-profile", 8}};
        QVariantMap chosen = dolby;
        chosen.insert("selected", true);
        QCOMPARE(dolbyVisionProfile({}), 0);
        QCOMPARE(dolbyVisionProfile({audio, cover, plain}), 0);
        QCOMPARE(dolbyVisionProfile({audio, cover, dolby, plain}), 8);
        QCOMPARE(dolbyVisionProfile({plain, dolby}), 0);
        QCOMPARE(dolbyVisionProfile({plain, chosen}), 8);
    }

    void streamRanges() {
        const QVariantMap sdr = {{"gamma", "bt.1886"}};
        const QVariantMap pq = {{"gamma", "pq"}, {"min-luma", 0.005}, {"max-luma", 4000.0}, {"max-cll", 1200.0}, {"max-fall", 250.0},
                                {"prim-red-x", 0.68}, {"prim-red-y", 0.32}, {"prim-green-x", 0.265}, {"prim-green-y", 0.69},
                                {"prim-blue-x", 0.15}, {"prim-blue-y", 0.06}, {"prim-white-x", 0.3127}, {"prim-white-y", 0.329}};
        const auto tracks = [](int profile) {
            QVariantMap other = {{"type", "video"}, {"selected", false}, {"dolby-vision-profile", 5}};
            QVariantMap audio = {{"type", "audio"}, {"selected", true}};
            QVariantMap video = {{"type", "video"}, {"selected", true}};
            if (profile) video.insert("dolby-vision-profile", profile);
            return QVariantList{other, video, audio};
        };
        const auto plain = streamRange(sdr, tracks(0));
        QCOMPARE(plain.name(), QStringLiteral("SDR"));
        QCOMPARE(embeddedReason(plain, true), QStringLiteral("the stream is SDR"));
        QVERIFY(!plain.hasPrimaries);

        const auto hdr = streamRange(pq, tracks(0));
        QCOMPARE(hdr.name(), QStringLiteral("HDR10"));
        QVERIFY(embeddedReason(hdr, false).isEmpty());
        QCOMPARE(hdr.maxLuminance, 4000.0);
        QCOMPARE(hdr.maxCll, 1200.0);
        QCOMPARE(hdr.maxFall, 250.0);
        QVERIFY(hdr.hasPrimaries);
        QCOMPARE(hdr.primaries[6], 0.3127);

        const auto hlg = streamRange({{"gamma", "hlg"}}, {});
        QCOMPARE(hlg.name(), QStringLiteral("HLG"));
        QVERIFY(embeddedReason(hlg, false).isEmpty());

        // Dolby Vision: profile 8 has an HDR10 picture underneath, profile 5 has not.
        QCOMPARE(streamRange(pq, tracks(8)).name(), QStringLiteral("DV P8"));
        QVERIFY(embeddedReason(streamRange(pq, tracks(8)), false).isEmpty());
        QCOMPARE(embeddedReason(streamRange(pq, tracks(5)), false), QStringLiteral("Dolby Vision profile 5 is not supported in HDR"));
        QCOMPARE(embeddedReason(streamRange(pq, tracks(10)), false), QStringLiteral("Dolby Vision profile 10 is not supported in HDR"));
        // Unless the renderer applies the metadata.
        QVERIFY(embeddedReason(streamRange(pq, tracks(5)), true).isEmpty());
        QVERIFY(embeddedReason(streamRange(pq, tracks(10)), true).isEmpty());
        QVERIFY(!hasGpuNext(MPV_MAKE_VERSION(2, 6))); // mpv 0.42
        QVERIFY(hasGpuNext(MPV_MAKE_VERSION(2, 7)));
        QVERIFY(hasGpuNext(MPV_MAKE_VERSION(3, 0)));
    }

    void hdrTargets() {
        StreamRange range;
        range.transfer = StreamRange::Pq;
        range.minLuminance = 0.0001;
        range.maxLuminance = 4000;
        range.maxCll = 1200;
        range.maxFall = 250;
        // A display that shows less than the stream was graded for: mpv maps down to it, once.
        auto target = hdrTarget(range, 800);
        QCOMPARE(target.targetPeak, 800);
        QCOMPARE(target.maxLuminance, 800);
        QCOMPARE(target.minLuminance, 0.0001);
        QCOMPARE(target.maxCll, 800);
        QCOMPARE(target.maxFall, 250);
        // One that shows more, or did not say: untouched.
        QCOMPARE(hdrTarget(range, 10000).targetPeak, 4000);
        QCOMPARE(hdrTarget(range, 0).targetPeak, 4000);
        QCOMPARE(hdrTarget(range, 0).maxCll, 1200);
        // No mastering display, but a brightest pixel.
        range.maxLuminance = 0;
        range.minLuminance = 5; // nonsense
        QCOMPARE(hdrTarget(range, 0).targetPeak, 1200);
        QCOMPARE(hdrTarget(range, 0).minLuminance, 0.005);
        // No metadata at all: every pixel as it is.
        range.maxCll = range.maxFall = 0;
        target = hdrTarget(range, 600);
        QCOMPARE(target.targetPeak, 10000);
        QCOMPARE(target.maxLuminance, 600);
        QCOMPARE(target.maxCll, 0);
        // HLG comes out of mpv as PQ, 1000 cd/m² at the most.
        range.transfer = StreamRange::Hlg;
        range.maxCll = 5000;
        target = hdrTarget(range, 0);
        QCOMPARE(target.targetPeak, 1000);
        QCOMPARE(target.maxCll, 0);

        QCOMPARE(pqDisplayPeak(800, 203), 800.0);
        QCOMPARE(pqDisplayPeak(800, 406), 400.0);
        QCOMPARE(pqDisplayPeak(800, 0), 800.0);
        QCOMPARE(pqDisplayPeak(0, 203), 0.0);
    }

    void nativeBuffers() {
        const QSize tv(3840, 2160);
        // KWin's logical size at 2.25 is rounded; the buffer is the TV's pixels all the same.
        QCOMPARE(nativeBufferSize({1707, 960}, 2.25, tv), tv);
        QCOMPARE(nativeBufferSize({1706, 960}, 2.25, tv), tv);
        QCOMPARE(nativeBufferSize({1920, 1080}, 2, tv), tv);
        QCOMPARE(nativeBufferSize({1280, 720}, 2.25, tv), QSize(2880, 1620)); // a window
        QCOMPARE(nativeBufferSize({1280, 720}, 1.5, {}), QSize(1920, 1080));  // unknown output
        QCOMPARE(nativeBufferSize({0, 0}, 1, {}), QSize(1, 1));
    }

    // ---- the film's pictures with the page's over them ----

    void filmPace() {
        FilmPace pace;
        // Not known yet what this film does by itself.
        QCOMPARE(pace.judge(10, true, {{"menu", 1000}}), QString());
        QCOMPARE(pace.judge(23.5, false, {}), QString());
        QCOMPARE(pace.judge(24, false, {}), QString());
        // Once is nothing, and neither is twice with a good look between.
        QCOMPARE(pace.judge(20, true, {{"menu", 1000}}), QString());
        QCOMPARE(pace.judge(23.5, true, {{"menu", 1000}}), QString());
        QCOMPARE(pace.judge(20, true, {{"menu", 1000}}), QString());
        QCOMPARE(pace.calm(), QStringList());
        QCOMPARE(pace.judge(20, true, {{"menu", 1000}, {"bottom", 50}}), QStringLiteral("menu"));
        QCOMPARE(pace.judge(20, true, {{"menu", 1000}, {"bottom", 50}}), QString());
        QCOMPARE(pace.judge(20, true, {{"menu", 1000}, {"bottom", 50}}), QStringLiteral("bottom"));
        QCOMPARE(pace.calm(), (QStringList{"menu", "bottom"}));
        // What stands still has nothing to leave out.
        QCOMPARE(pace.judge(20, true, {}), QString());
        QCOMPARE(pace.judge(20, true, {}), QString());
        pace.reset();
        QCOMPARE(pace.calm(), QStringList());
    }
};

QTEST_APPLESS_MAIN(TestPure)
#include "tst_pure.moc"
