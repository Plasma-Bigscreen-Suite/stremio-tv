#pragma once

// Looks into a stream that is not playing: opens it in a libmpv of its own, reads what the
// container says and closes it again before anything is decoded. ExternalPlayer asks it about the
// next film while the present one still runs.

#include <QObject>
#include <QTimer>
#include <QVariantList>
#include <memory>
#include "mpvcontroller.h"

class FilmProbe : public QObject {
    Q_OBJECT
public:
    struct Film {
        QString url;
        int dolbyVisionProfile = 0;   // 0 as well when the stream could not be opened, or not in time
        double duration = 0;
        QVariantList tracks, chapters;
    };
    explicit FilmProbe(int timeoutMs, QObject *parent = nullptr);

    // Ends in seen(), unless it is cancelled or another stream is looked at first.
    void look(const QString &url);
    void cancel();

signals:
    void seen(const FilmProbe::Film &film);

private:
    void opened(quint64 hook);
    void finish(Film film);
    std::unique_ptr<MpvController> mpv_;   // from the first look on
    QTimer timeout_;
    QString url_;                          // empty: nothing is being looked at
};
