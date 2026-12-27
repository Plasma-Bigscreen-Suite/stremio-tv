#include "hdrsurface.h"
#include "mpvrenderer.h"
#include "color-management-v1-client.h"
#include "viewporter-client.h"
#include <QByteArray>
#include <QDeadlineTimer>
#include <QDebug>
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <mpv/render_gl.h>
#include <wayland-client.h>
#include <wayland-egl.h>
#include <algorithm>
#include <cerrno>
#include <functional>
#include <memory>
#include <poll.h>
#include <unistd.h>
#include <vector>

namespace {

// How long a frame waits for the compositor to ask for it. A hidden window is never asked, and
// mpv must not stall behind it.
constexpr int kFrameWaitMs = 100;
// How long the compositor may take to answer.
constexpr int kReplyMs = 2000;

struct Output {
    QString name;
    QSize pixels;
};

template <typename T> struct Deleter;
#define DELETER(type, function) \
    template <> struct Deleter<type> { void operator()(type *object) const { function(object); } }
DELETER(wl_event_queue, wl_event_queue_destroy);
DELETER(wl_registry, wl_registry_destroy);
DELETER(wl_output, wl_output_destroy);
DELETER(wl_compositor, wl_compositor_destroy);
DELETER(wl_subcompositor, wl_subcompositor_destroy);
DELETER(wl_surface, wl_surface_destroy);
DELETER(wl_subsurface, wl_subsurface_destroy);
DELETER(wl_callback, wl_callback_destroy);
DELETER(wl_egl_window, wl_egl_window_destroy);
DELETER(wp_viewporter, wp_viewporter_destroy);
DELETER(wp_viewport, wp_viewport_destroy);
DELETER(wp_color_manager_v1, wp_color_manager_v1_destroy);
DELETER(wp_color_management_surface_v1, wp_color_management_surface_v1_destroy);
DELETER(wp_color_management_surface_feedback_v1, wp_color_management_surface_feedback_v1_destroy);
DELETER(wp_image_description_v1, wp_image_description_v1_destroy);
#undef DELETER
template <typename T> using Owned = std::unique_ptr<T, Deleter<T>>;

bool has(quint32 set, quint32 value) { return set & (1u << value); }

// The compositor's globals on a queue of our own.
struct Compositor {
    wl_display *display;
    // Destroyed last: every other object belongs to it.
    Owned<wl_event_queue> queue;
    Owned<wl_registry> registry;
    Owned<wl_compositor> compositor;
    Owned<wl_subcompositor> subcompositor;
    Owned<wp_viewporter> viewporter;
    Owned<wp_color_manager_v1> colors;
    // Bit sets of the enum values the colour manager announced.
    quint32 features = 0, transfers = 0, primaries = 0;

    explicit Compositor(wl_display *wl) : display(wl), queue(wl_display_create_queue(wl)) {
        auto *wrapper = static_cast<wl_display *>(wl_proxy_create_wrapper(wl));
        wl_proxy_set_queue(reinterpret_cast<wl_proxy *>(wrapper), queue.get());
        registry.reset(wl_display_get_registry(wrapper));
        wl_proxy_wrapper_destroy(wrapper);
        static const wl_registry_listener listener = {
            [](void *self, wl_registry *, uint32_t name, const char *interface, uint32_t version) {
                static_cast<Compositor *>(self)->bind(name, interface, version);
            },
            [](void *, wl_registry *, uint32_t) {},
        };
        wl_registry_add_listener(registry.get(), &listener, this);
        // The globals, then what the bound ones say about themselves.
        wl_display_roundtrip_queue(display, queue.get());
        wl_display_roundtrip_queue(display, queue.get());
    }

    template <typename T>
    T *bindAs(uint32_t name, const wl_interface &interface, uint32_t version) {
        return static_cast<T *>(wl_registry_bind(registry.get(), name, &interface, version));
    }

