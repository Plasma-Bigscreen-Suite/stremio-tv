#include "filmprobe.h"
#include "dynamicrange.h"
#include <utility>

FilmProbe::FilmProbe(int timeoutMs, QObject *parent) : QObject(parent) {
    timeout_.setSingleShot(true);
    timeout_.setInterval(timeoutMs);
    connect(&timeout_, &QTimer::timeout, this, [this] { finish({}); });
}

void FilmProbe::look(const QString &url) {
    if (!mpv_) {
        mpv_ = std::make_unique<MpvController>();
        mpv_->setFileHook([this](quint64 hook) { opened(hook); });
        // It cannot be opened, or is a list of other files.
        connect(mpv_.get(), &MpvController::endFile, this, [this](const QString &reason) {
            if (!url_.isEmpty() && reason != QLatin1String("stop")) finish({});
        });
    }
    url_ = url;
    timeout_.start();
    mpv_->openFileAt(url, 0, true);
}

void FilmProbe::cancel() {
    if (url_.isEmpty()) return;
    url_.clear();
    timeout_.stop();
    mpv_->stopFile();
}

void FilmProbe::opened(quint64 hook) {
    // Not one that was given up meanwhile.
    if (!url_.isEmpty() && mpv_->ownProperty(QStringLiteral("path")).toString() == url_) {
        Film film;
        film.tracks = mpv_->ownProperty(QStringLiteral("track-list")).toList();
        film.chapters = mpv_->ownProperty(QStringLiteral("chapter-list")).toList();
        film.duration = mpv_->ownProperty(QStringLiteral("duration")).toDouble();
        film.dolbyVisionProfile = dolbyVisionProfile(film.tracks);
        finish(film);
    }
    mpv_->continueFile(hook);
}

void FilmProbe::finish(Film film) {
    film.url = url_;
    cancel();
    emit seen(film);
}
