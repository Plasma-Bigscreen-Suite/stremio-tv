#pragma once

// Where the video is drawn: in the window as ever (MpvItem, SDR), or, for HDR streams, on an
// HDR surface of its own beneath the window (HdrSurface). libmpv has one render context at a
// time, so changing over means: take the video off, free the one context, create the other,
// put the video back. This decides, once per file, and walks through those steps.
//
//   file opens     a hook holds mpv until the window can draw again (after an HDR title)
//   first frame    decoded: its parameters decide. SDR: the window draws, as without this class
//   HDR            the steps above, paused; the window turns transparent once a frame is out
//   anything fails the video goes back to the window, tone-mapped, and the reason is kept

#include <QObject>
#include <QPointer>
#include <QQuickWindow>
#include <QTimer>
#include <QVariantMap>
#include <QtQml/qqmlregistration.h>
#include <functional>
#include <memory>
#include "dynamicrange.h"
#include "hdrsurface.h"
#include "mpvcontroller.h"
#include "mpvitem.h"
#include "mpvrenderer.h"

class VideoOutput : public QObject {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(MpvController *controller READ controller WRITE setController NOTIFY changed)
    Q_PROPERTY(MpvItem *item READ item WRITE setItem NOTIFY changed)
    Q_PROPERTY(QQuickWindow *window READ window WRITE setWindow NOTIFY changed)
    // auto: HDR streams as HDR where the desktop can. off: always in the window. Counts from
    // the next file.
    Q_PROPERTY(QString mode READ mode WRITE setMode NOTIFY changed)
    // The video is beneath the window, which has to let it through.
    Q_PROPERTY(bool hdrActive READ hdrActive NOTIFY hdrActiveChanged)
    // range, dolbyVisionProfile, path (embedded | hdr-surface), surface, fallback
    Q_PROPERTY(QVariantMap diagnostics READ diagnostics NOTIFY diagnosticsChanged)
public:
    // What the shell stands on, replaceable by tests.
    struct Platform {
        // Why the desktop cannot show an HDR surface; empty when it can.
        std::function<QString()> missing;
        std::function<HdrSurface *(QQuickWindow *, HdrSurfaceConfig)> surface;
        // The resolution of the output the window is on.
        std::function<QSize(QQuickWindow *)> output;
        // mpv's renderer on that surface applies Dolby Vision metadata.
        bool appliesDolbyVision = hasGpuNext(mpv_client_api_version());
        int stepMs = 2000;        // the window drawing a frame, or a surface being set up
        int firstFrameMs = 20000; // the stream being read again from where it was
    };
    static Platform defaultPlatform();
    // Before the window exists: gives it an alpha channel where an HDR surface is possible.
    static void prepareWindows();

    explicit VideoOutput(QObject *parent = nullptr) : VideoOutput(defaultPlatform(), parent) {}
    VideoOutput(Platform platform, QObject *parent = nullptr);
    ~VideoOutput() override;

    MpvController *controller() const { return controller_; }
    void setController(MpvController *controller);
    MpvItem *item() const { return item_; }
    void setItem(MpvItem *item);
    QQuickWindow *window() const { return window_; }
    void setWindow(QQuickWindow *window);
    QString mode() const { return mode_; }
    void setMode(const QString &mode);
    bool hdrActive() const { return hdrActive_; }
    QVariantMap diagnostics() const { return diagnostics_; }

    bool eventFilter(QObject *watched, QEvent *event) override;
    // What setController() has the controller call.
    void onMpvEvent(const mpv_event &event);

signals:
    void changed();
    void hdrActiveChanged();
    void diagnosticsChanged();

private:
    enum class Holder { Item, Nobody, Surface };
    // What advance() is waiting for.
    enum class Step { None, Detaching, Releasing, Starting, Returning, FirstFrame };

    void opening(quint64 hook);
    void decide();
    void ended();
    void advance();
    void waitFor(Step step, int ms);
    void timedOut();
    void attach();
    void setVideoTrack(const QByteArray &track, quint64 reply);
    void giveUp(const QString &reason);
    void startSurface();
    void surfaceReady();
    void surfaceShown();
    void surfaceFailed(const QString &reason);
    void dropSurface();
    void setHdrActive(bool active);
    void applyOpaque();
    void publish();

    const Platform platform_;
    const QString missing_;
    QPointer<MpvController> controller_;
    std::shared_ptr<MpvCore> core_;
    QPointer<MpvItem> item_;
    QPointer<QQuickWindow> window_;
    std::unique_ptr<HdrSurface> surface_;
    int surfaces_ = 0;       // counts them
    QTimer deadline_;
    QString mode_ = QStringLiteral("auto");
    Holder holder_ = Holder::Item;
    Step step_ = Step::None;
    bool wantSurface_ = false;
    bool playing_ = false;   // a file with video, decided on
    bool decided_ = true;
    bool attached_ = true;   // mpv's video track is on
    QString track_;          // the one to put back; empty while mpv chooses
    quint64 hook_ = 0;       // mpv waits in it
    bool hdrActive_ = false;
    StreamRange range_;
    QString fallback_;
    QVariantMap diagnostics_;
};
