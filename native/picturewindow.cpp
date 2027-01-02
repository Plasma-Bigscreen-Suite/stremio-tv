#include "picturewindow.h"
#include <QDebug>
#include <QOpenGLExtraFunctions>
#include <QQuickGraphicsDevice>
#include <QQuickItem>
#include <QQuickRenderTarget>
#include <private/qwindow_p.h>

namespace {
// After Qt has changed the ratio the page is laid out wrongly until it hears of ours again.
constexpr int kUnsteadyMs = 100;
} // namespace

QWindow *PictureWindow::Control::renderWindow(QPoint *offset) {
    if (offset) *offset = QPoint();
    return real;
}

PictureWindow::PictureWindow(QObject *parent) : QObject(parent) {
    for (QTimer *timer : {&timer_, &poll_}) timer->setTimerType(Qt::PreciseTimer);
    timer_.setSingleShot(true);
    poll_.setInterval(1);
    connect(&timer_, &QTimer::timeout, this, &PictureWindow::frame);
    connect(&poll_, &QTimer::timeout, this, &PictureWindow::collect);
}

PictureWindow::~PictureWindow() {
    if (!window_) return;
    context_->makeCurrent(surface_.get());
    for (Reading &reading : busy_) gl_->glDeleteSync(reading.fence);
    gl_->glDeleteBuffers(GLsizei(buffers_.size()), buffers_.data());
    // In this order: the first frees what Qt Quick drew with.
    control_.reset();
    window_.reset();
    target_.reset();
    context_->doneCurrent();
}

bool PictureWindow::prepare() {
    if (window_) return true;
    QSurfaceFormat format;
    format.setAlphaBufferSize(8);
    format.setDepthBufferSize(24);
    format.setStencilBufferSize(8);
    context_ = std::make_unique<QOpenGLContext>();
    context_->setFormat(format);
    context_->setShareContext(QOpenGLContext::globalShareContext());
    surface_ = std::make_unique<QOffscreenSurface>();
    const bool created = context_->create();
    surface_->setFormat(context_->format());
    surface_->create();
    control_ = std::make_unique<Control>();
    auto window = std::make_unique<QQuickWindow>(control_.get());
    window->setColor(Qt::transparent);
    window->setGraphicsDevice(QQuickGraphicsDevice::fromOpenGLContext(context_.get()));
    if (!created || !context_->makeCurrent(surface_.get()) || !control_->initialize()) {
        qWarning() << "No OpenGL for pictures of the page";
        return false;
    }
    gl_ = context_->extraFunctions();
    gl_->glGenBuffers(GLsizei(buffers_.size()), buffers_.data());
    idle_.assign(buffers_.begin(), buffers_.end());
    window_ = std::move(window);
    window_->installEventFilter(this);
    connect(window_.get(), &QWindow::screenChanged, this, &PictureWindow::holdRatio);
    connect(control_.get(), &QQuickRenderControl::renderRequested, this, &PictureWindow::draw);
    connect(control_.get(), &QQuickRenderControl::sceneChanged, this, &PictureWindow::draw);
    return true;
}

void PictureWindow::setLayout(const Layout &layout, QWindow *real) {
    layout_ = layout;
    control_->real = real;
    context_->makeCurrent(surface_.get());
    QWindowPrivate::get(window_.get())->devicePixelRatio = layout.ratio;
    window_->setGeometry(QRect(QPoint(0, 0), layout.units));
    window_->contentItem()->setSize(layout.units);
    if (!target_ || target_->size() != layout.pixels())
        target_ = std::make_unique<QOpenGLFramebufferObject>(layout.pixels(), QOpenGLFramebufferObject::CombinedDepthStencil);
    QQuickRenderTarget target = QQuickRenderTarget::fromOpenGLTexture(target_->texture(), target_->size());
    // The first row is the top one.
    target.setMirrorVertically(true);
    target.setDevicePixelRatio(layout.ratio);
    window_->setRenderTarget(target);
}

bool PictureWindow::eventFilter(QObject *object, QEvent *event) {
    if (event->type() == QEvent::DevicePixelRatioChange) holdRatio();
    return QObject::eventFilter(object, event);
}