    void bind(uint32_t name, const char *interface, uint32_t version) {
        const QLatin1String is(interface);
        if (is == QLatin1String(wl_compositor_interface.name)) {
            compositor.reset(bindAs<wl_compositor>(name, wl_compositor_interface, std::min(version, 4u)));
        } else if (is == QLatin1String(wl_subcompositor_interface.name)) {
            subcompositor.reset(bindAs<wl_subcompositor>(name, wl_subcompositor_interface, 1));
        } else if (is == QLatin1String(wp_viewporter_interface.name)) {
            viewporter.reset(bindAs<wp_viewporter>(name, wp_viewporter_interface, 1));
        } else if (is == QLatin1String(wp_color_manager_v1_interface.name)) {
            colors.reset(bindAs<wp_color_manager_v1>(name, wp_color_manager_v1_interface, 1));
            static const wp_color_manager_v1_listener listener = {
                [](void *, wp_color_manager_v1 *, uint32_t) {},
                [](void *self, wp_color_manager_v1 *, uint32_t feature) {
                    static_cast<Compositor *>(self)->features |= 1u << (feature & 31);
                },
                [](void *self, wp_color_manager_v1 *, uint32_t transfer) {
                    static_cast<Compositor *>(self)->transfers |= 1u << (transfer & 31);
                },
                [](void *self, wp_color_manager_v1 *, uint32_t named) {
                    static_cast<Compositor *>(self)->primaries |= 1u << (named & 31);
                },
                [](void *, wp_color_manager_v1 *) {},
            };
            wp_color_manager_v1_add_listener(colors.get(), &listener, this);
        }
    }

    QString missing(bool untagged) const {
        if (!compositor || !subcompositor || !viewporter)
            return QStringLiteral("the compositor has no subsurfaces or viewports");
        if (untagged) return {};
        if (!colors) return QStringLiteral("the compositor has no colour management");
        if (!has(features, WP_COLOR_MANAGER_V1_FEATURE_PARAMETRIC)
            || !has(transfers, WP_COLOR_MANAGER_V1_TRANSFER_FUNCTION_ST2084_PQ)
            || !has(primaries, WP_COLOR_MANAGER_V1_PRIMARIES_BT2020))
            return QStringLiteral("the compositor does not take BT.2020 PQ surfaces");
        return {};
    }

    // Reads events for our queue until done() or the time is up; false when it did not get there.
    bool dispatchUntil(const std::function<bool()> &done, int ms) {
        const QDeadlineTimer deadline(ms);
        for (;;) {
            if (wl_display_dispatch_queue_pending(display, queue.get()) < 0) return false;
            if (done()) return true;
            if (deadline.hasExpired()) return false;
            if (wl_display_prepare_read_queue(display, queue.get()) != 0) continue;
            wl_display_flush(display);
            pollfd fd = {wl_display_get_fd(display), POLLIN, 0};
            // Another queue's reader may take the events off the socket: look again soon.
            if (poll(&fd, 1, int(std::min<qint64>(deadline.remainingTime(), 10))) > 0)
                wl_display_read_events(display);
            else
                wl_display_cancel_read(display);
        }
    }
};

// Whether an image description can be used; it says so once.
struct DescriptionState {
    bool ready = false;
    QString error;
    bool answered() const { return ready || !error.isEmpty(); }
    static const wp_image_description_v1_listener listener;
};
const wp_image_description_v1_listener DescriptionState::listener = {
    [](void *self, wp_image_description_v1 *, uint32_t, const char *message) {
        static_cast<DescriptionState *>(self)->error = message && *message
            ? QString::fromUtf8(message) : QStringLiteral("no reason given");
    },
    [](void *self, wp_image_description_v1 *, uint32_t) { static_cast<DescriptionState *>(self)->ready = true; },
    // Version 2 and later; version 1 is bound.
    nullptr,
};

// The luminances of the compositor's preferred description.
struct Preferred {
    double maxLuminance = 0, targetMax = 0, reference = 0;
    bool done = false;
};
const wp_image_description_info_v1_listener kInfoListener = {
    [](void *self, wp_image_description_info_v1 *) { static_cast<Preferred *>(self)->done = true; },
    [](void *, wp_image_description_info_v1 *, int32_t fd, uint32_t) { close(fd); },
    [](void *, wp_image_description_info_v1 *, int32_t, int32_t, int32_t, int32_t, int32_t, int32_t, int32_t, int32_t) {},
    [](void *, wp_image_description_info_v1 *, uint32_t) {},
    [](void *, wp_image_description_info_v1 *, uint32_t) {},
    [](void *, wp_image_description_info_v1 *, uint32_t) {},
    [](void *self, wp_image_description_info_v1 *, uint32_t, uint32_t max, uint32_t reference) {
        static_cast<Preferred *>(self)->maxLuminance = max;
        static_cast<Preferred *>(self)->reference = reference;
    },
    [](void *, wp_image_description_info_v1 *, int32_t, int32_t, int32_t, int32_t, int32_t, int32_t, int32_t, int32_t) {},
    [](void *self, wp_image_description_info_v1 *, uint32_t, uint32_t max) {
        static_cast<Preferred *>(self)->targetMax = max;
    },
    [](void *, wp_image_description_info_v1 *, uint32_t) {},
    [](void *, wp_image_description_info_v1 *, uint32_t) {},
};

void *getProcAddress(void *, const char *name) { return reinterpret_cast<void *>(eglGetProcAddress(name)); }

// The mpv options the surface needs, and what they were before.
class MpvOptions {
public:
    explicit MpvOptions(mpv_handle *mpv) : mpv_(mpv) {}
    ~MpvOptions() {
        for (const auto &[name, value] : before_) mpv_set_property_string(mpv_, name, value.constData());
    }
    void set(const char *name, const QByteArray &value) {
        if (char *old = mpv_get_property_string(mpv_, name)) {
            before_.emplace_back(name, QByteArray(old));
            mpv_free(old);
        }
        mpv_set_property_string(mpv_, name, value.constData());
    }

private:
    mpv_handle *mpv_;
    std::vector<std::pair<const char *, QByteArray>> before_;
};

} // namespace

