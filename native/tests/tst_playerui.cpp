// PlayerUi with all that it holds: a real libmpv without an output, the display service and the
// external player of fakedisplay.h, and OpenGL from the compositor of weston-env.sh. Only the page
// is made up: a few rectangles with the number of its report, and the answers a page gives.
#include "fakedisplay.h"
#include "playerui.h"
#include "support.h"
#include <QFile>
#include <QKeyEvent>
#include <QQmlComponent>
#include <QQmlEngine>
#include <QSignalSpy>
#include <QTest>
#include <clocale>
#include <cmath>

namespace {
const QString kDolbyFile = QStringLiteral(TEST_SOURCE_DIR "/test/lib/sample-dv5.mkv");
QString kFilm;
constexpr QSize kScreen(960, 540);

const char kPage[] = R"(
import QtQuick
Item {
    id: page
    property int mark: 0
    property color bar: "red"
    property var pressed: []
    width: 640; height: 360; focus: true
    Keys.onPressed: (e) => { pressed = pressed.concat([(e.isAutoRepeat ? "*" : "+") + e.key]); e.accepted = true }
    Keys.onReleased: (e) => { pressed = pressed.concat(["-" + e.key]); e.accepted = true }
    Repeater {
        model: 16
        Rectangle { required property int index; y: index * 4; width: 4; height: 4; color: page.mark & (1 << (15 - index)) ? "white" : "black" }
    }
    Rectangle { x: 100; y: 200; width: 200; height: 60; color: page.bar }
}
)";

// As ui/js/picture.js answers, by docs/dv-player-ui-interface.md.
struct Page : QObject {
    PictureChannel channel;
    std::unique_ptr<QQuickItem> item;
    QStringList heard;
    bool answers = true, ready = true, focused = true, reports = true;
    double opacity = 1;
    int mark = 0, taken = 0;

    explicit Page(QQmlEngine *engine) {
        QQmlComponent component(engine);
        component.setData(kPage, {});
        item.reset(qobject_cast<QQuickItem *>(component.create()));
        connect(&channel, &PictureChannel::stateChanged, this, [this](const QVariantMap &state) {
            const QString now = state.value("on").toBool() ? "on" : "off";
            if (heard.isEmpty() || heard.last() != now) heard << now;
            if (on()) report();
        });
        connect(&channel, &PictureChannel::ping, this, [this](int n) {
            if (answers) channel.pong(n, {{"ready", ready && on()}, {"focused", focused}, {"visible", true}, {"scale", scale()}, {"mark", mark}});
        });
        connect(&channel, &PictureChannel::resync, this, [this] { heard << "resync"; report(); });
        connect(&channel, &PictureChannel::taken, this, [this](int mark) { taken = mark; });
    }
    bool on() const { return channel.state().value("on").toBool(); }
    double scale() const { return channel.state().value("scale").toDouble(); }
    QVariantList box(double x, double y, double w, double h) const {
        return {qRound(x * scale()), qRound(y * scale()), qRound(w * scale()), qRound(h * scale())};
    }
    void report() {
        if (!reports) return;
        item->setProperty("mark", ++mark);
        const QVariantList bar = box(100, 200, 200, 60);
        channel.report({{"mark", mark}, {"markAt", QVariantMap{{"x", 0}, {"y", 0}, {"cell", int(std::floor(4 * scale()))}}},
                        {"layers", QVariantList{QVariantMap{{"id", "bottom"}, {"kind", "bottom"}, {"z", -890}, {"rect", bar}, {"opacity", opacity},
                                                            {"fade", 0}, {"dirty", QVariantList{QVariant(bar)}}}}}});
    }
    void paint(const QColor &colour) {
        item->setProperty("bar", colour);
        report();
    }
    QStringList pressed() const { return item->property("pressed").toStringList(); }
};

ExternalPlayer::Times quick() {
    ExternalPlayer::Times times;
    times.settle = 50;
    times.start = 10 * 1000;
    times.answer = 300;
    times.end = 600;
    times.probe = 5 * 1000;
    return times;
}
PlayerUi::Times brisk() { return {100, 500, 300, 500, 20}; }

