#include "externalplayer.h"
#include "dynamicrange.h"
#include <QDebug>
#include <QHash>
#include <QJsonArray>
#include <algorithm>
#include <cmath>
#include <utility>

namespace {
// The external player reports the position once a second: more than this off is a jump.
constexpr double kJump = 2;

// Subtitles as the external player shows them unless it is told something else.
const QJsonObject kSubtitles{{"subtitle_scale", 1.0}, {"subtitle_margin_x", 19.0}, {"subtitle_margin_y", 34.0}, {"subtitle_align_x", "center"}};

QString trackType(const QVariantMap &track) { return track.value(QStringLiteral("type")).toString(); }
QString trackId(const QVariantMap &track) { return track.value(QStringLiteral("id")).toString(); }

// The external player opens addresses, and no files or other schemes. Such a title is libmpv's.
bool takesAddress(const QString &url) {
    return url.startsWith(QLatin1String("https://")) || url.startsWith(QLatin1String("http://"));
}

// "auto", "no" or a number, as the external player takes it.
QJsonValue trackChoice(const QString &id) {
    bool number = false;
    const int n = id.toInt(&number);
    return number ? QJsonValue(n) : QJsonValue(id);
}

// Whether the sound goes out as it is in the file. The external player passes every format
// through or none, so it may only where the codecs picked in Settings (mpv's audio-spdif) have
// the one of the track that will play.
bool passesThroughSound(const QVariantList &tracks, const QString &audio, const QStringList &codecs) {
    QVariantMap track;
    for (const QVariant &entry : tracks) {
        const QVariantMap candidate = entry.toMap();
        if (trackType(candidate) != QLatin1String("audio")) continue;
        if (trackId(candidate) == audio) { track = candidate; break; }
        if (track.isEmpty() || (candidate.value(QStringLiteral("default")).toBool()
                                && !track.value(QStringLiteral("default")).toBool())) track = candidate;
    }
    const QString codec = track.value(QStringLiteral("codec")).toString();
    // It sends DTS-HD whole; a receiver set up for plain DTS would stay silent.
    return codecs.contains(codec == QLatin1String("dts") ? QStringLiteral("dts-hd") : codec);
}

// aid or sid as it was set: auto, no or a number. mpv hands out "no" as a flag.
QString trackOption(const QVariant &value) {
    return value.typeId() == QMetaType::Bool ? QStringLiteral("no") : value.toString();
}
} // namespace

ExternalPlayer::Times ExternalPlayer::usualTimes() {
    Times times;
    if (const int ms = qEnvironmentVariableIntValue("STREMIO_TV_PAUSED_MS"); ms > 0) times.pausedTooLong = ms;
    return times;
}

ExternalPlayer::ExternalPlayer(Times times, QObject *parent) : QObject(parent), times_(times), display_(times.end), probe_(times.probe) {
    for (QTimer *timer : {&settle_, &deadline_, &answer_, &pausedTooLong_, &between_}) timer->setSingleShot(true);
    connect(&settle_, &QTimer::timeout, this, &ExternalPlayer::load);
    connect(&deadline_, &QTimer::timeout, this, [this] { fail(QStringLiteral("timeout")); });
    connect(&answer_, &QTimer::timeout, this, [this] { pauseAsked_ = false; });
    connect(&pausedTooLong_, &QTimer::timeout, this, [this] { suspend(); });
    // Nobody opened the next film: the page has heard of the end already.
    connect(&between_, &QTimer::timeout, this, [this] { leave(QString()); });
    connect(&probe_, &FilmProbe::seen, this, [this](const FilmProbe::Film &film) {
        next_ = film;
        tellNext(film.url, film.dolbyVisionProfile > 0);
    });

    connect(&display_, &ExclusiveDisplay::offeredChanged, this, [this] {
        if (player_ && offered()) player_->setStandIn(this);
        emit offeredChanged();
    });
    connect(&display_, &ExclusiveDisplay::acquired, this, &ExternalPlayer::displayAcquired);
    connect(&display_, &ExclusiveDisplay::refused, this, &ExternalPlayer::displayRefused);
    connect(&display_, &ExclusiveDisplay::back, this, &ExternalPlayer::displayBack);
    connect(&display_, &ExclusiveDisplay::yielded, this, [this] {
        // The end of the film can be here first: the two come by different ways.
        if (phase_ != Phase::Loading && phase_ != Phase::Playing && phase_ != Phase::Adrift) return;
        const bool playing = !paused_;
        suspend();
        takeUp_ = playing;
    });
    // As if somebody pressed play: the page's own way decides what that means now.
    connect(&display_, &ExclusiveDisplay::yieldEnded, this, [this](bool resume) {
        if (resume && takeUp_ && phase_ == Phase::Suspended && control_) control_->dispatch(QStringLiteral("play"));
    });

    connect(&link_, &DvPlayerLink::ready, this, [this] {
        takesDelay_ = true;
        load();
    });
    connect(&link_, &DvPlayerLink::received, this, &ExternalPlayer::onEvent);
    connect(&link_, &DvPlayerLink::lost, this, [this](const QString &reason) {
        qInfo().noquote() << "External player:" << reason;
        // Before it had the film nobody but us knows that something is wrong.
        if (phase_ == Phase::Between) leave(QString());
        else if (loaded_) cutOff();
        else fail(reason);
    });
    connect(&link_, &DvPlayerLink::refused, this, &ExternalPlayer::onRefused);
}