// Everything that lives as long as the thread runs, on that thread.
struct HdrSurface::Session {
    explicit Session(const HdrSurfaceConfig &c) : config(c), wl(c.display), options(c.mpv) {}
    ~Session();

    QString start();
    QString describe();
    QString startEgl();
    QString startMpv(HdrSurface *owner);
    void resize(const QSizeF &logical, double scale, const QSize &output);
    bool draw();

    const HdrSurfaceConfig &config;
    Compositor wl;
    MpvOptions options;
    Owned<wl_surface> surface;
    Owned<wl_subsurface> subsurface;
    Owned<wp_viewport> viewport;
    Owned<wp_color_management_surface_v1> colorSurface;
    Owned<wp_image_description_v1> image;
    Owned<wl_egl_window> window;
    Owned<wl_callback> frame;
    QSize pixels;
    HdrTarget target;
    int depth = 0;
    EGLDisplay egl = EGL_NO_DISPLAY;
    EGLConfig eglConfig = nullptr;
    EGLContext context = EGL_NO_CONTEXT;
    EGLSurface eglSurface = EGL_NO_SURFACE;
    mpv_render_context *render = nullptr;
    const char *renderer = "gpu";
};

HdrSurface::Session::~Session() {
    if (render) {
        mpv_render_context_set_update_callback(render, nullptr, nullptr);
        mpv_render_context_free(render);
    }
    // The display is Qt's too: never eglTerminate it.
    if (egl != EGL_NO_DISPLAY) {
        eglMakeCurrent(egl, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        if (eglSurface != EGL_NO_SURFACE) eglDestroySurface(egl, eglSurface);
        if (context != EGL_NO_CONTEXT) eglDestroyContext(egl, context);
        eglReleaseThread();
    }
    window.reset();
    frame.reset();
    colorSurface.reset();
    viewport.reset();
    subsurface.reset();
    surface.reset();
    wl_display_flush(config.display);
}

QString HdrSurface::Session::start() {
    const QString missing = wl.missing(config.untagged);
    if (!missing.isEmpty()) return missing;
    surface.reset(wl_compositor_create_surface(wl.compositor.get()));
    subsurface.reset(wl_subcompositor_get_subsurface(wl.subcompositor.get(), surface.get(), config.parent));
    wl_subsurface_place_below(subsurface.get(), config.parent);
    // Frames come at the video's pace, not with the page's.
    wl_subsurface_set_desync(subsurface.get());
    viewport.reset(wp_viewporter_get_viewport(wl.viewporter.get(), surface.get()));
    // The window above takes the pointer; nothing below shows through the video.
    wl_region *region = wl_compositor_create_region(wl.compositor.get());
    wl_surface_set_input_region(surface.get(), region);
    wl_region_add(region, 0, 0, INT32_MAX, INT32_MAX);
    wl_surface_set_opaque_region(surface.get(), region);
    wl_region_destroy(region);
    resize(config.logicalSize, config.scale, config.output);
    const QString error = describe();
    return error.isEmpty() ? startEgl() : error;
}

// Asks what the display can do (of the window: this surface is on no output yet), settles on a
// target and tags the surface with it.
QString HdrSurface::Session::describe() {
    if (!wl.colors) {
        target = hdrTarget(config.range, 0);
        return {};
    }
    double displayPeak = 0;
    {
        Owned<wp_color_management_surface_feedback_v1> feedback(
            wp_color_manager_v1_get_surface_feedback(wl.colors.get(), config.parent));
        Owned<wp_image_description_v1> preferred(
            wp_color_management_surface_feedback_v1_get_preferred_parametric(feedback.get()));
        DescriptionState state;
        wp_image_description_v1_add_listener(preferred.get(), &DescriptionState::listener, &state);
        if (wl.dispatchUntil([&] { return state.answered(); }, kReplyMs) && state.ready) {
            Preferred values;
            auto *info = wp_image_description_v1_get_information(preferred.get());
            wp_image_description_info_v1_add_listener(info, &kInfoListener, &values);
            wl.dispatchUntil([&] { return values.done; }, kReplyMs);
            wp_image_description_info_v1_destroy(info);
            displayPeak = pqDisplayPeak(values.targetMax > 0 ? values.targetMax : values.maxLuminance, values.reference);
        }
    }
    target = hdrTarget(config.range, displayPeak);

    auto *params = wp_color_manager_v1_create_parametric_creator(wl.colors.get());
    wp_image_description_creator_params_v1_set_primaries_named(params, WP_COLOR_MANAGER_V1_PRIMARIES_BT2020);
    wp_image_description_creator_params_v1_set_tf_named(params, WP_COLOR_MANAGER_V1_TRANSFER_FUNCTION_ST2084_PQ);
    if (has(wl.features, WP_COLOR_MANAGER_V1_FEATURE_SET_MASTERING_DISPLAY_PRIMARIES)) {
        if (config.range.hasPrimaries) {
            int32_t p[8];
            std::transform(config.range.primaries.begin(), config.range.primaries.end(), p,
                           [](double v) { return int32_t(v * 1e6 + 0.5); });
            wp_image_description_creator_params_v1_set_mastering_display_primaries(
                params, p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7]);
        }
        wp_image_description_creator_params_v1_set_mastering_luminance(
            params, uint32_t(target.minLuminance * 10000 + 0.5), uint32_t(target.maxLuminance));
    }
    if (target.maxCll > 0) wp_image_description_creator_params_v1_set_max_cll(params, uint32_t(target.maxCll));
    if (target.maxFall > 0) wp_image_description_creator_params_v1_set_max_fall(params, uint32_t(target.maxFall));
    image.reset(wp_image_description_creator_params_v1_create(params));
    DescriptionState state;
    wp_image_description_v1_add_listener(image.get(), &DescriptionState::listener, &state);
    if (!wl.dispatchUntil([&] { return state.answered(); }, kReplyMs))
        return QStringLiteral("the compositor did not answer the HDR image description");
    if (!state.ready) return QStringLiteral("the compositor refused the HDR image description: ") + state.error;
    colorSurface.reset(wp_color_manager_v1_get_surface(wl.colors.get(), surface.get()));
    wp_color_management_surface_v1_set_image_description(colorSurface.get(), image.get(),
                                                         WP_COLOR_MANAGER_V1_RENDER_INTENT_PERCEPTUAL);
    return {};
}

