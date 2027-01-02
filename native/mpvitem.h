#pragma once

// Renders the frames of an MpvController into the Qt Quick scene graph
// (OpenGL), underneath the transparent web UI.

#include <QQuickFramebufferObject>
#include <QPointer>
#include <QtQml/qqmlregistration.h>
#include <memory>
#include "mpvcontroller.h"

class MpvItem : public QQuickFramebufferObject {
    Q_OBJECT
    QML_NAMED_ELEMENT(MpvVideo)
    Q_PROPERTY(MpvController *controller READ controller WRITE setController NOTIFY controllerChanged)
public:
    explicit MpvItem(QQuickItem *parent = nullptr);
    ~MpvItem() override;

    Renderer *createRenderer() const override;

    MpvController *controller() const { return controller_; }
    void setController(MpvController *controller);
    std::shared_ptr<MpvCore> core() const { return core_; }

    // Draw: the video, here. Hold: nothing yet, it may be about to go elsewhere. Release: the
    // render context is given up, for the HDR surface (libmpv has one at a time).
    enum class Mode { Draw, Hold, Release };
    Mode mode() const { return mode_; }
    virtual void setMode(Mode mode);

signals:
    void controllerChanged();
    // mpv can draw here again / no longer.
    void contextReady();
    void contextReleased();

protected:
    QSGNode *updatePaintNode(QSGNode *node, UpdatePaintNodeData *data) override;
    void itemChange(ItemChange change, const ItemChangeData &value) override;

private:
    QPointer<MpvController> controller_;
    std::shared_ptr<MpvCore> core_;
    Mode mode_ = Mode::Draw;
};
