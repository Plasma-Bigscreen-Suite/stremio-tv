// ExternalPlayer between a real libmpv that outputs nothing (vo=null, ao=null) and a display
// service and external player that speak the real protocols (fakedisplay.h), on a private session
// bus. What the page does is played by the rig: it seeks to where the film was left once the
// file is loaded, and answers play from the control hook.
#include "externalplayer.h"
#include "fakedisplay.h"
#include "support.h"
#include <QFile>
#include <QSignalSpy>
#include <QTcpServer>
#include <QTest>
#include <clocale>
#include <functional>

namespace {
const QString kDolbyFile = QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample-dv5.mkv");
// The same over HTTP, once the tests run.
QString kDolbyVision;
const QString kHdr10 = QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample-hdr10.mkv");
const QString kSdr = QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample.webm");

ExternalPlayer::Times quick() {
    ExternalPlayer::Times times;
    times.settle = 50;
    times.start = 10 * 1000;
    times.answer = 300;
    times.end = 600;
    times.probe = 5 * 1000;
    return times;
}

QStringList logged;
void keepLog(QtMsgType, const QMessageLogContext &, const QString &text) { logged << text; }

struct Rig {
    FakeDisplay display;
    MpvController mpv;
    BridgeControl control;
    ExternalPlayer external;
    QSignalSpy changes{&mpv, &MpvController::propertyChanged};
    QSignalSpy loaded{&mpv, &MpvController::fileLoaded};
    QSignalSpy ended{&mpv, &MpvController::endFile};
    QSignalSpy keys{&external, &ExternalPlayer::keyPressed};
    double resumeAt = 0;

    explicit Rig(ExternalPlayer::Times times = quick(), bool present = true) : display(present), external(times) {
        QObject::connect(&mpv, &MpvController::fileLoaded, &control, [this] { if (resumeAt > 0) seek(resumeAt); });
        QObject::connect(&control, &BridgeControl::requested, &control, [this](const QVariantMap &request) {
            if (request.value("command") == "play") pause(false);
            control.complete(request.value("id").toString(), {{"ok", true}});
        });
        control.setPlayer(&mpv);
        control.setReady(true);
        external.setControl(&control);
        external.setPlayer(&mpv);
    }
    void open(const QString &url) {
        mpv.setOption("aid", "auto");
        mpv.setOption("sid", "auto");
        mpv.command({"loadfile", url, "replace"});
        mpv.setOption("pause", false);
    }
    void pause(bool on) { mpv.setOption("pause", on); }
    void seek(double to) { mpv.command({"seek", QString::number(to), "absolute"}); }
    QVariant get(const char *name) const { return mpv.getProperty(QLatin1String(name)); }
    // Everything the page was told about a property, in order.
    QVariantList told(const char *name) const {
        QVariantList values;
        for (const auto &args : changes) if (args.at(0).toString() == QLatin1String(name)) values << args.at(1);
        return values;
    }
    // The film runs in the external player.
    bool outside() { return support::waitFor([this] { return display.player.state == "playing" && get("exclusive-display").toBool()
                                                          && !get("seeking").toBool(); }, 15000); }
    // It runs in the application.
    bool inside() {
        return support::waitFor([this] { return !get("exclusive-display").toBool() && mpv.ownProperty("time-pos").toDouble() > 0
                                              && !mpv.ownProperty("idle-active").toBool() && !get("seeking").toBool(); }, 15000);
    }
    // What the application found out about the film that comes next.
    bool prepare(const QString &url) {
        const auto before = told("external-next").size();
        external.prepare(url);
        if (!support::waitFor([&] { return told("external-next").size() > before; }, 10000)) return false;
        const auto answer = told("external-next").last().toMap();
        return answer.value("url") == url && answer.value("dolbyVision").toBool();
    }
    bool suspended() {
        return support::waitFor([this] { return !get("exclusive-display").toBool() && get("pause").toBool(); });
    }
    int loads() const {
        int n = 0;
        for (const auto &request : display.player.requests) n += request.value("cmd") == "load";
        return n;
    }
    QString track(const char *type) const {
        for (const QVariant &track : get("track-list").toList())
            if (track.toMap().value("type") == type && track.toMap().value("selected").toBool()) return track.toMap().value("id").toString();
        return "no";
    }
};
}