QString HdrSurface::Session::startEgl() {
    // The connection's EGL display, the one Qt uses as well.
    egl = eglGetPlatformDisplay(EGL_PLATFORM_WAYLAND_KHR, config.display, nullptr);
    if (egl == EGL_NO_DISPLAY || !eglInitialize(egl, nullptr, nullptr)) {
        // GCOVR_EXCL_START: Qt Quick already draws through this very display
        egl = EGL_NO_DISPLAY;
        return QStringLiteral("no EGL display");
        // GCOVR_EXCL_STOP
    }

    // OpenGL like mpv prefers it, else OpenGL ES; 10 bits per colour before 8.
    struct Api { EGLenum api; EGLint renderable; std::vector<EGLint> attributes; };
    const Api apis[] = {
        {EGL_OPENGL_API, EGL_OPENGL_BIT,
         {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 3,
          EGL_CONTEXT_OPENGL_PROFILE_MASK, EGL_CONTEXT_OPENGL_CORE_PROFILE_BIT, EGL_NONE}},
        {EGL_OPENGL_ES_API, EGL_OPENGL_ES3_BIT, {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_NONE}},
    };
    for (const Api &api : apis) {
        if (!eglBindAPI(api.api)) continue; // GCOVR_EXCL_LINE: Mesa has both
        for (const int bits : {10, 8}) {
            const EGLint wanted[] = {EGL_SURFACE_TYPE, EGL_WINDOW_BIT, EGL_RENDERABLE_TYPE, api.renderable,
                                     EGL_RED_SIZE, bits, EGL_GREEN_SIZE, bits, EGL_BLUE_SIZE, bits, EGL_NONE};
            EGLint count = 0;
            eglChooseConfig(egl, wanted, nullptr, 0, &count);
            std::vector<EGLConfig> configs(size_t(std::max(count, 0)));
            eglChooseConfig(egl, wanted, configs.data(), count, &count);
            for (EGLConfig candidate : configs) {
                EGLint red = 0;
                eglGetConfigAttrib(egl, candidate, EGL_RED_SIZE, &red);
                if (red != bits) continue; // more than asked for: half floats
                context = eglCreateContext(egl, candidate, EGL_NO_CONTEXT, api.attributes.data());
                if (context == EGL_NO_CONTEXT) break;
                eglConfig = candidate;
                depth = bits;
                break;
            }
            if (context != EGL_NO_CONTEXT) break;
        }
        if (context != EGL_NO_CONTEXT) break;
    }
    if (context == EGL_NO_CONTEXT) return QStringLiteral("no OpenGL context for the HDR surface"); // GCOVR_EXCL_LINE: as above

    window.reset(wl_egl_window_create(surface.get(), pixels.width(), pixels.height()));
    eglSurface = eglCreatePlatformWindowSurface(egl, eglConfig, window.get(), nullptr);
    if (eglSurface == EGL_NO_SURFACE || !eglMakeCurrent(egl, eglSurface, eglSurface, context))
        return QStringLiteral("no EGL surface for the HDR surface"); // GCOVR_EXCL_LINE: as above
    // Paced by our own frame callbacks: EGL would wait forever behind a hidden window.
    eglSwapInterval(egl, 0);
    return {};
}

