#include "mpvitem.h"
#include "mpvrenderer.h"
#include <QDebug>
#include <QGuiApplication>
#include <QMetaObject>
#include <QOpenGLContext>
#include <QOpenGLFramebufferObject>
#include <QOpenGLFunctions>
#include <QQuickOpenGLUtils>
#include <QQuickWindow>
#include <QSGTextureProvider>
#include <mpv/render_gl.h>
#include <vector>

namespace {

QString glString(QOpenGLFunctions *gl, GLenum name) {
    return QString::fromLatin1(reinterpret_cast<const char *>(gl->glGetString(name)));
}

void *getProcAddress(void *, const char *name) {
    auto *context = QOpenGLContext::currentContext();
    return context ? reinterpret_cast<void *>(context->getProcAddress(name)) : nullptr;
}

// Called from an mpv thread when a new frame is ready.
void onUpdate(void *ctx) {
    auto *core = static_cast<MpvCore *>(ctx);
    std::lock_guard<std::mutex> lock(core->mutex);
    if (core->item) QMetaObject::invokeMethod(core->item, "update", Qt::QueuedConnection);
}

} // namespace

class MpvRenderer final : public QQuickFramebufferObject::Renderer {
public:
    ~MpvRenderer() override {
        freeContext();
    }

    // Runs on the render thread while the GUI thread is blocked.
    void synchronize(QQuickFramebufferObject *item) override {
        auto *video = static_cast<MpvItem *>(item);
        if (!core_) core_ = video->core();
        mode_ = video->mode();
        if (mode_ == MpvItem::Mode::Release) {
            if (context_) {
                freeContext();
                QQuickOpenGLUtils::resetOpenGLState();
            }
            QMetaObject::invokeMethod(video, &MpvItem::contextReleased, Qt::QueuedConnection);
        }
    }

    QOpenGLFramebufferObject *createFramebufferObject(const QSize &size) override {
        return new QOpenGLFramebufferObject(size);
    }

    void render() override {
        if (mode_ == MpvItem::Mode::Release) {
            clear();
            return;
        }
        if (failed_ || !core_ || !core_->handle) return;
        if (!context_) {
            auto *glContext = QOpenGLContext::currentContext();
            auto *f = glContext->functions();
            qInfo().noquote() << "GL:" << glString(f, GL_RENDERER) << "|" << glString(f, GL_VERSION)
                              << (glContext->isOpenGLES() ? "(GLES)" : "");

            mpv_opengl_init_params gl = { getProcAddress, nullptr };
            std::vector<mpv_render_param> params = {
                { MPV_RENDER_PARAM_API_TYPE, const_cast<char *>(MPV_RENDER_API_TYPE_OPENGL) },
                { MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, &gl },
                // libmpv defaults to gpu-next where it has it. The picture stays as it is.
                { kMpvRenderer, const_cast<char *>("gpu") },
            };
            // mpv's render API wants the window system's display for hardware
            // decoding interop (VAAPI frames handed straight to GL).
#if QT_CONFIG(wayland)
            if (auto *wl = qGuiApp->nativeInterface<QNativeInterface::QWaylandApplication>())
                params.push_back({ MPV_RENDER_PARAM_WL_DISPLAY, wl->display() });
#endif
#if QT_CONFIG(xcb)
            if (auto *x11 = qGuiApp->nativeInterface<QNativeInterface::QX11Application>())
                params.push_back({ MPV_RENDER_PARAM_X11_DISPLAY, x11->display() });
#endif
            params.push_back({ MPV_RENDER_PARAM_INVALID, nullptr });
            if (mpv_render_context_create(&context_, core_->handle, params.data()) < 0) {
                // GCOVR_EXCL_START: libmpv refusing a working OpenGL context cannot be provoked in a test
                qWarning() << "Failed to initialize the libmpv OpenGL renderer";
                context_ = nullptr;
                failed_ = true;
                return;
                // GCOVR_EXCL_STOP
            }
            mpv_render_context_set_update_callback(context_, onUpdate, core_.get());
            std::lock_guard<std::mutex> lock(core_->mutex);
            if (core_->item) QMetaObject::invokeMethod(core_->item, &MpvItem::contextReady, Qt::QueuedConnection);
        }
        if (mode_ == MpvItem::Mode::Hold) {
            clear();
            return;
        }
        QOpenGLFramebufferObject *fbo = framebufferObject();
        mpv_opengl_fbo target = { static_cast<int>(fbo->handle()), fbo->width(), fbo->height(), 0 };
        int flipY = 0;
        mpv_render_param params[] = {
            { MPV_RENDER_PARAM_OPENGL_FBO, &target },
            { MPV_RENDER_PARAM_FLIP_Y, &flipY },
            { MPV_RENDER_PARAM_INVALID, nullptr },
        };
        mpv_render_context_render(context_, params);
        QQuickOpenGLUtils::resetOpenGLState();
    }

private:
    void freeContext() {
        if (!context_) return;
        mpv_render_context_set_update_callback(context_, nullptr, nullptr);
        mpv_render_context_free(context_);
        context_ = nullptr;
    }

    // Nothing of this item: the window's own colour, or the HDR surface beneath it.
    void clear() {
        auto *f = QOpenGLContext::currentContext()->functions();
        f->glClearColor(0, 0, 0, 0);
        f->glClear(GL_COLOR_BUFFER_BIT);
        QQuickOpenGLUtils::resetOpenGLState();
    }

    std::shared_ptr<MpvCore> core_;
    MpvItem::Mode mode_ = MpvItem::Mode::Draw;
    mpv_render_context *context_ = nullptr;
    bool failed_ = false;
};

// No mirroring: with FLIP_Y off mpv renders bottom-up like any GL texture,
// which is what Qt Quick samples.
MpvItem::MpvItem(QQuickItem *parent) : QQuickFramebufferObject(parent) {}

MpvItem::~MpvItem() {
    if (core_) {
        std::lock_guard<std::mutex> lock(core_->mutex);
        core_->item = nullptr;
    }
}

void MpvItem::setController(MpvController *controller) {
    if (controller_ == controller) return;
    if (core_) {
        std::lock_guard<std::mutex> lock(core_->mutex);
        core_->item = nullptr;
    }
    controller_ = controller;
    core_ = controller ? controller->core() : nullptr;
    if (core_) {
        std::lock_guard<std::mutex> lock(core_->mutex);
        core_->item = this;
    }
    emit controllerChanged();
    update();
}

void MpvItem::setMode(Mode mode) {
    if (mode_ == mode) return;
    mode_ = mode;
    update();
}

// Runs on the render thread while the GUI thread is blocked. Qt's node for the video listens to
// the window's screenChanged itself, on the render thread, and calls the item's update() from
// there when the new screen has another scale: a display that went and came back (an external
// player had it) is enough. Items belong to the GUI thread, so it may not, and itemChange() does it.
QSGNode *MpvItem::updatePaintNode(QSGNode *node, UpdatePaintNodeData *data) {
    QSGNode *next = QQuickFramebufferObject::updatePaintNode(node, data);
    if (next && next != node) disconnect(window(), &QWindow::screenChanged, textureProvider(), nullptr);
    return next;
}

void MpvItem::itemChange(ItemChange change, const ItemChangeData &value) {
    QQuickFramebufferObject::itemChange(change, value);
    // The framebuffer is made anew in the right size with the next frame.
    if (change == ItemDevicePixelRatioHasChanged) update();
}

QQuickFramebufferObject::Renderer *MpvItem::createRenderer() const {
    return new MpvRenderer();
}
