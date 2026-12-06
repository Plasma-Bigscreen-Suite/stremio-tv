#pragma once

// MPRIS (org.mpris.MediaPlayer2 and .Player) on the session bus, for desktop
// media controls. Status and metadata are the state the web UI publishes to
// BridgeControl, the position is read live from libmpv, and every control goes
// through BridgeControl's renderer command path. No playback state of its own.

#include <QDBusAbstractAdaptor>
#include <QDBusObjectPath>
#include <QObject>
#include <QPointer>
#include <QStringList>
#include <QVariantMap>
#include <QtQml/qqmlregistration.h>

#include "bridgecontrol.h"
#include "mpvcontroller.h"

namespace mpris {
QString playbackStatus(const QVariantMap &media);   // "Playing" | "Paused" | "Stopped"
qlonglong toMicroseconds(double seconds);           // rounded; not finite or negative -> 0
QDBusObjectPath trackId(const QVariantMap &media);
QVariantMap metadata(const QVariantMap &media);     // empty when Stopped
}

class Mpris : public QObject {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(BridgeControl *control READ control WRITE setControl NOTIFY controlChanged)
    Q_PROPERTY(MpvController *player READ player WRITE setPlayer NOTIFY playerChanged)
public:
    explicit Mpris(QObject *parent = nullptr);
    static QString serviceName();
    static QString objectPath();
    BridgeControl *control() const { return control_; }
    void setControl(BridgeControl *control);
    MpvController *player() const { return player_; }
    void setPlayer(MpvController *player);

    // For the adaptors.
    QVariantMap media() const;
    qlonglong position() const;
    double rate() const;
    bool hasTrack() const;
    bool canSeek() const;
    void command(const QString &name);   // play | pause | stop | focus
    void playPause();
    void seek(qlonglong offset);
    void setPosition(const QDBusObjectPath &track, qlonglong position);

signals:
    void controlChanged();
    void playerChanged();
    void seeked(qlonglong position);   // sent on the bus as Player.Seeked

private:
    void sync();
    void seekTo(qlonglong microseconds);
    void playerPropertyChanged(const QString &name, const QVariant &value);
    QPointer<BridgeControl> control_;
    QPointer<MpvController> player_;
    QVariantMap announced_;
};

// The adaptors only name and type the D-Bus members; Mpris does the work.
class MprisRoot : public QDBusAbstractAdaptor {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.mpris.MediaPlayer2")
    Q_PROPERTY(bool CanQuit READ no CONSTANT)
    Q_PROPERTY(bool CanRaise READ yes CONSTANT)
    Q_PROPERTY(bool HasTrackList READ no CONSTANT)
    Q_PROPERTY(QString Identity READ identity CONSTANT)
    Q_PROPERTY(QString DesktopEntry READ desktopEntry CONSTANT)
    Q_PROPERTY(QStringList SupportedUriSchemes READ none CONSTANT)
    Q_PROPERTY(QStringList SupportedMimeTypes READ none CONSTANT)
public:
    explicit MprisRoot(Mpris *mpris) : QDBusAbstractAdaptor(mpris), mpris_(mpris) {}
    bool no() const { return false; }
    bool yes() const { return true; }
    QString identity() const { return QStringLiteral("Stremio TV"); }
    QString desktopEntry() const { return QStringLiteral(STREMIO_TV_APP_ID); }
    QStringList none() const { return {}; }
public slots:
    void Raise() { mpris_->command(QStringLiteral("focus")); }
    void Quit() {}   // CanQuit is false: the kiosk is not closed from the bus
private:
    Mpris *mpris_;
};

class MprisPlayer : public QDBusAbstractAdaptor {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.mpris.MediaPlayer2.Player")
    Q_PROPERTY(QString PlaybackStatus READ playbackStatus)
    Q_PROPERTY(double Rate READ rate)
    Q_PROPERTY(QVariantMap Metadata READ metadata)
    Q_PROPERTY(double Volume READ one CONSTANT)
    Q_PROPERTY(qlonglong Position READ position)
    Q_PROPERTY(double MinimumRate READ one CONSTANT)
    Q_PROPERTY(double MaximumRate READ one CONSTANT)
    Q_PROPERTY(bool CanGoNext READ no CONSTANT)
    Q_PROPERTY(bool CanGoPrevious READ no CONSTANT)
    Q_PROPERTY(bool CanPlay READ hasTrack)
    Q_PROPERTY(bool CanPause READ hasTrack)
    Q_PROPERTY(bool CanSeek READ canSeek)
    Q_PROPERTY(bool CanControl READ yes CONSTANT)
public:
    explicit MprisPlayer(Mpris *mpris) : QDBusAbstractAdaptor(mpris), mpris_(mpris) {
        connect(mpris, &Mpris::seeked, this, &MprisPlayer::Seeked);
    }
    QString playbackStatus() const { return mpris::playbackStatus(mpris_->media()); }
    double rate() const { return mpris_->rate(); }
    QVariantMap metadata() const { return mpris::metadata(mpris_->media()); }
    double one() const { return 1.0; }
    qlonglong position() const { return mpris_->position(); }
    bool no() const { return false; }
    bool yes() const { return true; }
    bool hasTrack() const { return mpris_->hasTrack(); }
    bool canSeek() const { return mpris_->canSeek(); }
public slots:
    void Next() {}       // CanGoNext is false
    void Previous() {}   // CanGoPrevious is false
    void Pause() { mpris_->command(QStringLiteral("pause")); }
    void PlayPause() { mpris_->playPause(); }
    void Stop() { mpris_->command(QStringLiteral("stop")); }
    void Play() { mpris_->command(QStringLiteral("play")); }
    void Seek(qlonglong Offset) { mpris_->seek(Offset); }
    void SetPosition(const QDBusObjectPath &TrackId, qlonglong Position) { mpris_->setPosition(TrackId, Position); }
    void OpenUri(const QString &) {}   // nothing handed in over the bus is ever opened
signals:
    void Seeked(qlonglong Position);
private:
    Mpris *mpris_;
};