ExternalPlayer::~ExternalPlayer() {
    if (player_) player_->setStandIn(nullptr);
}

void ExternalPlayer::setPlayer(MpvController *player) {
    if (player_ == player) return;
    player_ = player;
    // Without the external player on this machine libmpv is never asked to wait.
    if (player && offered()) player->setStandIn(this);
    emit changed();
}

void ExternalPlayer::setControl(BridgeControl *control) {
    if (control_ == control) return;
    control_ = control;
    emit changed();
}

void ExternalPlayer::setMode(const QString &mode) {
    if (mode_ == mode) return;
    mode_ = mode;
    emit changed();
}

void ExternalPlayer::setSoundDelay(int ms) {
    if (soundDelay_ == ms) return;
    soundDelay_ = ms;
    emit changed();
    if (loaded_ && takesDelay_) link_.send(QStringLiteral("set"), {{"audio_delay_ms", ms}});
}

// ---- what the page asks of the player ----

// libmpv has the film, or none of ours is being told of.
bool ExternalPlayer::passesThrough() const {
    return phase_ == Phase::Off || hook_ || (phase_ == Phase::Leaving && endReason_.isEmpty());
}

bool ExternalPlayer::takeCommand(const QStringList &args) {
    const QString name = args.first();
    if (name == QLatin1String("loadfile") && nextFits() && args.value(1) == next_.url) {
        takeNext();
        return true;
    }
    if (name == QLatin1String("loadfile") || name == QLatin1String("stop")) {
        // libmpv gets it as well: it opens the next file while the display comes back, and
        // fileOpened() has it wait for that.
        letFileGo();
        switch (phase_) {
        case Phase::Off:
            break;
        case Phase::Suspended:
        case Phase::Returning:
            player_->forgetStart();
            phase_ = held_ ? Phase::Leaving : Phase::Off;
            break;
        case Phase::Leaving:
            endReason_.clear();
            break;
        case Phase::Asking:
        case Phase::Loading:
        case Phase::Playing:
        case Phase::Adrift:
        case Phase::Between:
            leave(QString());
            break;
        }
        url_ = args.value(1);
        return false;
    }
    if (passesThrough()) return false;
    if (name == QLatin1String("seek")) {
        const double seconds = args.value(1).toDouble();
        seekTo(args.value(2) == QLatin1String("absolute") ? seconds : position() + seconds);
    } else {
        addSubtitle(args);
    }
    return true;
}

void ExternalPlayer::takeOption(const QString &name, const QVariant &value) {
    if (name.startsWith(QLatin1String("sub-"))) {
        // libmpv gets it in its own time: what it has may not be this yet.
        subtitleOptions_.insert(name, value);
        placeSubtitles();
        return;
    }
    if (passesThrough()) return;
    if (name == QLatin1String("pause")) {
        const bool pause = value.toBool();
        takeUp_ = false;
        if (pause == paused_) return;
        setPaused(pause);
        if (phase_ == Phase::Suspended) {
            resume();
        } else if (loaded_) {
            pauseAsked_ = true;
            answer_.start(times_.answer);
            link_.send(pause ? QStringLiteral("pause") : QStringLiteral("play"));
        }
    } else if (name == QLatin1String("aid")) {
        choose(QStringLiteral("audio"), value.toString());
    } else if (name == QLatin1String("sid")) {
        choose(QStringLiteral("sub"), value.toString());
    } else if (name == QLatin1String("speed")) {
        // It has one speed.
        report(name, 1.0);
    }
}