QString HdrSurface::Session::startMpv(HdrSurface *owner) {
    // Before there is a render context, when mpv cannot be waiting for this thread.
    options.set("target-prim", "bt.2020");
    options.set("target-trc", "pq");
    options.set("target-peak", QByteArray::number(target.targetPeak));
    options.set("hdr-compute-peak", "no");
    // gpu-next also compresses highlights differently: only for the streams that need it.
    renderer = config.range.needsDolbyVision() ? "gpu-next" : "gpu";
    mpv_opengl_init_params gl = {getProcAddress, nullptr};
    mpv_render_param params[] = {
        {MPV_RENDER_PARAM_API_TYPE, const_cast<char *>(MPV_RENDER_API_TYPE_OPENGL)},
        {MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, &gl},
        {kMpvRenderer, const_cast<char *>(renderer)},
        // Hardware decoded frames go straight to the GPU's textures.
        {MPV_RENDER_PARAM_WL_DISPLAY, config.display},
        {MPV_RENDER_PARAM_INVALID, nullptr},
    };
    const int error = mpv_render_context_create(&render, config.mpv, params);
    if (error < 0) {
        render = nullptr;
        return QStringLiteral("libmpv refused the HDR surface: ") + QString::fromUtf8(mpv_error_string(error));
    }
    mpv_render_context_set_update_callback(render, onUpdate, owner);
    return {};
}

