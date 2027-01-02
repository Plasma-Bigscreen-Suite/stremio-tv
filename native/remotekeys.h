#pragma once

// The remote's keys, as the external player names them, for the page in a window that is never
// shown: the same key events the desktop would have sent, so the page cannot tell the difference.
// The remote's keyboard does not repeat a held key, which on the desktop the compositor does: for
// the arrows that is made up for here.

#include <QObject>
#include <QPointer>
#include <QString>
#include <QTimer>
#include <QWindow>

class RemoteKeys : public QObject {
    Q_OBJECT
public:
    struct Times {
        int delay = 600;     // as KWin has them
        int interval = 40;
        int longest = 60 * 1000; // a key whose release was lost
    };
    explicit RemoteKeys(QObject *parent = nullptr) : RemoteKeys(Times(), parent) {}
    explicit RemoteKeys(Times times, QObject *parent = nullptr);

    void setWindow(QWindow *window) { window_ = window; }
    // action: down, repeat or up.
    void press(const QString &key, const QString &action);
    // Whatever is held is let go of.
    void release();

private:
    void send(int type, int key, bool repeat);
    const Times times_;
    QPointer<QWindow> window_;
    QTimer repeat_;
    int held_ = 0;           // Qt's name of the key, 0 without one
    int repeats_ = 0;
};