void ExternalPlayer::setForwarding(bool forwarding) {
    if (forwarding_ == forwarding) return;
    forwarding_ = forwarding;
    placeSubtitles();
}

// Their size is a setting. Where they are is so that they stay clear of the page's controls, which
// counts only while those are in the picture.
void ExternalPlayer::placeSubtitles() {
    if (!loaded_ || !placesSubtitles_ || phase_ != Phase::Playing) return;
    const auto option = [this](const char *name) {
        return subtitleOptions_.value(QLatin1String(name), player_->ownProperty(QLatin1String(name)));
    };
    const auto own = [&](const char *name, double least, double most) { return qBound(least, option(name).toDouble(), most); };
    QJsonObject place = kSubtitles;
    place.insert(QStringLiteral("subtitle_scale"), own("sub-scale", 0.25, 4));
    if (forwarding_) {
        place.insert(QStringLiteral("subtitle_margin_x"), std::round(own("sub-margin-x", 0, 960)));
        place.insert(QStringLiteral("subtitle_margin_y"), std::round(own("sub-margin-y", 0, 720)));
        place.insert(QStringLiteral("subtitle_align_x"), option("sub-align-x").toString());
    }
    if (place == placed_) return;
    placed_ = place;
    link_.send(QStringLiteral("set"), place);
}

QVariant ExternalPlayer::property(const QString &name) const {
    if (name == QLatin1String("exclusive-display")) return held_;
    if (passesThrough()) return {};
    if (name == QLatin1String("pause")) return paused_;
    if (name == QLatin1String("time-pos")) return position();
    if (name == QLatin1String("duration")) return duration_;
    if (name == QLatin1String("seeking")) return seeking_;
    if (name == QLatin1String("paused-for-cache")) return buffering_;
    if (name == QLatin1String("speed")) return 1.0;
    if (name == QLatin1String("track-list")) return tracks_;
    if (name == QLatin1String("chapter-list")) return chapters_;
    if (name == QLatin1String("current-ao")) return driver_;
    if (name == QLatin1String("audio-out-params")) return output_;
    return {};
}

void ExternalPlayer::choose(const QString &type, const QString &id) {
    const bool audio = type == QLatin1String("audio");
    (audio ? audio_ : subtitle_) = id;
    if (id != QLatin1String("auto")) {
        for (QVariant &entry : tracks_) {
            QVariantMap track = entry.toMap();
            if (trackType(track) != type) continue;
            track.insert(QStringLiteral("selected"), trackId(track) == id);
            entry = track;
        }
        report(QStringLiteral("track-list"), tracks_);
    }
    // auto is what the page sets before it opens the next film, not a choice for this one.
    if (loaded_ && id != QLatin1String("auto")) link_.send(QStringLiteral("set"), {{audio ? "audio_track" : "subtitle_track", trackChoice(id)}});
}

// A subtitle file of an add-on. The external player has no way to take one, so this film goes on
// in the app, where it can be shown.
void ExternalPlayer::addSubtitle(const QStringList &args) {
    int last = 0;
    for (const QVariant &entry : std::as_const(tracks_))
        if (trackType(entry.toMap()) == QLatin1String("sub")) last = std::max(last, trackId(entry.toMap()).toInt());
    // The number libmpv will give it.
    tracks_ << QVariantMap{{"id", last + 1}, {"type", "sub"}, {"external", true}, {"external-filename", args.value(1)},
                           {"title", args.value(3)}, {"lang", args.value(4)}};
    subtitle_ = QString::number(last + 1);
    choose(QStringLiteral("sub"), subtitle_);
    if (phase_ != Phase::Suspended) fail(QStringLiteral("subtitle-file"));
}

// The add-on's subtitle file that is chosen, if one is.
QVariantMap ExternalPlayer::subtitleFile() const {
    for (const QVariant &entry : tracks_) {
        const QVariantMap track = entry.toMap();
        if (track.value(QStringLiteral("external")).toBool() && track.value(QStringLiteral("selected")).toBool()) return track;
    }
    return {};
}

// ---- libmpv, before and after ----

void ExternalPlayer::letFileGo() {
    if (hook_) player_->continueFile(std::exchange(hook_, 0));
}

