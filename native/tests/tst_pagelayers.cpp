// PageLayers between a page that reports (made up here, by docs/dv-player-ui-interface.md) and the
// pictures it speaks of, which are drawn here with its number in them. What comes of it is looked
// at where it ends: in the player of fakedisplay.h.
#include "dvplayerlink.h"
#include "fakedisplay.h"
#include "pagelayers.h"
#include "support.h"
#include <QPainter>
#include <QSignalSpy>
#include <QTest>

namespace {
constexpr int kCell = 4;
const QRect kBar(100, 50, 60, 40);

QVariantList box(const QRect &r) { return {r.x(), r.y(), r.width(), r.height()}; }

QVariantMap layer(const QString &id, const QRect &rect, double opacity, const QList<QRect> &dirty = {}) {
    QVariantList parts;
    for (const QRect &part : dirty) parts << QVariant(box(part));
    return {{"id", id}, {"kind", id.section(u':', 0, 0)}, {"z", id.startsWith("menu") ? -490 : -890}, {"rect", box(rect)},
            {"opacity", opacity}, {"fade", 0}, {"dirty", parts}, {"check", QVariantList()}, {"live", QVariantList()}};
}
QVariantMap report(int mark, const QList<QVariantMap> &layers) {
    QVariantList all;
    for (const QVariantMap &one : layers) all << one;
    return {{"mark", mark}, {"markAt", QVariantMap{{"x", 190}, {"y", 10}, {"cell", kCell}}}, {"layers", all}};
}

struct Rig {
    FakeDvPlayer player;
    DvPlayerLink link;
    PlayerOverlays overlays{&link};
    PageLayers layers{&overlays};
    QSignalSpy taken{&layers, &PageLayers::taken};
    QSignalSpy stale{&layers, &PageLayers::stale};
    QImage page{200, 100, QImage::Format_RGBA8888_Premultiplied};

    Rig() {
        player.listen();
        QSignalSpy ready(&link, &DvPlayerLink::ready);
        link.open(FakeDvPlayer::path());
        support::waitFor([&] { return ready.count() == 1; });
        player.held = true;
        player.state = QStringLiteral("playing");
        overlays.setSending(true);
        page.fill(Qt::transparent);
    }
    void paint(const QRect &at, const QColor &colour) {
        QPainter painter(&page);
        painter.setCompositionMode(QPainter::CompositionMode_Source);
        painter.fillRect(at, colour);
    }
    void number(int mark) {
        for (int bit = 0; bit < 16; ++bit) paint({190, 10 + bit * kCell, kCell, kCell}, mark & (0x8000 >> bit) ? Qt::white : Qt::black);
    }
    // One picture, drawn and read. What was asked for of it.
    QList<QRect> draw() {
        const auto parts = layers.wanted();
        arrive(parts);
        QList<QRect> asked;
        for (const auto &part : parts) asked << part.at;
        return asked;
    }
    void arrive(QList<PictureWindow::Part> parts) {
        QList<QImage> read;
        for (auto &part : parts) {
            read << page.copy(part.at);
            part.pixels = read.last().constBits();
        }
        layers.arrived(parts);
    }
    bool settled(int batches) {
        return support::waitFor([&] { return player.batches.size() >= batches; }) && (QTest::qWait(40), player.batches.size() == batches);
    }
    QColor shown(const QPoint &at) const { return player.picture().pixelColor(at); }
    QVariantList marks() const {
        QVariantList all;
        for (const auto &one : taken) all << one.at(0);
        return all;
    }
};
}

