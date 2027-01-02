// RemoteKeys: what the external player says of the remote, as key events of a window.
#include "remotekeys.h"
#include <QKeyEvent>
#include <QTest>
#include <functional>

class Keyboard : public QWindow {
public:
    QStringList seen;
    std::function<void()> then;

protected:
    void keyPressEvent(QKeyEvent *event) override { note(event, event->isAutoRepeat() ? '*' : '+'); }
    void keyReleaseEvent(QKeyEvent *event) override { note(event, '-'); }

private:
    void note(QKeyEvent *event, char how) {
        seen << QLatin1Char(how) + QKeySequence(event->key()).toString() + event->text().replace(u'\r', u'~');
        if (then) then();
    }
};

class TestRemoteKeys : public QObject {
    Q_OBJECT
private slots:
    void pressed_data() {
        QTest::addColumn<QString>("key");
        QTest::addColumn<int>("code");
        QTest::newRow("OK") << "KEY_OK" << int(Qt::Key_Return);
        QTest::newRow("Enter") << "KEY_ENTER" << int(Qt::Key_Return);
        QTest::newRow("Back") << "KEY_BACK" << int(Qt::Key_Back);
        QTest::newRow("Escape") << "KEY_ESC" << int(Qt::Key_Escape);
        QTest::newRow("play") << "KEY_PLAYPAUSE" << int(Qt::Key_MediaTogglePlayPause);
        QTest::newRow("forward") << "KEY_FASTFORWARD" << int(Qt::Key_AudioForward);
        QTest::newRow("info") << "KEY_INFO" << int(Qt::Key_Info);
    }
    void pressed() {
        QFETCH(QString, key);
        QFETCH(int, code);
        Keyboard window;
        RemoteKeys keys({20, 10, 1000});
        keys.setWindow(&window);
        keys.press(key, "down");
        QTest::qWait(60);
        keys.press(key, "up");
        const QString name = QKeySequence(code).toString() + (code == Qt::Key_Return ? "~" : "");
        QCOMPARE(window.seen, (QStringList{"+" + name, "-" + name}));
    }

    void keypad() {
        Keyboard window;
        RemoteKeys keys;
        keys.setWindow(&window);
        keys.press("KEY_KPENTER", "down");
        keys.press("KEY_KPENTER", "up");
        QCOMPARE(window.seen, (QStringList{"+Enter~", "-Enter~"}));
    }

    void arrowsRepeat() {
        Keyboard window;
        RemoteKeys keys({30, 10, 1000});
        keys.setWindow(&window);
        keys.press("KEY_RIGHT", "down");
        QCOMPARE(window.seen, QStringList{"+Right"});
        QTRY_VERIFY(window.seen.size() > 4);
        QCOMPARE(window.seen.at(3), QStringLiteral("*Right"));
        // Another one's release is not this one's.
        keys.press("KEY_LEFT", "up");
        QVERIFY(!window.seen.contains("-Right"));
        keys.press("KEY_RIGHT", "up");
        QCOMPARE(window.seen.last(), QStringLiteral("-Right"));
        const auto n = window.seen.size();
        QTest::qWait(60);
        QCOMPARE(window.seen.size(), n);
    }

    // A keyboard that repeats by itself.
    void repeatsOfItsOwn() {
        Keyboard window;
        RemoteKeys keys({30, 10, 1000});
        keys.setWindow(&window);
        keys.press("KEY_UP", "down");
        keys.press("KEY_UP", "repeat");
        keys.press("KEY_DOWN", "repeat");
        QTest::qWait(80);
        QCOMPARE(window.seen, (QStringList{"+Up", "*Up"}));
    }

    void letGo() {
        Keyboard window;
        RemoteKeys keys({10, 5, 50});
        keys.setWindow(&window);
        keys.press("KEY_VOLUMEUP", "down");
        QCOMPARE(window.seen, QStringList());
        keys.press("KEY_UP", "down");
        // The next one comes without the release of the first.
        keys.press("KEY_OK", "down");
        QCOMPARE(window.seen, (QStringList{"+Up", "-Up", "+Return~"}));
        keys.release();
        keys.release();
        QCOMPARE(window.seen.size(), 4);
        // A release that never comes.
        window.seen.clear();
        keys.press("KEY_UP", "down");
        QTRY_COMPARE(window.seen.last(), QStringLiteral("-Up"));
        // What the key did let go of it.
        window.seen.clear();
        window.then = [&] { keys.release(); };
        keys.press("KEY_DOWN", "down");
        QTest::qWait(40);
        QCOMPARE(window.seen, (QStringList{"+Down", "-Down"}));
    }

    void withoutAWindow() {
        RemoteKeys keys;
        keys.press("KEY_OK", "down");
        keys.press("KEY_OK", "up");
    }
};

QTEST_MAIN(TestRemoteKeys)
#include "tst_remotekeys.moc"
