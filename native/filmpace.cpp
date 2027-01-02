#include "filmpace.h"

namespace {
// Of the usual rate. Counting whole pictures over two seconds alone is one in 48 off.
constexpr double kLate = 0.95;
// Once can be anything: a seek, another program.
constexpr int kTimes = 2;
} // namespace

QString FilmPace::judge(double rate, bool seen, const QHash<QString, qint64> &sent) {
    if (!seen && sent.isEmpty()) {
        usual_ = qMax(usual_, rate);
        late_ = 0;
        return {};
    }
    if (rate >= usual_ * kLate) {
        late_ = 0;
        return {};
    }
    if (++late_ < kTimes) return {};
    late_ = 0;
    // The one that sends the most. One that stands still has nothing to leave out.
    QString most;
    for (auto it = sent.cbegin(); it != sent.cend(); ++it)
        if (!calm_.contains(it.key()) && (most.isEmpty() || it.value() > sent.value(most))) most = it.key();
    if (!most.isEmpty()) calm_ << most;
    return most;
}
