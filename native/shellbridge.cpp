#include "shellbridge.h"
#include <QClipboard>
#include <QCoreApplication>
#include <QDateTime>
#include <QDir>
#include <QDirIterator>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QImage>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QQuickWindow>
#include <QSaveFile>
#include <QStandardPaths>
#include <QTimer>
#include <unistd.h>
#ifdef STREMIO_TV_HAVE_DBUS
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusPendingCallWatcher>
#include <QDBusPendingReply>
#endif

namespace {
constexpr qint64 kMaxFetchBytes = 10 * 1024 * 1024;

bool envFlag(const char *name) {
    const QByteArray v = qgetenv(name);
    return !v.isEmpty() && v != "0";
}

QString readText(const QString &path) {
    QFile f(path);
    return f.open(QIODevice::ReadOnly) ? QString::fromUtf8(f.readAll()) : QString();
}

// The request to the updater and its answer, in the cache folder (inside the Flatpak:
// ~/.var/app/<app id>/cache, the one place both sides can reach).
QString updateFile(const char *kind) {
    return QStandardPaths::writableLocation(QStandardPaths::GenericCacheLocation)
        + QStringLiteral("/stremio-tv-update.") + QLatin1String(kind);
}

// How long to wait for the updater to take a request, and then to finish. The
// environment can shorten both (the tests do).
int waitMs(const char *name, int fallback) {
    const int ms = qEnvironmentVariableIntValue(name);
    return ms > 0 ? ms : fallback;
}
} // namespace

ShellBridge::ShellBridge(QObject *parent) : QObject(parent), net_(new QNetworkAccessManager(this)) {}

ShellBridge::~ShellBridge() {
    wantInhibit_ = false;
    updateInhibit();
}

QUrl ShellBridge::uiUrl() const {
    // 1. explicit override, 2. installed copy next to the binary, 3. the
    // source tree this binary was built from (development builds).
    const QString override = qEnvironmentVariable("STREMIO_TV_UI");
    if (!override.isEmpty()) return QUrl::fromLocalFile(QFileInfo(override).absoluteFilePath());
    const QString installed = QDir(QCoreApplication::applicationDirPath())
        .filePath(QStringLiteral("../share/stremio-tv/ui/index.html"));
    if (QFileInfo::exists(installed)) return QUrl::fromLocalFile(QFileInfo(installed).canonicalFilePath());
    return QUrl::fromLocalFile(QStringLiteral(STREMIO_TV_SOURCE_UI "/index.html"));
}

QString ShellBridge::injectScript() const {
    // qwebchannel.js ships inside QtWebChannel's resources; bridge.js builds
    // `window.shell` on top of it. The sourceURL names the script in DevTools
    // (and in the JavaScript coverage the tests take).
    return readText(QStringLiteral(":/qtwebchannel/qwebchannel.js")) + QStringLiteral("\n")
        + readText(QStringLiteral(":/qt/qml/StremioTV/Native/bridge.js"))
        + QStringLiteral("\n//# sourceURL=stremio-tv-bridge.js\n");
}

bool ShellBridge::windowed() const { return envFlag("STREMIO_TV_WINDOWED"); }
bool ShellBridge::testMode() const { return envFlag("STREMIO_TV_TEST"); }
QString ShellBridge::version() const { return QStringLiteral(STREMIO_TV_VERSION); }

void ShellBridge::proxyFetch(const QString &url, int requestId) {
    fetchWithHeaders(url, requestId, {});
}

void ShellBridge::fetchWithHeaders(const QString &url, int requestId, const QVariantMap &headers) {
    const QUrl target(url);
    if (target.scheme() != QLatin1String("http") && target.scheme() != QLatin1String("https")) {
        emit proxyFetchDone(requestId, { { "ok", false }, { "status", 0 }, { "contentType", "" },
                                         { "body", "" }, { "error", "Only http(s) URLs allowed" } });
        return;
    }
    QNetworkRequest request(target);
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::NoLessSafeRedirectPolicy);
    for (auto it = headers.cbegin(); it != headers.cend(); ++it) {
        const QByteArray name = it.key().toLatin1();
        const QByteArray value = it.value().toString().toUtf8();
        // A header that would break out of its line is left out.
        if (name.isEmpty() || name.contains(':') || name.contains('\r') || name.contains('\n')
            || value.contains('\r') || value.contains('\n')) continue;
        request.setRawHeader(name, value);
    }
    QNetworkReply *reply = net_->get(request);
    connect(reply, &QNetworkReply::downloadProgress, reply, [reply](qint64 received, qint64) {
        if (received > kMaxFetchBytes) reply->abort();
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply, requestId] {
        reply->deleteLater();
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const QByteArray body = reply->readAll();
        QVariantMap result {
            { "ok", reply->error() == QNetworkReply::NoError && status >= 200 && status < 300 },
            { "status", status },
            { "contentType", reply->header(QNetworkRequest::ContentTypeHeader).toString() },
            { "body", QString::fromUtf8(body) },
        };
        if (reply->error() != QNetworkReply::NoError) result.insert("error", reply->errorString());
        emit proxyFetchDone(requestId, result);
    });
}

