// PictureWindow with real OpenGL (the compositor of weston-env.sh, drawn in software): a scene
// that is shown nowhere, and what is read back of it.
#include "picturewindow.h"
#include "support.h"
#include <QImage>
#include <QQmlComponent>
#include <QQmlEngine>
#include <QQuickItem>
#include <QTest>
#include <private/qwindow_p.h>

namespace {
const char kScene[] = R"(
import QtQuick
import QtQuick.Window
Item {
    property color colour: "red"
    property real ratio: Screen.devicePixelRatio
    width: 200; height: 100
    Rectangle { x: 0; y: 0; width: 20; height: 10; color: colour }
    Rectangle { x: 100; y: 50; width: 20; height: 10; color: Qt.rgba(0, 0, 1, 0.5) }
}
)";

struct Rig {
    QQmlEngine engine;
    PictureWindow pictures;
    std::unique_ptr<QQuickItem> scene;
    QList<QRect> want;
    QList<QList<QImage>> read;
    int asked = 0;

    Rig() {
        QQmlComponent component(&engine);
        component.setData(kScene, {});
        scene.reset(qobject_cast<QQuickItem *>(component.create()));
        pictures.wanted = [this] {
            ++asked;
            QList<PictureWindow::Part> parts;
            for (const QRect &at : want) parts << PictureWindow::Part{at};
            return parts;
        };
        pictures.arrived = [this](const QList<PictureWindow::Part> &parts) {
            QList<QImage> images;
            for (const auto &part : parts)
                images << QImage(part.pixels, part.at.width(), part.at.height(), part.at.width() * 4, QImage::Format_RGBA8888_Premultiplied).copy();
            read << images;
        };
    }
    bool start(const PictureWindow::Layout &layout) {
        if (!scene || !pictures.prepare()) return false;
        pictures.setLayout(layout, nullptr);
        scene->setParentItem(pictures.window()->contentItem());
        pictures.setRate(100);
        pictures.setDrawing(true);
        return true;
    }
    bool settled() { return support::waitFor([this] { return asked > 0 && pictures.overdue() == 0; }); }
};
}