class TestPageLayers : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() {
        QVERIFY(dir_.isValid());
        qputenv("XDG_RUNTIME_DIR", dir_.path().toUtf8());
    }

    // Qt's offscreen platform, which these tests run on, has none.
    void noOpenGL() {
        PictureWindow pictures;
        QTest::ignoreMessage(QtWarningMsg, "No OpenGL for pictures of the page");
        QVERIFY(!pictures.prepare());
        QCOMPARE(pictures.window(), nullptr);
        QCOMPARE(pictures.overdue(), 0);
    }

    void aReportAndItsPicture() {
        Rig rig;
        QVERIFY(rig.draw().isEmpty());
        QCOMPARE(rig.layers.waiting(), 0);
        rig.layers.report(report(1, {layer("bottom", kBar, 1, {kBar})}));
        QCOMPARE(rig.stale.count(), 1);
        // The picture is still the one before: without a number, then with another one.
        QCOMPARE(rig.draw(), (QList<QRect>{{190, 10, kCell, kCell * 16}, kBar}));
        rig.number(7);
        rig.draw();
        QTest::qWait(10);
        QVERIFY(rig.layers.waiting() > 0 && !rig.layers.hasPicture());
        QCOMPARE(rig.taken.count(), 0);
        rig.number(1);
        rig.paint(kBar, Qt::red);
        rig.draw();
        QCOMPARE(rig.marks(), QVariantList{1});
        QVERIFY(rig.layers.hasPicture());
        QCOMPARE(rig.layers.waiting(), 0);
        QVERIFY(rig.settled(1));
        QCOMPARE(rig.shown(kBar.center()), QColor(Qt::red));
        // Nothing is read for a page that stands still.
        QVERIFY(rig.draw().isEmpty());
    }

    // Opacities, a colour and removals need no picture.
    void theSamePicture() {
        Rig rig;
        rig.number(1);
        rig.paint(kBar, Qt::red);
        rig.layers.report(report(1, {layer("bottom", kBar, 0, {kBar})}));
        rig.draw();
        QVERIFY(rig.settled(1));
        QCOMPARE(rig.shown(kBar.center()), QColor(Qt::black));
        QVariantMap scrim{{"id", "scrim"}, {"kind", "scrim"}, {"z", -500}, {"rect", box({0, 0, 20, 20})}, {"opacity", 1}, {"fade", 150}, {"color", "#0000ff"}};
        rig.layers.report(report(1, {layer("bottom", kBar, 1), scrim}));
        QVERIFY(rig.settled(2));
        QCOMPARE(rig.shown(kBar.center()), QColor(Qt::red));
        QCOMPARE(rig.shown({3, 3}), QColor(Qt::blue));
        rig.layers.report(report(1, {}));
        QVERIFY(rig.settled(3));
        QVERIFY(rig.player.overlays.isEmpty());
        QCOMPARE(rig.taken.count(), 1);
    }

    // The page changes faster than pictures are read.
    void severalReports() {
        Rig rig;
        for (int mark = 1; mark <= 12; ++mark) rig.layers.report(report(mark, {layer("bottom", kBar, 1, {kBar})}));
        rig.number(10);
        rig.paint(kBar, Qt::green);
        rig.draw();
        QCOMPARE(rig.marks(), QVariantList{10});
        // Two are still without theirs.
        QTest::qWait(5);
        QVERIFY(rig.layers.waiting() > 0);
        rig.number(12);
        rig.paint(kBar, Qt::blue);
        rig.draw();
        QCOMPARE(rig.marks(), (QVariantList{10, 12}));
        QCOMPARE(rig.layers.waiting(), 0);
        QTRY_COMPARE(rig.shown(kBar.center()), QColor(Qt::blue));
    }

    // A report that comes while the picture with its number is being read.
    void aLateReport() {
        Rig rig;
        rig.number(2);
        rig.paint(kBar, Qt::green);
        rig.layers.report(report(2, {layer("bottom", kBar, 1, {QRect(100, 50, 10, 10)})}));
        const auto parts = rig.layers.wanted();
        rig.layers.report(report(2, {layer("bottom", kBar, 1, {kBar})}));
        rig.stale.clear();
        rig.arrive(parts);
        QCOMPARE(rig.stale.count(), 1);
        QCOMPARE(rig.taken.count(), 0);
        rig.draw();
        QCOMPARE(rig.marks(), QVariantList{2});
        // And its number with new pixels, once it has been read.
        rig.paint(kBar, Qt::blue);
        rig.layers.report(report(2, {layer("bottom", kBar, 1, {kBar})}));
        rig.draw();
        QCOMPARE(rig.marks(), (QVariantList{2, 2}));
        QTRY_COMPARE(rig.shown(kBar.center()), QColor(Qt::blue));
    }

    void whatMovesByItself() {
        Rig rig;
        rig.number(1);
        rig.paint(kBar, Qt::red);
        const QRect ring(110, 60, 10, 10), flash(130, 60, 10, 10);
        QVariantMap bar = layer("bottom", kBar, 1, {kBar});
        bar.insert("live", QVariantList{QVariantMap{{"rect", box(ring)}, {"hz", 0}}, QVariantMap{{"rect", box(flash)}, {"hz", 4}},
                                        QVariantMap{{"rect", box({0, 0, 5, 5})}, {"hz", 0}}});
        rig.layers.report(report(1, {bar}));
        rig.draw();
        QVERIFY(rig.settled(1));
        rig.paint(ring, Qt::blue);
        rig.paint(flash, Qt::green);
        QCOMPARE(rig.draw().size(), 3);
        QCOMPARE(rig.draw().size(), 2);
        QTRY_COMPARE(rig.shown(ring.center()), QColor(Qt::blue));
        QCOMPARE(rig.shown(flash.center()), QColor(Qt::green));
        QTest::qWait(260);
        QCOMPARE(rig.draw().size(), 3);
        // The next report's picture, before the report: nobody can tell what is where.
        rig.number(2);
        rig.paint(ring, Qt::white);
        rig.draw();
        QTest::qWait(40);
        QCOMPARE(rig.shown(ring.center()), QColor(Qt::blue));
    }

    // Two layers over each other, each with its own pixels from another picture.
    void check() {
        Rig rig;
        rig.number(1);
        rig.paint(kBar, Qt::red);
        rig.layers.report(report(1, {layer("bottom", kBar, 1, {kBar})}));
        rig.draw();
        const QRect menu(100, 50, 20, 20);
        rig.number(2);
        rig.paint(menu, Qt::green);
        QVariantMap bar = layer("bottom", kBar, 1);
        bar.insert("check", QVariantList{QVariant(box({130, 50, 10, 10}))});
        rig.paint({130, 50, 10, 10}, Qt::yellow);
        rig.layers.report(report(2, {bar, layer("menu:1", menu, 1, {menu})}));
        rig.draw();
        QTRY_COMPARE(rig.shown(menu.center()), QColor(Qt::green));
        QCOMPARE(rig.shown({135, 55}), QColor(Qt::yellow));
        rig.layers.report(report(2, {layer("bottom", kBar, 1)}));
        QTRY_COMPARE(rig.shown(menu.center()), QColor(Qt::red));
        const auto sent = rig.layers.takeSent();
        QCOMPARE(sent.value("menu"), 20 * 20 * 4);
        QCOMPARE(sent.value("bottom"), 60 * 40 * 4 + 10 * 10 * 4);
        QVERIFY(rig.layers.takeSent().isEmpty());
    }

    void slicedKinds() {
        Rig rig;
        rig.overlays.setBudget(60 * 10 * 4);
        rig.number(1);
        rig.paint(kBar, Qt::red);
        rig.layers.setSliced({"bottom"});
        rig.layers.report(report(1, {layer("bottom", kBar, 1, {kBar})}));
        rig.draw();
        QVERIFY(rig.settled(1));
        rig.number(2);
        rig.paint(kBar, Qt::blue);
        rig.layers.report(report(2, {layer("bottom", kBar, 1, {kBar})}));
        rig.draw();
        QVERIFY(rig.settled(5));
        QCOMPARE(rig.shown(kBar.bottomRight()), QColor(Qt::blue));
    }

    void startAgain() {
        Rig rig;
        rig.number(1);
        rig.paint(kBar, Qt::red);
        rig.layers.report(report(1, {layer("bottom", kBar, 1, {kBar})}));
        rig.draw();
        QVERIFY(rig.settled(1));
        rig.layers.report(report(2, {layer("bottom", kBar, 1, {kBar})}));
        rig.layers.reset();
        QVERIFY(!rig.layers.hasPicture());
        QCOMPARE(rig.layers.waiting(), 0);
        QVERIFY(rig.draw().isEmpty());
        // A picture that was still on its way.
        rig.arrive({PictureWindow::Part{QRect(190, 10, kCell, kCell * 16)}});
        QCOMPARE(rig.taken.count(), 1);
    }

    void nonsense_data() {
        QTest::addColumn<QVariantMap>("said");
        const auto bar = layer("bottom", kBar, 1, {kBar});
        const auto with = [](QVariantMap map, const char *name, const QVariant &value) { map.insert(name, value); return map; };
        QTest::newRow("nothing") << QVariantMap();
        QTest::newRow("no number") << with(report(1, {bar}), "mark", 0);
        QTest::newRow("too large a number") << with(report(1, {bar}), "mark", 65536);
        QTest::newRow("no place") << with(report(1, {bar}), "markAt", QVariantMap());
        QTest::newRow("outside") << with(report(1, {bar}), "markAt", QVariantMap{{"x", -5}, {"y", 0}, {"cell", 4}});
        QTest::newRow("no name") << report(1, {with(bar, "id", "")});
        QTest::newRow("a long name") << report(1, {with(bar, "id", QString(64, u'x'))});
        QTest::newRow("no box") << report(1, {with(bar, "rect", QVariantList{1, 2})});
        QTest::newRow("above others") << report(1, {with(bar, "z", 0)});
        QTest::newRow("no colour") << report(1, {with(bar, "color", "sky")});
    }
    void nonsense() {
        QFETCH(QVariantMap, said);
        Rig rig;
        QTest::ignoreMessage(QtWarningMsg, "The page reported layers that make no sense");
        rig.layers.report(said);
        QCOMPARE(rig.stale.count(), 0);
        QVERIFY(rig.draw().isEmpty());
    }

private:
    QTemporaryDir dir_;
};

QTEST_MAIN(TestPageLayers)
#include "tst_pagelayers.moc"