void ExternalPlayer::fileOpened(quint64 hook) {
    hook_ = hook;
    // It plays in the window: not while the desktop has no display.
    if (phase_ == Phase::Leaving) return;
    const int profile = dolbyVisionProfile(player_->ownProperty(QStringLiteral("track-list")).toList());
    if (phase_ != Phase::Off || profile == 0 || !takesAddress(url_) || !offered() || mode_ != QLatin1String("auto")) {
        letFileGo();
        return;
    }
    qInfo().noquote() << "External player: Dolby Vision profile" << profile;
    ask();
}

bool ExternalPlayer::passes(const mpv_event &event) {
    const bool loaded = event.event_id == MPV_EVENT_FILE_LOADED, ended = event.event_id == MPV_EVENT_END_FILE;
    if (passesThrough() || (!loaded && !ended && event.event_id != MPV_EVENT_PROPERTY_CHANGE)) return true;
    if (phase_ != Phase::Returning || held_) return false;
    // libmpv has the film again. The page heard of the file being loaded long ago: what it does
    // then (seek to where the viewer once stopped) must not happen twice.
    if (loaded) {
        player_->forgetStart();
        phase_ = Phase::Off;
        player_->tellAll();
        seeking_ = false;
        report(QStringLiteral("seeking"), false);
        const QVariantMap file = subtitleFile();
        if (!file.isEmpty())
            player_->command({QStringLiteral("sub-add"), file.value(QStringLiteral("external-filename")).toString(), QStringLiteral("select"),
                              file.value(QStringLiteral("title")).toString(), file.value(QStringLiteral("lang")).toString()});
        return false;
    }
    // Being stopped is what it was told when the film left it.
    if (!ended || static_cast<mpv_event_end_file *>(event.data)->reason == MPV_END_FILE_REASON_STOP) return false;
    player_->forgetStart();
    phase_ = Phase::Off;
    return true;
}

void ExternalPlayer::returnToLibmpv() {
    phase_ = Phase::Returning;
    seeking_ = true;
    report(QStringLiteral("seeking"), true);
    report(QStringLiteral("external-fallback"), error_);
    player_->openFileAt(url_, position_, paused_);
}

// ---- the display ----

void ExternalPlayer::ask() {
    phase_ = Phase::Asking;
    error_.clear();
    setHeld(true);
    display_.acquire();
}

void ExternalPlayer::resume() {
    if (!subtitleFile().isEmpty()) {
        error_ = QStringLiteral("subtitle-file");
        returnToLibmpv();
        return;
    }
    setSeeking(true);
    ask();
}

void ExternalPlayer::displayRefused(const QString &error) {
    qInfo().noquote() << "External player: the display was refused:" << error;
    setHeld(false);
    if (hook_) {
        phase_ = Phase::Off;
        // A machine that cannot is no news.
        if (error != QLatin1String("Unsupported")) report(QStringLiteral("external-fallback"), error);
        letFileGo();
    } else if (error == QLatin1String("Yielded") || error == QLatin1String("Locked")) {
        // Not for long: the film waits where it is.
        phase_ = Phase::Suspended;
        rest();
        takeUp_ = true;
        report(QStringLiteral("external-waiting"), error);
    } else {
        error_ = error;
        returnToLibmpv();
    }
}

void ExternalPlayer::displayAcquired(const QString &socket) {
    if (hook_) takeFilm();
    phase_ = Phase::Loading;
    deadline_.start(times_.start);
    link_.open(socket);
}

// From libmpv, which closes the stream.
void ExternalPlayer::takeFilm() {
    tracks_ = player_->ownProperty(QStringLiteral("track-list")).toList();
    chapters_ = player_->ownProperty(QStringLiteral("chapter-list")).toList();
    duration_ = player_->ownProperty(QStringLiteral("duration")).toDouble();
    paused_ = player_->ownProperty(QStringLiteral("pause")).toBool();
    audio_ = trackOption(player_->ownProperty(QStringLiteral("aid")));
    subtitle_ = trackOption(player_->ownProperty(QStringLiteral("sid")));
    player_->stopFile();
    letFileGo();
    beginFilm();
}

