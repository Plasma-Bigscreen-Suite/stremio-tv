#pragma once

// `window.shell.picture` for the page: what it is told and asked while it is drawn off-screen for a
// film in the external player. docs/dv-player-ui-interface.md says what the members mean.

#include <QObject>
#include <QVariantMap>
#include <QtQml/qqmlregistration.h>
#include <functional>

class PictureChannel : public QObject {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(QVariantMap state READ state NOTIFY stateChanged)
public:
    explicit PictureChannel(QObject *parent = nullptr) : QObject(parent) {}
    QVariantMap state() const { return state_; }
    void setState(const QVariantMap &state) {
        if (state_ == state) return;
        state_ = state;
        emit stateChanged(state_);
    }
    Q_INVOKABLE void report(const QVariantMap &report) { if (reported) reported(report); }
    Q_INVOKABLE void pong(int n, const QVariantMap &health) { if (answered) answered(n, health); }

    // Not signals: the page would hear of them.
    std::function<void(const QVariantMap &report)> reported;
    std::function<void(int n, const QVariantMap &health)> answered;

signals:
    void stateChanged(const QVariantMap &state);
    void taken(int mark);
    void resync();
    void ping(int n);

private:
    QVariantMap state_{{QStringLiteral("on"), false}};
};
