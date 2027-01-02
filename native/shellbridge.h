#pragma once

// `window.shell` for the web UI: exposed over QWebChannel and wrapped by
// bridge.js.

#include <QElapsedTimer>
#include <QObject>
#include <QUrl>
#include <QVariantMap>
#include <QtQml/qqmlregistration.h>

class QNetworkAccessManager;
class QTimer;

class ShellBridge : public QObject {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(QUrl uiUrl READ uiUrl CONSTANT)
    Q_PROPERTY(QString injectScript READ injectScript CONSTANT)
    Q_PROPERTY(bool windowed READ windowed CONSTANT)
    Q_PROPERTY(bool testMode READ testMode CONSTANT)
    Q_PROPERTY(QString version READ version CONSTANT)
    // True while mpv's video should show through the page.
    Q_PROPERTY(bool videoLayer READ videoLayer NOTIFY videoLayerChanged)
    // Settings → HDR video, as the page last said: auto | off.
    Q_PROPERTY(QString hdrMode READ hdrMode NOTIFY hdrModeChanged)
    // Settings → Dolby Vision, as the page last said: auto | off.
    Q_PROPERTY(QString dolbyVisionMode READ dolbyVisionMode NOTIFY dolbyVisionModeChanged)
    // Settings → Dolby Vision sound delay, as the page last said, in ms.
    Q_PROPERTY(int dolbyVisionDelay READ dolbyVisionDelay NOTIFY dolbyVisionDelayChanged)
    // This machine has the external Dolby Vision player (ExternalPlayer).
    Q_PROPERTY(bool dolbyVisionOffered MEMBER dolbyVisionOffered_ NOTIFY dolbyVisionOfferedChanged)
    // What VideoOutput does with the stream playing, for the page's stats panel.
    Q_PROPERTY(QVariantMap videoDiagnostics MEMBER videoDiagnostics_ NOTIFY videoDiagnosticsChanged)
public:
    explicit ShellBridge(QObject *parent = nullptr);
    ~ShellBridge() override;

    QUrl uiUrl() const;
    QString injectScript() const;
    bool windowed() const;
    bool testMode() const;
    QString version() const;
    bool videoLayer() const { return videoLayer_; }
    QString hdrMode() const { return hdrMode_; }
    QString dolbyVisionMode() const { return dolbyVisionMode_; }
    int dolbyVisionDelay() const { return dolbyVisionDelay_; }

    // Fetch text (subtitles) without CORS; answers via proxyFetchDone(id, …).
    Q_INVOKABLE void proxyFetch(const QString &url, int requestId);
    // The same with request headers (a sign-in, for an API that does not answer
    // cross-origin requests).
    Q_INVOKABLE void fetchWithHeaders(const QString &url, int requestId, const QVariantMap &headers);
    Q_INVOKABLE QString readClipboard() const;
    Q_INVOKABLE void quit();
    // Inhibit the screensaver only while something is playing.
    Q_INVOKABLE void setPlaybackActive(bool playing);
    Q_INVOKABLE void setVideoLayer(bool visible);
    // Anything but "off" is "auto". Counts from the next file.
    Q_INVOKABLE void setHdrMode(const QString &mode);
    Q_INVOKABLE void setDolbyVisionMode(const QString &mode);
    // 0 to 300. Counts at once.
    Q_INVOKABLE void setDolbyVisionDelay(int ms);
    // The stream that will follow the Dolby Vision film playing now (ExternalPlayer::prepare).
    Q_INVOKABLE void prepareNext(const QString &url);
    // Test hook (STREMIO_TV_TEST=1): save the composited window — video
    // included — as a PNG.
    Q_INVOKABLE bool saveScreenshot(const QString &path);
    // Machine load for the stats overlay, measured since the previous call:
    // cpu (all cores, %), process (this app incl. mpv, % of one core),
    // cores, and gpu (% busy, where the driver reports it, e.g. amdgpu).
    Q_INVOKABLE QVariantMap systemStats();
    // Ask the box's updater (native/packaging/auto-update) to run now: a request file in
    // the cache folder, which a systemd path unit outside the sandbox watches. force
    // installs the latest release again even when the version matches. Answers once via
    // updateDone: state is "current", "installed", "failed", or "unavailable" when
    // nothing took the request (no updater on this box); detail is a version or a reason.
    Q_INVOKABLE void startUpdate(bool force);

signals:
    void proxyFetchDone(int requestId, const QVariantMap &result);
    void windowBlur();
    void windowFocus();
    void videoLayerChanged();
    void hdrModeChanged();
    void dolbyVisionModeChanged();
    void dolbyVisionDelayChanged();
    void dolbyVisionOfferedChanged();
    void nextAnnounced(const QString &url);
    // A key of the remote that reached the shell some other way than through the window.
    void remoteKey(const QString &key, bool repeat);
    void videoDiagnosticsChanged();
    void updateDone(const QVariantMap &result);

private:
    QNetworkAccessManager *net_;
    uint inhibitCookie_ = 0;
    bool inhibitPending_ = false;
    bool wantInhibit_ = false;
    bool videoLayer_ = false;
    QString hdrMode_ = QStringLiteral("auto");
    QString dolbyVisionMode_ = QStringLiteral("auto");
    int dolbyVisionDelay_ = 0;
    bool dolbyVisionOffered_ = false;
    QVariantMap videoDiagnostics_;
    quint64 lastCpuTotal_ = 0, lastCpuIdle_ = 0, lastProcTicks_ = 0;
    qint64 lastStatsMs_ = 0;
    void updateInhibit();
    QTimer *updateTimer_ = nullptr;
    QElapsedTimer updateClock_;
    void pollUpdate();
};