class TestExternalPlayer : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        QVERIFY2(qEnvironmentVariableIsSet("DBUS_SESSION_BUS_ADDRESS"), "run under dbus-run-session");
        std::setlocale(LC_NUMERIC, "C");
        qunsetenv("STREMIO_TV_MPV_LOG");
        qputenv("STREMIO_TV_MPV_OPTIONS", "vo=null,ao=null");
        QVERIFY(QFile::exists(kDolbyFile));
        files_ = std::make_unique<support::FileServer>();
        kDolbyVision = files_->url(kDolbyFile);
    }
    void cleanupTestCase() { files_.reset(); }

    // ---- who plays what ----

    void whoPlays_data() {
        QTest::addColumn<QString>("file");
        QTest::addColumn<bool>("present");
        QTest::addColumn<QString>("refuse");
        QTest::addColumn<QString>("mode");
        QTest::addColumn<bool>("asked");
        QTest::addColumn<bool>("external");
        QTest::addColumn<QString>("notice");
        QTest::newRow("Dolby Vision") << kDolbyVision << true << "" << "auto" << true << true << "";
        // The external player takes no files.
        QTest::newRow("a file") << kDolbyFile << true << "" << "auto" << false << false << "";
        QTest::newRow("HDR10") << kHdr10 << true << "" << "auto" << false << false << "";
        QTest::newRow("SDR") << kSdr << true << "" << "auto" << false << false << "";
        QTest::newRow("turned off") << kDolbyVision << true << "" << "off" << false << false << "";
        QTest::newRow("no service") << kDolbyVision << false << "" << "auto" << false << false << "";
        QTest::newRow("no service, off") << kDolbyVision << false << "" << "off" << false << false << "";
        // A machine that cannot do it is no news.
        QTest::newRow("unsupported") << kDolbyVision << true << "Unsupported" << "auto" << true << false << "";
        QTest::newRow("gone") << kDolbyVision << true << "org.freedesktop.DBus.Error.ServiceUnknown" << "auto" << true << false << "";
        QTest::newRow("busy") << kDolbyVision << true << "Busy" << "auto" << true << false << "Busy";
        QTest::newRow("yielded") << kDolbyVision << true << "Yielded" << "auto" << true << false << "Yielded";
        QTest::newRow("locked") << kDolbyVision << true << "Locked" << "auto" << true << false << "Locked";
        QTest::newRow("late") << kDolbyVision << true << "Timeout" << "auto" << true << false << "Timeout";
        QTest::newRow("failed") << kDolbyVision << true << "Failed" << "auto" << true << false << "Failed";
        QTest::newRow("unknown error") << kDolbyVision << true << "org.example.Odd" << "auto" << true << false << "Failed";
    }
    void whoPlays() {
        QFETCH(QString, file);
        QFETCH(bool, present);
        QFETCH(QString, refuse);
        QFETCH(QString, mode);
        QFETCH(bool, asked);
        QFETCH(bool, external);
        QFETCH(QString, notice);
        Rig rig(quick(), present);
        QCOMPARE(rig.external.offered(), present);
        rig.external.setMode(mode);
        rig.display.refuse = refuse;
        rig.open(file);
        QVERIFY(external ? rig.outside() : rig.inside());
        QCOMPARE(rig.display.calls.contains("Acquire stremio {}"), asked);
        QCOMPARE(rig.loads(), external ? 1 : 0);
        QTRY_COMPARE(rig.loaded.count(), 1);
        QCOMPARE(rig.mpv.ownProperty("idle-active").toBool(), external);
        QCOMPARE(rig.told("external-fallback"), notice.isEmpty() ? QVariantList() : QVariantList{notice});
        QCOMPARE(rig.ended.count(), 0);
    }

    void itsProperties() {
        ExternalPlayer external;
        MpvController mpv;
        BridgeControl control;
        QSignalSpy changed(&external, &ExternalPlayer::changed);
        for (int i = 0; i < 2; ++i) {
            external.setPlayer(&mpv);
            external.setControl(&control);
            external.setMode("off");
            external.setSoundDelay(120);
        }
        QCOMPARE(changed.count(), 4);
        QCOMPARE(external.soundDelay(), 120);
        QCOMPARE(external.player(), &mpv);
        QCOMPARE(external.control(), &control);
        QCOMPARE(external.mode(), QStringLiteral("off"));
    }

    // Installed while the application runs.
    void theServiceComesAndGoes() {
        Rig rig(quick(), false);
        QSignalSpy offered(&rig.external, &ExternalPlayer::offeredChanged);
        QVERIFY(rig.display.appear());
        QTRY_COMPARE(offered.count(), 1);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        // Its restart is not the film's business.
        rig.display.disappear();
        QTRY_COMPARE(offered.count(), 2);
        QVERIFY(!rig.external.offered());
        const double at = rig.get("time-pos").toDouble();
        QTRY_VERIFY(rig.get("time-pos").toDouble() > at + 0.5);
        QVERIFY(rig.get("exclusive-display").toBool());
    }

    // ---- the film, as the page and the rest of the system see it ----

    void whatItIsTold() {
        Rig rig;
        rig.resumeAt = 2;
        rig.mpv.setOption("audio-device", "alsa/hdmi:CARD=Test,DEV=0");
        rig.mpv.setOption("audio-spdif", "ac3,eac3,truehd");
        rig.control.publish({{"state", "playing"}, {"title", "A Series"}, {"episode", "S01E02"}});
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        const auto film = rig.display.player.last("load");
        QCOMPARE(film.value("url").toString(), kDolbyVision);
        QCOMPARE(film.value("title").toString(), QStringLiteral("A Series · S01E02"));
        QCOMPARE(film.value("start").toDouble(), 2.0);
        QCOMPARE(film.value("paused").toBool(true), false);
        QCOMPARE(film.value("require_dolby_vision"), QJsonValue(true));
        QCOMPARE(film.value("audio_track").toString(), QStringLiteral("auto"));
        QCOMPARE(film.value("subtitle_track").toString(), QStringLiteral("auto"));
        QCOMPARE(film.value("audio_device").toString(), QStringLiteral("alsa/hdmi:CARD=Test,DEV=0"));
        // The sample has no sound that could be passed through.
        QCOMPARE(film.value("audio_mode").toString(), QStringLiteral("auto"));
        QCOMPARE(film.value("audio_delay_ms"), QJsonValue(0));
        QVERIFY(rig.get("time-pos").toDouble() >= 2);
    }

    // With every film, and at once when it is changed during one.
    void soundDelay() {
        Rig rig;
        auto &player = rig.display.player;
        rig.external.setSoundDelay(120);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        QCOMPARE(player.last("load").value("audio_delay_ms"), QJsonValue(120));
        QVERIFY(player.last("set").isEmpty());
        rig.external.setSoundDelay(130);
        QTRY_COMPARE(player.soundDelay, 130);
        QCOMPARE(player.last("set").value("audio_delay_ms"), QJsonValue(130));
        // While the desktop has the display nobody is told; the film has it when it goes on.
        player.home();
        QVERIFY(rig.suspended());
        rig.external.setSoundDelay(40);
        rig.pause(false);
        QVERIFY(rig.outside());
        QCOMPARE(player.soundDelay, 40);
        QCOMPARE(player.last("set").value("audio_delay_ms"), QJsonValue(130));
        // The next episode.
        const QString next = kDolbyVision + "?episode=2";
        QVERIFY(rig.prepare(next));
        rig.open(next);
        QTRY_COMPARE(rig.loads(), 3);
        QVERIFY(rig.outside());
        QCOMPARE(player.last("load").value("url").toString(), next);
        QCOMPARE(player.last("load").value("audio_delay_ms"), QJsonValue(40));
        // Nothing of it reaches libmpv.
        QCOMPARE(rig.mpv.ownProperty("audio-delay").toDouble(), 0.0);
    }

    // The film plays all the same, in the external player, and the log says it once.
    void aPlayerWithoutSoundDelay() {
        Rig rig;
        auto &player = rig.display.player;
        player.takesDelay = false;
        rig.external.setSoundDelay(120);
        logged.clear();
        const auto before = qInstallMessageHandler(keepLog);
        rig.resumeAt = 2;
        rig.open(kDolbyVision);
        const bool played = rig.outside();
        rig.external.setSoundDelay(130);
        const bool next = rig.prepare(kDolbyVision + "?episode=2");
        rig.resumeAt = 0;
        rig.open(kDolbyVision + "?episode=2");
        const bool followed = support::waitFor([&] { return rig.loads() == 3; }) && rig.outside();
        qInstallMessageHandler(before);
        QVERIFY(played && next && followed);
        QVERIFY(!player.last("load").contains("audio_delay_ms"));
        QCOMPARE(player.requests.first().value("audio_delay_ms"), QJsonValue(120));
        QCOMPARE(player.requests.at(1).value("start").toDouble(), 2.0);
        QVERIFY(player.last("set").isEmpty());
        QCOMPARE(logged.filter("sound delay").size(), 1);
        QCOMPARE(rig.told("external-fallback"), QVariantList());
    }

    void aRefusedSoundDelay_data() {
        QTest::addColumn<QString>("error");
        QTest::addColumn<bool>("again");
        QTest::newRow("unknown to it") << "bad-value" << false;
        // Between two films: says nothing about what it takes.
        QTest::newRow("without a film") << "no-film" << true;
    }
    void aRefusedSoundDelay() {
        QFETCH(QString, error);
        QFETCH(bool, again);
        Rig rig;
        auto &player = rig.display.player;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        player.refusals.insert("set", error);
        rig.external.setSoundDelay(50);
        QTRY_COMPARE(player.last("set").value("audio_delay_ms"), QJsonValue(50));
        QTest::qWait(100);
        rig.external.setSoundDelay(60);
        QTest::qWait(200);
        QCOMPARE(player.last("set").value("audio_delay_ms"), QJsonValue(again ? 60 : 50));
        QCOMPARE(player.state, QStringLiteral("playing"));
        QVERIFY(rig.outside());
        QCOMPARE(rig.told("external-fallback"), QVariantList());
    }

    void transport() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        auto &player = rig.display.player;
        QCOMPARE(rig.get("duration").toDouble(), 5400.0);
        QCOMPARE(rig.get("current-ao").toString(), QStringLiteral("alsa"));
        QCOMPARE(rig.get("audio-out-params").toMap().value("format").toString(), QStringLiteral("s32"));
        QVERIFY(rig.mpv.audioOpen());
        QCOMPARE(rig.get("speed").toDouble(), 1.0);
        QVERIFY(!rig.get("paused-for-cache").toBool());
        QVERIFY(rig.get("chapter-list").isValid());
        // What it does not speak of is libmpv's to say, which has nothing to do.
        QTRY_VERIFY(rig.get("idle-active").toBool());
        const auto several = rig.mpv.getProperties({"pause", "duration"});
        QCOMPARE(several.value("duration").toDouble(), 5400.0);

        // The position goes on between two reports, and no further than a moment.
        const double at = rig.get("time-pos").toDouble();
        QTRY_VERIFY(rig.get("time-pos").toDouble() > at + 0.5);

        rig.pause(true);
        QCOMPARE(rig.get("pause").toBool(), true);
        QTRY_COMPARE(player.state, QStringLiteral("paused"));
        rig.pause(true);
        const double held = rig.get("time-pos").toDouble();
        QTest::qWait(400);
        QVERIFY(qAbs(rig.get("time-pos").toDouble() - held) < 0.3);
        rig.pause(false);
        QTRY_COMPARE(player.state, QStringLiteral("playing"));
        QCOMPARE(rig.told("pause").last().toBool(), false);

        rig.seek(600);
        QTRY_COMPARE(player.last("seek").value("to").toDouble(), 600.0);
        QTRY_VERIFY(!rig.get("seeking").toBool());
        QVERIFY(rig.get("time-pos").toDouble() >= 600);
        QVERIFY(rig.get("time-pos").toDouble() < 603);
        rig.mpv.command({"seek", "-30"});
        QTRY_VERIFY(player.last("seek").value("to").toDouble() < 580);
        QVERIFY(player.last("seek").value("to").toDouble() > 569);
        // It has one speed.
        rig.mpv.setOption("speed", 1.5);
        QCOMPARE(rig.told("speed").last().toDouble(), 1.0);
        // A seek it cannot do is over all the same.
        player.refusals.insert("seek", "bad-value");
        rig.seek(700);
        QTRY_VERIFY(!rig.get("seeking").toBool());
        player.refusals.clear();
        rig.seek(650);
        player.tell({{"event", "error"}, {"error", "seek-failed"}, {"message", "no"}});
        QTRY_VERIFY(!rig.get("seeking").toBool());
        QCOMPARE(rig.told("external-fallback"), QVariantList());
    }

    // With the remote, which the external player reads itself.
    void transportFromTheOtherSide() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        auto &player = rig.display.player;
        player.tellState("paused");
        QTRY_COMPARE(rig.get("pause").toBool(), true);
        QCOMPARE(rig.told("pause").last().toBool(), true);
        player.tellState("playing");
        QTRY_COMPARE(rig.get("pause").toBool(), false);
        player.position = 900;
        const auto seeks = rig.told("seeking").size();
        player.tellPosition();
        QTRY_VERIFY(rig.get("time-pos").toDouble() >= 900);
        // MPRIS says Seeked for these.
        QCOMPARE(rig.told("seeking").mid(seeks), (QVariantList{true, false}));
        player.tellState("playing", true);
        QTRY_VERIFY(rig.get("paused-for-cache").toBool());
        player.tellState("playing");
        QTRY_VERIFY(!rig.get("paused-for-cache").toBool());
        // Close to the end the position does not run past it.
        player.length = 901;
        player.tell({{"event", "duration"}, {"duration", 901}});
        QTRY_COMPARE(rig.get("duration").toDouble(), 901.0);
        QTRY_COMPARE_WITH_TIMEOUT(rig.get("time-pos").toDouble() > 900.9, true, 5000);
    }

    // An event from before our own pause does not undo it; one that stays is the truth.
    void aLateEvent() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.player.refusals.insert("pause", "no-film");
        rig.display.player.write("{\"event\":\"state\",\"state\":\"playing\",\"buffering\":false}\n");
        rig.pause(true);
        QCOMPARE(rig.get("pause").toBool(), true);
        QTRY_VERIFY(!rig.display.player.last("pause").isEmpty());
        QTest::qWait(100);
        rig.display.player.tellState("playing");
        QTRY_COMPARE(rig.get("pause").toBool(), false);
        // Without any answer the same after a moment.
        rig.display.player.refusals.clear();
        rig.pause(true);
        QTest::qWait(500);
        rig.display.player.tellState("playing");
        QTRY_COMPARE(rig.get("pause").toBool(), false);
    }

    void tracks() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        auto &player = rig.display.player;
        QTRY_COMPARE(rig.track("audio"), QStringLiteral("1"));
        const auto list = rig.get("track-list").toList();
        const auto audio = list.at(1).toMap();
        QCOMPARE(audio.value("lang").toString(), QStringLiteral("eng"));
        QCOMPARE(audio.value("codec").toString(), QStringLiteral("truehd"));
        QCOMPARE(audio.value("demux-channel-count").toInt(), 8);
        // What libmpv found out about the picture stays known.
        QCOMPARE(list.at(0).toMap().value("dolby-vision-profile").toInt(), 5);

        rig.mpv.setOption("aid", "2");
        rig.mpv.setOption("sid", "1");
        QCOMPARE(rig.track("audio"), QStringLiteral("2"));
        QCOMPARE(rig.track("sub"), QStringLiteral("1"));
        QTRY_COMPARE(player.last("set").value("subtitle_track").toInt(), 1);
        rig.mpv.setOption("sid", "no");
        QTRY_COMPARE(player.last("set").value("subtitle_track").toString(), QStringLiteral("no"));
        // release_audio lets go of the sound track.
        rig.pause(true);
        rig.mpv.setOption("aid", "no");
        QTRY_VERIFY(!rig.mpv.audioOpen());
        rig.mpv.setOption("aid", "2");
        QTRY_COMPARE(player.last("set").value("audio_track").toInt(), 2);
    }

    // Only a format the viewer picked for passthrough is sent as it is.
    void passthrough_data() {
        QTest::addColumn<QString>("codecs");
        QTest::addColumn<QString>("track");
        QTest::addColumn<QString>("mode");
        QTest::newRow("none") << "" << "auto" << "auto";
        QTest::newRow("picked") << "ac3,eac3,truehd" << "auto" << "passthrough";
        QTest::newRow("not that one") << "ac3,eac3" << "auto" << "auto";
        QTest::newRow("the chosen track") << "ac3,eac3" << "2" << "passthrough";
        QTest::newRow("no sound") << "ac3,eac3,truehd" << "no" << "passthrough";
        QTest::newRow("plain DTS receiver") << "ac3,eac3,dts" << "3" << "auto";
        QTest::newRow("DTS-HD") << "dts,dts-hd" << "3" << "passthrough";
    }
    void passthrough() {
        QFETCH(QString, codecs);
        QFETCH(QString, track);
        QFETCH(QString, mode);
        Rig rig;
        rig.display.player.tracks.append(QJsonObject{{"id", 3}, {"type", "audio"}, {"codec", "dts"}, {"selected", false}});
        rig.mpv.setOption("audio-spdif", codecs);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        // The tracks it told of count when the film is taken up again.
        QTRY_COMPARE(rig.track("audio"), QStringLiteral("1"));
        if (track != "auto") rig.mpv.setOption("aid", track);
        QTRY_VERIFY(track == "auto" || !rig.display.player.last("set").isEmpty());
        rig.display.player.home();
        QVERIFY(rig.suspended());
        rig.pause(false);
        QTRY_COMPARE(rig.loads(), 2);
        QCOMPARE(rig.display.player.last("load").value("audio_mode").toString(), mode);
    }

    // ---- the remote ----

    void keys() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        auto &player = rig.display.player;
        player.key("KEY_UP");
        player.key("KEY_UP", false, "repeat");
        player.key("KEY_UP", false, "up");
        player.key("KEY_LEFT", true);      // it has seeked itself
        player.key("KEY_RED");             // means nothing here
        player.key("KEY_STOP");
        QTRY_COMPARE(rig.keys.count(), 3);
        QCOMPARE(rig.keys.at(0), (QVariantList{"ArrowUp", false}));
        QCOMPARE(rig.keys.at(1), (QVariantList{"ArrowUp", true}));
        QCOMPARE(rig.keys.at(2), (QVariantList{"MediaStop", false}));
    }

    void backLeavesTheFilm() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.player.end("stop", "key");
        QTRY_COMPARE(rig.ended.count(), 1);
        QCOMPARE(rig.ended.at(0).at(0).toString(), QStringLiteral("closed"));
        // Not before the desktop is there to be looked at.
        QVERIFY(!rig.get("exclusive-display").toBool());
        QCOMPARE(rig.display.calls.last(), QStringLiteral("Release"));
    }

    void theEnd() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.player.position = 5400;
        rig.display.player.tellPosition();
        rig.display.player.end("eof");
        QTRY_COMPARE(rig.ended.count(), 1);
        QCOMPARE(rig.ended.at(0).at(0).toString(), QStringLiteral("eof"));
        QCOMPARE(rig.told("time-pos").last().toDouble(), 5400.0);
        QCOMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        // The next episode.
        rig.open(kDolbyVision);
        QTRY_COMPARE(rig.loads(), 2);
        QCOMPARE(rig.display.player.last("load").value("start").toDouble(), 0.0);
    }

    // ---- the next episode ----

    void nextEpisode_data() {
        QTest::addColumn<bool>("seen");
        QTest::addColumn<bool>("paused");
        QTest::addColumn<bool>("mode");
        QTest::addColumn<bool>("anew");
        QTest::newRow("at the end") << true << false << false << false;
        QTest::newRow("in the middle") << false << false << false << false;
        QTest::newRow("while paused") << false << true << false << false;
        QTest::newRow("another frame rate") << true << false << true << false;
        QTest::newRow("another frame rate, set up anew") << true << false << true << true;
    }
    void nextEpisode() {
        QFETCH(bool, seen);
        QFETCH(bool, paused);
        QFETCH(bool, mode);
        QFETCH(bool, anew);
        auto times = quick();
        times.settle = 400;
        Rig rig(times);
        rig.display.player.setsMode = mode;
        rig.display.player.setsUpAnew = anew;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.mpv.setOption("aid", "2");
        const QString next = kDolbyVision + "?episode=2";
        QVERIFY(rig.prepare(next));
        auto &player = rig.display.player;
        player.position = 5390;
        player.tellPosition();
        QTRY_VERIFY(rig.get("time-pos").toDouble() >= 5390);
        if (paused) {
            rig.pause(true);
            QTRY_COMPARE(player.state, QStringLiteral("paused"));
            player.tellState("paused", true);
            QTRY_VERIFY(rig.get("paused-for-cache").toBool());
        }
        if (seen) {
            player.end("eof");
            QTRY_COMPARE(rig.ended.count(), 1);
            QCOMPARE(rig.ended.at(0).at(0).toString(), QStringLiteral("eof"));
            QVERIFY(rig.get("exclusive-display").toBool());
            QVERIFY(player.held && player.state == "idle");
            QVERIFY(rig.get("time-pos").toDouble() >= 5390);
            QVERIFY(!rig.mpv.audioOpen());
        }
        rig.open(next);
        QTRY_COMPARE(rig.loaded.count(), 2);
        QCOMPARE(rig.loads(), 1);
        // What still comes from the film before says nothing about this one.
        player.tellPosition();
        player.tell({{"event", "state"}, {"state", "paused"}, {"display", true}, {"buffering", false}, {"position", 5390}});
        player.key("KEY_UP");
        QTRY_COMPARE(rig.keys.count(), 1);
        QCOMPARE(rig.get("time-pos").toDouble(), 0.0);
        QCOMPARE(rig.get("pause").toBool(), false);
        QVERIFY(!rig.get("paused-for-cache").toBool());

        QTRY_COMPARE(rig.loads(), 2);
        const auto film = player.last("load");
        QCOMPARE(film.value("url").toString(), next);
        QCOMPARE(film.value("start").toDouble(), 0.0);
        QCOMPARE(film.value("paused").toBool(true), false);
        QCOMPARE(film.value("audio_track").toString(), QStringLiteral("auto"));
        QCOMPARE(film.value("require_dolby_vision"), QJsonValue(true));
        QVERIFY(rig.outside());
        QTRY_VERIFY(rig.get("time-pos").toDouble() > 0);
        // The display is acquired for each film, which is no news for anybody here.
        QCOMPARE(rig.loaded.count(), 2);
        QCOMPARE(rig.told("exclusive-display").size(), 2);
        QCOMPARE(rig.told("external-waiting"), QVariantList());
        if (!paused) QVERIFY(!rig.told("pause").contains(QVariant(true)));
        QVERIFY(rig.get("time-pos").toDouble() < 60);
        // One hand-over for both, and the choices for the next film never reached this one.
        QCOMPARE(rig.display.calls, QStringList{"Acquire stremio {}"});
        QVERIFY(!rig.told("exclusive-display").contains(QVariant(false)));
        QCOMPARE(rig.told("external-fallback"), QVariantList());
        QCOMPARE(rig.ended.count(), seen ? 1 : 0);
        for (const auto &request : player.requests)
            if (request.value("cmd") == "set") QCOMPARE(request.value("audio_track").toInt(), 2);
        // It is a film like any other: the end of it gives the display back.
        player.end("eof");
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        QTRY_COMPARE(rig.ended.count(), seen ? 2 : 1);
    }

    // Anything that is not known to be Dolby Vision never reaches the external player.
    void anotherKindOfEpisode_data() {
        QTest::addColumn<QString>("prepared");
        QTest::addColumn<QString>("next");
        QTest::addColumn<bool>("off");
        QTest::addColumn<bool>("plays");
        const QString sdr = files_->url(kSdr), other = kDolbyVision + "?episode=2";
        QTest::newRow("SDR") << sdr << sdr << false << true;
        QTest::newRow("HDR10") << files_->url(kHdr10) << files_->url(kHdr10) << false << true;
        QTest::newRow("a file") << kDolbyFile << kDolbyFile << false << true;
        QTest::newRow("not there") << files_->url("/none.mkv") << files_->url("/none.mkv") << false << false;
        QTest::newRow("not what was prepared") << other << sdr << false << true;
        QTest::newRow("turned off meanwhile") << other << other << true << true;
    }
    void anotherKindOfEpisode() {
        QFETCH(QString, prepared);
        QFETCH(QString, next);
        QFETCH(bool, off);
        QFETCH(bool, plays);
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        const bool fits = prepared.startsWith(kDolbyVision);
        QCOMPARE(rig.prepare(prepared), fits);
        QElapsedTimer since;
        since.start();
        rig.display.player.end("eof");
        QTRY_COMPARE(rig.ended.count(), 1);
        QCOMPARE(rig.get("exclusive-display").toBool(), fits);
        if (off) rig.external.setMode("off");
        rig.open(next);
        QTRY_COMPARE(rig.display.calls, (QStringList{"Acquire stremio {}", "Release"}));
        // At once, and not when the time for a next film has run out.
        QVERIFY(since.elapsed() < 1500);
        if (plays) QVERIFY(rig.inside());
        else QTRY_COMPARE(rig.ended.last().at(0).toString(), QStringLiteral("error"));
        QCOMPARE(rig.loads(), 1);
        QCOMPARE(rig.display.calls.size(), 2);
        QCOMPARE(rig.told("external-fallback"), QVariantList());
    }

    // A list of other files is none, and with the setting Off nobody looks.
    void nothingToPrepare() {
        QTemporaryDir dir;
        QFile list(dir.filePath("list.m3u"));
        QVERIFY(list.open(QIODevice::WriteOnly));
        list.write("#EXTM3U\n" + kDolbyVision.toUtf8() + '\n');
        list.close();
        Rig rig;
        QVERIFY(!rig.prepare(kDolbyVision));
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        QVERIFY(!rig.prepare(files_->url(list.fileName())));
        QVERIFY(rig.prepare(kDolbyVision));
        rig.external.setMode("off");
        QVERIFY(!rig.prepare(kDolbyVision));
    }

    // A server that does not answer: known too late is not known.
    void noAnswerInTime() {
        QTcpServer silent;
        QVERIFY(silent.listen(QHostAddress::LocalHost, 0));
        const QString next = QStringLiteral("http://127.0.0.1:%1/2.mkv").arg(silent.serverPort());
        auto times = quick();
        times.probe = 600;
        Rig rig(times);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        QVERIFY(!rig.prepare(next));
        // Only the last stream asked about gets an answer.
        const auto answers = rig.told("external-next").size();
        rig.external.prepare(next);
        QVERIFY(rig.prepare(kDolbyVision));
        QCOMPARE(rig.told("external-next").size(), answers + 1);
        // The film ends while it is still being looked at.
        rig.external.prepare(next);
        rig.display.player.end("eof");
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        QTRY_COMPARE(rig.ended.count(), 1);
        QVERIFY(!rig.get("exclusive-display").toBool());
        QTest::qWait(800);
        QCOMPARE(rig.told("external-next").size(), answers + 1);
    }

    // The page takes too long, or wants nothing more: the display does not stay without a film.
    void noNextFilm_data() {
        QTest::addColumn<std::function<void(Rig &)>>("then");
        QTest::addColumn<bool>("released");
        using Do = std::function<void(Rig &)>;
        QTest::newRow("nothing") << Do([](Rig &) {}) << true;
        QTest::newRow("closed") << Do([](Rig &r) { r.mpv.command({"stop"}); }) << true;
        QTest::newRow("the player is gone") << Do([](Rig &r) { r.display.player.hangUp(); }) << true;
        QTest::newRow("another application needs it") << Do([](Rig &r) { r.display.over("yield"); }) << false;
    }
    void noNextFilm() {
        using Do = std::function<void(Rig &)>;
        QFETCH(Do, then);
        QFETCH(bool, released);
        auto times = quick();
        times.next = 700;
        Rig rig(times);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        const QString next = kDolbyVision + "?episode=2";
        QVERIFY(rig.prepare(next));
        rig.display.player.end("eof");
        QTRY_COMPARE(rig.ended.count(), 1);
        QVERIFY(rig.get("exclusive-display").toBool());
        then(rig);
        QTRY_VERIFY(!rig.get("exclusive-display").toBool());
        QCOMPARE(rig.display.calls.contains("Release"), released);
        QCOMPARE(rig.told("external-fallback"), QVariantList());
        // Late, it starts as every film does.
        rig.open(next);
        QVERIFY(rig.outside());
        QCOMPARE(rig.loads(), 2);
        QCOMPARE(rig.display.calls.count(QStringLiteral("Acquire stremio {}")), 2);
    }

    // It does not work out after all: the episode starts in the application.
    void nextEpisodeFails_data() {
        QTest::addColumn<std::function<void(Rig &)>>("before");
        QTest::addColumn<std::function<void(Rig &)>>("during");
        QTest::addColumn<bool>("seen");
        QTest::addColumn<QString>("code");
        using Do = std::function<void(Rig &)>;
        const Do nothing = [](Rig &) {};
        for (const bool seen : {true, false}) {
            const auto row = [seen](const char *name) { return QByteArray(name) + (seen ? ", at the end" : ", in the middle"); };
            QTest::newRow(row("not Dolby Vision")) << Do([](Rig &r) { r.display.player.profile = 0; }) << nothing << seen << "not-dolby-vision";
            QTest::newRow(row("not Dolby Vision, says the end of it")) << Do([](Rig &r) { r.display.player.starts = false; })
                << Do([](Rig &r) { QTRY_COMPARE(r.loads(), 2); r.display.player.end("error", {}, "not-dolby-vision"); }) << seen << "not-dolby-vision";
            QTest::newRow(row("no picture, says the player")) << Do([](Rig &r) { r.display.player.starts = false; })
                << Do([](Rig &r) { QTRY_COMPARE(r.loads(), 2); r.display.player.end("error", {}, "no-picture"); }) << seen << "no-picture";
            QTest::newRow(row("refused")) << Do([](Rig &r) { r.display.player.refusals.insert("load", "open-failed"); }) << nothing << seen << "open-failed";
            QTest::newRow(row("cannot open")) << Do([](Rig &r) { r.display.player.starts = false; })
                << Do([](Rig &r) { QTRY_COMPARE(r.loads(), 2); r.display.player.end("error", {}, "open-failed"); }) << seen << "open-failed";
            QTest::newRow(row("no picture")) << Do([](Rig &r) { r.display.player.starts = false; }) << nothing << seen << "timeout";
            QTest::newRow(row("cut off")) << nothing << Do([](Rig &r) { r.display.player.hangUp(); }) << seen << "the connection ended";
        }
    }
    void nextEpisodeFails() {
        using Do = std::function<void(Rig &)>;
        QFETCH(Do, before);
        QFETCH(Do, during);
        QFETCH(bool, seen);
        QFETCH(QString, code);
        auto times = quick();
        times.settle = 300;
        if (code == "timeout") times.start = 1500;
        Rig rig(times);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        const QString next = kDolbyVision + "?episode=2";
        QVERIFY(rig.prepare(next));
        rig.display.player.position = 3000;
        rig.display.player.tellPosition();
        QTRY_VERIFY(rig.get("time-pos").toDouble() >= 3000);
        if (seen) {
            rig.display.player.end("eof");
            QTRY_COMPARE(rig.ended.count(), 1);
        }
        before(rig);
        rig.open(next);
        during(rig);
        QTRY_COMPARE_WITH_TIMEOUT(rig.told("external-fallback"), QVariantList{code}, 15000);
        QVERIFY(rig.inside());
        QCOMPARE(rig.mpv.ownProperty("path").toString(), next);
        QVERIFY(rig.get("time-pos").toDouble() < 9);
        QCOMPARE(rig.get("pause").toBool(), false);
        QCOMPARE(rig.display.calls, (QStringList{"Acquire stremio {}", "Release"}));
        QCOMPARE(rig.loaded.count(), 2);
        QCOMPARE(rig.ended.count(), seen ? 1 : 0);
    }

    // Home, before the external player has the next film: that one waits, at its beginning.
    void homeBetweenTwoFilms_data() {
        QTest::addColumn<bool>("seen");
        QTest::newRow("over the black") << true;
        QTest::newRow("over the film before") << false;
    }
    void homeBetweenTwoFilms() {
        QFETCH(bool, seen);
        auto times = quick();
        times.settle = 800;
        Rig rig(times);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        const QString next = kDolbyVision + "?episode=2";
        QVERIFY(rig.prepare(next));
        if (seen) {
            rig.display.player.end("eof");
            QTRY_COMPARE(rig.ended.count(), 1);
        }
        rig.open(next);
        QTRY_COMPARE(rig.loaded.count(), 2);
        rig.display.player.home();
        QVERIFY(rig.suspended());
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("GoHome"));
        QCOMPARE(rig.loads(), 1);
        rig.pause(false);
        QVERIFY(rig.outside());
        QCOMPARE(rig.loads(), 2);
        QCOMPARE(rig.display.player.last("load").value("url").toString(), next);
        QCOMPARE(rig.display.player.last("load").value("start").toDouble(), 0.0);
    }

    // Back at that moment leaves the next film; no end of a film comes that would say so.
    void backBetweenTwoFilms_data() {
        QTest::addColumn<QString>("key");
        QTest::newRow("Back") << "KEY_BACK";
        QTest::newRow("Escape") << "KEY_ESC";
    }
    void backBetweenTwoFilms() {
        QFETCH(QString, key);
        auto times = quick();
        times.settle = 800;
        Rig rig(times);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        const QString next = kDolbyVision + "?episode=2";
        QVERIFY(rig.prepare(next));
        rig.display.player.end("eof");
        QTRY_COMPARE(rig.ended.count(), 1);
        rig.open(next);
        QTRY_COMPARE(rig.loaded.count(), 2);
        rig.display.player.key(key, true);
        rig.display.player.giveBack();
        QTRY_COMPARE(rig.ended.count(), 2);
        QCOMPARE(rig.ended.at(1).at(0).toString(), QStringLiteral("closed"));
        QCOMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        QCOMPARE(rig.loads(), 1);
    }

    // The display is kept for 3 s: the page and the settling have to fit in.
    void inTime() {
        const ExternalPlayer::Times times;
        QVERIFY(times.next + times.settle <= 2500);
    }

    // ---- the desktop is needed ----

    void home() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.seek(300);
        QTRY_VERIFY(!rig.get("seeking").toBool() && rig.display.player.position >= 300);
        rig.display.player.home();
        QVERIFY(rig.suspended());
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("GoHome"));
        QCOMPARE(rig.told("pause").last().toBool(), true);
        const double at = rig.get("time-pos").toDouble();
        QVERIFY(at >= 300 && at < 303);
        QCOMPARE(rig.ended.count(), 0);
        QVERIFY(!rig.mpv.audioOpen());
        // Choices made meanwhile count when it goes on.
        rig.seek(400);
        rig.mpv.setOption("sid", "1");
        rig.pause(false);
        QTRY_COMPARE(rig.loads(), 2);
        const auto film = rig.display.player.last("load");
        QCOMPARE(film.value("start").toDouble(), 400.0);
        QCOMPARE(film.value("subtitle_track").toInt(), 1);
        QCOMPARE(film.value("paused").toBool(true), false);
        QVERIFY(rig.outside());
        QCOMPARE(rig.loaded.count(), 1);
    }

    void yield_data() {
        QTest::addColumn<bool>("paused");
        QTest::addColumn<bool>("resume");
        QTest::addColumn<bool>("goesOn");
        QTest::newRow("goes on") << false << true << true;
        QTest::newRow("paused before") << true << true << false;
        QTest::newRow("must not") << false << false << false;
    }
    void yield() {
        QFETCH(bool, paused);
        QFETCH(bool, resume);
        QFETCH(bool, goesOn);
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        if (paused) {
            rig.pause(true);
            QTRY_COMPARE(rig.display.player.state, QStringLiteral("paused"));
        }
        rig.display.yield();
        QVERIFY(rig.suspended());
        QCOMPARE(rig.ended.count(), 0);
        // It has the display already: nobody need ask for it.
        QCOMPARE(rig.display.calls, QStringList{"Acquire stremio {}"});
        rig.display.endYield(resume);
        if (goesOn) QVERIFY(rig.outside());
        QTest::qWait(200);
        QCOMPARE(rig.loads(), goesOn ? 2 : 1);
        QCOMPARE(rig.get("pause").toBool(), !goesOn);
    }

    // Played by hand while the other application still has the desktop: it waits for its turn.
    void playDuringAYield() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.yield();
        QVERIFY(rig.suspended());
        rig.display.refuse = "Yielded";
        rig.pause(false);
        QTRY_COMPARE(rig.told("external-waiting"), QVariantList{"Yielded"});
        QVERIFY(rig.suspended());
        rig.display.refuse.clear();
        rig.display.endYield();
        QVERIFY(rig.outside());
        QCOMPARE(rig.told("external-fallback"), QVariantList());
    }

    // The signal can come after what it announces.
    void aLateYield() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.player.end("stop", "signal");
        QTRY_COMPARE(rig.display.player.connected(), false);
        emit rig.display.Yielded("y1", "glance", true);
        rig.display.over("yield");
        QVERIFY(rig.suspended());
        rig.display.endYield();
        QVERIFY(rig.outside());
    }

    // Another film since then, or none: nothing is taken up.
    void theFilmIsAnotherOne() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.yield();
        QVERIFY(rig.suspended());
        rig.open(kSdr);
        rig.pause(true);
        QTRY_VERIFY(rig.mpv.ownProperty("duration").isValid());
        rig.display.endYield();
        QTest::qWait(200);
        QCOMPARE(rig.loads(), 1);
        QCOMPARE(rig.get("pause").toBool(), true);
    }

    void pausedForTooLongIsFiveMinutes() {
        QCOMPARE(ExternalPlayer::usualTimes().pausedTooLong, 5 * 60 * 1000);
        qputenv("STREMIO_TV_PAUSED_MS", "800");
        QCOMPARE(ExternalPlayer::usualTimes().pausedTooLong, 800);
        qunsetenv("STREMIO_TV_PAUSED_MS");
    }

    void pausedForTooLong() {
        auto times = quick();
        times.pausedTooLong = 700;
        Rig rig(times);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        // Playing again in time starts the wait anew.
        rig.pause(true);
        QTest::qWait(400);
        rig.pause(false);
        QTest::qWait(500);
        QCOMPARE(rig.display.calls.size(), 1);
        rig.pause(true);
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        QVERIFY(rig.suspended());
        const double at = rig.get("time-pos").toDouble();
        rig.pause(false);
        QVERIFY(rig.outside());
        QCOMPARE(rig.loads(), 2);
        QVERIFY(qAbs(rig.display.player.last("load").value("start").toDouble() - at) < 0.1);
        QCOMPARE(rig.ended.count(), 0);
    }

    // Opened paused, it is paused all the same.
    void pausedFromTheStart() {
        auto times = quick();
        times.pausedTooLong = 300;
        times.settle = 300;
        Rig rig(times);
        rig.open(kDolbyVision);
        QTRY_COMPARE(rig.loaded.count(), 1);
        rig.pause(true);
        QTRY_COMPARE(rig.loads(), 1);
        QCOMPARE(rig.display.player.last("load").value("paused").toBool(), true);
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        QVERIFY(rig.suspended());
    }

    // Asked for again while it is still on its way back.
    void playBeforeItIsBack() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.answersRelease = false;
        rig.display.player.home();
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("GoHome"));
        rig.pause(false);
        rig.display.over("home");
        QTRY_COMPARE(rig.loads(), 2);
        QVERIFY(rig.outside());
    }

    // ---- it does not work out ----

    void failures_data() {
        QTest::addColumn<std::function<void(Rig &)>>("before");
        QTest::addColumn<std::function<void(Rig &)>>("during");
        QTest::addColumn<QString>("code");
        using Do = std::function<void(Rig &)>;
        const Do nothing = [](Rig &) {};
        QTest::newRow("no socket") << Do([](Rig &r) { r.display.answer = "{}"; }) << nothing << "Failed";
        QTest::newRow("a socket elsewhere") << Do([](Rig &r) { r.display.answer = "{\"socket\":\"/tmp/ipc\"}"; }) << nothing << "Failed";
        QTest::newRow("a socket outside its folder") << Do([](Rig &r) {
            r.display.answer = QStringLiteral("{\"socket\":\"%1/../../ipc\"}").arg(FakeDvPlayer::path()); }) << nothing << "Failed";
        QTest::newRow("nobody listens") << Do([](Rig &r) {
            r.display.answer = QStringLiteral("{\"socket\":\"%1-gone\"}").arg(FakeDvPlayer::path()); }) << nothing << "no connection";
        QTest::newRow("another client") << Do([](Rig &r) { r.display.player.busy = true; }) << nothing << "it has another client";
        QTest::newRow("another protocol") << Do([](Rig &r) { r.display.player.protocol = 2; }) << nothing << "another protocol";
        QTest::newRow("the film is refused") << Do([](Rig &r) { r.display.player.refusals.insert("load", "bad-value"); }) << nothing << "bad-value";
        QTest::newRow("not Dolby Vision") << Do([](Rig &r) { r.display.player.profile = 0; }) << nothing << "not-dolby-vision";
        QTest::newRow("no picture, says the player") << Do([](Rig &r) { r.display.player.starts = false; })
            << Do([](Rig &r) { QTRY_COMPARE(r.loads(), 1); r.display.player.end("error", {}, "no-picture"); }) << "no-picture";
        QTest::newRow("no picture") << Do([](Rig &r) { r.display.player.starts = false; }) << nothing << "timeout";
        QTest::newRow("cannot open") << Do([](Rig &r) { r.display.player.starts = false; })
            << Do([](Rig &r) { QTRY_COMPARE(r.loads(), 1); r.display.player.end("error", {}, "open-failed"); }) << "open-failed";
        QTest::newRow("no picture, says the service") << Do([](Rig &r) { r.display.player.starts = false; })
            << Do([](Rig &r) { QTRY_COMPARE(r.loads(), 1); r.display.over("failed"); }) << "failed";
        const auto playing = [](auto then) { return Do([then](Rig &r) { QVERIFY(r.outside()); then(r); }); };
        QTest::newRow("the display is lost") << nothing << playing([](Rig &r) { r.display.player.end("error", {}, "display-lost"); }) << "display-lost";
        QTest::newRow("an error without an event") << nothing << playing([](Rig &r) {
            r.display.player.tell({{"event", "end-file"}, {"reason", "error"}, {"error", "failed"}, {"position", 3}}); }) << "failed";
        QTest::newRow("it crashed") << nothing << playing([](Rig &r) {
            r.display.player.hangUp(); QTest::qWait(100); r.display.over("failed"); }) << "failed";
        QTest::newRow("it crashed, and nobody says so") << nothing << playing([](Rig &r) { r.display.player.hangUp(); }) << "failed";
        QTest::newRow("the service says so first") << nothing << playing([](Rig &r) { r.display.over("failed"); }) << "failed";
        // Cut off at once: the film goes on from the last position known.
        QTest::newRow("another terminal") << nothing << playing([](Rig &r) {
            r.display.player.hangUp(); QTest::qWait(100); r.display.over("switched"); }) << "switched";
        QTest::newRow("the session is gone") << nothing << playing([](Rig &r) {
            r.display.player.hangUp(); r.display.over("session"); }) << "session";
        QTest::newRow("the session is gone, with an error") << nothing << playing([](Rig &r) {
            r.display.player.end("error", {}, "display-lost"); QTest::qWait(100); r.display.over("session"); }) << "display-lost";
        QTest::newRow("an endless line") << nothing << playing([](Rig &r) { r.display.player.write(QByteArray((1 << 20) + 1, 'x')); }) << "failed";
    }
    void failures() {
        using Do = std::function<void(Rig &)>;
        QFETCH(Do, before);
        QFETCH(Do, during);
        QFETCH(QString, code);
        auto times = quick();
        if (code == "timeout") times.start = 500;
        Rig rig(times);
        rig.resumeAt = 2;
        before(rig);
        rig.open(kDolbyVision);
        during(rig);
        QTRY_COMPARE_WITH_TIMEOUT(rig.told("external-fallback"), QVariantList{code}, 15000);
        QVERIFY(rig.inside());
        // Where it was, without the page having to do anything. Where libmpv never let go of the
        // film its first frame can come before the page's seek; from there 1.9 takes longer than this.
        QTRY_VERIFY_WITH_TIMEOUT(rig.get("time-pos").toDouble() >= 1.9, 1000);
        QCOMPARE(rig.get("pause").toBool(), false);
        QCOMPARE(rig.loaded.count(), 1);
        QCOMPARE(rig.ended.count(), 0);
        QVERIFY(rig.get("duration").toDouble() < 100);
        QVERIFY(rig.display.calls.contains("Release") || QStringList({"failed", "switched", "session"}).contains(code));
        // The next file starts at its beginning, and is asked for again.
        rig.resumeAt = 0;
        rig.mpv.command({"stop"});
        QCOMPARE(rig.mpv.ownProperty("start").toString(), QStringLiteral("none"));
    }

    // Everything but a failure and being cut off leaves the film paused where it was.
    void theDisplayWent_data() {
        QTest::addColumn<QString>("reason");
        for (const char *reason : {"locked", "sleep", "idle", "limit"}) QTest::newRow(reason) << reason;
    }
    void theDisplayWent() {
        QFETCH(QString, reason);
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.seek(100);
        QTRY_VERIFY(!rig.get("seeking").toBool() && rig.display.player.position >= 100);
        rig.display.player.end("stop", "signal");
        rig.display.player.hangUp();
        rig.display.over(reason);
        QVERIFY(rig.suspended());
        QVERIFY(rig.get("time-pos").toDouble() >= 100);
        QCOMPARE(rig.told("external-fallback"), QVariantList());
        rig.pause(false);
        QVERIFY(rig.outside());
    }

    // Taken up again it can be refused as well: then the application plays on from there.
    void refusedLater() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.player.position = 3;
        rig.display.player.tellPosition();
        QTRY_VERIFY(rig.get("time-pos").toDouble() >= 3);
        rig.display.player.home();
        QVERIFY(rig.suspended());
        rig.display.refuse = "Busy";
        rig.pause(false);
        QTRY_COMPARE(rig.told("external-fallback"), QVariantList{"Busy"});
        QVERIFY(rig.inside());
        QVERIFY(rig.get("time-pos").toDouble() >= 2.9);
    }

    // The stream is gone for libmpv as well.
    void nothingPlaysIt() {
        QTemporaryDir dir;
        const QString file = dir.filePath("film.mkv");
        QVERIFY(QFile::copy(kDolbyFile, file));
        Rig rig;
        rig.open(files_->url(file));
        QVERIFY(rig.outside());
        QVERIFY(QFile::remove(file));
        rig.display.player.end("error", {}, "read-failed");
        QTRY_COMPARE(rig.ended.count(), 1);
        QCOMPARE(rig.ended.at(0).at(0).toString(), QStringLiteral("error"));
    }

    // A subtitle file of an add-on: only the application can show it.
    void subtitleFile_data() {
        QTest::addColumn<bool>("suspended");
        QTest::newRow("playing") << false;
        QTest::newRow("suspended") << true;
    }
    void subtitleFile() {
        QFETCH(bool, suspended);
        QTemporaryDir dir;
        QFile file(dir.filePath("sub.srt"));
        QVERIFY(file.open(QIODevice::WriteOnly));
        file.write("1\n00:00:00,000 --> 00:00:09,000\nHello\n");
        file.close();
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        if (suspended) {
            rig.display.player.home();
            QVERIFY(rig.suspended());
        }
        rig.mpv.command({"sub-add", file.fileName(), "select", "ENG", "eng"});
        if (suspended) {
            QTest::qWait(100);
            QCOMPARE(rig.told("external-fallback"), QVariantList());
            rig.pause(false);
        }
        QTRY_COMPARE(rig.told("external-fallback"), QVariantList{"subtitle-file"});
        QVERIFY(rig.inside());
        QTRY_VERIFY(support::waitFor([&] {
            for (const QVariant &track : rig.mpv.ownProperty("track-list").toList())
                if (track.toMap().value("external-filename") == file.fileName() && track.toMap().value("selected").toBool()) return true;
            return false;
        }));
    }

    // ---- leaving and changing the film, at any time ----

    void stopWhileAsking() {
        Rig rig;
        rig.display.waits = true;
        rig.open(kDolbyVision);
        QTRY_COMPARE(rig.display.calls.size(), 1);
        rig.mpv.command({"stop"});
        rig.display.letIn();
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        QTRY_VERIFY(!rig.get("exclusive-display").toBool());
        QCOMPARE(rig.loads(), 0);
        QVERIFY(rig.mpv.ownProperty("idle-active").toBool());
    }

    void stopWhilePlaying() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.mpv.command({"stop"});
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        QTRY_VERIFY(!rig.get("exclusive-display").toBool());
        QTRY_VERIFY(!rig.display.player.connected());
        // Nothing to say: the page did it itself.
        for (const auto &args : rig.ended) QCOMPARE(args.at(0).toString(), QStringLiteral("stop"));
    }

    // The next film waits for the display to be back.
    void anotherFilm_data() {
        QTest::addColumn<QString>("next");
        QTest::newRow("Dolby Vision") << kDolbyVision;
        QTest::newRow("SDR") << kSdr;
    }
    void anotherFilm() {
        QFETCH(QString, next);
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.answersRelease = false;
        rig.open(next);
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        QTest::qWait(300);
        QCOMPARE(rig.loaded.count(), 1);
        rig.display.over("released");
        QTRY_COMPARE(rig.loaded.count(), 2);
        QTRY_COMPARE(rig.loads(), next == kSdr ? 1 : 2);
        QVERIFY(next == kSdr ? rig.inside() : rig.outside());
    }

    // Closed while the end of the film was still to be told of, and while libmpv was to take over.
    void stopOnTheWayBack() {
        Rig rig;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.answersRelease = false;
        rig.display.player.end("eof");
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        rig.mpv.command({"stop"});
        rig.display.over("released");
        QTRY_VERIFY(!rig.get("exclusive-display").toBool());
        QTest::qWait(100);
        for (const auto &args : rig.ended) QCOMPARE(args.at(0).toString(), QStringLiteral("stop"));

        rig.display.answersRelease = true;
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        rig.display.answersRelease = false;
        rig.display.player.end("error", {}, "read-failed");
        QTRY_COMPARE(rig.display.calls.last(), QStringLiteral("Release"));
        rig.mpv.command({"stop"});
        rig.display.over("released");
        QTRY_VERIFY(!rig.get("exclusive-display").toBool());
        QTest::qWait(300);
        QCOMPARE(rig.told("external-fallback"), QVariantList());
        QVERIFY(rig.mpv.ownProperty("idle-active").toBool());
    }

    // libmpv is not left waiting when the stand-in goes away.
    void withoutIt() {
        FakeDisplay display;
        MpvController mpv;
        QSignalSpy loaded(&mpv, &MpvController::fileLoaded);
        {
            ExternalPlayer external;
            external.setPlayer(&mpv);
        }
        mpv.command({"loadfile", kDolbyVision, "replace"});
        QTRY_COMPARE_WITH_TIMEOUT(loaded.count(), 1, 10000);
        QCOMPARE(display.calls, QStringList());
    }

    // ---- the page's controls in its picture (PlayerUi) ----

    void forwardedKeys() {
        Rig rig;
        QSignalSpy remote(&rig.external, &ExternalPlayer::remoteKey), held(&rig.external, &ExternalPlayer::heldChanged),
            gone(&rig.external, &ExternalPlayer::hungUp);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        QCOMPARE(held.count(), 1);
        rig.external.setForwarding(true);
        rig.external.setForwarding(true);
        for (const char *action : {"down", "repeat", "up"}) rig.display.player.key("KEY_LEFT", false, action);
        rig.display.player.key("KEY_PLAYPAUSE", true);
        rig.display.player.key("KEY_INFO", false, "up");
        QTRY_COMPARE(remote.count(), 4);
        QCOMPARE(remote.at(1).at(0).toString(), QStringLiteral("KEY_LEFT"));
        QCOMPARE(remote.at(1).at(1).toString(), QStringLiteral("repeat"));
        QCOMPARE(rig.keys.count(), 0);
        rig.external.setForwarding(false);
        rig.display.player.key("KEY_LEFT");
        QTRY_COMPARE(rig.keys.count(), 1);
        QCOMPARE(remote.count(), 4);
        rig.display.player.home();
        QVERIFY(rig.suspended());
        QCOMPARE(held.count(), 2);
        QVERIFY(gone.count() > 0);
    }

    void subtitlePlace_data() {
        QTest::addColumn<bool>("can");
        QTest::newRow("a player that can") << true;
        QTest::newRow("one from before") << false;
    }
    void subtitlePlace() {
        QFETCH(bool, can);
        Rig rig;
        auto &player = rig.display.player;
        player.takesPictures = can;
        rig.mpv.setOption("sub-scale", 1.5);
        rig.mpv.setOption("sub-margin-y", 200);
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        const auto said = [&](const char *name) { return player.last("set").value(QLatin1String(name)); };
        if (!can) {
            rig.external.setForwarding(true);
            QTest::qWait(200);
            QVERIFY(player.last("set").isEmpty());
            return;
        }
        QTRY_COMPARE(said("subtitle_scale").toDouble(), 1.5);
        // Out of the way of controls that are not there.
        QCOMPARE(said("subtitle_margin_y").toInt(), 34);
        rig.external.setForwarding(true);
        QTRY_COMPARE(said("subtitle_margin_y").toInt(), 200);
        rig.mpv.setOption("sub-align-x", "left");
        QTRY_COMPARE(said("subtitle_align_x").toString(), QStringLiteral("left"));
        rig.mpv.setOption("sub-scale", 20);
        QTRY_COMPARE(said("subtitle_scale").toDouble(), 4.0);
        rig.external.setForwarding(false);
        QTRY_COMPARE(said("subtitle_margin_y").toInt(), 34);
        QCOMPARE(said("subtitle_align_x").toString(), QStringLiteral("center"));
    }

    // ---- what others see, and must not see ----

    void theControlHook() {
        Rig rig;
        QSignalSpy news(&rig.control, &BridgeControl::StateChanged);
        const auto media = [&] {
            const auto text = rig.control.Execute(QStringLiteral("{\"id\":\"%1\",\"command\":\"get_state\"}").arg(QUuid::createUuid().toString()));
            return QJsonDocument::fromJson(text.toUtf8()).object().value("result").toObject().value("media").toObject();
        };
        QVERIFY(!media().contains("exclusive_display"));
        rig.open(kDolbyVision);
        QVERIFY(rig.outside());
        QVERIFY(!news.isEmpty());
        QCOMPARE(media().value("exclusive_display"), QJsonValue(true));
        QCOMPARE(media().value("audio_open"), QJsonValue(true));
        // The page cannot claim it, or hide it.
        rig.control.publish({{"state", "playing"}, {"exclusive_display", false}});
        QCOMPARE(media().value("exclusive_display"), QJsonValue(true));
        rig.display.player.home();
        QVERIFY(rig.suspended());
        QVERIFY(!media().contains("exclusive_display"));
    }

    void nothingPrivateIsLogged() {
        Rig rig;
        logged.clear();
        const auto before = qInstallMessageHandler(keepLog);
        const QString url = kDolbyVision + "?key=token-s3cret";
        rig.open(url);
        const bool played = rig.outside();
        rig.display.player.write("nonsense\n");
        rig.display.player.end("error", {}, "open-failed");
        const bool back = rig.inside();
        rig.mpv.command({"stop"});
        qInstallMessageHandler(before);
        QVERIFY(played && back);
        QCOMPARE(rig.display.player.last("load").value("url").toString(), url);
        QVERIFY(!logged.filter("External player: open-failed").isEmpty());
        const auto told = logged.filter("External player");
        QVERIFY2(told.filter("s3cret").isEmpty(), qPrintable(told.join('\n')));
        // Nor does the page hear more than a code.
        QCOMPARE(rig.told("external-fallback"), QVariantList{"open-failed"});
    }

private:
    std::unique_ptr<support::FileServer> files_;
};

QTEST_GUILESS_MAIN(TestExternalPlayer)
#include "tst_externalplayer.moc"
