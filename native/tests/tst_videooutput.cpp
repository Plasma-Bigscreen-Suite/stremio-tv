// VideoOutput's walk between the window and the HDR surface: a real libmpv that outputs nothing
// (vo=null), a window that never draws, and doubles for the item and the surface that answer,
// or do not, as a test says.
#include "videooutput.h"
#include "support.h"
#include <QGuiApplication>
#include <QPlatformSurfaceEvent>
#include <QSignalSpy>
#include <clocale>

namespace {
const QString kHdr = QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample-hdr10.mkv");
const QString kDolby = QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample-dv5.mkv");
const QString kSdr = QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample.webm");

struct Item : MpvItem {
    QList<Mode> modes;
    bool answers = true;
    void setMode(Mode mode) override {
        if (mode == this->mode()) return;
        const bool returning = this->mode() == Mode::Release;
        MpvItem::setMode(mode);
        modes << mode;
        if (!answers) return;
        if (mode == Mode::Release) QMetaObject::invokeMethod(this, &MpvItem::contextReleased, Qt::QueuedConnection);
        else if (returning) QMetaObject::invokeMethod(this, &MpvItem::contextReady, Qt::QueuedConnection);
    }
};

struct Script {
    QString failsAtOnce;
    bool ready = true, shows = true;
};

struct Surface : HdrSurface {
    Script script;
    Surface(const HdrSurfaceConfig &config, Script s) : HdrSurface(config), script(std::move(s)) {}
    void run() override {
        if (!script.failsAtOnce.isEmpty()) {
            emit failed(script.failsAtOnce);
            return;
        }
        if (script.ready) emit ready();
        if (!script.shows) return;
        msleep(200); // the video is put back first
        emit firstFrame();
    }
};

struct Rig {
    QString missing;
    bool appliesDolbyVision = true;
    Script script;
    QList<HdrSurfaceConfig> made;
    QPointer<HdrSurface> surface;
    QQuickWindow window;
    MpvController mpv;
    Item item;
    QSignalSpy loaded {&mpv, &MpvController::fileLoaded};
    QSignalSpy ended {&mpv, &MpvController::endFile};
    QSignalSpy changed {&mpv, &MpvController::propertyChanged};
    std::unique_ptr<VideoOutput> output;

    void build(int stepMs = 2000, int firstFrameMs = 5000) {
        VideoOutput::Platform platform;
        platform.missing = [this] { return missing; };
        platform.surface = [this](QQuickWindow *, HdrSurfaceConfig config) {
            made << config;
            return surface = new Surface(config, script);
        };
        platform.output = [](QQuickWindow *) { return QSize(1280, 720); };
        platform.appliesDolbyVision = appliesDolbyVision;
        platform.stepMs = stepMs;
        platform.firstFrameMs = firstFrameMs;
        window.resize(640, 360);
        output = std::make_unique<VideoOutput>(platform);
        output->setController(&mpv);
        output->setItem(&item);
        output->setWindow(&window);
    }
    void load(const QString &file) { mpv.command({QStringLiteral("loadfile"), file, QStringLiteral("replace")}); }
    QString said(const char *key) { return output->diagnostics().value(QLatin1String(key)).toString(); }
    bool settles(const char *key, const QString &value, int ms = 10000) {
        return support::waitFor([&] { return said(key) == value; }, ms);
    }
    QString option(const char *name) { return mpv.getProperty(QLatin1String(name)).toString(); }
    bool plays() { // the clock runs
        const double from = mpv.getProperty(QStringLiteral("time-pos")).toDouble();
        return support::waitFor([&] {
            const auto now = mpv.getProperty(QStringLiteral("time-pos"));
            return now.isValid() && now.toDouble() != from && !mpv.getProperty(QStringLiteral("pause")).toBool();
        }, 10000);
    }
    bool toldPaused() {
        for (const auto &args : changed)
            if (args.at(0).toString() == QLatin1String("pause") && args.at(1).toBool()) return true;
        return false;
    }
};
using Mode = MpvItem::Mode;
}

