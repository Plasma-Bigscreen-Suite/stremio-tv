// MpvItem in a window that Qt Quick draws on a thread of its own, as in the application, with two
// screens of different scale: what a compositor does when a display goes and comes back. The
// screens are those of an Xvfb of this test, which has OpenGL; the offscreen platform has none.
#include "mpvitem.h"
#include "support.h"
#include <QGuiApplication>
#include <QMutex>
#include <QQuickWindow>
#include <QSGTexture>
#include <QSGTextureProvider>
#include <QScreen>
#include <qpa/qwindowsysteminterface.h>
#include <atomic>

namespace {
QMutex mutex;
QStringList logged;
void keepLog(QtMsgType, const QMessageLogContext &, const QString &text) {
    const QMutexLocker lock(&mutex);
    logged << text;
}
}

class TestMpvItem : public QObject {
    Q_OBJECT
private slots:
    void followsTheScaleOfItsScreen() {
        REQUIRE(qEnvironmentVariableIsSet("DISPLAY"), "needs Xvfb");
        auto screens = QGuiApplication::screens();
        QCOMPARE(screens.size(), 2);
        // Either can come first.
        if (screens.at(0)->devicePixelRatio() > screens.at(1)->devicePixelRatio()) screens.swapItemsAt(0, 1);
        QCOMPARE(screens.at(0)->devicePixelRatio(), 1.0);
        QCOMPARE(screens.at(1)->devicePixelRatio(), 2.0);
        QQuickWindow window;
        MpvItem item(window.contentItem());
        item.setSize(QSizeF(160, 90));
        window.setScreen(screens.at(0));
        window.resize(160, 90);

        QSize drawn;
        std::atomic<QThread *> drawnBy = nullptr;
        connect(&window, &QQuickWindow::afterRendering, &window, [&] {
            drawnBy = QThread::currentThread();
            const auto *provider = item.textureProvider();
            const QMutexLocker lock(&mutex);
            if (provider && provider->texture()) drawn = provider->texture()->textureSize();
        }, Qt::DirectConnection);
        const auto size = [&] { const QMutexLocker lock(&mutex); return drawn; };
        window.show();
        QTRY_COMPARE(size(), QSize(160, 90));
        QVERIFY(drawnBy != QThread::currentThread());

        logged.clear();
        const auto before = qInstallMessageHandler(keepLog);
        bool followed = true;
        for (const int screen : {1, 0, 1}) {
            // As the platform says it: the window stays the same one.
            QWindowSystemInterface::handleWindowScreenChanged(&window, screens.at(screen));
            QWindowSystemInterface::handleWindowDevicePixelRatioChanged(&window);
            followed = support::waitFor([&] { return size() == QSize(160, 90) * (screen + 1); }, 2000) && followed;
            // What the screen's change set off on the other thread is over after one more frame.
            window.update();
            QTest::qWait(200);
        }
        qInstallMessageHandler(before);
        QCOMPARE(window.devicePixelRatio(), 2.0);
        const QMutexLocker lock(&mutex);
        QCOMPARE(logged.filter("Updates can only be scheduled"), QStringList());
        QVERIFY(followed);
    }
};

int main(int argc, char **argv) {
    QProcess xvfb;
    // With RandR both screens have the same name, and Qt keeps the scales by name.
    xvfb.start(QStringLiteral("Xvfb"), {"-displayfd", "1", "-screen", "0", "640x480x24", "-screen", "1", "640x480x24",
                                        "-extension", "RANDR", "-nolisten", "tcp"});
    QByteArray display;
    while (!display.contains('\n') && xvfb.waitForReadyRead(10000)) display += xvfb.readAllStandardOutput();
    const bool ready = display.contains('\n');
    if (ready) qputenv("DISPLAY", ':' + display.trimmed());
    else qunsetenv("DISPLAY");

    qputenv("QT_QPA_PLATFORM", ready ? "xcb" : "offscreen");
    qputenv("QT_SCREEN_SCALE_FACTORS", "1;2");
    qputenv("QSG_RENDER_LOOP", "threaded");
    QQuickWindow::setGraphicsApi(QSGRendererInterface::OpenGL);
    int result;
    {
        QGuiApplication app(argc, argv);
        TestMpvItem test;
        result = QTest::qExec(&test, argc, argv);
    }
    xvfb.kill();
    xvfb.waitForFinished();
    return result;
}
#include "tst_mpvitem.moc"