struct Rig {
    QQmlEngine engine;
    FakeDisplay display;
    MpvController mpv;
    BridgeControl control;
    ExternalPlayer external{quick()};
    Page page{&engine};
    QStringList order;
    QQuickWindow window;
    PlayerUi ui{brisk()};
    QSignalSpy keys{&external, &ExternalPlayer::keyPressed};
    FakeDvPlayer &player = display.player;

    explicit Rig(QSize size = {640, 360}) {
        player.screen = kScreen;
        player.silenceMs = 600;
        QObject::connect(&control, &BridgeControl::requested, &control, [this](const QVariantMap &request) {
            if (request.value("command") == "play") mpv.setOption("pause", false);
            control.complete(request.value("id").toString(), {{"ok", true}});
        });
        QObject::connect(&mpv, &MpvController::propertyChanged, &window, [this](const QString &name, const QVariant &value) {
            if (name == "exclusive-display") order << (value.toBool() ? "taken" : "back");
        });
        QObject::connect(page.item.get(), &QQuickItem::windowChanged, &window, [this](QQuickWindow *now) {
            if (now) order << (now == &window ? "home" : "away");
        });
        QObject::connect(&page.channel, &PictureChannel::stateChanged, &window, [this] {
            const QString now = page.on() ? "on" : "off";
            if (order.isEmpty() || order.last() != now) order << now;
        });
        window.resize(size);
        page.item->setParentItem(window.contentItem());
        window.show();
        QTest::qWaitForWindowExposed(&window);
        order.clear();
        control.setPlayer(&mpv);
        control.setReady(true);
        external.setControl(&control);
        external.setPlayer(&mpv);
        ui.setPlayer(&external);
        ui.setChannel(&page.channel);
        ui.setView(page.item.get());
    }
    void open(const QString &url) {
        mpv.command({"loadfile", url, "replace"});
        mpv.setOption("pause", false);
    }
    bool outside() { return support::waitFor([this] { return external.held() && player.state == "playing"; }, 15000); }
    bool away() const { return page.item->window() != &window; }
    bool leading() { return support::waitFor([this] { return ui.isLeading() && player.forward; }, 8000); }
    QColor shown() const { return player.picture().pixelColor(300, 345); }
    bool shows(const QColor &colour) { return support::waitFor([&] { return shown() == colour; }); }
    bool home() { return support::waitFor([this] { return !external.held() && !away(); }); }
};
}