class TestVideoOutput : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        QVERIFY(QFile::exists(kHdr));
        std::setlocale(LC_NUMERIC, "C");
        qputenv("STREMIO_TV_MPV_OPTIONS", "vo=null,ao=null,hwdec=no,loop-file=inf");
    }

    void hdrGoesToItsSurface() {
        Rig rig;
        rig.build();
        QCOMPARE(rig.output->controller(), &rig.mpv);
        QCOMPARE(rig.output->item(), &rig.item);
        QCOMPARE(rig.output->window(), &rig.window);
        QCOMPARE(rig.output->mode(), QStringLiteral("auto"));
        QSignalSpy active(rig.output.get(), &VideoOutput::hdrActiveChanged);
        rig.changed.clear();
        rig.load(kHdr);
        QVERIFY(rig.settles("path", QStringLiteral("hdr-surface")));
        QVERIFY(rig.output->hdrActive());
        QCOMPARE(active.count(), 1);
        QCOMPARE(rig.said("range"), QStringLiteral("HDR10"));
        QVERIFY(rig.said("fallback").isEmpty());
        // Nothing was drawn in the window meanwhile, and nobody heard of the pause.
        QCOMPARE(rig.item.modes, (QList<Mode>{Mode::Hold, Mode::Release}));
        QCOMPARE(rig.made.size(), 1);
        QCOMPARE(rig.made.first().logicalSize, QSizeF(640, 360));
        QCOMPARE(rig.made.first().range.maxLuminance, 1000.0);
        QCOMPARE(rig.option("vid"), QStringLiteral("1"));
        QVERIFY(rig.plays());
        QVERIFY(!rig.toldPaused());

        // A new size reaches the surface; other events pass.
        QResizeEvent resize({800, 450}, {640, 360});
        QCoreApplication::sendEvent(&rig.window, &resize);

        // The next file, right away: back to the window before it opens.
        rig.load(kSdr);
        QVERIFY(rig.settles("range", QStringLiteral("SDR")));
        QVERIFY(!rig.output->hdrActive());
        QVERIFY(!rig.surface);
        QVERIFY(support::waitFor([&] { return rig.item.modes.last() == Mode::Draw; }));
        QVERIFY(rig.said("fallback").isEmpty());
        QVERIFY(rig.plays());

        // And after a stop.
        rig.load(kHdr);
        QVERIFY(rig.settles("path", QStringLiteral("hdr-surface")));
        rig.mpv.command({QStringLiteral("stop")});
        QVERIFY(rig.settles("path", QStringLiteral("embedded")));
        QVERIFY(support::waitFor([&] { return rig.item.modes.last() == Mode::Draw; }));
        QVERIFY(support::waitFor([&] { return rig.option("vid") == QLatin1String("auto"); }));
    }

    // Profile 5 looks right only with its metadata applied: on the surface where mpv does that,
    // else in the window as before.
    void dolbyVisionProfile5() {
        {
            Rig rig;
            rig.build();
            rig.load(kDolby);
            QVERIFY(rig.settles("path", QStringLiteral("hdr-surface")));
            QCOMPARE(rig.said("range"), QStringLiteral("DV P5"));
            QVERIFY(rig.said("fallback").isEmpty());
            QCOMPARE(rig.made.first().range.transfer, StreamRange::Pq);
            QCOMPARE(qRound(rig.made.first().range.maxLuminance), 1001); // from the metadata
            QVERIFY(rig.plays());
        }
        {
            Rig rig;
            rig.appliesDolbyVision = false;
            rig.build();
            rig.load(kDolby);
            QVERIFY(rig.settles("fallback", QStringLiteral("Dolby Vision profile 5 is not supported in HDR")));
            QCOMPARE(rig.said("path"), QStringLiteral("embedded"));
            QVERIFY(rig.made.isEmpty());
            QVERIFY(rig.plays());
        }
    }

    void pauseSurvivesTheChange() {
        Rig rig;
        rig.build();
        rig.mpv.setOption(QStringLiteral("pause"), false);
        rig.load(kHdr);
        QVERIFY(support::waitFor([&] { return !rig.made.isEmpty(); }, 10000));
        // The page pauses in the middle of it.
        rig.changed.clear();
        rig.mpv.setOption(QStringLiteral("pause"), true);
        QVERIFY(rig.toldPaused());
        QVERIFY(rig.settles("path", QStringLiteral("hdr-surface")));
        rig.mpv.setOption(QStringLiteral("pause"), true); // while the hold is let go
        QTest::qWait(300);
        QVERIFY(rig.mpv.getProperty(QStringLiteral("pause")).toBool());
        rig.mpv.setOption(QStringLiteral("pause"), false);
        QVERIFY(rig.plays());
        rig.mpv.holdPause(false); // nothing held
    }

    void staysInTheWindow() {
        {
            Rig rig;
            rig.build();
            rig.output->setMode(QStringLiteral("off"));
            rig.load(kHdr);
            QVERIFY(rig.settles("fallback", QStringLiteral("HDR is off in Settings")));
            QCOMPARE(rig.said("range"), QStringLiteral("HDR10"));
            QVERIFY(rig.item.modes.isEmpty());
            QVERIFY(rig.plays());
        }
        {
            Rig rig;
            rig.missing = QStringLiteral("no colours here");
            rig.build();
            rig.load(kHdr);
            QVERIFY(rig.settles("fallback", QStringLiteral("no colours here")));
            QVERIFY(rig.item.modes.isEmpty());
        }
        {
            Rig rig;
            rig.build();
            rig.output->setItem(nullptr);
            rig.output->setWindow(nullptr);
            rig.load(kHdr);
            QVERIFY(rig.settles("fallback", QStringLiteral("no window")));
        }
    }

    // Whatever goes wrong, the title plays in the window, and the page can say why.
    void fallsBack_data() {
        QTest::addColumn<QString>("fails");
        QTest::addColumn<bool>("ready");
        QTest::addColumn<bool>("shows");
        QTest::addColumn<bool>("lets_go");
        QTest::addColumn<QString>("reason");
        QTest::newRow("surface refused") << "broken" << true << true << true << "broken";
        QTest::newRow("surface silent") << "" << false << false << true << "the HDR surface was not ready in time";
        QTest::newRow("no picture") << "" << true << false << true << "no picture reached the HDR surface";
        QTest::newRow("window hidden") << "" << true << true << false << "the window did not let go of the video";
    }
    void fallsBack() {
        QFETCH(QString, fails);
        QFETCH(bool, ready);
        QFETCH(bool, shows);
        QFETCH(bool, lets_go);
        QFETCH(QString, reason);
        Rig rig;
        rig.script = {fails, ready, shows};
        rig.item.answers = lets_go;
        rig.build(300, 500);
        QTest::ignoreMessage(QtWarningMsg, qPrintable(QStringLiteral("HDR surface: %1, showing the video as SDR").arg(reason)));
        rig.load(kHdr);
        QVERIFY(rig.settles("fallback", reason));
        QVERIFY(support::waitFor([&] { return rig.item.modes.last() == Mode::Draw; }));
        QCOMPARE(rig.said("path"), QStringLiteral("embedded"));
        QVERIFY(rig.plays());
        QCOMPARE(rig.option("vid"), QStringLiteral("1"));
    }

    void failsWhilePlaying() {
        Rig rig;
        rig.build();
        rig.load(kHdr);
        QVERIFY(rig.settles("path", QStringLiteral("hdr-surface")));
        QTest::ignoreMessage(QtWarningMsg, "HDR surface: lost it, showing the video as SDR");
        emit rig.surface->failed(QStringLiteral("lost it"));
        QVERIFY(support::waitFor([&] { return rig.item.modes.last() == Mode::Draw; }));
        QCOMPARE(rig.said("fallback"), QStringLiteral("lost it"));
        QVERIFY(rig.plays());
        QVERIFY(rig.ended.isEmpty());
    }

    void windowGoesAway() {
        Rig rig;
        rig.build();
        QPlatformSurfaceEvent created(QPlatformSurfaceEvent::SurfaceCreated);
        QCoreApplication::sendEvent(&rig.window, &created);
        QPlatformSurfaceEvent gone(QPlatformSurfaceEvent::SurfaceAboutToBeDestroyed);
        QCoreApplication::sendEvent(&rig.window, &gone); // nothing on it
        rig.load(kHdr);
        QVERIFY(rig.settles("path", QStringLiteral("hdr-surface")));
        QTest::ignoreMessage(QtWarningMsg, "HDR surface: the window went away, showing the video as SDR");
        QCoreApplication::sendEvent(&rig.window, &gone);
        QVERIFY(!rig.surface);
        QVERIFY(!rig.output->hdrActive());
    }

    // mpv is stuck and never takes its video track off.
    void playerDoesNotAnswer() {
        Rig rig;
        rig.build(300);
        rig.mpv.setObserver([&](const mpv_event &event) {
            if (event.event_id != MPV_EVENT_SET_PROPERTY_REPLY) rig.output->onMpvEvent(event);
        });
        QTest::ignoreMessage(QtWarningMsg, "HDR surface: the player did not answer, showing the video as SDR");
        rig.load(kHdr);
        QVERIFY(rig.settles("fallback", QStringLiteral("the player did not answer")));
        QVERIFY(support::waitFor([&] { return rig.option("vid") == QLatin1String("1"); }));
        QVERIFY(rig.plays());
    }

    // The window is hidden and draws nothing: the next file opens all the same.
    void windowDoesNotReturn() {
        Rig rig;
        rig.build(300);
        rig.load(kHdr);
        QVERIFY(rig.settles("path", QStringLiteral("hdr-surface")));
        rig.item.answers = false;
        rig.load(kSdr);
        QVERIFY(rig.settles("range", QStringLiteral("SDR")));
        QVERIFY(support::waitFor([&] { return rig.item.modes.last() == Mode::Draw; }));
        QVERIFY(rig.plays());
    }

    void outsideWayland() {
        QCOMPARE(VideoOutput::defaultPlatform().missing(), QStringLiteral("not on Wayland"));
        VideoOutput::prepareWindows();
        QVERIFY(!QQuickWindow::hasDefaultAlphaBuffer());
        VideoOutput output;
        MpvController mpv;
        output.setController(&mpv);
        output.setController(&mpv);
        output.setController(nullptr);
        QCOMPARE(output.diagnostics().value(QStringLiteral("range")).toString(), QStringLiteral("SDR"));
    }
};

QTEST_MAIN(TestVideoOutput)
#include "tst_videooutput.moc"
