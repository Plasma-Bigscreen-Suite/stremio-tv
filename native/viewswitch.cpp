#include "viewswitch.h"
#include "picturewindow.h"
#include <QCoreApplication>
#include <QFocusEvent>

void ReparentingSwitch::toPictures() {
    if (inPictures() || !view_) return;
    home_ = view_->parentItem();
    view_->setParentItem(pictures_->window()->contentItem());
    focus();
}

void ReparentingSwitch::toWindow() {
    if (!inPictures()) return;
    if (view_) {
        view_->setParentItem(home_);
        view_->forceActiveFocus();
    }
    if (home_->window()) home_->window()->update();
    home_.clear();
}

// A window that is never shown never gets the focus from anybody else.
void ReparentingSwitch::focus() {
    QFocusEvent out(QEvent::FocusOut, Qt::OtherFocusReason), in(QEvent::FocusIn, Qt::OtherFocusReason);
    QCoreApplication::sendEvent(pictures_->window(), &out);
    QCoreApplication::sendEvent(pictures_->window(), &in);
    if (view_) view_->forceActiveFocus();
}
