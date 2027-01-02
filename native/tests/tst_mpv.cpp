// MpvController with a real libmpv that outputs nothing (vo=null, ao=null), and MpvItem
// following its controller. The samples are test/lib/sample.webm and sample-ac3.mka (a tone in
// Dolby Digital, for passthrough).
#include "mpvcontroller.h"
#include "mpvitem.h"
#include "support.h"
#include <QFile>
#include <memory>
#include <vector>
#include <QGuiApplication>
#include <QSignalSpy>
#include <clocale>

namespace {
const QString kSample = QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample.webm");

// endFile's reason and error once it arrives.
struct Ending {
    QString reason, error;
};

Ending waitForEnd(QSignalSpy &spy, int ms = 15000) {
    if (spy.isEmpty() && !spy.wait(ms)) return {QStringLiteral("<none>"), {}};
    const auto args = spy.takeFirst();
    return {args.at(0).toString(), args.at(1).toString()};
}

bool hasProperty(const QSignalSpy &spy, const QString &name) {
    for (const auto &args : spy)
        if (args.at(0).toString() == name) return true;
    return false;
}

void options(const QByteArray &extra = {}) {
    qputenv("STREMIO_TV_MPV_OPTIONS", "vo=null,ao=null" + (extra.isEmpty() ? QByteArray() : "," + extra));
}
}