QString ShellBridge::readClipboard() const {
    return QGuiApplication::clipboard()->text();
}

void ShellBridge::quit() {
    QCoreApplication::quit();
}

void ShellBridge::setPlaybackActive(bool playing) {
    wantInhibit_ = playing;
    updateInhibit();
}

QVariantMap ShellBridge::systemStats() {
    QVariantMap out;
    const long cores = sysconf(_SC_NPROCESSORS_ONLN);
    const long hz = sysconf(_SC_CLK_TCK);
    out.insert(QStringLiteral("cores"), qlonglong(cores));
    const qint64 nowMs = QDateTime::currentMSecsSinceEpoch();

    // /proc/stat "cpu  user nice system idle iowait irq softirq steal …"
    const QStringList cpu = readText(QStringLiteral("/proc/stat")).section(u'\n', 0, 0)
        .split(u' ', Qt::SkipEmptyParts);
    quint64 total = 0, idle = 0;
    for (int i = 1; i < cpu.size() && i <= 8; ++i) {
        const quint64 v = cpu.at(i).toULongLong();
        total += v;
        if (i == 4 || i == 5) idle += v;
    }
    // /proc/self/stat: utime and stime are fields 14 and 15; the command
    // name in parentheses may contain spaces, so count from the last ')'.
    const QString self = readText(QStringLiteral("/proc/self/stat"));
    const QStringList fields = self.mid(self.lastIndexOf(u')') + 2).split(u' ', Qt::SkipEmptyParts);
    const quint64 procTicks = fields.size() > 12 ? fields.at(11).toULongLong() + fields.at(12).toULongLong() : 0;

    if (lastStatsMs_ && total > lastCpuTotal_) {
        const double dTotal = double(total - lastCpuTotal_);
        out.insert(QStringLiteral("cpu"), 100.0 * (1.0 - double(idle - lastCpuIdle_) / dTotal));
        const double seconds = (nowMs - lastStatsMs_) / 1000.0;
        if (seconds > 0 && hz > 0)
            out.insert(QStringLiteral("process"), 100.0 * double(procTicks - lastProcTicks_) / hz / seconds);
    }
    lastCpuTotal_ = total;
    lastCpuIdle_ = idle;
    lastProcTicks_ = procTicks;
    lastStatsMs_ = nowMs;

    // GPU busy %, where the kernel driver exposes it (amdgpu does).
    QDirIterator cards(QStringLiteral("/sys/class/drm"), { QStringLiteral("card?") }, QDir::Dirs | QDir::System);
    while (cards.hasNext()) {
        const QString busy = readText(cards.next() + QStringLiteral("/device/gpu_busy_percent")).trimmed();
        if (!busy.isEmpty()) { out.insert(QStringLiteral("gpu"), busy.toInt()); break; }
    }
    return out;
}

void ShellBridge::startUpdate(bool force) {
    if (updateTimer_) return; // one run at a time; this caller gets the same answer
    const QString request = updateFile("request");
    QFile::remove(updateFile("status"));
    QDir().mkpath(QFileInfo(request).path());
    // Written whole: the updater starts the moment the file exists.
    QSaveFile file(request);
    if (!file.open(QIODevice::WriteOnly) || file.write(force ? "force\n" : "check\n") < 0 || !file.commit()) {
        emit updateDone({ { "state", "failed" }, { "detail", "Could not write the update request." } });
        return;
    }
    updateClock_.start();
    updateTimer_ = new QTimer(this);
    connect(updateTimer_, &QTimer::timeout, this, &ShellBridge::pollUpdate);
    updateTimer_->start(250);
}