void HdrSurface::Session::resize(const QSizeF &logical, double scale, const QSize &output) {
    pixels = nativeBufferSize(logical, scale, output);
    const QSize shown = logical.toSize().expandedTo({1, 1});
    wp_viewport_set_destination(viewport.get(), shown.width(), shown.height());
    if (window) wl_egl_window_resize(window.get(), pixels.width(), pixels.height(), 0, 0);
}

bool HdrSurface::Session::draw() {
    // The compositor asks for the next frame when it has shown the last one.
    if (frame) {
        wl.dispatchUntil([this] { return !frame; }, kFrameWaitMs);
        frame.reset();
    }
    if (wl_display_get_error(config.display)) return false;
    mpv_opengl_fbo fbo = {0, pixels.width(), pixels.height(), 0};
    int flip = 1;
    mpv_render_param params[] = {
        {MPV_RENDER_PARAM_OPENGL_FBO, &fbo},
        {MPV_RENDER_PARAM_FLIP_Y, &flip},
        {MPV_RENDER_PARAM_DEPTH, &depth},
        {MPV_RENDER_PARAM_INVALID, nullptr},
    };
    if (mpv_render_context_render(render, params) < 0) return false;
    // Goes out with the commit eglSwapBuffers makes.
    frame.reset(wl_surface_frame(surface.get()));
    static const wl_callback_listener listener = {
        [](void *self, wl_callback *, uint32_t) { static_cast<Session *>(self)->frame.reset(); },
    };
    wl_callback_add_listener(frame.get(), &listener, this);
    if (!eglSwapBuffers(egl, eglSurface)) return false;
    mpv_render_context_report_swap(render);
    return true;
}

HdrSurface::HdrSurface(const HdrSurfaceConfig &config, QObject *parent)
    : QThread(parent), config_(config), logicalSize_(config.logicalSize), scale_(config.scale), output_(config.output) {}

HdrSurface::~HdrSurface() { stop(); }

QString HdrSurface::missingFeature(wl_display *display, bool untagged) {
    return Compositor(display).missing(untagged);
}

QSize HdrSurface::outputPixels(wl_display *connection, const QString &name) {
    using Outputs = std::vector<std::pair<Owned<wl_output>, std::unique_ptr<Output>>>;
    Outputs found;
    const Owned<wl_registry> registry(wl_display_get_registry(connection));
    static const wl_registry_listener listener = {
        [](void *self, wl_registry *r, uint32_t global, const char *interface, uint32_t version) {
            if (QLatin1String(interface) != QLatin1String(wl_output_interface.name) || version < 4) return;
            auto *proxy = static_cast<wl_output *>(wl_registry_bind(r, global, &wl_output_interface, 4));
            auto &outputs = *static_cast<Outputs *>(self);
            outputs.emplace_back(proxy, std::make_unique<Output>());
            static const wl_output_listener described = {
                [](void *, wl_output *, int32_t, int32_t, int32_t, int32_t, int32_t, const char *, const char *, int32_t) {},
                [](void *output, wl_output *, uint32_t flags, int32_t width, int32_t height, int32_t) {
                    if (flags & WL_OUTPUT_MODE_CURRENT) static_cast<Output *>(output)->pixels = {width, height};
                },
                [](void *, wl_output *) {},
                [](void *, wl_output *, int32_t) {},
                [](void *output, wl_output *, const char *text) {
                    static_cast<Output *>(output)->name = QString::fromUtf8(text);
                },
                [](void *, wl_output *, const char *) {},
            };
            wl_output_add_listener(proxy, &described, outputs.back().second.get());
        },
        [](void *, wl_registry *, uint32_t) {},
    };
    wl_registry_add_listener(registry.get(), &listener, &found);
    // The outputs, then what they say about themselves.
    wl_display_roundtrip(connection);
    wl_display_roundtrip(connection);
    for (const auto &[proxy, output] : found)
        if (output->name == name) return output->pixels;
    return {};
}