void ExternalPlayer::beginFilm() {
    position_ = 0;
    takeUp_ = false;
    phase_ = Phase::Loading;
    report(QStringLiteral("duration"), duration_);
    report(QStringLiteral("track-list"), tracks_);
    report(QStringLiteral("chapter-list"), chapters_);
    emit player_->fileLoaded();
    setSeeking(true);
    // The page now seeks to where the film was left the last time.
    settle_.start(times_.settle);
}

// ---- the next film, without the desktop in between ----

// Only what the stream itself says counts, and it has to be known by the time the film is over.
void ExternalPlayer::prepare(const QString &url) {
    next_ = {};
    probe_.cancel();
    const bool running = phase_ == Phase::Loading || phase_ == Phase::Playing;
    if (running && mode_ == QLatin1String("auto") && takesAddress(url)) probe_.look(url);
    else tellNext(url, false);
}

void ExternalPlayer::tellNext(const QString &url, bool dolbyVision) {
    report(QStringLiteral("external-next"), QVariantMap{{"url", url}, {"dolbyVision", dolbyVision}});
}

// The external player gets no film that is not known to be Dolby Vision. (With an add-on's subtitle
// file chosen the present one is in the application, and there is no display to keep.)
bool ExternalPlayer::nextFits() const {
    return (phase_ == Phase::Playing || phase_ == Phase::Between) && next_.dolbyVisionProfile > 0 && mode_ == QLatin1String("auto");
}

// The end of a film whose successor fits: the external player shows black in Dolby Vision for 3 s,
// and goes on from there with the next `load`. The page hears of it at once, saves what it saves at
// the end of a film and opens the next one.
void ExternalPlayer::awaitNext() {
    position_ = position();
    phase_ = Phase::Between;
    loaded_ = pauseAsked_ = false;
    answer_.stop();
    setSound(QString(), {});
    between_.start(times_.next);
    emit player_->endFile(QStringLiteral("eof"), QString());
}

// The film before goes on until load(): what is still heard of it is not about this one.
void ExternalPlayer::takeNext() {
    const FilmProbe::Film film = std::exchange(next_, {});
    qInfo().noquote() << "External player: the next film, Dolby Vision profile" << film.dolbyVisionProfile;
    for (QTimer *timer : {&answer_, &between_}) timer->stop();
    setPaused(false);
    setBuffering(false);
    setSeeking(false);
    setSound(QString(), {});
    url_ = film.url;
    tracks_ = film.tracks;
    chapters_ = film.chapters;
    duration_ = film.duration;
    audio_ = subtitle_ = QStringLiteral("auto");
    error_.clear();
    loaded_ = pauseAsked_ = false;
    old_ = true;
    // The page has a new player object, which has not heard of it.
    report(QStringLiteral("exclusive-display"), true);
    report(QStringLiteral("time-pos"), 0.0);
    deadline_.start(times_.start);
    beginFilm();
}

// Needs the connection, and the page to have had its say.
void ExternalPlayer::load() {
    if (phase_ != Phase::Loading || loaded_ || !link_.isReady() || settle_.isActive()) return;
    const QVariantMap media = control_ ? control_->media() : QVariantMap();
    QStringList title{media.value(QStringLiteral("title")).toString(), media.value(QStringLiteral("episode")).toString()};
    title.removeAll(QString());
    const QStringList codecs = player_->ownProperty(QStringLiteral("audio-spdif")).toString().split(u',', Qt::SkipEmptyParts);
    const QString device = player_->ownProperty(QStringLiteral("audio-device")).toString();
    QJsonObject film{
        {"url", url_}, {"title", title.join(QStringLiteral(" · "))},
        {"start", position_}, {"paused", paused_},
        {"audio_track", trackChoice(audio_)}, {"subtitle_track", trackChoice(subtitle_)},
        {"audio_mode", passesThroughSound(tracks_, audio_, codecs) ? "passthrough" : "auto"},
        // Whatever was found out here: it looks for itself, and refuses what is not.
        {"require_dolby_vision", true},
    };
    if (device != QLatin1String("auto")) film.insert(QStringLiteral("audio_device"), device);
    if (takesDelay_) film.insert(QStringLiteral("audio_delay_ms"), soundDelay_);
    loaded_ = true;
    placed_ = kSubtitles;
    link_.send(QStringLiteral("load"), film);
}

