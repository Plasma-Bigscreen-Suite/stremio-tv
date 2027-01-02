#include "videooutput.h"
#include <QDebug>
#include <QEvent>
#include <QGuiApplication>
#include <QPlatformSurfaceEvent>
#include <QScreen>
#include <qpa/qplatformnativeinterface.h>
#include <wayland-client.h>

namespace {

constexpr quint64 kHook = 2;
constexpr quint64 kDetachReply = 3;

// On a compositor without colour management the integration test still walks through
// everything else.
bool untagged() {
    return qEnvironmentVariableIntValue("STREMIO_TV_TEST") == 1
        && qEnvironmentVariableIntValue("STREMIO_TV_HDR_UNTAGGED") == 1;
}

QNativeInterface::QWaylandApplication *wayland() {
    return qGuiApp->nativeInterface<QNativeInterface::QWaylandApplication>();
}

wl_surface *surfaceOf(QQuickWindow *window) {
    return static_cast<wl_surface *>(
        QGuiApplication::platformNativeInterface()->nativeResourceForWindow("surface", window));
}

} // namespace

VideoOutput::Platform VideoOutput::defaultPlatform() {
    Platform platform;
    platform.missing = [] {
        // The same for as long as the app runs.
        static const QString missing = wayland()
            ? HdrSurface::missingFeature(wayland()->display(), untagged())
            : QStringLiteral("not on Wayland");
        return missing;
    };
    platform.surface = [](QQuickWindow *window, HdrSurfaceConfig config) {
        config.display = wayland()->display();
        config.parent = surfaceOf(window);
        config.untagged = untagged();
        return new HdrSurface(config);
    };
    platform.output = [](QQuickWindow *window) {
        wl_display *connection = wl_display_connect(nullptr);
        if (!connection) return QSize(); // GCOVR_EXCL_LINE: the window is on that very compositor
        const QSize pixels = HdrSurface::outputPixels(connection, window->screen()->name());
        wl_display_disconnect(connection);
        return pixels;
    };
    return platform;
}

void VideoOutput::prepareWindows() {
    const QString missing = defaultPlatform().missing();
    if (missing.isEmpty()) QQuickWindow::setDefaultAlphaBuffer(true);
    qInfo().noquote() << "HDR surface:" << (missing.isEmpty() ? QStringLiteral("available") : missing);
}

VideoOutput::VideoOutput(Platform platform, QObject *parent)
    : QObject(parent), platform_(std::move(platform)), missing_(platform_.missing()) {
    deadline_.setSingleShot(true);
    connect(&deadline_, &QTimer::timeout, this, &VideoOutput::timedOut);
    publish();
}

VideoOutput::~VideoOutput() {
    if (controller_) controller_->setObserver(nullptr);
    if (window_) window_->removeEventFilter(this);
}

void VideoOutput::setController(MpvController *controller) {
    if (controller_ == controller) return;
    controller_ = controller;
    core_ = controller && controller->available() ? controller->core() : nullptr;
    // Where HDR is out of the question playback never comes past here.
    if (core_ && missing_.isEmpty()) mpv_hook_add(core_->handle, kHook, "on_load", 0);
    if (core_) controller->setObserver([this](const mpv_event &event) { onMpvEvent(event); });
    emit changed();
}

void VideoOutput::setItem(MpvItem *item) {
    if (item_ == item) return;
    item_ = item;
    if (item) {
        connect(item, &MpvItem::contextReleased, this, [this] {
            if (step_ != Step::Releasing) return;
            holder_ = Holder::Nobody;
            waitFor(Step::None, 0);
            advance();
        });
        connect(item, &MpvItem::contextReady, this, [this] {
            if (step_ != Step::Returning) return;
            waitFor(Step::None, 0);
            advance();
        });
    }
    emit changed();
}

void VideoOutput::setWindow(QQuickWindow *window) {
    if (window_ == window) return;
    window_ = window;
    if (window) {
        window->installEventFilter(this);
        applyOpaque();
    }
    emit changed();
}

void VideoOutput::setMode(const QString &mode) {
    if (mode_ == mode) return;
    mode_ = mode;
    emit changed();
}

bool VideoOutput::eventFilter(QObject *watched, QEvent *event) {
    switch (event->type()) {
    case QEvent::PlatformSurface:
        if (static_cast<QPlatformSurfaceEvent *>(event)->surfaceEventType()
            == QPlatformSurfaceEvent::SurfaceAboutToBeDestroyed) {
            // The HDR surface hangs on the window's.
            if (surface_) giveUp(QStringLiteral("the window went away"));
            dropSurface();
        } else {
            applyOpaque();
        }
        break;
    case QEvent::Resize:
    case QEvent::DevicePixelRatioChange:
        if (surface_) surface_->resize(window_->size(), window_->devicePixelRatio(), platform_.output(window_));
        break;
    default:
        break;
    }
    return QObject::eventFilter(watched, event);
}

