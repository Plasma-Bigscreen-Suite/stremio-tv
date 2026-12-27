// HdrSurface against a compositor of the test's own (fakecompositor.h), with a real libmpv
// drawing test/lib/sample-hdr10.mkv through Mesa's software renderer.
#include "hdrsurface.h"
#include "mpvcontroller.h"
#include "mpvrenderer.h"
#include "fakecompositor.h"
#include "support.h"
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <QGuiApplication>
#include <QSignalSpy>
#include <clocale>
#include <memory>
#include <wayland-client.h>

namespace {
const QString kSample = QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample-hdr10.mkv");

// The app's side of the connection: what Qt has in the real shell.
struct Client {
    FakeCompositor &server;
    wl_display *display;
    wl_registry *registry;
    wl_compositor *compositor = nullptr;
    wl_surface *parent = nullptr;

    explicit Client(FakeCompositor &fake) : server(fake) {
        display = server.start();
        registry = wl_display_get_registry(display);
        static const wl_registry_listener listener = {
            [](void *self, wl_registry *r, uint32_t name, const char *interface, uint32_t) {
                if (QByteArray(interface) == "wl_compositor")
                    static_cast<Client *>(self)->compositor =
                        static_cast<wl_compositor *>(wl_registry_bind(r, name, &wl_compositor_interface, 4));
            },
            [](void *, wl_registry *, uint32_t) {},
        };
        wl_registry_add_listener(registry, &listener, this);
        wl_display_roundtrip(display);
        parent = wl_compositor_create_surface(compositor);
    }
    ~Client() {
        eglTerminate(eglGetPlatformDisplay(EGL_PLATFORM_WAYLAND_KHR, display, nullptr));
        wl_surface_destroy(parent);
        wl_compositor_destroy(compositor);
        wl_registry_destroy(registry);
        wl_display_disconnect(display);
    }
};

StreamRange hdr10() {
    StreamRange range;
    range.transfer = StreamRange::Pq;
    range.minLuminance = 0.005;
    range.maxLuminance = 1000;
    range.maxCll = 900;
    range.maxFall = 300;
    range.hasPrimaries = true;
    range.primaries = {0.68, 0.32, 0.265, 0.69, 0.15, 0.06, 0.3127, 0.329};
    return range;
}

// A surface, what it says, and a player for it.
struct Rig {
    Client client;
    MpvController mpv;
    std::unique_ptr<HdrSurface> surface;
    std::unique_ptr<QSignalSpy> ready, shown, failed;

    explicit Rig(FakeCompositor &fake) : client(fake) {}
    HdrSurfaceConfig config() {
        HdrSurfaceConfig c;
        c.display = client.display;
        c.parent = client.parent;
        c.mpv = mpv.core()->handle;
        c.range = hdr10();
        c.output = HdrSurface::outputPixels(client.display, QStringLiteral("TEST-1"));
        c.logicalSize = {569, 320};
        c.scale = 2.25;
        return c;
    }
    void start(const HdrSurfaceConfig &c) {
        surface = std::make_unique<HdrSurface>(c);
        ready = std::make_unique<QSignalSpy>(surface.get(), &HdrSurface::ready);
        shown = std::make_unique<QSignalSpy>(surface.get(), &HdrSurface::firstFrame);
        failed = std::make_unique<QSignalSpy>(surface.get(), &HdrSurface::failed);
        surface->start();
    }
    void start() { start(config()); }
    bool plays(const QString &file = kSample) {
        if (!support::waitFor([&] { return !ready->isEmpty() || !failed->isEmpty(); }, 15000) || ready->isEmpty()) return false;
        mpv.command({QStringLiteral("loadfile"), file});
        return support::waitFor([&] { return !shown->isEmpty(); }, 15000);
    }
    QString failure(int ms = 15000) {
        support::waitFor([&] { return !failed->isEmpty(); }, ms);
        return failed->isEmpty() ? QStringLiteral("<none>") : failed->first().at(0).toString();
    }
    QString option(const char *name) { return mpv.getProperty(QLatin1String(name)).toString(); }
};
}