void ExternalPlayer::onRefused(const QJsonObject &request, const QString &error) {
    const QString command = request.value(QStringLiteral("cmd")).toString();
    const bool film = command == QLatin1String("load");
    // A player from before the sound delay refuses a request for the one member it does not know.
    // The film matters more than the delay: it is asked for again without.
    const bool unknown = film ? error == QLatin1String("bad-value") || error == QLatin1String("bad-request")
                              : error != QLatin1String("no-film");
    if (unknown && request.contains(QStringLiteral("audio_delay_ms"))) {
        if (std::exchange(takesDelay_, false)) qInfo() << "External player: it does not take the sound delay";
        if (film) {
            loaded_ = false;
            load();
        }
    } else if (film) {
        fail(error);
    } else if (command == QLatin1String("seek")) {
        setSeeking(false);
    } else if (command == QLatin1String("play") || command == QLatin1String("pause")) {
        pauseAsked_ = false;
    }
}

// The desktop can be seen again.
void ExternalPlayer::displayBack(const QString &reason) {
    setHeld(false);
    // It went without a word before; or the service took it although the player still ran.
    if (phase_ == Phase::Loading || phase_ == Phase::Playing) cutOff();
    if (phase_ == Phase::Between) {
        hangUp();
        phase_ = Phase::Off;
    }
    if (phase_ == Phase::Adrift) {
        // A player that failed or was cut off (another terminal, the end of the session) is
        // replaced. Everything else (sleep, a locked session) leaves the film paused.
        if (QStringList{QStringLiteral("failed"), QStringLiteral("switched"), QStringLiteral("session")}.contains(reason)) {
            if (error_.isEmpty()) error_ = reason;
            phase_ = Phase::Returning;
        } else {
            phase_ = Phase::Suspended;
            rest();
        }
    }
    if (phase_ == Phase::Returning) {
        returnToLibmpv();
    } else if (phase_ == Phase::Leaving) {
        const QString end = std::exchange(endReason_, QString());
        phase_ = Phase::Off;
        if (!end.isEmpty()) emit player_->endFile(end, QString());
        if (hook_) fileOpened(hook_);
    }
}

// The player is gone, and the service will say what that means.
void ExternalPlayer::cutOff() {
    hangUp();
    phase_ = Phase::Adrift;
    display_.expectEnd();
}

void ExternalPlayer::hangUp() {
    for (QTimer *timer : {&settle_, &deadline_, &answer_, &pausedTooLong_, &between_}) timer->stop();
    position_ = position();
    link_.close();
    loaded_ = pauseAsked_ = old_ = false;
    next_ = {};
    probe_.cancel();
    setSound(QString(), {});
    emit hungUp();
}

void ExternalPlayer::suspend(bool pressHome) {
    hangUp();
    phase_ = Phase::Suspended;
    rest();
    display_.release(pressHome);
}

// Paused, with nothing under way.
void ExternalPlayer::rest() {
    setBuffering(false);
    setSeeking(false);
    if (!paused_) setPaused(true);
}

// reason: what the page hears once the display is back; empty when it left the film itself.
void ExternalPlayer::leave(const QString &reason) {
    hangUp();
    phase_ = Phase::Leaving;
    endReason_ = reason;
    display_.release();
}

void ExternalPlayer::fail(const QString &code) {
    qWarning().noquote() << "External player:" << code + ", the film goes on in the app";
    error_ = code;
    hangUp();
    phase_ = Phase::Returning;
    display_.release();
}

// ---- what the external player says ----

void ExternalPlayer::onEvent(const QString &event, const QJsonObject &body) {
    if (old_ && event != QLatin1String("key")) {
        // It ends or is replaced; the next film starts with `loading`.
        if (event == QLatin1String("state") && body.value(event).toString() == QLatin1String("loading")) old_ = false;
        return;
    }
    if (event == QLatin1String("state")) {
        onState(body);
    } else if (event == QLatin1String("video")) {
        // What it found in the stream itself. A refusal follows: no need to wait for that.
        if (!body.value(QStringLiteral("dolby_vision")).toBool(true)) fail(QStringLiteral("not-dolby-vision"));
    } else if (event == QLatin1String("position")) {
        setPosition(body.value(QStringLiteral("position")).toDouble());
    } else if (event == QLatin1String("duration")) {
        duration_ = body.value(QStringLiteral("duration")).toDouble();
        report(event, duration_);
    } else if (event == QLatin1String("tracks")) {
        onTracks(body.value(QStringLiteral("tracks")).toArray());
    } else if (event == QLatin1String("audio-output")) {
        setSound(body.value(QStringLiteral("driver")).toString(),
                 {{QStringLiteral("format"), body.value(QStringLiteral("format")).toString()},
                  {QStringLiteral("hr-channels"), body.value(QStringLiteral("channels")).toString()}});
    } else if (event == QLatin1String("key")) {
        onKey(body);
    } else if (event == QLatin1String("error")) {
        // The first one is the reason, the others follow from it. Its message can name the
        // stream: only the code is kept.
        const QString code = body.value(QStringLiteral("error")).toString();
        if (code == QLatin1String("seek-failed")) setSeeking(false);
        else if (error_.isEmpty()) error_ = code;
    } else if (event == QLatin1String("end-file")) {
        onEnd(body);
    }
}

