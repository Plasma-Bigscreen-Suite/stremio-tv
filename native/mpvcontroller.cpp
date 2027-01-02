#include "mpvcontroller.h"
#include <QByteArray>
#include <QDebug>
#include <QMetaObject>
#include <vector>

namespace {

// Properties pushed to the web UI as they change.
const char *const kObserved[] = {
    "pause", "time-pos", "duration", "demuxer-cache-time", "paused-for-cache",
    "seeking", "eof-reached", "speed", "track-list", "audio-codec-name",
    "audio-out-params", "current-ao", "idle-active",
    "chapter-list", // the Skip button reads intros and credits from named chapters
};
// High-frequency properties: forwarded at most every 250 ms.
const QSet<QString> kThrottled = { "time-pos", "demuxer-cache-time" };

// What the web UI may do over the web channel: play. libmpv can also start programs (run,
// subprocess), write files and open a command socket (input-ipc-server), none of which the
// page may reach. Commands map to the most arguments they take after their name; loadfile's
// stop at its flags, so no per-file options ride along.
const QHash<QString, int> kCommands = {
    { "loadfile", 2 }, { "seek", 2 }, { "stop", 0 }, { "sub-add", 4 },
};
const QSet<QString> kSettable = {
    "pause", "speed", "aid", "sid", "sub-scale", "mute", "volume",
    "sub-margin-y", "sub-align-x", "sub-margin-x",
    "audio-device", "audio-spdif", "audio-spdif-pause-bursts",
};

// What libmpv has to ask its video output for, and waits. With a render loop that draws on the main
// thread the output may be waiting for this very thread: each read then costs pictures of the film.
// Whoever needs one of these observes it or asks with mpv_get_property_async.
const QSet<QString> kAsksTheOutput = {
    "vo-passes", "display-names", "display-width", "display-height", "display-hidpi-scale",
    "display-swapchain", "current-window-scale", "window-id", "ambient-light",
};

// The reply that says the held pause is over.
constexpr quint64 kPauseReply = 1;
// The hook that holds an opened file for the stand-in (VideoOutput has 2 and 3).
constexpr quint64 kOpenedHook = 4;

void wakeup(void *ctx) {
    auto *core = static_cast<MpvCore *>(ctx);
    std::lock_guard<std::mutex> lock(core->mutex);
    if (core->controller)
        QMetaObject::invokeMethod(core->controller, "processEvents", Qt::QueuedConnection);
}

QString endReason(mpv_end_file_reason reason) {
    switch (reason) {
    case MPV_END_FILE_REASON_EOF: return QStringLiteral("eof");
    case MPV_END_FILE_REASON_STOP: return QStringLiteral("stop");
    case MPV_END_FILE_REASON_QUIT: return QStringLiteral("quit");
    case MPV_END_FILE_REASON_ERROR: return QStringLiteral("error");
    case MPV_END_FILE_REASON_REDIRECT: return QStringLiteral("redirect");
    }
    return QStringLiteral("unknown"); // GCOVR_EXCL_LINE: libmpv sends no end reason outside the enum above
}

} // namespace

QVariant mpvNodeToVariant(const mpv_node *node) {
    switch (node->format) {
    case MPV_FORMAT_STRING:
    case MPV_FORMAT_OSD_STRING:
        return QString::fromUtf8(node->u.string);
    case MPV_FORMAT_FLAG:
        return bool(node->u.flag);
    case MPV_FORMAT_INT64:
        return QVariant::fromValue<qlonglong>(node->u.int64);
    case MPV_FORMAT_DOUBLE:
        return node->u.double_;
    case MPV_FORMAT_NODE_ARRAY: {
        QVariantList list;
        for (int i = 0; i < node->u.list->num; ++i)
            list << mpvNodeToVariant(&node->u.list->values[i]);
        return list;
    }
    case MPV_FORMAT_NODE_MAP: {
        QVariantMap map;
        for (int i = 0; i < node->u.list->num; ++i)
            map.insert(QString::fromUtf8(node->u.list->keys[i]),
                       mpvNodeToVariant(&node->u.list->values[i]));
        return map;
    }
    default:
        return {};
    }
}

MpvCore::~MpvCore() {
    if (handle) mpv_terminate_destroy(handle);
}

