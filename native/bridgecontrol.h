#pragma once

#include <QObject>
#include <QDBusContext>
#include <QDBusMessage>
#include <QHash>
#include <QJsonObject>
#include <QQueue>
#include <QVariantMap>
#include <QtQml/qqmlregistration.h>

// UI/player commands over the session bus. The renderer acknowledges only fixed
// operations; no arbitrary JavaScript, URLs, settings or credentials are exposed.
class BridgeControl : public QObject, protected QDBusContext {
    Q_OBJECT
    QML_ELEMENT
    Q_CLASSINFO("D-Bus Interface", "io.github.shreyasajj.StremioTV.Control")
public:
    explicit BridgeControl(QObject *parent = nullptr);
    static QString serviceName();
    static QString objectPath();
    Q_INVOKABLE void setReady(bool ready);
    Q_INVOKABLE void publish(const QVariantMap &state);
    Q_INVOKABLE void complete(const QString &id, const QVariantMap &response);
    // The last state the renderer published; empty while it is not ready.
    const QVariantMap &media() const { return state_; }
    // Starts a renderer command for a caller inside the process (MPRIS): the same path as
    // Execute, with nobody to answer. "focus" raises the window. Dropped while not ready or busy.
    void dispatch(const QString &command, const QVariantMap &arguments = {});

public slots:
    QString Execute(const QString &payload);

signals:
    // Exported on the session bus so listeners need not poll; carries no data.
    Q_SCRIPTABLE void StateChanged();
    void requested(const QVariantMap &request);
    void focusRequested();
    void cancelled(const QString &id);
    // After publish() or setReady() wrote the state. Not exported on D-Bus.
    void mediaChanged();

private:
    struct Pending { QJsonObject request; QList<QDBusMessage> replies; };
    struct Cached { QJsonObject request; QString response; };
    bool ready_ = false;
    QVariantMap state_;
    QHash<QString, Pending> pending_;
    QHash<QString, Cached> cache_;
    QQueue<QString> order_;
    QVariantMap snapshot() const;
    QString answer(const QString &id, const QVariantMap &body) const;
    void remember(const QString &id, const QJsonObject &request, const QString &response);
    void begin(const QString &id, const QJsonObject &request, const QList<QDBusMessage> &replies);
};