void VideoOutput::onMpvEvent(const mpv_event &event) {
    switch (event.event_id) {
    case MPV_EVENT_HOOK:
        if (event.reply_userdata == kHook) opening(static_cast<mpv_event_hook *>(event.data)->id);
        break;
    case MPV_EVENT_VIDEO_RECONFIG:
        if (!decided_) decide();
        break;
    case MPV_EVENT_SET_PROPERTY_REPLY:
        if (event.reply_userdata == kDetachReply && step_ == Step::Detaching) {
            waitFor(Step::None, 0);
            attached_ = false;
            advance();
        }
        break;
    case MPV_EVENT_END_FILE:
        ended();
        break;
    case MPV_EVENT_FILE_LOADED:
        // Without the hook: still say what is playing.
        if (!missing_.isEmpty()) decided_ = false;
        break;
    default:
        break;
    }
}

// A file is about to be opened, and mpv waits. It needs a render context as soon as it is.
void VideoOutput::opening(quint64 hook) {
    hook_ = hook;
    decided_ = false;
    range_ = {};
    fallback_.clear();
    if (mode_ == QLatin1String("auto") && item_ && holder_ == Holder::Item) item_->setMode(MpvItem::Mode::Hold);
    publish();
    advance();
}

// The first frame is decoded and not on screen yet.
void VideoOutput::decide() {
    const QVariantMap params = controller_->getProperty(QStringLiteral("video-params")).toMap();
    if (params.isEmpty()) return;
    decided_ = true;
    playing_ = true;
    range_ = streamRange(params, controller_->getProperty(QStringLiteral("track-list")).toList());
    QString reason = embeddedReason(range_, platform_.appliesDolbyVision);
    if (reason.isEmpty()) {
        if (mode_ != QLatin1String("auto")) reason = QStringLiteral("HDR is off in Settings");
        else if (!missing_.isEmpty()) reason = missing_;
        else if (!window_ || !item_) reason = QStringLiteral("no window");
    }
    wantSurface_ = reason.isEmpty();
    // Nothing is lost on an SDR stream.
    fallback_ = range_.transfer == StreamRange::Sdr && range_.dolbyVisionProfile == 0 ? QString() : reason;
    if (range_.name() != QLatin1String("SDR"))
        qInfo().noquote() << range_.name() << "stream:" << (reason.isEmpty() ? QStringLiteral("HDR surface") : reason);
    publish();
    if (wantSurface_) {
        track_ = controller_->getProperty(QStringLiteral("vid")).toString();
        advance();
    } else if (item_) {
        item_->setMode(MpvItem::Mode::Draw);
    }
}

void VideoOutput::ended() {
    decided_ = true;
    playing_ = false;
    wantSurface_ = false;
    if (step_ == Step::FirstFrame) waitFor(Step::None, 0);
    // Which track the next file plays is up to mpv again.
    if (!track_.isEmpty()) setVideoTrack("auto", 0);
    track_.clear();
    advance();
}

// One step nearer to the video being drawn where it should. Every step ends by coming back.
void VideoOutput::advance() {
    if (step_ != Step::None || !core_) return;
    const Holder goal = wantSurface_ ? Holder::Surface : Holder::Item;
    if (holder_ == goal) {
        if (!attached_) attach();
        if (goal == Holder::Item) {
            controller_->holdPause(false);
            if (decided_ && item_) item_->setMode(MpvItem::Mode::Draw);
        }
        if (hook_) mpv_hook_continue(core_->handle, std::exchange(hook_, 0));
        return;
    }
    // libmpv would drop the track itself, as broken, if its render context went first.
    if (playing_ && attached_) {
        controller_->holdPause(true);
        waitFor(Step::Detaching, platform_.stepMs);
        setVideoTrack("no", kDetachReply);
        return;
    }
    switch (holder_) {
    case Holder::Item:
        waitFor(Step::Releasing, platform_.stepMs);
        item_->setMode(MpvItem::Mode::Release);
        break;
    case Holder::Surface:
        dropSurface();
        advance();
        break;
    case Holder::Nobody:
        if (goal == Holder::Surface) {
            startSurface();
        } else {
            holder_ = Holder::Item;
            waitFor(Step::Returning, platform_.stepMs);
            if (item_) item_->setMode(decided_ || mode_ != QLatin1String("auto") ? MpvItem::Mode::Draw : MpvItem::Mode::Hold);
        }
        break;
    }
}

