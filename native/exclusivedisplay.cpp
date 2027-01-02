#include "exclusivedisplay.h"
#include <QDBusConnection>
#include <QDBusConnectionInterface>
#include <QDBusMessage>
#include <QDBusPendingCallWatcher>
#include <QDBusPendingReply>
#include <QDBusServiceWatcher>
#include <QDir>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStandardPaths>
#include <utility>

namespace {
// Acquire and Release answer when the display has changed hands.
constexpr int kCallMs = 20 * 1000;

QDBusMessage call(const char *method) {
    return QDBusMessage::createMethodCall(ExclusiveDisplay::serviceName(), ExclusiveDisplay::objectPath(),
                                          ExclusiveDisplay::serviceName(), QLatin1String(method));
}

// The error as the contract names it.
QString shortError(const QDBusError &error) {
    switch (error.type()) {
    case QDBusError::ServiceUnknown: return QStringLiteral("Unsupported");
    case QDBusError::NoReply:
    case QDBusError::Timeout:
    case QDBusError::TimedOut: return QStringLiteral("Timeout");
    default: break;
    }
    const QString prefix = ExclusiveDisplay::serviceName() + QStringLiteral(".Error.");
    return error.name().startsWith(prefix) ? error.name().mid(prefix.size()) : QStringLiteral("Failed");
}

// The player's socket, from Acquire's answer. The stream's address goes there, credentials
// included: only to a place that is this user's own.
QString privateSocket(const QString &answer) {
    const QString path = QJsonDocument::fromJson(answer.toUtf8()).object().value(QStringLiteral("socket")).toString();
    const QString own = QStandardPaths::writableLocation(QStandardPaths::RuntimeLocation) + QStringLiteral("/dvplayer/");
    return QDir::cleanPath(path) == path && path.startsWith(own) ? path : QString();
}
} // namespace

QString ExclusiveDisplay::serviceName() { return QStringLiteral("org.bigscreen.ExclusiveDisplay"); }
QString ExclusiveDisplay::objectPath() { return QStringLiteral("/org/bigscreen/ExclusiveDisplay"); }

ExclusiveDisplay::ExclusiveDisplay(int endMs, QObject *parent) : QObject(parent) {
    end_.setSingleShot(true);
    end_.setInterval(endMs);
    // It said nothing: have the display back for certain.
    connect(&end_, &QTimer::timeout, this, [this] { giveBack(false, QStringLiteral("failed")); });

    auto bus = QDBusConnection::sessionBus();
    const auto listen = [&](const char *signal, const char *slot) {
        bus.connect(serviceName(), objectPath(), serviceName(), QLatin1String(signal), this, slot);
    };
    listen("Yielded", SLOT(onYielded(QString,QString,bool)));
    listen("YieldEnded", SLOT(onYieldEnded(QString,bool)));
    listen("Ended", SLOT(onEnded(QString)));
    // It comes and goes with its work. Going does not end a film: it is started again and takes
    // the running player over.
    auto *watcher = new QDBusServiceWatcher(serviceName(), bus, QDBusServiceWatcher::WatchForOwnerChange, this);
    connect(watcher, &QDBusServiceWatcher::serviceOwnerChanged, this, &ExclusiveDisplay::look);
    look();
}

ExclusiveDisplay::~ExclusiveDisplay() {
    if (hold_ == Hold::Ours) QDBusConnection::sessionBus().send(call("Release"));
}

void ExclusiveDisplay::look() {
    auto *bus = QDBusConnection::sessionBus().interface();
    const bool offered = bus && (bus->isServiceRegistered(serviceName()).value()
                                 || bus->activatableServiceNames().value().contains(serviceName()));
    if (offered_ == offered) return;
    offered_ = offered;
    emit offeredChanged();
}

void ExclusiveDisplay::acquire() {
    if (hold_ == Hold::None) callAcquire();
    else acquireNext_ = true;
}

void ExclusiveDisplay::callAcquire() {
    hold_ = Hold::Acquiring;
    cancelled_ = false;
    auto *watcher = new QDBusPendingCallWatcher(QDBusConnection::sessionBus().asyncCall(
        call("Acquire") << QStringLiteral("stremio") << QStringLiteral("{}"), kCallMs), this);
    connect(watcher, &QDBusPendingCallWatcher::finished, this, [this, watcher] {
        watcher->deleteLater();
        const QDBusPendingReply<QString> reply = *watcher;
        const QString error = reply.isError() ? shortError(reply.error()) : QString();
        const QString socket = reply.isError() ? QString() : privateSocket(reply.value());
        // Without an answer in time the display may be ours all the same.
        if (reply.isError() && error != QLatin1String("Timeout")) {
            refusal_ = cancelled_ ? QString() : error;
            finish(QStringLiteral("released"));
            return;
        }
        hold_ = Hold::Ours;
        if (cancelled_ || socket.isEmpty()) {
            if (!cancelled_) refusal_ = error.isEmpty() ? QStringLiteral("Failed") : error;
            giveBack(false);
            return;
        }
        emit acquired(socket);
    });
}

void ExclusiveDisplay::release(bool pressHome) {
    acquireNext_ = false;
    if (hold_ == Hold::None) {
        QMetaObject::invokeMethod(this, [this] { if (hold_ == Hold::None) emit back(QStringLiteral("released")); },
                                  Qt::QueuedConnection);
        return;
    }
    if (hold_ == Hold::Acquiring) cancelled_ = true;
    // On its way already, by our own call or by somebody's yield.
    if (hold_ == Hold::Ours && !end_.isActive()) giveBack(pressHome);
}

void ExclusiveDisplay::giveBack(bool pressHome, const QString &reason) {
    hold_ = Hold::Releasing;
    releasing_ = reason;
    auto *watcher = new QDBusPendingCallWatcher(
        QDBusConnection::sessionBus().asyncCall(call(pressHome ? "GoHome" : "Release"), kCallMs), this);
    connect(watcher, &QDBusPendingCallWatcher::finished, this, [this, watcher] {
        watcher->deleteLater();
        if (hold_ == Hold::Releasing) finish(releasing_);
    });
}

void ExclusiveDisplay::expectEnd() {
    if (hold_ == Hold::Ours && !end_.isActive()) end_.start();
}

void ExclusiveDisplay::finish(const QString &reason) {
    // Ended and the answer to Release say the same.
    if (hold_ == Hold::None) return;
    hold_ = Hold::None;
    end_.stop();
    const QString refusal = std::exchange(refusal_, QString());
    if (std::exchange(acquireNext_, false)) callAcquire();
    else if (!refusal.isEmpty()) emit refused(refusal);
    else emit back(reason);
}

// The signals go to everybody; what is not about our own display is not for us.
void ExclusiveDisplay::onYielded(const QString &, const QString &, bool) {
    if (hold_ != Hold::Ours) return;
    expectEnd();
    emit yielded();
}

void ExclusiveDisplay::onYieldEnded(const QString &, bool resume) { emit yieldEnded(resume); }

void ExclusiveDisplay::onEnded(const QString &reason) {
    if (hold_ == Hold::Ours) finish(reason);
    else if (hold_ == Hold::Releasing) finish(releasing_);
}