void ShellBridge::pollUpdate() {
    const QString request = updateFile("request");
    const QString status = updateFile("status");
    QVariantMap result;
    if (QFileInfo::exists(request)) {
        // The updater removes the request as it starts. Still there: nobody is listening.
        if (updateClock_.elapsed() < waitMs("STREMIO_TV_UPDATE_ACK_MS", 10 * 1000)) return;
        QFile::remove(request);
        result = { { "state", "unavailable" }, { "detail", "" } };
    } else if (QFileInfo::exists(status)) {
        const QString line = readText(status).trimmed();
        const QString state = line.section(u' ', 0, 0);
        const bool known = state == QLatin1String("current") || state == QLatin1String("installed")
            || state == QLatin1String("failed");
        result = { { "state", known ? state : QStringLiteral("failed") },
                   { "detail", known ? line.section(u' ', 1) : QString() } };
    } else {
        if (updateClock_.elapsed() < waitMs("STREMIO_TV_UPDATE_TIMEOUT_MS", 20 * 60 * 1000)) return;
        result = { { "state", "failed" }, { "detail", "The updater did not report back." } };
    }
    updateTimer_->stop();
    updateTimer_->deleteLater();
    updateTimer_ = nullptr;
    emit updateDone(result);
}

void ShellBridge::setVideoLayer(bool visible) {
    if (videoLayer_ == visible) return;
    videoLayer_ = visible;
    emit videoLayerChanged();
}

void ShellBridge::setHdrMode(const QString &mode) {
    const QString next = mode == QLatin1String("off") ? mode : QStringLiteral("auto");
    if (hdrMode_ == next) return;
    hdrMode_ = next;
    emit hdrModeChanged();
}

void ShellBridge::setDolbyVisionMode(const QString &mode) {
    const QString next = mode == QLatin1String("off") ? mode : QStringLiteral("auto");
    if (dolbyVisionMode_ == next) return;
    dolbyVisionMode_ = next;
    emit dolbyVisionModeChanged();
}

void ShellBridge::setDolbyVisionDelay(int ms) {
    const int next = qBound(0, ms, 300);
    if (dolbyVisionDelay_ == next) return;
    dolbyVisionDelay_ = next;
    emit dolbyVisionDelayChanged();
}

void ShellBridge::prepareNext(const QString &url) { emit nextAnnounced(url); }

void ShellBridge::updateInhibit() {
#ifdef STREMIO_TV_HAVE_DBUS
    if (inhibitPending_) return; // re-evaluated when the pending call returns
    auto bus = QDBusConnection::sessionBus();
    if (!bus.isConnected()) return;
    if (wantInhibit_ && !inhibitCookie_) {
        QDBusMessage msg = QDBusMessage::createMethodCall(
            QStringLiteral("org.freedesktop.ScreenSaver"), QStringLiteral("/ScreenSaver"),
            QStringLiteral("org.freedesktop.ScreenSaver"), QStringLiteral("Inhibit"));
        msg << QStringLiteral("Stremio TV") << QStringLiteral("Playing video");
        inhibitPending_ = true;
        auto *watcher = new QDBusPendingCallWatcher(bus.asyncCall(msg), this);
        connect(watcher, &QDBusPendingCallWatcher::finished, this, [this](QDBusPendingCallWatcher *w) {
            QDBusPendingReply<uint> reply = *w;
            w->deleteLater();
            inhibitPending_ = false;
            if (reply.isValid()) inhibitCookie_ = reply.value();
            updateInhibit();
        });
    } else if (!wantInhibit_ && inhibitCookie_) {
        QDBusMessage msg = QDBusMessage::createMethodCall(
            QStringLiteral("org.freedesktop.ScreenSaver"), QStringLiteral("/ScreenSaver"),
            QStringLiteral("org.freedesktop.ScreenSaver"), QStringLiteral("UnInhibit"));
        msg << inhibitCookie_;
        inhibitCookie_ = 0;
        bus.asyncCall(msg);
    }
#endif
}

bool ShellBridge::saveScreenshot(const QString &path) {
    if (!testMode()) return false;
    for (QWindow *w : QGuiApplication::topLevelWindows()) {
        if (auto *quick = qobject_cast<QQuickWindow *>(w)) return quick->grabWindow().save(path);
    }
    return false;
}