void HdrSurface::setOpaque(wl_compositor *compositor, wl_surface *surface, bool opaque) {
    wl_region *region = nullptr;
    if (opaque) {
        region = wl_compositor_create_region(compositor);
        wl_region_add(region, 0, 0, INT32_MAX, INT32_MAX);
    }
    wl_surface_set_opaque_region(surface, region);
    if (region) wl_region_destroy(region);
}

void HdrSurface::resize(const QSizeF &logical, double scale, const QSize &output) {
    QMutexLocker lock(&mutex_);
    if (logical == logicalSize_ && scale == scale_ && output == output_) return;
    logicalSize_ = logical;
    output_ = output;
    scale_ = scale;
    resized_ = true;
    changed_.wakeAll();
}

void HdrSurface::stop() {
    {
        QMutexLocker lock(&mutex_);
        stopping_ = true;
        changed_.wakeAll();
    }
    wait();
}

QVariantMap HdrSurface::description() const {
    QMutexLocker lock(&mutex_);
    return description_;
}

void HdrSurface::onUpdate(void *self) {
    auto *surface = static_cast<HdrSurface *>(self);
    QMutexLocker lock(&surface->mutex_);
    surface->frameDue_ = true;
    surface->changed_.wakeAll();
}

void HdrSurface::run() {
    Session session(config_);
    QString error = session.start();
    if (error.isEmpty()) error = session.startMpv(this);
    if (error.isEmpty()) {
        const auto describe = [&] {
            description_ = {
                {QStringLiteral("renderer"), QString::fromLatin1(session.renderer)},
                {QStringLiteral("depth"), session.depth},
                {QStringLiteral("width"), session.pixels.width()},
                {QStringLiteral("height"), session.pixels.height()},
                {QStringLiteral("tagged"), bool(session.colorSurface)},
                {QStringLiteral("primaries"), QStringLiteral("bt.2020")},
                {QStringLiteral("transfer"), QStringLiteral("pq")},
                {QStringLiteral("minLuminance"), session.target.minLuminance},
                {QStringLiteral("maxLuminance"), session.target.maxLuminance},
                {QStringLiteral("maxCll"), session.target.maxCll},
                {QStringLiteral("maxFall"), session.target.maxFall},
                {QStringLiteral("targetPeak"), session.target.targetPeak},
            };
        };
        {
            QMutexLocker lock(&mutex_);
            describe();
        }
        emit ready();
        bool shown = false;
        for (;;) {
            {
                QMutexLocker lock(&mutex_);
                while (!stopping_ && !frameDue_ && !resized_) changed_.wait(&mutex_);
                if (stopping_) break;
                frameDue_ = false;
                if (resized_) {
                    resized_ = false;
                    session.resize(logicalSize_, scale_, output_);
                    describe();
                }
            }
            const bool frame = mpv_render_context_update(session.render) & MPV_RENDER_UPDATE_FRAME;
            // Without a new frame the one on screen is drawn again (a resize, subtitles).
            if (!frame && !shown) continue;
            if (!session.draw()) {
                error = QStringLiteral("drawing on the HDR surface failed");
                break;
            }
            if (!shown) emit firstFrame();
            shown = true;
        }
    }
    if (!error.isEmpty()) {
        // The owner takes the video off this surface first and stops it then: freeing a
        // render context in use costs mpv its video track.
        emit failed(error);
        QMutexLocker lock(&mutex_);
        while (!stopping_) changed_.wait(&mutex_);
    }
}
