#include "remotekeys.h"
#include <QCoreApplication>
#include <QHash>
#include <QKeyEvent>
#include <QWindow>
#include <utility>

namespace {
int qtKey(const QString &key) {
    static const QHash<QString, int> kKeys{
        {"KEY_UP", Qt::Key_Up}, {"KEY_DOWN", Qt::Key_Down}, {"KEY_LEFT", Qt::Key_Left}, {"KEY_RIGHT", Qt::Key_Right},
        {"KEY_OK", Qt::Key_Return}, {"KEY_ENTER", Qt::Key_Return}, {"KEY_KPENTER", Qt::Key_Enter}, {"KEY_SELECT", Qt::Key_Return},
        {"KEY_BACK", Qt::Key_Back}, {"KEY_ESC", Qt::Key_Escape}, {"KEY_EXIT", Qt::Key_Back}, {"KEY_INFO", Qt::Key_Info},
        {"KEY_PLAYPAUSE", Qt::Key_MediaTogglePlayPause}, {"KEY_PLAY", Qt::Key_MediaPlay}, {"KEY_PAUSE", Qt::Key_MediaPause},
        {"KEY_STOP", Qt::Key_MediaStop}, {"KEY_STOPCD", Qt::Key_MediaStop},
        {"KEY_FASTFORWARD", Qt::Key_AudioForward}, {"KEY_REWIND", Qt::Key_AudioRewind},
        {"KEY_NEXTSONG", Qt::Key_MediaNext}, {"KEY_PREVIOUSSONG", Qt::Key_MediaPrevious},
    };
    return kKeys.value(key);
}

bool isArrow(int key) { return key == Qt::Key_Left || key == Qt::Key_Right || key == Qt::Key_Up || key == Qt::Key_Down; }

} // namespace

RemoteKeys::RemoteKeys(Times times, QObject *parent) : QObject(parent), times_(times) {
    connect(&repeat_, &QTimer::timeout, this, [this] {
        if (++repeats_ * times_.interval > times_.longest) return release();
        repeat_.start(times_.interval);
        send(QEvent::KeyPress, held_, true);
    });
}

void RemoteKeys::press(const QString &key, const QString &action) {
    const int code = qtKey(key);
    if (!code) return;
    if (action == QLatin1String("up")) {
        if (code == held_) release();
    } else if (action == QLatin1String("repeat")) {
        // It repeats by itself.
        repeat_.stop();
        if (code == held_) send(QEvent::KeyPress, held_, true);
    } else {
        release();
        held_ = code;
        repeats_ = 0;
        send(QEvent::KeyPress, held_, false);
        // What the page did with it can have let go of it.
        if (held_ && isArrow(code)) repeat_.start(times_.delay);
    }
}

void RemoteKeys::release() {
    repeat_.stop();
    if (const int key = std::exchange(held_, 0)) send(QEvent::KeyRelease, key, false);
}

void RemoteKeys::send(int type, int key, bool repeat) {
    const bool enter = key == Qt::Key_Return || key == Qt::Key_Enter;
    QKeyEvent event(QEvent::Type(type), key, key == Qt::Key_Enter ? Qt::KeypadModifier : Qt::NoModifier,
                    enter ? QStringLiteral("\r") : QString(), repeat);
    if (window_) QCoreApplication::sendEvent(window_, &event);
}
