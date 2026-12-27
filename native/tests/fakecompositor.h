#pragma once
// A Wayland compositor for the HDR surface's test: in this process, on a thread of its own, with
// exactly the globals and the behaviour a test asks for. It draws nothing; it writes down what
// it is told. Mesa's software renderer needs no more than wl_shm from it.
#include "color-management-v1-server.h"
#include "viewporter-server.h"
#include <QMap>
#include <QMutex>
#include <QSize>
#include <QStringList>
#include <atomic>
#include <fcntl.h>
#include <sys/socket.h>
#include <thread>
#include <unistd.h>
#include <vector>
#include <wayland-client-core.h>
#include <wayland-server.h>

struct FakeCompositor {
    // ---- set before start() ----
    bool viewporter = true;
    bool colors = true;
    bool pq = true;                 // parametric descriptions, ST 2084
    bool mastering = true;          // feature set_mastering_display_primaries
    bool tenBit = true;             // 10-bit buffer formats
    bool preferred = true;          // answers get_preferred_parametric with `ready`
    enum Answer { Ready, Refused, Silent } answer = Ready;
    std::atomic<bool> asksForFrames {true}; // sends frame callbacks; off: a hidden window

    // ---- what the client did ----
    struct Seen {
        QStringList requests;           // in order, the ones that matter
        QMap<QString, QList<int>> image; // the image description's requests and values
        QSize buffer, destination;
        uint32_t format = 0;
        QList<uint32_t> pixels;         // eight across the middle, left to right
        int commits = 0;
    };
    Seen seen() {
        QMutexLocker lock(&mutex_);
        return seen_;
    }

    wl_display *start() {
        server_ = wl_display_create();
        wl_display_init_shm(server_);
        if (tenBit) {
            wl_display_add_shm_format(server_, WL_SHM_FORMAT_XRGB2101010);
            wl_display_add_shm_format(server_, WL_SHM_FORMAT_ARGB2101010);
        }
        wl_global_create(server_, &wl_compositor_interface, 4, this, bind<&wl_compositor_interface, compositorImpl>);
        wl_global_create(server_, &wl_subcompositor_interface, 1, this, bind<&wl_subcompositor_interface, subcompositorImpl>);
        if (viewporter)
            wl_global_create(server_, &wp_viewporter_interface, 1, this, bind<&wp_viewporter_interface, viewporterImpl>);
        if (colors) wl_global_create(server_, &wp_color_manager_v1_interface, 2, this, bindColors);
        wl_global_create(server_, &wl_output_interface, 4, this, bindOutput);
        int fds[2];
        socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, fds);
        client_ = wl_client_create(server_, fds[0]);
        pipe2(quit_, O_CLOEXEC);
        wl_event_loop_add_fd(wl_display_get_event_loop(server_), quit_[0], WL_EVENT_READABLE,
                             [](int fd, uint32_t, void *self) { static_cast<FakeCompositor *>(self)->told(fd); return 0; }, this);
        thread_ = std::thread([this] { wl_display_run(server_); });
        return wl_display_connect_to_fd(fds[1]);
    }
    // Throws the client out, like a compositor that crashed.
    void disconnect() { tell('d'); }
    ~FakeCompositor() {
        if (!server_) return;
        tell('q');
        thread_.join();
        wl_display_destroy_clients(server_);
        wl_display_destroy(server_);
        close(quit_[0]);
        close(quit_[1]);
    }