class TestPictureWindow : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() { QQuickWindow::setGraphicsApi(QSGRendererInterface::OpenGL); }

    void layout() {
        // KWin's units for 3840 x 2160 at 2.25: a pixel too wide.
        QCOMPARE((PictureWindow::Layout{{1707, 960}, 2.25}.pixels()), QSize(3841, 2160));
    }

    void partsOfThePicture() {
        Rig rig;
        rig.want = {{0, 0, 45, 22}, {150, 75, 30, 15}, {5, 5, 1, 1}};
        QVERIFY(rig.start({{200, 100}, 1.5}));
        QVERIFY(rig.pictures.prepare());
        QTRY_VERIFY(!rig.read.isEmpty());
        const auto parts = rig.read.last();
        QCOMPARE(parts.size(), 3);
        // The top row first, in pixels and not in units.
        QCOMPARE(parts.at(0).pixelColor(0, 0), QColor(Qt::red));
        QCOMPARE(parts.at(0).pixelColor(29, 14), QColor(Qt::red));
        QCOMPARE(parts.at(0).pixelColor(30, 14).alpha(), 0);
        QCOMPARE(parts.at(0).pixelColor(29, 15).alpha(), 0);
        // Premultiplied.
        const auto *half = parts.at(1).constScanLine(14) + 29 * 4;
        QVERIFY(qAbs(half[2] - 128) <= 1 && qAbs(half[3] - 128) <= 1 && half[0] == 0);
        QCOMPARE(parts.at(2).pixelColor(0, 0), QColor(Qt::red));
    }

    // Nothing is drawn for a scene that stands still, and each change is.
    void onlyWhenSomethingChanges() {
        Rig rig;
        rig.want = {{0, 0, 4, 4}};
        QVERIFY(rig.start({{200, 100}, 1}));
        QVERIFY(rig.settled());
        QTest::qWait(200);
        QVERIFY(rig.settled());
        const auto before = rig.read.size();
        QTest::qWait(200);
        QCOMPARE(rig.read.size(), before);
        rig.scene->setProperty("colour", QColor(Qt::green));
        QTRY_VERIFY(rig.read.size() > before);
        QTRY_COMPARE(rig.read.last().first().pixelColor(2, 2), QColor(Qt::green));
        // Nobody wants to read anything.
        rig.want.clear();
        const auto read = rig.read.size();
        const int asked = rig.asked;
        rig.pictures.draw();
        QTRY_VERIFY(rig.asked > asked);
        QTest::qWait(50);
        QCOMPARE(rig.read.size(), read);
    }

    void noFasterThanTheFilm() {
        Rig rig;
        rig.want = {{0, 0, 4, 4}};
        QVERIFY(rig.start({{200, 100}, 1}));
        rig.pictures.setRate(10);
        QVERIFY(rig.settled());
        const int before = rig.asked;
        QElapsedTimer since;
        since.start();
        while (since.elapsed() < 1000) {
            rig.scene->setProperty("colour", QColor::fromHsv(int(since.elapsed()) % 360, 255, 255));
            QTest::qWait(5);
        }
        QVERIFY2(rig.asked - before <= 11, qPrintable(QString::number(rig.asked - before)));
        QVERIFY(rig.asked - before >= 3);
    }

    // Qt calculates the ratio anew when outputs come and go.
    void theRatioHolds() {
        Rig rig;
        rig.want = {{0, 0, 45, 22}};
        QVERIFY(rig.start({{200, 100}, 1.5}));
        QVERIFY(rig.settled());
        QCOMPARE(rig.pictures.window()->effectiveDevicePixelRatio(), 1.5);
        const int before = rig.asked;
        QWindowPrivate::get(rig.pictures.window())->devicePixelRatio = 1;
        QEvent changed(QEvent::DevicePixelRatioChange);
        QCoreApplication::sendEvent(rig.pictures.window(), &changed);
        QCOMPARE(rig.pictures.window()->effectiveDevicePixelRatio(), 1.5);
        // What is drawn right after it is not read.
        QTest::qWait(50);
        QCOMPARE(rig.asked, before);
        QTRY_VERIFY(rig.asked > before);
        QTRY_COMPARE(rig.read.last().first().pixelColor(29, 14), QColor(Qt::red));
        // Without the page it may be what it likes.
        rig.pictures.setDrawing(false);
        QWindowPrivate::get(rig.pictures.window())->devicePixelRatio = 1;
        QCoreApplication::sendEvent(rig.pictures.window(), &changed);
        QCOMPARE(rig.pictures.window()->effectiveDevicePixelRatio(), 1.0);
    }

    void stopAndGoOn() {
        Rig rig;
        rig.want = {{0, 0, 200, 100}};
        QVERIFY(rig.start({{200, 100}, 1}));
        // While something is being read.
        const auto wanted = rig.pictures.wanted;
        rig.pictures.wanted = [&] { QTimer::singleShot(0, &rig.pictures, [&] { rig.pictures.setDrawing(false); }); return wanted(); };
        QTRY_VERIFY(rig.asked > 0);
        QTest::qWait(50);
        rig.pictures.setDrawing(false);
        QCOMPARE(rig.pictures.overdue(), 0);
        rig.pictures.draw();
        QCOMPARE(rig.pictures.overdue(), 0);
        rig.pictures.wanted = wanted;
        rig.read.clear();
        rig.pictures.setLayout({{200, 100}, 2}, nullptr);
        rig.want = {{0, 0, 41, 21}};
        rig.pictures.setDrawing(true);
        QTRY_VERIFY(!rig.read.isEmpty());
        QCOMPARE(rig.read.last().first().pixelColor(39, 19), QColor(Qt::red));
        QCOMPARE(rig.read.last().first().pixelColor(40, 19).alpha(), 0);
    }

    // Gone in the middle of it.
    void gone() {
        for (int i = 0; i < 3; ++i) {
            Rig rig;
            rig.want = {{0, 0, 200, 100}};
            QVERIFY(rig.start({{200, 100}, 1}));
            const auto wanted = rig.pictures.wanted;
            QEventLoop loop;
            rig.pictures.wanted = [&] { QTimer::singleShot(0, &loop, &QEventLoop::quit); return wanted(); };
            loop.exec();
            rig.scene->setParentItem(nullptr);
        }
        PictureWindow never;
    }
};

QTEST_MAIN(TestPictureWindow)
#include "tst_picturewindow.moc"