void PictureWindow::holdRatio() {
    QWindowPrivate *window = QWindowPrivate::get(window_.get());
    if (!drawing_ || window->devicePixelRatio == layout_.ratio) return;
    window->devicePixelRatio = layout_.ratio;
    unsteady_.start();
    draw();
}

void PictureWindow::setDrawing(bool on) {
    drawing_ = on;
    if (on) {
        unsteady_.invalidate();
        draw();
        return;
    }
    timer_.stop();
    poll_.stop();
    // What is still being read is of no use to anybody.
    if (busy_.empty()) return;
    context_->makeCurrent(surface_.get());
    for (Reading &reading : busy_) {
        gl_->glDeleteSync(reading.fence);
        idle_.push_back(reading.buffer);
    }
    busy_.clear();
}

void PictureWindow::draw() {
    if (!drawing_ || timer_.isActive()) return;
    if (busy_.empty()) owed_.start();
    const double since = last_.isValid() ? last_.nsecsElapsed() / 1e6 : 1e6;
    timer_.start(qMax(0, int(1000 / rate_ - since)));
}

void PictureWindow::frame() {
    // The GPU is behind: this one later, with everything that changes until then.
    if (idle_.empty()) return timer_.start(1);
    last_.start();
    if (!context_->makeCurrent(surface_.get())) return timer_.start(kUnsteadyMs);
    control_->polishItems();
    control_->beginFrame();
    control_->sync();
    control_->render();
    control_->endFrame();
    if (unsteady_.isValid()) {
        if (unsteady_.elapsed() < kUnsteadyMs) return timer_.start(kUnsteadyMs);
        unsteady_.invalidate();
    }
    const QList<Part> parts = wanted();
    if (parts.isEmpty()) gl_->glFlush();
    else read(parts);
}

void PictureWindow::read(const QList<Part> &parts) {
    Reading reading;
    reading.parts = parts;
    reading.buffer = idle_.front();
    idle_.pop_front();
    for (const Part &part : parts) reading.bytes += qsizetype(part.at.width()) * part.at.height() * 4;
    target_->bind();
    gl_->glBindBuffer(GL_PIXEL_PACK_BUFFER, reading.buffer);
    gl_->glBufferData(GL_PIXEL_PACK_BUFFER, reading.bytes, nullptr, GL_STREAM_READ);
    quintptr offset = 0;
    for (const Part &part : parts) {
        gl_->glReadPixels(part.at.x(), part.at.y(), part.at.width(), part.at.height(), GL_RGBA, GL_UNSIGNED_BYTE, reinterpret_cast<void *>(offset));
        offset += quintptr(part.at.width()) * quintptr(part.at.height()) * 4;
    }
    gl_->glBindBuffer(GL_PIXEL_PACK_BUFFER, 0);
    target_->release();
    reading.fence = gl_->glFenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl_->glFlush();
    busy_.push_back(reading);
    poll_.start();
}

void PictureWindow::collect() {
    context_->makeCurrent(surface_.get());
    while (!busy_.empty()) {
        const GLenum state = gl_->glClientWaitSync(busy_.front().fence, 0, 0);
        if (state != GL_ALREADY_SIGNALED && state != GL_CONDITION_SATISFIED) return;
        Reading reading = busy_.front();
        busy_.pop_front();
        gl_->glDeleteSync(reading.fence);
        gl_->glBindBuffer(GL_PIXEL_PACK_BUFFER, reading.buffer);
        const auto *pixels = static_cast<const uchar *>(gl_->glMapBufferRange(GL_PIXEL_PACK_BUFFER, 0, reading.bytes, GL_MAP_READ_BIT));
        if (pixels) {
            for (Part &part : reading.parts) {
                part.pixels = pixels;
                pixels += qsizetype(part.at.width()) * part.at.height() * 4;
            }
            arrived(reading.parts);
            // Whoever heard of it may have drawn with another context.
            context_->makeCurrent(surface_.get());
            gl_->glBindBuffer(GL_PIXEL_PACK_BUFFER, reading.buffer);
            gl_->glUnmapBuffer(GL_PIXEL_PACK_BUFFER);
        }
        gl_->glBindBuffer(GL_PIXEL_PACK_BUFFER, 0);
        idle_.push_back(reading.buffer);
        owed_.start();
    }
    poll_.stop();
}