void ExternalPlayer::onState(const QJsonObject &body) {
    const QString state = body.value(QStringLiteral("state")).toString();
    // Home: the player let go of the display by itself, the rest is the service's.
    if (state == QLatin1String("yielded")) {
        suspend(true);
        return;
    }
    // One from before it could does not say who has the keys either.
    placesSubtitles_ = body.contains(QStringLiteral("keys"));
    const bool paused = state == QLatin1String("paused");
    if (!paused && state != QLatin1String("playing")) return;
    if (phase_ == Phase::Loading) {
        phase_ = Phase::Playing;
        since_.restart();
        deadline_.stop();
        setSeeking(false);
        // Paused from the start is paused all the same.
        if (paused_) pausedTooLong_.start(times_.pausedTooLong);
        placeSubtitles();
    }
    setBuffering(body.value(QStringLiteral("buffering")).toBool());
    // An event from before our own play or pause must not undo it.
    if (paused == paused_) pauseAsked_ = false;
    else if (!pauseAsked_) setPaused(paused);
}

// Its tracks have the numbers libmpv gave them: the same file, the same library.
void ExternalPlayer::onTracks(const QJsonArray &list) {
    static const QHash<QString, QString> kNames{{"lang", "language"}, {"title", "title"}, {"codec", "codec"},
                                                {"demux-channel-count", "channels"}, {"default", "default"}};
    bool sound = false;
    QVariantList tracks;
    for (const QJsonValue &value : list) {
        const QJsonObject said = value.toObject();
        const bool subtitle = said.value(QStringLiteral("type")).toString() == QLatin1String("subtitle");
        const QString type = subtitle ? QStringLiteral("sub") : said.value(QStringLiteral("type")).toString();
        const int id = said.value(QStringLiteral("id")).toInt();
        const bool selected = said.value(QStringLiteral("selected")).toBool();
        QVariantMap track{{"id", id}, {"type", type}};
        // What libmpv found out about it, which is more.
        for (const QVariant &known : std::as_const(tracks_))
            if (trackType(known.toMap()) == type && trackId(known.toMap()) == QString::number(id)) track = known.toMap();
        track.insert(QStringLiteral("selected"), selected);
        for (auto it = kNames.cbegin(); it != kNames.cend(); ++it)
            if (said.contains(it.value())) track.insert(it.key(), said.value(it.value()).toVariant());
        tracks << track;
        if (type == QLatin1String("audio") && selected) sound = true;
    }
    tracks_ = tracks;
    report(QStringLiteral("track-list"), tracks_);
    // Without a track the output is closed, which it does not say by itself.
    if (!sound) setSound(QString(), {});
}

