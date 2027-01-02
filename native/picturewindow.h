#pragma once

// A window that is never shown, for the page while the desktop has no output: Qt Quick draws it
// into a texture, and the parts that are asked for are read back without waiting for the GPU. All
// of it runs on the application's thread.
//
// Qt gives a window that is not on a screen a whole-numbered ratio of pixels to units, and the web
// engine lays its page out by that. So the ratio is set by force (Qt's private API) and put back
// whenever Qt recalculates it, which it does each time an output comes or goes.

#include <QElapsedTimer>
#include <QList>
#include <QObject>
#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QOpenGLFramebufferObject>
#include <QPointer>
#include <QQuickRenderControl>
#include <QQuickWindow>
#include <QRect>
#include <QTimer>
#include <array>
#include <deque>
#include <functional>
#include <memory>

class QOpenGLExtraFunctions;

class PictureWindow : public QObject {
    Q_OBJECT
public:
    // How the page is laid out: as in the real window.
    struct Layout {
        QSize units;
        double ratio = 1;
        // Of the real window's buffer, which can be a pixel wider than the screen: 1707 x 2.25.
        QSize pixels() const { return {qRound(units.width() * ratio), qRound(units.height() * ratio)}; }
    };
    // A part of the picture, in pixels. Once it is read its rows follow each other without gaps.
    struct Part {
        QRect at;
        const uchar *pixels = nullptr;
    };
    explicit PictureWindow(QObject *parent = nullptr);
    ~PictureWindow() override;

    // Takes hold of the GPU, which is not certain to be possible once the display is another
    // program's. False: this machine cannot.
    bool prepare();
    // real: the window that is shown, as far as the items in this one ask for it.
    void setLayout(const Layout &layout, QWindow *real);
    QQuickWindow *window() { return window_.get(); }

    // Draws whenever something in it changes, at most so many times a second.
    void setDrawing(bool on);
    void setRate(double hz) { rate_ = hz; }
    // Once more, although nothing may have changed.
    void draw();
    // How long a picture has been owed.
    int overdue() const { return timer_.isActive() || !busy_.empty() ? int(owed_.elapsed()) : 0; }

    // Which parts of the picture that was just drawn to read,
    std::function<QList<Part>()> wanted;
    // and those of one picture, together. The pixels are gone afterwards.
    std::function<void(const QList<Part> &)> arrived;

protected:
    bool eventFilter(QObject *object, QEvent *event) override;

private:
    class Control : public QQuickRenderControl {
    public:
        QPointer<QWindow> real;
        QWindow *renderWindow(QPoint *offset) override;
    };
    struct Reading {
        GLuint buffer = 0;
        GLsync fence = nullptr;
        qsizetype bytes = 0;
        QList<Part> parts;
    };
    void holdRatio();
    void frame();
    void read(const QList<Part> &parts);
    void collect();

    std::unique_ptr<QOpenGLContext> context_;
    std::unique_ptr<QOffscreenSurface> surface_;
    std::unique_ptr<Control> control_;
    std::unique_ptr<QQuickWindow> window_;
    std::unique_ptr<QOpenGLFramebufferObject> target_;
    QOpenGLExtraFunctions *gl_ = nullptr;
    Layout layout_;
    std::array<GLuint, 3> buffers_{};
    std::deque<GLuint> idle_;
    std::deque<Reading> busy_;
    QTimer timer_, poll_;
    QElapsedTimer last_, owed_, unsteady_;
    double rate_ = 24;
    bool drawing_ = false;
};