class TestHdrSurface : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        QVERIFY(QFile::exists(kSample));
        std::setlocale(LC_NUMERIC, "C");
        qputenv("LIBGL_ALWAYS_SOFTWARE", "1");
        // As in native/dev/weston-env.sh: the simple path through Mesa's software renderer.
        qputenv("STREMIO_TV_MPV_OPTIONS", "ao=null,hwdec=no,loop-file=inf,fbo-format=rgba8,dither-depth=no,"
                                          "scale=bilinear,cscale=bilinear,dscale=bilinear");
    }

    void missingFeatures() {
        { FakeCompositor fake; Client c(fake); QCOMPARE(HdrSurface::missingFeature(c.display), QString()); }
        {
            FakeCompositor fake;
            fake.colors = false;
            Client c(fake);
            QCOMPARE(HdrSurface::missingFeature(c.display), QStringLiteral("the compositor has no colour management"));
            QCOMPARE(HdrSurface::missingFeature(c.display, true), QString());
        }
        {
            FakeCompositor fake;
            fake.pq = false;
            Client c(fake);
            QCOMPARE(HdrSurface::missingFeature(c.display), QStringLiteral("the compositor does not take BT.2020 PQ surfaces"));
        }
        {
            FakeCompositor fake;
            fake.viewporter = false;
            Client c(fake);
            QCOMPARE(HdrSurface::missingFeature(c.display, true),
                     QStringLiteral("the compositor has no subsurfaces or viewports"));
        }
    }

    void outputResolution() {
        FakeCompositor fake;
        Client client(fake);
        QCOMPARE(HdrSurface::outputPixels(client.display, QStringLiteral("TEST-1")), QSize(1280, 720));
        QCOMPARE(HdrSurface::outputPixels(client.display, QStringLiteral("TEST-2")), QSize());
    }

    void playsHdr10() {
        FakeCompositor fake;
        Rig rig(fake);
        rig.start();
        QVERIFY2(rig.plays(), qPrintable(rig.failure(0)));

        auto seen = fake.seen();
        // Its own surface under the window's, committing on its own.
        QVERIFY(seen.requests.contains(QStringLiteral("below")));
        QVERIFY(seen.requests.contains(QStringLiteral("desync")));
        QVERIFY(seen.requests.contains(QStringLiteral("described %1").arg(WP_COLOR_MANAGER_V1_RENDER_INTENT_PERCEPTUAL)));
        // 569 x 2.25 is 1280.25: the output's own 1280 x 720, shown at the window's size.
        QCOMPARE(seen.buffer, QSize(1280, 720));
        QCOMPARE(seen.destination, QSize(569, 320));
        QVERIFY(seen.format == WL_SHM_FORMAT_XRGB2101010 || seen.format == WL_SHM_FORMAT_ARGB2101010);
        // BT.2020 PQ, mastered as the stream says but no brighter than the display shows.
        QCOMPARE(seen.image.value(QStringLiteral("transfer")), QList<int>{WP_COLOR_MANAGER_V1_TRANSFER_FUNCTION_ST2084_PQ});
        QCOMPARE(seen.image.value(QStringLiteral("primaries")), QList<int>{WP_COLOR_MANAGER_V1_PRIMARIES_BT2020});
        QCOMPARE(seen.image.value(QStringLiteral("mastering primaries")),
                 (QList<int>{680000, 320000, 265000, 690000, 150000, 60000, 312700, 329000}));
        QCOMPARE(seen.image.value(QStringLiteral("mastering luminance")), (QList<int>{50, 800}));
        QCOMPARE(seen.image.value(QStringLiteral("max cll")), QList<int>{800});
        QCOMPARE(seen.image.value(QStringLiteral("max fall")), QList<int>{300});
        // mpv draws exactly that.
        QCOMPARE(rig.option("target-trc"), QStringLiteral("pq"));
        QCOMPARE(rig.option("target-prim"), QStringLiteral("bt.2020"));
        QCOMPARE(rig.option("target-peak"), QStringLiteral("800"));
        const auto description = rig.surface->description();
        QCOMPARE(description.value(QStringLiteral("renderer")).toString(), QStringLiteral("gpu"));
        QCOMPARE(description.value(QStringLiteral("depth")).toInt(), 10);
        QCOMPARE(description.value(QStringLiteral("width")).toInt(), 1280);
        QCOMPARE(description.value(QStringLiteral("tagged")).toBool(), true);
        QCOMPARE(description.value(QStringLiteral("maxLuminance")).toInt(), 800);
        // The video runs.
        const int before = fake.seen().commits;
        QVERIFY(support::waitFor([&] { return fake.seen().commits > before + 5; }));

        // The window changes: nothing to do for the same size, another buffer for a new one.
        rig.surface->resize({569, 320}, 2.25, {1280, 720});
        rig.mpv.setOption(QStringLiteral("pause"), true);
        rig.surface->resize({400, 200}, 1, {});
        QVERIFY(support::waitFor([&] { return fake.seen().buffer == QSize(400, 200); }));
        QCOMPARE(fake.seen().destination, QSize(400, 200));
        QCOMPARE(rig.surface->description().value(QStringLiteral("width")).toInt(), 400);

        rig.mpv.command({QStringLiteral("stop")});
        rig.surface->stop();
        QVERIFY(rig.failed->isEmpty());
        wl_display_roundtrip(rig.client.display);
        QCOMPARE(fake.seen().requests.last(), QStringLiteral("subsurface gone"));
        QCOMPARE(rig.option("target-trc"), QStringLiteral("auto"));
        QCOMPARE(rig.option("target-peak"), QStringLiteral("auto"));
    }

    // Dolby Vision profile 5 comes out as the BT.2020 PQ colours it was made from: white, yellow,
    // cyan, green, magenta, red and blue of 203 and 20 cd/m², then white of 1000 cd/m².
    void appliesDolbyVision() {
        if (!hasGpuNext(mpv_client_api_version())) QSKIP("this libmpv has no gpu-next renderer in its render API");
        FakeCompositor fake;
        fake.preferred = false; // no limit from the display: nothing is tone-mapped
        Rig rig(fake);
        auto config = rig.config();
        config.range.maxLuminance = 1001;
        config.range.dolbyVisionProfile = 5;
        rig.start(config);
        QVERIFY(rig.plays(QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample-dv5.mkv")));
        QCOMPARE(rig.surface->description().value(QStringLiteral("renderer")).toString(), QStringLiteral("gpu-next"));
        const auto seen = fake.seen();
        const int on = 594, off = 365, bright = 769; // PQ, 10 bits
        const int want[8][3] = {{on, on, on}, {on, on, off}, {off, on, on}, {off, on, off},
                                {on, off, on}, {on, off, off}, {off, off, on}, {bright, bright, bright}};
        QCOMPARE(seen.pixels.size(), 8);
        for (int bar = 0; bar < 8; ++bar) {
            for (int c = 0; c < 3; ++c) {
                const int got = (seen.pixels[bar] >> (20 - 10 * c)) & 1023;
                QVERIFY2(std::abs(got - want[bar][c]) <= 12,
                         qPrintable(QStringLiteral("bar %1, colour %2: %3, not %4").arg(bar).arg(c).arg(got).arg(want[bar][c])));
            }
        }
    }

    // Nobody looks at the window, so the compositor never asks for a frame.
    void keepsGoingWhileHidden() {
        FakeCompositor fake;
        fake.asksForFrames = false;
        Rig rig(fake);
        rig.start();
        QVERIFY(rig.plays());
        const int before = fake.seen().commits;
        QVERIFY(support::waitFor([&] { return fake.seen().commits > before + 3; }));
    }

    void plainCompositors() {
        FakeCompositor fake;
        fake.tenBit = false;
        fake.mastering = false;
        fake.preferred = false;
        Rig rig(fake);
        rig.start();
        QVERIFY(rig.plays());
        QCOMPARE(rig.surface->description().value(QStringLiteral("depth")).toInt(), 8);
        // The compositor keeps its display's limits to itself: the stream's own peak.
        QCOMPARE(rig.option("target-peak"), QStringLiteral("1000"));
        QVERIFY(!fake.seen().image.contains(QStringLiteral("mastering luminance")));
    }

    void untagged() {
        FakeCompositor fake;
        fake.colors = false;
        Rig rig(fake);
        auto config = rig.config();
        config.untagged = true;
        rig.start(config);
        QVERIFY(rig.plays());
        QCOMPARE(rig.surface->description().value(QStringLiteral("tagged")).toBool(), false);
    }

    void failures() {
        {
            FakeCompositor fake;
            fake.colors = false;
            Rig rig(fake);
            rig.start();
            QCOMPARE(rig.failure(), QStringLiteral("the compositor has no colour management"));
        }
        {
            FakeCompositor fake;
            fake.answer = FakeCompositor::Refused;
            Rig rig(fake);
            rig.start();
            QCOMPARE(rig.failure(), QStringLiteral("the compositor refused the HDR image description: not today"));
        }
        {
            FakeCompositor fake;
            fake.answer = FakeCompositor::Silent;
            Rig rig(fake);
            rig.start();
            QCOMPARE(rig.failure(), QStringLiteral("the compositor did not answer the HDR image description"));
        }
        {
            // libmpv has one render context at a time.
            FakeCompositor fake;
            Rig rig(fake);
            rig.start();
            QVERIFY(support::waitFor([&] { return !rig.ready->isEmpty(); }, 15000));
            HdrSurface second(rig.config());
            QSignalSpy failed(&second, &HdrSurface::failed);
            second.start();
            QVERIFY(support::waitFor([&] { return !failed.isEmpty(); }, 15000));
            QVERIFY(failed.first().at(0).toString().startsWith(QStringLiteral("libmpv refused the HDR surface: ")));
        }
    }

    void compositorGoesAway() {
        FakeCompositor fake;
        Rig rig(fake);
        rig.start();
        QVERIFY(rig.plays());
        fake.disconnect();
        QCOMPARE(rig.failure(), QStringLiteral("drawing on the HDR surface failed"));
    }

    void opaqueRegion() {
        FakeCompositor fake;
        Client client(fake);
        HdrSurface::setOpaque(client.compositor, client.parent, true);
        HdrSurface::setOpaque(client.compositor, client.parent, false);
        wl_display_roundtrip(client.display);
        QCOMPARE(fake.seen().requests, (QStringList{QStringLiteral("opaque"), QStringLiteral("not opaque")}));
    }
};

QTEST_MAIN(TestHdrSurface)
#include "tst_hdrsurface.moc"
