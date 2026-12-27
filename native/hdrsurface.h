#pragma once

// HDR video on a Wayland surface of its own, underneath the app's window.
//
// The window itself stays an ordinary SDR surface. The video goes to a wl_subsurface placed
// below it, with 10-bit buffers at the output's own resolution, described to the compositor as
// BT.2020 PQ through wp_color_manager_v1. libmpv draws into it through its render API from the
// thread this class runs; the compositor blends the page over it.
//
// Everything Wayland happens on a private event queue: Qt owns the connection, and its own
// dispatching never sees these objects.

#include <QMutex>
#include <QSize>
#include <QString>
#include <QThread>
#include <QVariantMap>
#include <QWaitCondition>
#include <mpv/client.h>
#include "dynamicrange.h"

struct wl_compositor;
struct wl_display;
struct wl_surface;

struct HdrSurfaceConfig {
    wl_display *display = nullptr;
    wl_surface *parent = nullptr;
    mpv_handle *mpv = nullptr;   // outlives the surface
    StreamRange range;
    QSize output;                // resolution of the output the window is on; empty: unknown
    QSizeF logicalSize;
    double scale = 1;
    // Tests on a compositor without colour management: go ahead without a description.
    bool untagged = false;
};

class HdrSurface : public QThread {
    Q_OBJECT
public:
    explicit HdrSurface(const HdrSurfaceConfig &config, QObject *parent = nullptr);
    ~HdrSurface() override;

    // What the compositor lacks for an HDR surface; empty when it has everything.
    static QString missingFeature(wl_display *display, bool untagged = false);

    // The resolution of the output called `name`, e.g. HDMI-A-1; empty when it is not there.
    // `connection` has to be another than the windows': the compositor names every wl_output a
    // client has bound in the events of its surfaces, and Qt trips over one already destroyed.
    static QSize outputPixels(wl_display *connection, const QString &name);

    // Whether the compositor may skip what lies beneath `surface`, a window with an alpha
    // channel. Takes effect with the window's next frame.
    static void setOpaque(wl_compositor *compositor, wl_surface *surface, bool opaque);

    // The window changed. Takes effect with the next frame.
    void resize(const QSizeF &logical, double scale, const QSize &output);
    // Ends the thread: mpv's render context is gone and the surface with it on return.
    void stop();

    // What was set up: depth, buffer size, image description. Empty before ready().
    QVariantMap description() const;

signals:
    // mpv has a render context again. The subsurface shows with the window's next frame.
    void ready();
    // The first video frame is on its way to the compositor.
    void firstFrame();
    // Nothing (more) can be shown here. The surface stays until stop().
    void failed(const QString &reason);

protected:
    void run() override;

private:
    struct Session;
    // Called by mpv from any of its threads: a frame is due.
    static void onUpdate(void *self);

    const HdrSurfaceConfig config_;
    mutable QMutex mutex_;
    QWaitCondition changed_;
    QSizeF logicalSize_;
    double scale_;
    QSize output_;
    bool resized_ = false;
    bool frameDue_ = false;
    bool stopping_ = false;
    QVariantMap description_;
};
