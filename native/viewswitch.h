#pragma once

// How the page's view gets from the window that is shown into the one that is drawn off-screen, and
// back. An interface, because there are two ways and which one is better has yet to be measured:
//
//   ReparentingSwitch   the view changes windows. Nothing differs while the desktop is shown. But the
//                       web engine frees its pictures with the GL context of the window that drew
//                       them, on whatever thread it is on: with Qt's threaded render loop that can
//                       abort the application, so this asks for the single-threaded one
//   (not written)       the view is always in the off-screen window and the shown one has a copy of
//                       its picture. Nothing moves, at the cost of a copy and of passing on all
//                       input, all the time

#include <QPointer>
#include <QQuickItem>
#include <QQuickWindow>

class PictureWindow;

class ViewSwitch {
public:
    virtual ~ViewSwitch() = default;
    virtual void toPictures() = 0;
    // Only while the desktop has an output: without one the page would stand still.
    virtual void toWindow() = 0;
    virtual bool inPictures() const = 0;
    // The page has lost the focus although it is drawn off-screen.
    virtual void focus() = 0;
};

class ReparentingSwitch : public ViewSwitch {
public:
    // pictures has to have been prepared, and given its layout, before toPictures().
    ReparentingSwitch(QQuickItem *view, PictureWindow *pictures) : view_(view), pictures_(pictures) {}
    void toPictures() override;
    void toWindow() override;
    bool inPictures() const override { return home_; }
    void focus() override;

private:
    QPointer<QQuickItem> view_;
    QPointer<QQuickItem> home_;   // where it was
    PictureWindow *pictures_;
};
