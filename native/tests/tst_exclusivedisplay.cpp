// ExclusiveDisplay against a service on a private session bus (fakedisplay.h), where the order of
// calls and answers is not the usual one. The film's side of it is in tst_externalplayer.cpp.
#include "exclusivedisplay.h"
#include "fakedisplay.h"
#include <QSignalSpy>
#include <QTest>

class TestExclusiveDisplay : public QObject {
    Q_OBJECT
private slots:
    void initTestCase() { QVERIFY2(qEnvironmentVariableIsSet("DBUS_SESSION_BUS_ADDRESS"), "run under dbus-run-session"); }

    void takesAndGivesBack() {
        FakeDisplay service;
        ExclusiveDisplay display;
        QVERIFY(display.offered());
        QSignalSpy acquired(&display, &ExclusiveDisplay::acquired), back(&display, &ExclusiveDisplay::back);
        display.acquire();
        QTRY_COMPARE(acquired.count(), 1);
        QCOMPARE(acquired.at(0).at(0).toString(), FakeDvPlayer::path());
        display.release();
        display.release();
        QTRY_COMPARE(back.count(), 1);
        QCOMPARE(back.at(0).at(0).toString(), QStringLiteral("released"));
        QCOMPARE(service.calls, (QStringList{"Acquire stremio {}", "Release"}));
        QTest::qWait(100);
        QCOMPARE(back.count(), 1);
    }

    // A display that is not ours (any more) is back at once.
    void nothingToGiveBack() {
        FakeDisplay service;
        ExclusiveDisplay display;
        QSignalSpy back(&display, &ExclusiveDisplay::back);
        display.release();
        QCOMPARE(back.count(), 0);
        QTRY_COMPARE(back.count(), 1);
        QCOMPARE(service.calls, QStringList());
    }

    // No answer in time: it can be ours all the same, and has to go back first.
    void noAnswer() {
        FakeDisplay service;
        service.refuse = "org.freedesktop.DBus.Error.NoReply";
        ExclusiveDisplay display;
        QSignalSpy refused(&display, &ExclusiveDisplay::refused), back(&display, &ExclusiveDisplay::back);
        display.acquire();
        QTRY_COMPARE(refused.count(), 1);
        QCOMPARE(refused.at(0).at(0).toString(), QStringLiteral("Timeout"));
        QCOMPARE(service.calls, (QStringList{"Acquire stremio {}", "Release"}));
        QCOMPARE(back.count(), 0);
    }

    // Released before it was granted, and refused after all.
    void cancelled() {
        FakeDisplay service;
        service.refuse = "Busy";
        ExclusiveDisplay display;
        QSignalSpy refused(&display, &ExclusiveDisplay::refused), back(&display, &ExclusiveDisplay::back);
        display.acquire();
        display.release();
        QTRY_COMPARE(back.count(), 1);
        QCOMPARE(refused.count(), 0);
    }

    // The signals go to everybody. Without the display they are not about us.
    void notOurs() {
        FakeDisplay service;
        ExclusiveDisplay display;
        QSignalSpy yielded(&display, &ExclusiveDisplay::yielded), over(&display, &ExclusiveDisplay::yieldEnded),
            back(&display, &ExclusiveDisplay::back);
        emit service.Yielded("y", "cast", true);
        emit service.Ended("yield");
        emit service.YieldEnded("y", false);
        QTRY_COMPARE(over.count(), 1);
        QCOMPARE(over.at(0).at(0).toBool(), false);
        QCOMPARE(yielded.count(), 0);
        QCOMPARE(back.count(), 0);
    }

    // The application ends during a film.
    void goesAway() {
        FakeDisplay service;
        {
            ExclusiveDisplay display;
            QSignalSpy acquired(&display, &ExclusiveDisplay::acquired);
            display.acquire();
            QTRY_COMPARE(acquired.count(), 1);
        }
        QTRY_COMPARE(service.calls.last(), QStringLiteral("Release"));
    }
};

QTEST_GUILESS_MAIN(TestExclusiveDisplay)
#include "tst_exclusivedisplay.moc"
