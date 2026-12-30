#pragma once

// The session service that hands the whole display to the external player and takes it back
// (`org.bigscreen.ExclusiveDisplay`). This is the player application's side of it: it owns the
// display from acquired() to back(), and says why it came back. Where the service is not
// installed nothing is offered and nothing is ever called.

#include <QObject>
#include <QString>
#include <QTimer>
#include <QVariantMap>

class ExclusiveDisplay : public QObject {
    Q_OBJECT
public:
    // endMs: how long the service may take to say that the display is back.
    explicit ExclusiveDisplay(int endMs = 10 * 1000, QObject *parent = nullptr);
    ~ExclusiveDisplay() override;

    static QString serviceName();
    static QString objectPath();

    // The service runs, or would be started by a call. Whether the machine can do Dolby Vision
    // is only known from what Acquire answers.
    bool offered() const { return offered_; }

    // Ends in acquired() or refused(). While the display is still on its way back it waits.
    void acquire();
    // Ends in back(), also for a display that was not ours (any more).
    void release(bool pressHome = false);
    // The player hung up on its own: the service says why within endMs, in back().
    void expectEnd();

signals:
    void offeredChanged();
    void acquired(const QString &socket);
    // The service's error without its prefix (Unsupported, Busy, Yielded, Locked, Timeout, Failed).
    void refused(const QString &error);
    // Another application needs the desktop; back() follows.
    void yielded();
    // resume: nobody needs it any longer and the film may go on.
    void yieldEnded(bool resume);
    // The desktop is there again. reason is the service's (released, home, yield, failed ...).
    void back(const QString &reason);

private slots:
    void onYielded(const QString &id, const QString &requester, bool resume);
    void onYieldEnded(const QString &id, bool resume);
    void onEnded(const QString &reason);

private:
    enum class Hold { None, Acquiring, Ours, Releasing };
    void look();
    void callAcquire();
    // reason: what back() will say, whatever the service calls it.
    void giveBack(bool pressHome, const QString &reason = QStringLiteral("released"));
    void finish(const QString &reason);
    QTimer end_;
    Hold hold_ = Hold::None;
    QString releasing_;           // the reason of giveBack()
    QString refusal_;             // what refused() says once the display is certainly back
    bool offered_ = false;
    bool cancelled_ = false;      // released before it was acquired
    bool acquireNext_ = false;    // acquired again before it was back
};
