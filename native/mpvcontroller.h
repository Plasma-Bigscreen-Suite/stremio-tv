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

// Plays a film in libmpv's place (ExternalPlayer). The page, MPRIS and the control hook go on
// talking to MpvController, which asks the stand-in first.
class MpvStandIn {
public:
    virtual ~MpvStandIn() = default;
    // A command of the page. False: it is libmpv's.
    virtual bool takeCommand(const QStringList &args) = 0;
    // An option the page sets. libmpv gets it as well, so that it can take over.
    virtual void takeOption(const QString &name, const QVariant &value) = 0;
    // The property as the stand-in has it; an invalid value where it has nothing to say.
    virtual QVariant property(const QString &name) const = 0;
    // An event of libmpv's. False: it is not for the page.
    virtual bool passes(const mpv_event &event) = 0;
    // A file is open, its tracks are known and none is being decoded. libmpv waits until
    // MpvController::continueFile(hook).
    virtual void fileOpened(quint64 hook) = 0;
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
    // From the next file on standIn hears of every file that is opened.
    void setStandIn(MpvStandIn *standIn);
    // The same moment for whoever only looks at files: opened has to call continueFile(hook).
    void setFileHook(std::function<void(quint64)> opened);
    void continueFile(quint64 hook);
    // libmpv itself, past the stand-in: stops the file, opens one at a position, reads a property.
    void stopFile();
    void openFileAt(const QString &url, double seconds, bool paused);
    // The next file starts at its beginning again.
    void forgetStart();
    QVariant ownProperty(const QString &name) const;
    // Tells the page everything it follows, as libmpv has it now.
    void tellAll();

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
    MpvStandIn *standIn_ = nullptr;
    std::function<void(quint64)> opened_;
    enum class PauseHold { None, Held, LettingGo } pauseHold_ = PauseHold::None;
    bool wantedPause_ = false;
    void setPause(bool pause, quint64 reply);
    void run(const QStringList &args);
    void handlePropertyChange(const QString &name, const QVariant &value);
};

QVariant mpvNodeToVariant(const mpv_node *node);