MpvController::MpvController(QObject *parent) : QObject(parent), core_(std::make_shared<MpvCore>()) {
    mpv_handle *h = mpv_create();
    if (!h) {
        qWarning() << "mpv_create failed";
        return;
    }
    mpv_set_option_string(h, "vo", "libmpv");
    mpv_set_option_string(h, "hwdec", "auto-safe");
    mpv_set_option_string(h, "idle", "yes");
    mpv_set_option_string(h, "keep-open", "no");
    mpv_set_option_string(h, "ytdl", "no");
    mpv_set_option_string(h, "input-default-bindings", "no");
    mpv_set_option_string(h, "input-vo-keyboard", "no");
    mpv_set_option_string(h, "osd-level", "0");
    // Network streams: a generous forward buffer smooths debrid/HTTP playback.
    mpv_set_option_string(h, "cache", "yes");
    mpv_set_option_string(h, "demuxer-max-bytes", "300MiB");
    mpv_set_option_string(h, "demuxer-max-back-bytes", "64MiB");
    mpv_set_option_string(h, "network-timeout", "30");
    mpv_set_option_string(h, "sub-auto", "no");
    mpv_set_option_string(h, "audio-display", "no");
    mpv_set_option_string(h, "terminal", "no");
    // Keep the audio device fed with silence while paused or buffering
    // instead of stopping it. Many HDMI/ALSA drivers (and AV receivers on
    // passthrough) don't stop cleanly: they loop the last buffer as a harsh
    // repeating beep until audio resumes. Override with
    // STREMIO_TV_MPV_OPTIONS="audio-stream-silence=no".
    mpv_set_option_string(h, "audio-stream-silence", "yes");
    // Diagnostics on the box, without a rebuild:
    //   STREMIO_TV_MPV_LOG=v                     more mpv logging (v, debug, …)
    //   STREMIO_TV_MPV_OPTIONS="hwdec=no,vo=…"   extra options, applied last
    const QByteArray logLevel = qEnvironmentVariableIsEmpty("STREMIO_TV_MPV_LOG")
        ? QByteArrayLiteral("warn") : qgetenv("STREMIO_TV_MPV_LOG");
    mpv_set_option_string(h, "msg-level", ("all=" + logLevel).constData());
    for (const QString &opt : qEnvironmentVariable("STREMIO_TV_MPV_OPTIONS").split(u',', Qt::SkipEmptyParts)) {
        const qsizetype eq = opt.indexOf(u'=');
        const QByteArray name = opt.left(eq).trimmed().toUtf8();
        const QByteArray value = eq < 0 ? QByteArrayLiteral("yes") : opt.mid(eq + 1).trimmed().toUtf8();
        if (mpv_set_option_string(h, name.constData(), value.constData()) < 0)
            qWarning().noquote() << "Ignoring invalid mpv option" << opt;
        else
            qInfo().noquote() << "mpv option" << name + "=" + value;
    }
    if (mpv_initialize(h) < 0) {
        qWarning() << "mpv_initialize failed";
        mpv_terminate_destroy(h);
        return;
    }
    mpv_request_log_messages(h, logLevel.constData());
    for (const char *name : kObserved)
        mpv_observe_property(h, 0, name, MPV_FORMAT_NODE);

    core_->handle = h;
    core_->controller = this;
    mpv_set_wakeup_callback(h, wakeup, core_.get());

    throttleTimer_.setInterval(250);
    connect(&throttleTimer_, &QTimer::timeout, this, &MpvController::flushThrottled);
    throttleTimer_.start();
}

MpvController::~MpvController() {
    if (!core_->handle) return;
    mpv_set_wakeup_callback(core_->handle, nullptr, nullptr);
    std::lock_guard<std::mutex> lock(core_->mutex);
    core_->controller = nullptr;
    // Stop now rather than whenever the render thread drops the last ref.
    const char *args[] = { "stop", nullptr };
    mpv_command(core_->handle, args);
}

void MpvController::command(const QStringList &args) {
    if (!available() || args.isEmpty()) return;
    const auto allowed = kCommands.constFind(args.first());
    if (allowed == kCommands.cend() || args.size() - 1 > *allowed) {
        qWarning().noquote() << "Refusing mpv command" << args.first();
        return;
    }
    if (standIn_ && standIn_->takeCommand(args)) return;
    run(args);
}