private:
    wl_display *server_ = nullptr;
    wl_client *client_ = nullptr;
    std::thread thread_;
    int quit_[2] = {-1, -1};
    QMutex mutex_;
    Seen seen_;

    struct Surface {
        FakeCompositor *self;
        wl_resource *buffer;
        std::vector<wl_resource *> callbacks;
    };

    void tell(char what) { [[maybe_unused]] auto n = write(quit_[1], &what, 1); }
    void told(int fd) {
        char what = 0;
        [[maybe_unused]] auto n = read(fd, &what, 1);
        if (what == 'd') wl_client_destroy(client_);
        else wl_display_terminate(server_);
    }
    // Something else is plugged in and out while the client looks around.
    void comeAndGo() {
        wl_global_destroy(wl_global_create(server_, &wl_seat_interface, 1, this,
                                           [](wl_client *, void *, uint32_t, uint32_t) {}));
    }
    void note(const QString &request) {
        QMutexLocker lock(&mutex_);
        seen_.requests << request;
    }
    void image(const char *request, QList<int> values) {
        QMutexLocker lock(&mutex_);
        seen_.image.insert(QLatin1String(request), values);
    }
    static FakeCompositor *of(wl_resource *r) { return static_cast<FakeCompositor *>(wl_resource_get_user_data(r)); }
    static void destroy(wl_client *, wl_resource *r) { wl_resource_destroy(r); }

    template <const wl_interface *I, const auto &Impl>
    static void bind(wl_client *client, void *self, uint32_t version, uint32_t id) {
        wl_resource_set_implementation(wl_resource_create(client, I, int(version), id), &Impl, self, nullptr);
    }
    static wl_resource *make(wl_client *client, const wl_interface *interface, wl_resource *from, uint32_t id,
                             const void *impl, void *data) {
        auto *r = wl_resource_create(client, interface, wl_resource_get_version(from), id);
        wl_resource_set_implementation(r, impl, data, nullptr);
        return r;
    }

    // ---- wl_compositor ----
    static inline const struct wl_region_interface regionImpl = {
        destroy, [](wl_client *, wl_resource *, int32_t, int32_t, int32_t, int32_t) {},
        [](wl_client *, wl_resource *, int32_t, int32_t, int32_t, int32_t) {},
    };
    static Surface *surfaceOf(wl_resource *r) { return static_cast<Surface *>(wl_resource_get_user_data(r)); }
    static void commit(Surface *s) {
        if (s->buffer) {
            auto *shm = wl_shm_buffer_get(s->buffer);
            QMutexLocker lock(&s->self->mutex_);
            s->self->seen_.buffer = {wl_shm_buffer_get_width(shm), wl_shm_buffer_get_height(shm)};
            s->self->seen_.format = wl_shm_buffer_get_format(shm);
            s->self->seen_.pixels.clear();
            wl_shm_buffer_begin_access(shm);
            const auto *line = static_cast<const char *>(wl_shm_buffer_get_data(shm))
                + wl_shm_buffer_get_height(shm) / 2 * wl_shm_buffer_get_stride(shm);
            for (int i = 0; i < 8; ++i)
                s->self->seen_.pixels << reinterpret_cast<const uint32_t *>(line)[(2 * i + 1) * wl_shm_buffer_get_width(shm) / 16];
            wl_shm_buffer_end_access(shm);
            s->self->seen_.commits++;
            wl_buffer_send_release(s->buffer);
            s->buffer = nullptr;
        }
        if (!s->self->asksForFrames) return;
        for (wl_resource *callback : std::exchange(s->callbacks, {})) {
            wl_callback_send_done(callback, 0);
            wl_resource_destroy(callback);
        }
    }
    static inline const struct wl_surface_interface surfaceImpl = {
        destroy,
        [](wl_client *, wl_resource *r, wl_resource *buffer, int32_t, int32_t) { surfaceOf(r)->buffer = buffer; },
        [](wl_client *, wl_resource *, int32_t, int32_t, int32_t, int32_t) {},
        [](wl_client *c, wl_resource *r, uint32_t id) {
            surfaceOf(r)->callbacks.push_back(wl_resource_create(c, &wl_callback_interface, 1, id));
        },
        [](wl_client *, wl_resource *r, wl_resource *region) {
            surfaceOf(r)->self->note(region ? QStringLiteral("opaque") : QStringLiteral("not opaque"));
        },
        [](wl_client *, wl_resource *, wl_resource *) {},
        [](wl_client *, wl_resource *r) { commit(surfaceOf(r)); },
        [](wl_client *, wl_resource *, int32_t) {},
        [](wl_client *, wl_resource *, int32_t) {},
        [](wl_client *, wl_resource *, int32_t, int32_t, int32_t, int32_t) {},
        [](wl_client *, wl_resource *, int32_t, int32_t) {},
#ifdef WL_SURFACE_GET_RELEASE_SINCE_VERSION
        [](wl_client *, wl_resource *, uint32_t) {},
#endif
    };
    static inline const struct wl_compositor_interface compositorImpl = {
        [](wl_client *c, wl_resource *r, uint32_t id) {
            auto *resource = wl_resource_create(c, &wl_surface_interface, wl_resource_get_version(r), id);
            wl_resource_set_implementation(resource, &surfaceImpl, new Surface{of(r), nullptr, {}},
                                           [](wl_resource *gone) { delete surfaceOf(gone); });
        },
        [](wl_client *c, wl_resource *r, uint32_t id) { make(c, &wl_region_interface, r, id, &regionImpl, nullptr); },
#ifdef WL_COMPOSITOR_RELEASE_SINCE_VERSION
        destroy,
#endif
    };

    // ---- wl_subcompositor, wp_viewporter ----
    static inline const struct wl_subsurface_interface subsurfaceImpl = {
        [](wl_client *, wl_resource *r) { of(r)->note(QStringLiteral("subsurface gone")); wl_resource_destroy(r); },
        [](wl_client *, wl_resource *, int32_t, int32_t) {},
        [](wl_client *, wl_resource *, wl_resource *) {},
        [](wl_client *, wl_resource *r, wl_resource *) { of(r)->note(QStringLiteral("below")); },
        [](wl_client *, wl_resource *) {},
        [](wl_client *, wl_resource *r) { of(r)->note(QStringLiteral("desync")); },
    };
    static inline const struct wl_subcompositor_interface subcompositorImpl = {
        destroy,
        [](wl_client *c, wl_resource *r, uint32_t id, wl_resource *, wl_resource *) {
            make(c, &wl_subsurface_interface, r, id, &subsurfaceImpl, of(r));
        },
    };
    static inline const struct wp_viewport_interface viewportImpl = {
        destroy,
        [](wl_client *, wl_resource *, wl_fixed_t, wl_fixed_t, wl_fixed_t, wl_fixed_t) {},
        [](wl_client *, wl_resource *r, int32_t w, int32_t h) {
            QMutexLocker lock(&of(r)->mutex_);
            of(r)->seen_.destination = {w, h};
        },
    };
    static inline const struct wp_viewporter_interface viewporterImpl = {
        destroy,
        [](wl_client *c, wl_resource *r, uint32_t id, wl_resource *) {
            make(c, &wp_viewport_interface, r, id, &viewportImpl, of(r));
        },
    };

    // ---- wl_output ----
    static inline const struct wl_output_interface outputImpl = {destroy};
    static void bindOutput(wl_client *client, void *data, uint32_t version, uint32_t id) {
        auto *self = static_cast<FakeCompositor *>(data);
        self->comeAndGo();
        auto *r = wl_resource_create(client, &wl_output_interface, int(version), id);
        wl_resource_set_implementation(r, &outputImpl, self, nullptr);
        wl_output_send_geometry(r, 0, 0, 0, 0, 0, "make", "model", 0);
        wl_output_send_mode(r, 0, 1, 1, 0);
        wl_output_send_mode(r, WL_OUTPUT_MODE_CURRENT, 1280, 720, 60000);
        wl_output_send_scale(r, 2);
        wl_output_send_name(r, "TEST-1");
        wl_output_send_description(r, "a test's output");
        wl_output_send_done(r);
    }

    // ---- wp_color_manager_v1 ----
    static void bindColors(wl_client *client, void *data, uint32_t version, uint32_t id) {
        auto *self = static_cast<FakeCompositor *>(data);
        self->comeAndGo();
        auto *r = wl_resource_create(client, &wp_color_manager_v1_interface, int(version), id);
        wl_resource_set_implementation(r, &colorsImpl, self, nullptr);
        wp_color_manager_v1_send_supported_intent(r, WP_COLOR_MANAGER_V1_RENDER_INTENT_PERCEPTUAL);
        if (self->pq) wp_color_manager_v1_send_supported_feature(r, WP_COLOR_MANAGER_V1_FEATURE_PARAMETRIC);
        if (self->mastering)
            wp_color_manager_v1_send_supported_feature(r, WP_COLOR_MANAGER_V1_FEATURE_SET_MASTERING_DISPLAY_PRIMARIES);
        wp_color_manager_v1_send_supported_tf_named(r, WP_COLOR_MANAGER_V1_TRANSFER_FUNCTION_ST2084_PQ);
        wp_color_manager_v1_send_supported_primaries_named(r, WP_COLOR_MANAGER_V1_PRIMARIES_BT2020);
        wp_color_manager_v1_send_done(r);
    }
    static inline const struct wp_image_description_v1_interface imageImpl = {
        destroy,
        // A display of 800 cd/m², its reference white where PQ has it.
        [](wl_client *c, wl_resource *r, uint32_t id) {
            auto *info = wl_resource_create(c, &wp_image_description_info_v1_interface, wl_resource_get_version(r), id);
            const int icc = open("/dev/null", O_RDONLY | O_CLOEXEC);
            wp_image_description_info_v1_send_icc_file(info, icc, 1);
            close(icc);
            wp_image_description_info_v1_send_primaries(info, 1, 2, 3, 4, 5, 6, 7, 8);
            wp_image_description_info_v1_send_primaries_named(info, WP_COLOR_MANAGER_V1_PRIMARIES_BT2020);
            wp_image_description_info_v1_send_tf_power(info, 22000);
            wp_image_description_info_v1_send_tf_named(info, WP_COLOR_MANAGER_V1_TRANSFER_FUNCTION_ST2084_PQ);
            wp_image_description_info_v1_send_luminances(info, 50, 10000, 203);
            wp_image_description_info_v1_send_target_primaries(info, 1, 2, 3, 4, 5, 6, 7, 8);
            wp_image_description_info_v1_send_target_luminance(info, 50, 800);
            wp_image_description_info_v1_send_target_max_cll(info, 800);
            wp_image_description_info_v1_send_target_max_fall(info, 400);
            wp_image_description_info_v1_send_done(info);
            wl_resource_destroy(info);
        },
    };
    static inline const struct wp_color_management_surface_v1_interface colorSurfaceImpl = {
        destroy,
        [](wl_client *, wl_resource *r, wl_resource *, uint32_t intent) {
            of(r)->note(QStringLiteral("described %1").arg(intent));
        },
        [](wl_client *, wl_resource *) {},
    };
    static inline const struct wp_color_management_surface_feedback_v1_interface feedbackImpl = {
        destroy,
        [](wl_client *, wl_resource *, uint32_t) {},
        [](wl_client *c, wl_resource *r, uint32_t id) {
            auto *image = make(c, &wp_image_description_v1_interface, r, id, &imageImpl, of(r));
            if (of(r)->preferred) wp_image_description_v1_send_ready(image, 1);
            else wp_image_description_v1_send_failed(image, WP_IMAGE_DESCRIPTION_V1_CAUSE_NO_OUTPUT, "");
        },
    };
    static inline const struct wp_image_description_creator_params_v1_interface paramsImpl = {
        [](wl_client *c, wl_resource *r, uint32_t id) {
            auto *image = make(c, &wp_image_description_v1_interface, r, id, &imageImpl, of(r));
            if (of(r)->answer == Ready) wp_image_description_v1_send_ready(image, 2);
            if (of(r)->answer == Refused)
                wp_image_description_v1_send_failed(image, WP_IMAGE_DESCRIPTION_V1_CAUSE_UNSUPPORTED, "not today");
            wl_resource_destroy(r);
        },
        [](wl_client *, wl_resource *r, uint32_t tf) { of(r)->image("transfer", {int(tf)}); },
        [](wl_client *, wl_resource *, uint32_t) {},
        [](wl_client *, wl_resource *r, uint32_t named) { of(r)->image("primaries", {int(named)}); },
        [](wl_client *, wl_resource *, int32_t, int32_t, int32_t, int32_t, int32_t, int32_t, int32_t, int32_t) {},
        [](wl_client *, wl_resource *, uint32_t, uint32_t, uint32_t) {},
        [](wl_client *, wl_resource *r, int32_t a, int32_t b, int32_t c, int32_t d, int32_t e, int32_t f, int32_t g, int32_t h) {
            of(r)->image("mastering primaries", {a, b, c, d, e, f, g, h});
        },
        [](wl_client *, wl_resource *r, uint32_t min, uint32_t max) { of(r)->image("mastering luminance", {int(min), int(max)}); },
        [](wl_client *, wl_resource *r, uint32_t cll) { of(r)->image("max cll", {int(cll)}); },
        [](wl_client *, wl_resource *r, uint32_t fall) { of(r)->image("max fall", {int(fall)}); },
    };
    static inline const struct wp_color_manager_v1_interface colorsImpl = {
        destroy,
        [](wl_client *, wl_resource *, uint32_t, wl_resource *) {},
        [](wl_client *c, wl_resource *r, uint32_t id, wl_resource *) {
            make(c, &wp_color_management_surface_v1_interface, r, id, &colorSurfaceImpl, of(r));
        },
        [](wl_client *c, wl_resource *r, uint32_t id, wl_resource *) {
            make(c, &wp_color_management_surface_feedback_v1_interface, r, id, &feedbackImpl, of(r));
        },
        [](wl_client *, wl_resource *, uint32_t) {},
        [](wl_client *c, wl_resource *r, uint32_t id) {
            make(c, &wp_image_description_creator_params_v1_interface, r, id, &paramsImpl, of(r));
        },
        [](wl_client *, wl_resource *, uint32_t) {},
        [](wl_client *, wl_resource *, uint32_t, wl_resource *) {},
    };
};