class TestPlayerUi : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        QVERIFY2(qEnvironmentVariableIsSet("DBUS_SESSION_BUS_ADDRESS"), "run under dbus-run-session");
        std::setlocale(LC_NUMERIC, "C");
        qunsetenv("STREMIO_TV_MPV_LOG");
        qputenv("STREMIO_TV_MPV_OPTIONS", "vo=null,ao=null");
        QQuickWindow::setGraphicsApi(QSGRendererInterface::OpenGL);
        files_ = std::make_unique<support::FileServer>();
        kFilm = files_->url(kDolbyFile);
    }
    void init() {
        qputenv("QSG_RENDER_LOOP", "basic");
        qunsetenv("STREMIO_TV_PLAYER_UI");
    }
    void cleanupTestCase() { files_.reset(); }

    // ---- whether at all ----

    void isWanted_data() {
        QTest::addColumn<QByteArray>("loop");
        QTest::addColumn<QByteArray>("said");
        QTest::addColumn<bool>("wanted");
        QTest::newRow("as Qt likes it") << QByteArray() << QByteArray() << false;
        QTest::newRow("threaded") << QByteArray("threaded") << QByteArray() << false;
        QTest::newRow("one thread") << QByteArray("basic") << QByteArray() << true;
        QTest::newRow("turned off") << QByteArray("basic") << QByteArray("off") << false;
        QTest::newRow("turned on") << QByteArray() << QByteArray("on") << true;
    }
    void isWanted() {
        QFETCH(QByteArray, loop);
        QFETCH(QByteArray, said);
        QFETCH(bool, wanted);
        if (loop.isEmpty()) qunsetenv("QSG_RENDER_LOOP");
        else qputenv("QSG_RENDER_LOOP", loop);
        if (!said.isEmpty()) qputenv("STREMIO_TV_PLAYER_UI", said);
        QCOMPARE(PlayerUi::isWanted(), wanted);
    }
    void renderLoop() {
        qunsetenv("QSG_RENDER_LOOP");
        qunsetenv("STREMIO_TV_RENDER_LOOP");
        PlayerUi::chooseRenderLoop();
        QVERIFY(!qEnvironmentVariableIsSet("QSG_RENDER_LOOP"));
        qputenv("STREMIO_TV_RENDER_LOOP", "basic");
        PlayerUi::chooseRenderLoop();
        QCOMPARE(qgetenv("QSG_RENDER_LOOP"), QByteArray("basic"));
        qputenv("STREMIO_TV_RENDER_LOOP", "threaded");
        PlayerUi::chooseRenderLoop();
        QCOMPARE(qgetenv("QSG_RENDER_LOOP"), QByteArray("basic"));
        qunsetenv("STREMIO_TV_RENDER_LOOP");
    }

    // As before there was any of this.
    void notWanted_data() {
        QTest::addColumn<bool>("off");
        QTest::newRow("turned off") << true;
        QTest::newRow("a player without pictures") << false;
    }
    void notWanted() {
        QFETCH(bool, off);
        if (off) qputenv("STREMIO_TV_PLAYER_UI", "off");
        Rig rig;
        rig.player.takesPictures = off;
        rig.open(kFilm);
        QVERIFY(rig.outside());
        rig.player.key("KEY_UP");
        QTRY_COMPARE(rig.keys.count(), 1);
        QTest::qWait(400);
        QVERIFY(!rig.away() && !rig.page.on() && !rig.player.forward);
        QCOMPARE(rig.player.batches.size() + rig.player.alives, 0);
        QVERIFY(rig.player.last("set").isEmpty());
        rig.player.home();
        QVERIFY(rig.home());
        QCOMPARE(rig.order, (QStringList{"taken", "back"}));
    }

    void itsProperties() {
        ExternalPlayer external;
        PictureChannel channel;
        PlayerUi ui;
        QSignalSpy changed(&ui, &PlayerUi::changed);
        for (int i = 0; i < 2; ++i) ui.setPlayer(&external);
        ui.setChannel(&channel);
        ui.setView(nullptr);
        QCOMPARE(changed.count(), 3);
        QCOMPARE(ui.player(), &external);
        QCOMPARE(ui.channel(), &channel);
        QCOMPARE(ui.view(), nullptr);
        // Nobody listens yet, or not any more.
        channel.report({});
        channel.pong(1, {});
        ui.setPlayer(nullptr);
        channel.report({});
        ui.setChannel(nullptr);
        QCOMPARE(ui.player(), nullptr);
        PictureChannel alone;
        alone.report({});
        alone.pong(1, {});
    }

    void withoutAPage() {
        Rig rig;
        rig.ui.setView(nullptr);
        rig.open(kFilm);
        QVERIFY(rig.outside());
        QTest::qWait(200);
        QVERIFY(!rig.page.on());
    }

    // ---- a film ----

    void theWholeWay() {
        Rig rig;
        rig.open(kFilm);
        QVERIFY(rig.leading());
        QVERIFY(rig.away());
        QCOMPARE(rig.order, (QStringList{"taken", "away", "on"}));
        QCOMPARE(rig.page.channel.state().value("width").toInt(), 960);
        QCOMPARE(rig.page.channel.state().value("height").toInt(), 540);
        QCOMPARE(rig.page.scale(), 1.5);
        QVERIFY(rig.shows(Qt::red));
        QCOMPARE(rig.player.picture().pixelColor(149, 300), QColor(Qt::black));
        QCOMPARE(rig.player.picture().pixelColor(150, 300), QColor(Qt::red));
        rig.page.paint(Qt::green);
        QVERIFY(rig.shows(Qt::green));

        rig.player.key("KEY_OK");
        rig.player.key("KEY_OK", false, "up");
        QTRY_COMPARE(rig.page.pressed(), (QStringList{QStringLiteral("+%1").arg(Qt::Key_Return), QStringLiteral("-%1").arg(Qt::Key_Return)}));
        // By one way only. What the player did itself is not for the page.
        rig.player.key("KEY_PLAYPAUSE", true);
        QTest::qWait(100);
        QCOMPARE(rig.keys.count(), 0);
        QCOMPARE(rig.page.pressed().size(), 2);
        QVERIFY(rig.player.alives > 0);

        // The display is back before the desktop has an output.
        bool output = false;
        const auto hasOutput = rig.ui.hasOutput;
        rig.ui.hasOutput = [&] { return output; };
        rig.player.home();
        QTRY_VERIFY(!rig.external.held());
        QTest::qWait(100);
        QVERIFY(rig.away());
        QVERIFY(!rig.ui.isLeading());
        output = true;
        QVERIFY(rig.home());
        QVERIFY(hasOutput());
        QTRY_VERIFY(!rig.page.on());
        QCOMPARE(rig.order, (QStringList{"taken", "away", "on", "back", "home", "off"}));
        QVERIFY(rig.page.item->hasActiveFocus());

        // And again.
        rig.ui.hasOutput = hasOutput;
        rig.mpv.setOption("pause", false);
        QVERIFY(rig.leading());
        QVERIFY(rig.shows(Qt::green));
        rig.player.home();
        QVERIFY(rig.home());
        // The output was there: nothing has to wait.
        QCOMPARE(rig.order.mid(rig.order.size() - 3), (QStringList{"home", "off", "back"}));
    }

    // The window's buffer can be a pixel larger than the picture: then it is taken as it is.
    void asTheWindowHasIt() {
        Rig rig({961, 540});
        rig.open(kFilm);
        QVERIFY(rig.leading());
        QCOMPARE(rig.page.scale(), rig.window.effectiveDevicePixelRatio());
    }

    void filmToFilm_data() {
        QTest::addColumn<bool>("mode");
        QTest::addColumn<bool>("anew");
        QTest::newRow("the same") << false << false;
        QTest::newRow("another rate") << true << false;
        QTest::newRow("another rate, set up anew") << true << true;
    }
    void filmToFilm() {
        QFETCH(bool, mode);
        QFETCH(bool, anew);
        Rig rig;
        rig.open(kFilm);
        QVERIFY(rig.leading());
        QVERIFY(rig.shows(Qt::red));
        rig.player.setsMode = mode;
        rig.player.setsUpAnew = anew;
        const QString next = kFilm + "?episode=2";
        rig.external.prepare(next);
        QTest::qWait(1000);
        rig.player.end("eof");
        QTest::qWait(100);
        rig.open(next);
        QTRY_COMPARE(rig.player.last("load").value("url").toString(), next);
        QTRY_COMPARE(rig.player.state, QStringLiteral("playing"));
        QVERIFY(rig.leading());
        rig.page.paint(Qt::blue);
        QVERIFY(rig.shows(Qt::blue));
        QVERIFY(rig.away());
        // The view never went home between the two. (Each film says anew that the display is taken.)
        QCOMPARE(rig.order, (QStringList{"taken", "away", "on", "taken"}));
    }

    // ---- when something is not well ----

    void theFallback() {
        Rig rig;
        rig.open(kFilm);
        QVERIFY(rig.leading());
        QVERIFY(rig.shows(Qt::red));
        rig.page.answers = false;
        // The player notices by itself, and has its own controls again.
        QTRY_VERIFY(!rig.player.forward);
        QVERIFY(rig.player.overlays.isEmpty());
        QTRY_VERIFY(!rig.ui.isLeading());
        QVERIFY(rig.away());
        QVERIFY(rig.external.held());
        QVERIFY(rig.page.heard.contains("off"));
        rig.player.key("KEY_UP");
        QTRY_COMPARE(rig.keys.count(), 1);
        // It is not asked for the keys before the page is well.
        QTest::qWait(600);
        QVERIFY(rig.page.on() && !rig.player.forward);
        rig.page.answers = true;
        QVERIFY(rig.leading());
        QVERIFY(rig.shows(Qt::red));
    }

    // The page answers, but its pictures do not come.
    void noPictures() {
        Rig rig;
        rig.page.reports = false;
        rig.open(kFilm);
        QVERIFY(rig.outside());
        QTRY_VERIFY(rig.page.on());
        QTest::qWait(500);
        QVERIFY(!rig.player.forward);
        // A number that is not in the picture.
        rig.page.channel.report({{"mark", 999}, {"markAt", QVariantMap{{"x", 0}, {"y", 0}, {"cell", 4}}}, {"layers", QVariantList()}});
        QTRY_VERIFY(rig.page.heard.contains("resync"));
        QVERIFY(!rig.player.forward);
        rig.page.reports = true;
        QVERIFY(rig.leading());
    }

    void notReadyOrWithoutTheFocus() {
        Rig rig;
        rig.page.ready = false;
        rig.open(kFilm);
        QTRY_VERIFY_WITH_TIMEOUT(rig.page.on(), 15000);
        QTest::qWait(400);
        QVERIFY(!rig.player.forward);
        rig.page.ready = true;
        rig.page.focused = false;
        rig.page.item->setFocus(false);
        QVERIFY(rig.leading());
        QTRY_VERIFY(rig.page.item->hasActiveFocus());
    }

    // Back, held for two seconds: the player keeps the keys until the next film.
    void wantedOut() {
        Rig rig;
        rig.open(kFilm);
        QVERIFY(rig.leading());
        rig.player.takeKeys("back");
        QTRY_VERIFY(!rig.ui.isLeading());
        QVERIFY(!rig.page.on());
        rig.player.tellState("paused");
        rig.player.tellState("playing");
        QTest::qWait(800);
        QVERIFY(!rig.page.on() && !rig.player.forward);
        const QString next = kFilm + "?episode=2";
        rig.external.prepare(next);
        QTest::qWait(1000);
        rig.player.end("eof");
        QTest::qWait(100);
        rig.open(next);
        QVERIFY(rig.leading());
    }

    void itKeepsItsKeys() {
        Rig rig;
        rig.player.refusals.insert("set", "bad-value");
        rig.open(kFilm);
        QVERIFY(rig.outside());
        QTRY_VERIFY(rig.player.last("set").contains("keys"));
        QTRY_VERIFY(rig.page.heard.contains("off"));
        QTRY_VERIFY(rig.player.overlays.isEmpty());
        QTest::qWait(500);
        QVERIFY(!rig.page.on() && !rig.ui.isLeading());
    }

    void thePlayerIsGone() {
        Rig rig;
        rig.open(kFilm);
        QVERIFY(rig.leading());
        rig.player.key("KEY_UP");
        QTRY_VERIFY(!rig.page.pressed().isEmpty());
        rig.player.hangUp();
        rig.display.over("player-exited");
        QVERIFY(rig.home());
        QTRY_VERIFY(!rig.page.on());
        // The key did not stay down.
        QCOMPARE(rig.page.pressed().last(), QStringLiteral("-%1").arg(Qt::Key_Up));
    }

    // The application ends during the film, or its window does.
    void theEnd() {
        auto rig = std::make_unique<Rig>();
        rig->open(kFilm);
        QVERIFY(rig->leading());
        rig->ui.setPlayer(nullptr);
        QVERIFY(!rig->away());
        rig.reset();
        rig = std::make_unique<Rig>();
        rig->open(kFilm);
        QVERIFY(rig->leading());
        QVERIFY(QMetaObject::invokeMethod(qApp, "aboutToQuit"));
        QVERIFY(!rig->away());
        rig.reset();
        rig = std::make_unique<Rig>();
        rig->open(kFilm);
        QVERIFY(rig->leading());
    }

    // ---- a state that is too much for the film ----

    void tooSlow() {
        Rig rig;
        rig.player.refresh = 120;
        rig.page.opacity = 0;
        rig.open(kFilm);
        QVERIFY(rig.leading());
        // What the film does by itself.
        QTest::qWait(2500);
        QCOMPARE(rig.page.channel.state().value("calm").toStringList(), QStringList());
        rig.page.opacity = 1;
        rig.player.flipsShort = 0.3;
        int i = 0;
        QVERIFY(support::waitFor([&] {
            rig.page.paint(QColor::fromHsv(++i * 7 % 360, 255, 255));
            return rig.page.channel.state().value("calm").toStringList() == QStringList{"bottom"};
        }, 10000));
        QVERIFY(rig.page.on() && rig.ui.isLeading());
        // Paused it cannot be late.
        rig.player.tellState("paused");
        QTest::qWait(700);
        rig.player.tellState("playing");
        QTest::qWait(700);
        QVERIFY(rig.ui.isLeading());
    }

private:
    std::unique_ptr<support::FileServer> files_;
};

QTEST_MAIN(TestPlayerUi)
#include "tst_playerui.moc"