// What a key does is the page's business, here as in the app. One the external player has acted
// on itself (play, seek, Back) shows in its other events.
void ExternalPlayer::onKey(const QJsonObject &body) {
    static const QHash<QString, QString> kNames{
        {"KEY_UP", "ArrowUp"}, {"KEY_DOWN", "ArrowDown"}, {"KEY_LEFT", "ArrowLeft"}, {"KEY_RIGHT", "ArrowRight"},
        {"KEY_OK", "Enter"}, {"KEY_ENTER", "Enter"}, {"KEY_KPENTER", "Enter"}, {"KEY_SELECT", "Enter"},
        {"KEY_BACK", "GoBack"}, {"KEY_ESC", "Escape"}, {"KEY_EXIT", "GoBack"}, {"KEY_INFO", "Info"},
        {"KEY_PLAYPAUSE", "MediaPlayPause"}, {"KEY_PLAY", "MediaPlay"}, {"KEY_PAUSE", "MediaPause"},
        {"KEY_STOP", "MediaStop"}, {"KEY_STOPCD", "MediaStop"},
        {"KEY_FASTFORWARD", "MediaFastForward"}, {"KEY_REWIND", "MediaRewind"},
        {"KEY_NEXTSONG", "MediaTrackNext"}, {"KEY_PREVIOUSSONG", "MediaTrackPrevious"},
    };
    const QString name = kNames.value(body.value(QStringLiteral("key")).toString());
    const QString action = body.value(QStringLiteral("action")).toString();
    // Before it has the next film, over black or the last moments of the one before: then no
    // end of a film tells of these two.
    if (old_ && !loaded_ && action == QLatin1String("down")) {
        if (body.value(QStringLiteral("key")).toString() == QLatin1String("KEY_HOMEPAGE")) return suspend(true);
        if (name == QLatin1String("GoBack") || name == QLatin1String("Escape")) return leave(QStringLiteral("closed"));
    }
    if (forwarding_ && !body.value(QStringLiteral("handled")).toBool()) {
        emit remoteKey(body.value(QStringLiteral("key")).toString(), action);
        return;
    }
    if (name.isEmpty() || action == QLatin1String("up") || body.value(QStringLiteral("handled")).toBool()) return;
    emit keyPressed(name, action == QLatin1String("repeat"));
}

void ExternalPlayer::onEnd(const QJsonObject &body) {
    const QString reason = body.value(QStringLiteral("reason")).toString();
    if (reason == QLatin1String("eof") && nextFits()) awaitNext();
    else if (reason == QLatin1String("eof")) leave(reason);
    else if (reason == QLatin1String("error")) fail(error_.isEmpty() ? body.value(QStringLiteral("error")).toString() : error_);
    else if (body.value(QStringLiteral("by")).toString() == QLatin1String("key")) leave(QStringLiteral("closed"));
    // Stopped from outside.
    else cutOff();
}

// ---- the film ----

double ExternalPlayer::position() const {
    if (phase_ != Phase::Playing || paused_ || seeking_ || buffering_) return position_;
    const double now = position_ + std::min(since_.elapsed() / 1000.0, kJump);
    return duration_ > 0 ? std::min(now, duration_) : now;
}

void ExternalPlayer::setPosition(double seconds) {
    const bool jumped = phase_ == Phase::Playing && !seeking_ && std::abs(seconds - position()) > kJump;
    if (jumped) setSeeking(true);
    position_ = seconds;
    since_.restart();
    report(QStringLiteral("time-pos"), seconds);
    if (phase_ == Phase::Playing) setSeeking(false);
}

void ExternalPlayer::seekTo(double seconds) {
    position_ = std::max(0.0, seconds);
    report(QStringLiteral("time-pos"), position_);
    if (loaded_) {
        setSeeking(true);
        link_.send(QStringLiteral("seek"), {{"to", position_}});
    } else if (phase_ == Phase::Suspended) {
        // Whoever follows seeks hears of this one as well.
        setSeeking(true);
        setSeeking(false);
    }
}

void ExternalPlayer::setPaused(bool paused) {
    position_ = position();
    since_.restart();
    paused_ = paused;
    if (paused && phase_ == Phase::Playing) pausedTooLong_.start(times_.pausedTooLong);
    else pausedTooLong_.stop();
    report(QStringLiteral("pause"), paused);
}

void ExternalPlayer::setSeeking(bool seeking) {
    if (seeking_ == seeking) return;
    seeking_ = seeking;
    since_.restart();
    report(QStringLiteral("seeking"), seeking);
}

void ExternalPlayer::setBuffering(bool buffering) {
    if (buffering_ == buffering) return;
    position_ = position();
    buffering_ = buffering;
    since_.restart();
    report(QStringLiteral("paused-for-cache"), buffering);
}

void ExternalPlayer::setSound(const QString &driver, const QVariantMap &output) {
    if (driver_ == driver && output_ == output) return;
    driver_ = driver;
    output_ = output;
    report(QStringLiteral("audio-out-params"), output);
    report(QStringLiteral("current-ao"), driver);
}

void ExternalPlayer::setHeld(bool held) {
    if (held_ == held) return;
    held_ = held;
    emit heldChanged();
    report(QStringLiteral("exclusive-display"), held);
}

void ExternalPlayer::report(const QString &name, const QVariant &value) {
    if (player_) emit player_->propertyChanged(name, value);
}
