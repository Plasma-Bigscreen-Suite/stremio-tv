#pragma once

// The layers of the page that is drawn off-screen for a film: what the page reports about them
// (docs/dv-player-ui-interface.md) brought together with the pictures it speaks of. The two come
// by different ways. The page draws the number of its report into the picture, so a report is
// applied with the pixels of the picture that has its number, and all of it at once.

#include <QElapsedTimer>
#include <QHash>
#include <QObject>
#include <QStringList>
#include <QVariantMap>
#include "picturewindow.h"
#include "playeroverlays.h"

class PageLayers : public QObject {
    Q_OBJECT
public:
    explicit PageLayers(PlayerOverlays *overlays, QObject *parent = nullptr);

    // All there is to know about the page's layers now. What cannot be understood is dropped.
    void report(const QVariantMap &map);
    // For PictureWindow: what to read of the picture that was just drawn, and what was read.
    QList<PictureWindow::Part> wanted();
    void arrived(const QList<PictureWindow::Part> &parts);

    // These kinds may be sent one part after the other.
    void setSliced(const QStringList &kinds) { sliced_ = kinds; }
    // The page is another, or is no longer drawn off-screen.
    void reset();
    // There has been a report with its picture.
    bool hasPicture() const { return current_.mark > 0; }
    // How long the newest report has been without one, in ms.
    int waiting() const { return pending_.isEmpty() ? 0 : int(since_.elapsed()); }
    // The kinds something of which has been sent since this was asked the last time, with its bytes.
    QHash<QString, qint64> takeSent();

signals:
    // The pixels of that report have been read.
    void taken(int mark);
    // The picture has to be drawn once more.
    void stale();

private:
    struct Live {
        QRect at;
        double hz = 0;
    };
    struct Layer {
        QString id, kind;
        PlayerOverlays::Layer as;
        QList<QRect> dirty;   // to read once, with this report: what has changed,
        QList<QRect> check;   // and what should not have
        QList<QRect> read() const { return dirty + check; }
        QList<Live> live;     // in every picture
    };
    struct Report {
        int mark = 0;
        QRect strip;          // where the picture has the number
        QList<Layer> layers;
    };
    static bool parse(const QVariantMap &map, Report &report);
    static int number(const Report &report, const QList<PictureWindow::Part> &parts);
    void place(const Report &report);
    void copy(const Layer &layer, const QRect &at, const QList<PictureWindow::Part> &parts, bool loosely = false);

    PlayerOverlays *overlays_;
    QList<Report> pending_;   // oldest first
    Report current_;          // the one whose picture was read last
    QHash<QString, QString> kinds_; // of every layer there was since takeSent()
    QHash<QString, qint64> liveAt_; // when a slower one was read last
    QStringList sliced_;
    QElapsedTimer since_, clock_;
};