void MpvController::run(const QStringList &args) {
    std::vector<QByteArray> storage;
    storage.reserve(args.size());
    std::vector<const char *> argv;
    for (const QString &a : args) {
        storage.push_back(a.toUtf8());
        argv.push_back(storage.back().constData());
    }
    argv.push_back(nullptr);
    mpv_command_async(core_->handle, 0, argv.data());
}

void MpvController::setOption(const QString &name, const QVariant &value) {
    if (!available()) return;
    if (!kSettable.contains(name)) {
        qWarning().noquote() << "Refusing to set mpv property" << name;
        return;
    }
    if (standIn_) standIn_->takeOption(name, value);
    if (name == QLatin1String("pause") && pauseHold_ != PauseHold::None) {
        wantedPause_ = value.toBool();
        if (pauseHold_ == PauseHold::LettingGo) setPause(wantedPause_, 0);
        else emit propertyChanged(name, wantedPause_);
        return;
    }
    const QByteArray key = name.toUtf8();
    switch (value.typeId()) {
    case QMetaType::Bool: {
        int flag = value.toBool() ? 1 : 0;
        mpv_set_property_async(core_->handle, 0, key.constData(), MPV_FORMAT_FLAG, &flag);
        break;
    }
    case QMetaType::Int:
    case QMetaType::LongLong: {
        int64_t n = value.toLongLong();
        mpv_set_property_async(core_->handle, 0, key.constData(), MPV_FORMAT_INT64, &n);
        break;
    }
    case QMetaType::Double: {
        double d = value.toDouble();
        mpv_set_property_async(core_->handle, 0, key.constData(), MPV_FORMAT_DOUBLE, &d);
        break;
    }
    default: {
        const QByteArray s = value.toString().toUtf8();
        const char *str = s.constData();
        mpv_set_property_async(core_->handle, 0, key.constData(), MPV_FORMAT_STRING, &str);
    }
    }
}

void MpvController::setPause(bool pause, quint64 reply) {
    int flag = pause ? 1 : 0;
    mpv_set_property_async(core_->handle, reply, "pause", MPV_FORMAT_FLAG, &flag);
}

void MpvController::holdPause(bool hold) {
    if (!available()) return;
    if (hold) {
        if (pauseHold_ == PauseHold::None) wantedPause_ = getProperty(QStringLiteral("pause")).toBool();
        pauseHold_ = PauseHold::Held;
        setPause(true, 0);
    } else if (pauseHold_ == PauseHold::Held) {
        pauseHold_ = PauseHold::LettingGo;
        setPause(wantedPause_, kPauseReply);
    }
}

void MpvController::setStandIn(MpvStandIn *standIn) {
    if (!standIn_ && standIn && available()) mpv_hook_add(core_->handle, kOpenedHook, "on_preloaded", 0);
    standIn_ = standIn;
}

void MpvController::setFileHook(std::function<void(quint64)> opened) {
    opened_ = std::move(opened);
    if (available()) mpv_hook_add(core_->handle, kOpenedHook, "on_preloaded", 0);
}

void MpvController::continueFile(quint64 hook) { mpv_hook_continue(core_->handle, hook); }

void MpvController::stopFile() { run({QStringLiteral("stop")}); }

void MpvController::openFileAt(const QString &url, double seconds, bool paused) {
    setPause(paused, 0);
    mpv_set_property_string(core_->handle, "start", QByteArray::number(seconds, 'f', 3).constData());
    run({QStringLiteral("loadfile"), url, QStringLiteral("replace")});
}

void MpvController::forgetStart() { mpv_set_property_string(core_->handle, "start", "none"); }

void MpvController::tellAll() {
    for (const char *name : kObserved) emit propertyChanged(QLatin1String(name), ownProperty(QLatin1String(name)));
}

QVariant MpvController::getProperty(const QString &name) const {
    const QVariant value = standIn_ ? standIn_->property(name) : QVariant();
    return value.isValid() ? value : ownProperty(name);
}

QVariant MpvController::ownProperty(const QString &name) const {
    if (!available()) return {};
    if (kAsksTheOutput.contains(name.section(u'/', 0, 0))) {
        qWarning().noquote() << "Refusing to wait for the video output for mpv property" << name;
        return {};
    }
    mpv_node node;
    if (mpv_get_property(core_->handle, name.toUtf8().constData(), MPV_FORMAT_NODE, &node) < 0)
        return {};
    QVariant v = mpvNodeToVariant(&node);
    mpv_free_node_contents(&node);
    return v;
}

