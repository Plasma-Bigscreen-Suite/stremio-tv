#pragma once

// The pictures the external player shows over the film for this app. It is told what they should
// look like now, as often as anything changes, and sends the difference to what the player has:
// only the pixels that are not the same, everything that changed together in one batch, and one
// batch at a time, so that changes that come faster than the film's frames replace each other here.
//
// What the player has can be gone at any time (another film, its watchdog): forget() and the next
// batch brings everything again.

#include <QColor>
#include <QElapsedTimer>
#include <QImage>
#include <QJsonObject>
#include <QMap>
#include <QObject>
#include <QRect>
#include <QRegion>
#include <QTimer>
#include <vector>
#include "sealedimage.h"

class DvPlayerLink;

class PlayerOverlays : public QObject {
    Q_OBJECT
public:
    struct Layer {
        QRect at;             // in the pixels of the film's picture
        int z = -1;           // -1000 to -1: below the pictures of every other program
        QColor solid;         // valid: this colour everywhere, and no pixels
        double opacity = 0;   // kept with the player at 0, where it costs nothing
        int fadeMs = 0;       // to this opacity
        bool sliced = false;  // its changes may come one part after the other, in sight too
    };
    explicit PlayerOverlays(DvPlayerLink *link, QObject *parent = nullptr);

    // All there are; one that is missing is taken away.
    void setLayers(const QMap<QString, Layer> &layers);
    // The pixels of a part of a layer (premultiplied RGBA), as they are now. What is the same as
    // before is not sent again. A layer begins transparent, and so does one that changes its size.
    // loosely: nor is what differs by no more than rounding.
    void setPixels(const QString &name, const QRect &part, const uchar *pixels, qsizetype stride, bool loosely = false);
    bool has(const QString &name) const { return layers_.contains(name); }
    // What was said since the last time goes out together.
    void commit() { send(); }

    // Nothing is sent before. Off: the player keeps what it has.
    void setSending(bool sending);
    // The player has none of it, or not for long.
    void forget();
    // Pixels in one batch for what is not seen yet: a larger picture goes in slices before it is shown.
    void setBudget(qint64 bytes) { budget_ = bytes; }
    // Bytes of pixels sent for each layer since this was asked the last time.
    QMap<QString, qint64> takeSent() { return std::exchange(sent_, {}); }
    // Something of ours is over the film.
    bool isSeen() const;

signals:
    // A batch is in the picture, that long after it was sent.
    void taken(int ms);

private:
    // What the player has of a layer.
    struct Shown {
        bool there = false;
        Layer as;
        QRegion unsent;       // of the pixels, in the layer
    };
    struct Held {
        Layer want;
        QImage pixels;
        Shown shown;
    };
    struct Batch {
        QList<QJsonObject> ops;
        std::vector<FileHandle> files;
        qint64 bytes = 0;
        int room() const;
    };
    void send();
    void leave(const QString &name, Held &held, Batch &batch);
    bool put(const QString &name, Held &held, Batch &batch);
    void onAnswer(int request, const QJsonObject &body);
    void onEvent(const QString &event, const QJsonObject &body);
    void done(bool said);

    DvPlayerLink *link_;
    QMap<QString, Held> layers_;
    QMap<QString, Shown> before_; // of the layers in the batch under way, in case it is refused
    QMap<QString, qint64> sent_;
    QStringList gone_, goneBefore_;
    QTimer again_;                // after a refusal
    QTimer overdue_;              // the player says nothing: a film that has stalled draws nothing
    QElapsedTimer since_;
    qint64 budget_ = 8 * 1000 * 1000;
    int request_ = 0;             // the batch under way
    bool sending_ = false;
    bool crowded_ = false;        // the player has no room for what is not seen
};
