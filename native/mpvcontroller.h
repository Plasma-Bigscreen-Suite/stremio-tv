#pragma once

// libmpv core shared by the web UI (over QWebChannel) and the video item.
//
// The web UI drives playback with command()/setOption() and listens to
// propertyChanged()/fileLoaded()/endFile(). MpvVideo only renders frames.

#include <QObject>
#include <QHash>
#include <QSet>
#include <QTimer>
#include <QVariant>
#include <QVariantMap>
#include <QtQml/qqmlregistration.h>
#include <functional>
#include <memory>
#include <mutex>
#include <mpv/client.h>

class MpvController;
class MpvItem;

// Owned jointly by the controller and the render thread's renderer, so the
// mpv core outlives whichever of them is destroyed last. Callbacks from mpv
// threads look up their targets under the mutex.
struct MpvCore {
    mpv_handle *handle = nullptr;
    std::mutex mutex;
    MpvController *controller = nullptr;
    MpvItem *item = nullptr;
    ~MpvCore();
};

class MpvController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(bool available READ available CONSTANT)
public:
    explicit MpvController(QObject *parent = nullptr);
    ~MpvController() override;

    bool available() const { return core_ && core_->handle; }
    std::shared_ptr<MpvCore> core() const { return core_; }

    // e.g. command(["loadfile", url, "replace"]). Only the playback commands the UI uses
    // (loadfile, seek, stop, sub-add); anything else is refused with a warning.
    Q_INVOKABLE void command(const QStringList &args);
    // Set an mpv property/option at runtime (bool, number or string). Only the playback
    // properties the UI uses; anything else is refused with a warning.
    Q_INVOKABLE void setOption(const QString &name, const QVariant &value);
    Q_INVOKABLE QVariant getProperty(const QString &name) const;
    // Several properties in one round trip (stats overlay); unavailable
    // ones are left out.
    Q_INVOKABLE QVariantMap getProperties(const QStringList &names) const;
    // Whether mpv holds an audio output right now.
    bool audioOpen() const { return !getProperty(QStringLiteral("current-ao")).toString().isEmpty(); }

    // For the shell itself, out of the page's reach:
    // sees every libmpv event before the controller handles it.
    void setObserver(std::function<void(const mpv_event &)> observer) { observer_ = std::move(observer); }
    // Pauses without telling anyone while the video changes surfaces. `pause` reads and sets
    // as if nothing happened meanwhile; letting go applies what it was set to last.
    void holdPause(bool hold);

signals:
    void propertyChanged(const QString &name, const QVariant &value);
    void fileLoaded();
    // reason: eof | stop | quit | error | redirect | unknown
    void endFile(const QString &reason, const QString &error);

private slots:
    void processEvents();
    void flushThrottled();

private:
    std::shared_ptr<MpvCore> core_;
    QHash<QString, QVariant> throttled_;
    QTimer throttleTimer_;
    std::function<void(const mpv_event &)> observer_;
    enum class PauseHold { None, Held, LettingGo } pauseHold_ = PauseHold::None;
    bool wantedPause_ = false;
    void setPause(bool pause, quint64 reply);
    void handlePropertyChange(const QString &name, const QVariant &value);
};

QVariant mpvNodeToVariant(const mpv_node *node);