QVariantMap MpvController::getProperties(const QStringList &names) const {
    QVariantMap result;
    if (!available()) return result;
    for (const QString &name : names) {
        const QVariant value = getProperty(name);
        if (value.isValid()) result.insert(name, value);
    }
    return result;
}

void MpvController::handlePropertyChange(const QString &name, const QVariant &value) {
    if (name == QLatin1String("pause") && pauseHold_ != PauseHold::None) return;
    if (kThrottled.contains(name)) {
        throttled_.insert(name, value);
        return;
    }
    // A seek or pause should be reflected with an up-to-date position.
    if (name == QLatin1String("seeking") || name == QLatin1String("pause")) flushThrottled();
    emit propertyChanged(name, value);
}

void MpvController::flushThrottled() {
    if (throttled_.isEmpty()) return;
    const auto pending = std::exchange(throttled_, {});
    for (auto it = pending.cbegin(); it != pending.cend(); ++it)
        emit propertyChanged(it.key(), it.value());
}

void MpvController::processEvents() {
    if (!available()) return;
    while (true) {
        mpv_event *event = mpv_wait_event(core_->handle, 0);
        if (event->event_id == MPV_EVENT_NONE) break;
        if (observer_) observer_(*event);
        if (standIn_ && !standIn_->passes(*event)) continue;
        switch (event->event_id) {
        case MPV_EVENT_PROPERTY_CHANGE: {
            auto *prop = static_cast<mpv_event_property *>(event->data);
            QVariant value;
            if (prop->format == MPV_FORMAT_NODE) value = mpvNodeToVariant(static_cast<mpv_node *>(prop->data));
            handlePropertyChange(QString::fromUtf8(prop->name), value);
            break;
        }
        case MPV_EVENT_FILE_LOADED:
            // Make sure the UI sees the duration before it reacts to the load.
            flushThrottled();
            emit propertyChanged(QStringLiteral("duration"), getProperty(QStringLiteral("duration")));
            emit fileLoaded();
            break;
        case MPV_EVENT_VIDEO_RECONFIG: {
            // One line per video start: which decoder path the frames take.
            const QVariantMap params = getProperty(QStringLiteral("video-params")).toMap();
            if (params.isEmpty()) break;
            qInfo().noquote() << "[mpv] video" << params.value("w").toString() + "x" + params.value("h").toString()
                              << params.value("pixelformat").toString()
                              << "codec" << getProperty(QStringLiteral("video-codec")).toString()
                              << "hwdec" << getProperty(QStringLiteral("hwdec-current")).toString();
            break;
        }
        case MPV_EVENT_HOOK:
            if (event->reply_userdata != kOpenedHook) break;
            if (standIn_) standIn_->fileOpened(static_cast<mpv_event_hook *>(event->data)->id);
            else if (opened_) opened_(static_cast<mpv_event_hook *>(event->data)->id);
            else continueFile(static_cast<mpv_event_hook *>(event->data)->id);
            break;
        case MPV_EVENT_SET_PROPERTY_REPLY:
            // mpv reports the property's changes only after this.
            if (event->reply_userdata == kPauseReply && pauseHold_ == PauseHold::LettingGo) {
                pauseHold_ = PauseHold::None;
                handlePropertyChange(QStringLiteral("pause"), wantedPause_);
            }
            break;
        case MPV_EVENT_END_FILE: {
            auto *end = static_cast<mpv_event_end_file *>(event->data);
            const QString error = end->reason == MPV_END_FILE_REASON_ERROR
                ? QString::fromUtf8(mpv_error_string(end->error)) : QString();
            emit endFile(endReason(end->reason), error);
            break;
        }
        case MPV_EVENT_LOG_MESSAGE: {
            auto *msg = static_cast<mpv_event_log_message *>(event->data);
            qInfo().noquote() << "[mpv]" << msg->prefix << QString::fromUtf8(msg->text).trimmed();
            break;
        }
        case MPV_EVENT_SHUTDOWN:
            return;
        default:
            break;
        }
    }
}
