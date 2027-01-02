#pragma once

// Whether what is shown over the film keeps the external player from showing all of the film's
// pictures in time, and which kind of layer it is then. Measured against the film itself while
// nothing is over it: a film with fewer pictures than the display has refreshes is not late.

#include <QHash>
#include <QString>
#include <QStringList>

class FilmPace {
public:
    // rate: pictures a second that were shown since the last time. seen: something was over the film;
    // sent: bytes of pixels that were sent meanwhile, by kind. The kind that is to take its reduced
    // form from now on, empty for none.
    QString judge(double rate, bool seen, const QHash<QString, qint64> &sent);
    QStringList calm() const { return calm_; }
    void reset() { *this = {}; }

private:
    double usual_ = 0;
    int late_ = 0;
    QStringList calm_;
};