void VideoOutput::waitFor(Step step, int ms) {
    step_ = step;
    if (step == Step::None) deadline_.stop();
    else deadline_.start(ms);
}

void VideoOutput::timedOut() {
    const Step late = std::exchange(step_, Step::None);
    switch (late) {
    case Step::Detaching:
        attached_ = false;
        if (wantSurface_) giveUp(QStringLiteral("the player did not answer"));
        break;
    case Step::Releasing:
        giveUp(QStringLiteral("the window did not let go of the video"));
        break;
    case Step::Starting:
        giveUp(QStringLiteral("the HDR surface was not ready in time"));
        break;
    case Step::FirstFrame:
        giveUp(QStringLiteral("no picture reached the HDR surface"));
        break;
    default:
        // The window draws nothing (it is hidden): go on without.
        break;
    }
    advance();
}

void VideoOutput::setVideoTrack(const QByteArray &track, quint64 reply) {
    const char *value = track.constData();
    mpv_set_property_async(core_->handle, reply, "vid", MPV_FORMAT_STRING, &value);
}

// Puts the video track back, from the frame it was taken off.
void VideoOutput::attach() {
    attached_ = true;
    if (!playing_) return;
    setVideoTrack(track_.toUtf8(), 0);
    // The sound was read on past that frame: line both up again.
    const char *seek[] = {"seek", "0", "relative+exact", nullptr};
    mpv_command_async(core_->handle, 0, seek);
    if (wantSurface_) waitFor(Step::FirstFrame, platform_.firstFrameMs);
}

void VideoOutput::giveUp(const QString &reason) {
    qWarning().noquote() << "HDR surface:" << reason + ", showing the video as SDR";
    fallback_ = reason;
    wantSurface_ = false;
    publish();
}

void VideoOutput::startSurface() {
    HdrSurfaceConfig config;
    config.mpv = core_->handle;
    config.range = range_;
    config.output = platform_.output(window_);
    config.logicalSize = window_->size();
    config.scale = window_->devicePixelRatio();
    surface_.reset(platform_.surface(window_, config));
    // What a surface said last can still be queued when the next one is there.
    const int current = ++surfaces_;
    const auto listen = [&](auto signal, auto slot) {
        connect(surface_.get(), signal, this, [this, current, slot](const auto &...args) {
            if (surface_ && current == surfaces_) (this->*slot)(args...);
        }, Qt::QueuedConnection);
    };
    listen(&HdrSurface::ready, &VideoOutput::surfaceReady);
    listen(&HdrSurface::firstFrame, &VideoOutput::surfaceShown);
    listen(&HdrSurface::failed, &VideoOutput::surfaceFailed);
    holder_ = Holder::Surface;
    waitFor(Step::Starting, platform_.stepMs * 3);
    surface_->start();
}

void VideoOutput::surfaceReady() {
    if (step_ != Step::Starting) return;
    waitFor(Step::None, 0);
    publish();
    // Its place under the window counts from the window's next frame.
    window_->update();
    advance();
}

void VideoOutput::surfaceShown() {
    if (step_ != Step::FirstFrame) return;
    waitFor(Step::None, 0);
    setHdrActive(true);
    publish();
    controller_->holdPause(false);
}

void VideoOutput::surfaceFailed(const QString &reason) {
    waitFor(Step::None, 0);
    giveUp(reason);
    advance();
}

void VideoOutput::dropSurface() {
    if (!surface_) return;
    setHdrActive(false);
    surface_.reset();
    holder_ = Holder::Nobody;
    publish();
}

void VideoOutput::setHdrActive(bool active) {
    if (hdrActive_ == active) return;
    hdrActive_ = active;
    applyOpaque();
    emit hdrActiveChanged();
}

// With its alpha channel the window would count as see-through all the time. The compositor
// treats it as before while no video lies beneath it.
void VideoOutput::applyOpaque() {
    if (!wayland() || !missing_.isEmpty() || !window_ || !window_->handle()) return;
    wl_surface *surface = surfaceOf(window_);
    if (!surface) return;
    HdrSurface::setOpaque(wayland()->compositor(), surface, !hdrActive_);
    window_->update();
}

void VideoOutput::publish() {
    QVariantMap now = {
        {QStringLiteral("range"), range_.name()},
        {QStringLiteral("dolbyVisionProfile"), range_.dolbyVisionProfile},
        {QStringLiteral("path"), hdrActive_ ? QStringLiteral("hdr-surface") : QStringLiteral("embedded")},
        {QStringLiteral("surface"), surface_ ? surface_->description() : QVariantMap()},
        {QStringLiteral("fallback"), fallback_},
    };
    if (now == diagnostics_) return;
    diagnostics_ = now;
    emit diagnosticsChanged();
}