class TestMpv : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        QVERIFY(QFile::exists(kSample));
        // libmpv needs C number formatting; the application gets it from main().
        std::setlocale(LC_NUMERIC, "C");
        qunsetenv("STREMIO_TV_MPV_LOG");
        options();
    }
    void init() { options(); }

    void available() {
        MpvController mpv;
        QVERIFY(mpv.available());
        QVERIFY(mpv.core()->handle);
        QCOMPARE(mpv.core()->controller, &mpv);
        QCOMPARE(mpv.getProperty(QStringLiteral("idle-active")).toBool(), true);
    }

    void optionsAndProperties() {
        MpvController mpv;
        QVERIFY(mpv.available());
        mpv.setOption(QStringLiteral("mute"), true);
        mpv.setOption(QStringLiteral("volume"), 70);
        QVERIFY(support::waitFor([&] { return mpv.getProperty(QStringLiteral("volume")).toDouble() == 70.0; }));
        mpv.setOption(QStringLiteral("speed"), 1.5);
        mpv.setOption(QStringLiteral("audio-spdif"), QStringLiteral("ac3"));
        mpv.setOption(QStringLiteral("volume"), QVariant::fromValue<qlonglong>(80));
        QVERIFY(support::waitFor([&] { return mpv.getProperty(QStringLiteral("volume")).toDouble() == 80.0; }));
        QCOMPARE(mpv.getProperty(QStringLiteral("mute")).toBool(), true);
        QCOMPARE(mpv.getProperty(QStringLiteral("speed")).toDouble(), 1.5);
        QCOMPARE(mpv.getProperty(QStringLiteral("audio-spdif")).toString(), QStringLiteral("ac3"));
        QVERIFY(!mpv.getProperty(QStringLiteral("no-such-property")).isValid());
        const auto some = mpv.getProperties({QStringLiteral("speed"), QStringLiteral("no-such-property"), QStringLiteral("mute")});
        QCOMPARE(some.keys(), (QStringList{QStringLiteral("mute"), QStringLiteral("speed")}));
        // Nothing to run.
        mpv.command({});
    }

    void playsToTheEnd() {
        MpvController mpv;
        QSignalSpy loaded(&mpv, &MpvController::fileLoaded);
        QSignalSpy ended(&mpv, &MpvController::endFile);
        QSignalSpy changed(&mpv, &MpvController::propertyChanged);
        mpv.setOption(QStringLiteral("speed"), 4.0);
        mpv.command({QStringLiteral("loadfile"), kSample, QStringLiteral("replace")});
        QVERIFY(loaded.wait(10000));
        QVERIFY(hasProperty(changed, QStringLiteral("duration")));
        // Seeking and pausing flush the throttled position first.
        mpv.setOption(QStringLiteral("pause"), true);
        mpv.command({QStringLiteral("seek"), QStringLiteral("1"), QStringLiteral("absolute")});
        QVERIFY(support::waitFor([&] { return hasProperty(changed, QStringLiteral("seeking")); }));
        mpv.setOption(QStringLiteral("pause"), false);
        const auto end = waitForEnd(ended, 30000);
        QCOMPARE(end.reason, QStringLiteral("eof"));
        QVERIFY(end.error.isEmpty());
        QVERIFY(hasProperty(changed, QStringLiteral("time-pos")));
        QVERIFY(hasProperty(changed, QStringLiteral("eof-reached")) || hasProperty(changed, QStringLiteral("idle-active")));
    }

    // What the page does for release_audio, on the real thing: a paused player keeps its output
    // open, letting go of the audio track closes it, decoded or passed through, and taking the
    // track back opens it again.
    void audioOutputClosesWhilePaused_data() {
        QTest::addColumn<QString>("file");
        QTest::addColumn<QString>("spdif");
        QTest::addColumn<bool>("passthrough");
        QTest::newRow("decoded") << kSample << QString() << false;
        QTest::newRow("passthrough") << QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample-ac3.mka") << QStringLiteral("ac3,eac3,dts") << true;
    }
    void audioOutputClosesWhilePaused() {
        QFETCH(QString, file);
        QFETCH(QString, spdif);
        QFETCH(bool, passthrough);
        MpvController mpv;
        QVERIFY(!mpv.audioOpen());
        mpv.setOption(QStringLiteral("audio-spdif"), spdif);
        mpv.command({QStringLiteral("loadfile"), file});
        QVERIFY(support::waitFor([&] { return mpv.audioOpen(); }));
        const auto format = mpv.getProperty(QStringLiteral("audio-out-params")).toMap().value(QStringLiteral("format")).toString();
        QCOMPARE(format.startsWith(QStringLiteral("spdif-")), passthrough);
        // The position is what was heard, so it is below zero while the first sound is still on its way
        // out. From there libmpv does not find a lone sound track again when it is taken back.
        QVERIFY(support::waitFor([&] { return mpv.getProperty(QStringLiteral("time-pos")).toDouble() > 0.2; }));
        mpv.setOption(QStringLiteral("pause"), true);
        QVERIFY(support::waitFor([&] { return mpv.getProperty(QStringLiteral("pause")).toBool(); }));
        QTest::qWait(300);
        QVERIFY(mpv.audioOpen());
        mpv.setOption(QStringLiteral("aid"), QStringLiteral("no"));
        QVERIFY(support::waitFor([&] { return !mpv.audioOpen(); }));
        QTest::qWait(300);
        QVERIFY(!mpv.audioOpen());
        mpv.setOption(QStringLiteral("pause"), false);
        mpv.setOption(QStringLiteral("aid"), QStringLiteral("1"));
        QVERIFY(support::waitFor([&] { return mpv.audioOpen(); }));
        QCOMPARE(mpv.getProperty(QStringLiteral("audio-out-params")).toMap().value(QStringLiteral("format")).toString(), format);
    }

    // TEMPORARY: how often, and in what state, the sound does not come back.
    void soundComesBack_data() {
        QTest::addColumn<int>("before");
        QTest::addColumn<int>("after");
        QTest::newRow("as the test") << 300 << 300;
    }
    void soundComesBack() {
        QFETCH(int, before);
        QFETCH(int, after);
        int lost = 0;
        const QByteArray options = qgetenv("STREMIO_TV_MPV_OPTIONS");
        for (int round = 0; round < 40; ++round) {
            std::vector<std::unique_ptr<MpvController>> all;
            for (int i = 0; i < 20; ++i) {
                QFile::remove(QStringLiteral("/tmp/mpv-%1.log").arg(i));
                qputenv("STREMIO_TV_MPV_OPTIONS", options + ",log-file=/tmp/mpv-" + QByteArray::number(i) + ".log");
                all.push_back(std::make_unique<MpvController>());
                all.back()->setOption(QStringLiteral("audio-spdif"), QStringLiteral("ac3,eac3,dts"));
                all.back()->command({QStringLiteral("loadfile"), QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample-ac3.mka")});
            }
            qputenv("STREMIO_TV_MPV_OPTIONS", options);
            for (auto &mpv : all) support::waitFor([&] { return mpv->audioOpen(); });
            for (auto &mpv : all) support::waitFor([&] { return mpv->getProperty(QStringLiteral("time-pos")).toDouble() > 0.2; });
            for (auto &mpv : all) mpv->setOption(QStringLiteral("pause"), true);
            QTest::qWait(before);
            for (auto &mpv : all) mpv->setOption(QStringLiteral("aid"), QStringLiteral("no"));
            QTest::qWait(after);
            for (auto &mpv : all) {
                mpv->setOption(QStringLiteral("pause"), false);
                mpv->setOption(QStringLiteral("aid"), QStringLiteral("1"));
            }
            QTest::qWait(700);
            for (size_t i = 0; i < all.size(); ++i) {
                if (all[i]->audioOpen() || ++lost > 2) continue;
                qWarning() << "LOST" << round << i << all[i]->getProperties({"idle-active", "time-pos", "eof-reached", "aid", "pause", "playback-abort", "core-idle", "demuxer-cache-state"});
                QFile file(QStringLiteral("/tmp/mpv-%1.log").arg(i));
                if (file.open(QIODevice::ReadOnly)) for (const auto &line : file.readAll().split('\n').last(70)) qWarning().noquote() << line;
            }
        }
        QCOMPARE(lost, 0);
    }

    void endReasons() {
        MpvController mpv;
        QSignalSpy loaded(&mpv, &MpvController::fileLoaded);
        QSignalSpy ended(&mpv, &MpvController::endFile);

        mpv.command({QStringLiteral("loadfile"), QStringLiteral(TEST_SOURCE_DIR "/no/such/file.webm")});
        auto end = waitForEnd(ended);
        QCOMPARE(end.reason, QStringLiteral("error"));
        QVERIFY(!end.error.isEmpty());

        QTemporaryDir dir;
        QFile list(dir.filePath(QStringLiteral("list.m3u")));
        QVERIFY(list.open(QIODevice::WriteOnly));
        list.write(kSample.toUtf8() + "\n");
        list.close();
        mpv.setOption(QStringLiteral("pause"), true);
        mpv.command({QStringLiteral("loadfile"), list.fileName()});
        end = waitForEnd(ended);
        QCOMPARE(end.reason, QStringLiteral("redirect"));
        QVERIFY(loaded.wait(10000));
        mpv.command({QStringLiteral("stop")});
        end = waitForEnd(ended);
        QCOMPARE(end.reason, QStringLiteral("stop"));

        mpv.command({QStringLiteral("loadfile"), kSample});
        QVERIFY(loaded.wait(10000));
        // Not a command the UI may send: straight to libmpv.
        const char *quit[] = {"quit", nullptr};
        QVERIFY(mpv_command_async(mpv.core()->handle, 0, quit) >= 0);
        end = waitForEnd(ended);
        QCOMPARE(end.reason, QStringLiteral("quit"));
        // After the shutdown event the controller takes no more events.
        QTest::qWait(200);
        QVERIFY(ended.isEmpty());
    }

    // The web UI reaches command() and setOption() over the web channel. libmpv also runs
    // programs, writes files and opens command sockets; none of that may be reachable.
    void onlyPlaybackIsReachable() {
        MpvController mpv;
        QVERIFY(mpv.available());
        QTemporaryDir dir;
        const QString ran = dir.filePath(QStringLiteral("ran"));
        const QString socket = dir.filePath(QStringLiteral("ipc"));
        const QString shot = dir.filePath(QStringLiteral("shot.png"));
        QTest::ignoreMessage(QtWarningMsg, "Refusing mpv command run");
        mpv.command({QStringLiteral("run"), QStringLiteral("/bin/sh"), QStringLiteral("-c"),
                     QStringLiteral("touch \"$0\""), ran});
        QTest::ignoreMessage(QtWarningMsg, "Refusing mpv command subprocess");
        mpv.command({QStringLiteral("subprocess"), QStringLiteral("touch"), ran});
        QTest::ignoreMessage(QtWarningMsg, "Refusing mpv command screenshot-to-file");
        mpv.command({QStringLiteral("screenshot-to-file"), shot});
        QTest::ignoreMessage(QtWarningMsg, "Refusing to set mpv property input-ipc-server");
        mpv.setOption(QStringLiteral("input-ipc-server"), socket);
        // A playback command with options appended past the ones the UI uses.
        QTest::ignoreMessage(QtWarningMsg, "Refusing mpv command loadfile");
        mpv.command({QStringLiteral("loadfile"), kSample, QStringLiteral("replace"), QStringLiteral("-1"),
                     QStringLiteral("input-ipc-server=") + socket});
        // What the UI does use still works, after everything above was handled.
        mpv.setOption(QStringLiteral("pause"), true);
        QVERIFY(support::waitFor([&] { return mpv.getProperty(QStringLiteral("pause")).toBool(); }));
        QTest::qWait(500);
        QVERIFY(!QFile::exists(ran));
        QVERIFY(!QFile::exists(socket));
        QVERIFY(!QFile::exists(shot));
        QVERIFY(mpv.getProperty(QStringLiteral("input-ipc-server")).toString().isEmpty());
        QVERIFY(mpv.getProperty(QStringLiteral("idle-active")).toBool());
    }

    // On the main thread, which may be the one that draws.
    void neverWaitsForTheVideoOutput() {
        MpvController mpv;
        QTest::ignoreMessage(QtWarningMsg, "Refusing to wait for the video output for mpv property vo-passes");
        QVERIFY(!mpv.ownProperty(QStringLiteral("vo-passes")).isValid());
        QTest::ignoreMessage(QtWarningMsg, "Refusing to wait for the video output for mpv property vo-passes/fresh");
        QVERIFY(!mpv.getProperty(QStringLiteral("vo-passes/fresh")).isValid());
        QTest::ignoreMessage(QtWarningMsg, "Refusing to wait for the video output for mpv property display-names");
        QCOMPARE(mpv.getProperties({QStringLiteral("display-names"), QStringLiteral("pause")}).keys(), QStringList{QStringLiteral("pause")});
    }

    void invalidOptionIsIgnored() {
        options("no-such-option=1,loop-file=inf");
        QTest::ignoreMessage(QtWarningMsg, "Ignoring invalid mpv option no-such-option=1");
        MpvController mpv;
        QVERIFY(mpv.available());
        QCOMPARE(mpv.getProperty(QStringLiteral("loop-file")).toString(), QStringLiteral("inf"));
    }

    void failedInitialisation() {
        // Encoding into a file whose format nothing knows: mpv_initialize gives up.
        options("o=/nonexistent/out.badext,of=no-such-format");
        QTest::ignoreMessage(QtWarningMsg, "mpv_initialize failed");
        MpvController mpv;
        QVERIFY(!mpv.available());
        expectInert(mpv);
    }

    // libmpv refuses to start unless numbers are formatted the C way.
    void nonCNumberLocale() {
        const char *set = std::setlocale(LC_NUMERIC, "en_US.UTF-8");
        if (!set) set = std::setlocale(LC_NUMERIC, "de_DE.UTF-8");
        REQUIRE(set, "needs the en_US.UTF-8 locale");
        QTest::ignoreMessage(QtWarningMsg, "mpv_create failed");
        MpvController mpv;
        std::setlocale(LC_NUMERIC, "C");
        QVERIFY(!mpv.available());
        expectInert(mpv);
    }

    void itemFollowsItsController() {
        auto *first = new MpvController;
        MpvController second;
        {
            MpvItem item;
            QSignalSpy changed(&item, &MpvItem::controllerChanged);
            QVERIFY(!item.core());
            item.setController(first);
            QCOMPARE(item.controller(), first);
            QCOMPARE(first->core()->item, &item);
            item.setController(first);
            QCOMPARE(changed.count(), 1);
            item.setController(&second);
            QVERIFY(!first->core()->item);
            QCOMPARE(second.core()->item, &item);
            item.setController(nullptr);
            QVERIFY(!item.core());
            QVERIFY(!second.core()->item);
            QCOMPARE(changed.count(), 3);
            item.setController(first);
            // The controller goes first; the item keeps the core alive.
            const auto core = first->core();
            delete first;
            QVERIFY(!item.controller());
            QCOMPARE(item.core(), core);
            QVERIFY(core->handle);
            QVERIFY(!core->controller);
            QCOMPARE(core->item, &item);
        }
        // The item went first.
        MpvItem other;
        other.setController(&second);
        QCOMPARE(second.core()->item, &other);
    }

private:
    void expectInert(MpvController &mpv) {
        QSignalSpy changed(&mpv, &MpvController::propertyChanged);
        mpv.command({QStringLiteral("loadfile"), kSample});
        mpv.setOption(QStringLiteral("pause"), true);
        QVERIFY(!mpv.getProperty(QStringLiteral("pause")).isValid());
        QVERIFY(mpv.getProperties({QStringLiteral("pause")}).isEmpty());
        QMetaObject::invokeMethod(&mpv, "processEvents");
        QTest::qWait(100);
        QVERIFY(changed.isEmpty());
    }
};

QTEST_MAIN(TestMpv)
#include "tst_mpv.moc"
