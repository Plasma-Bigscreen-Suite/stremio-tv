#pragma once

// Dolby Vision through the external player (`dvplayer`), which has the whole display while the
// desktop has none. The film stays this app's: ExternalPlayer stands in for libmpv behind
// MpvController, so the page, MPRIS and the control hook see one player that never changed.
//
//   file opened    a hook holds libmpv before it decodes anything. Not Dolby Vision, turned off,
//                  or nobody offers the display: libmpv goes on, as without this class
//   asked for      the display service switches over; refused: libmpv goes on
//   taken          libmpv lets go of the stream, the external player opens it
//   suspended      the display went back to the desktop, the film is paused here and remembered:
//                  another app asked for it, Home, or a pause of five minutes. Play asks again
//   the next film  is looked into beforehand (prepare()). Only when its own stream says Dolby
//                  Vision does it follow in the external player while the display stays; any
//                  other gives the display back first and starts from the top of this list
//   anything fails libmpv opens the stream where the film was, and the page is told why
//
// Beside mpv's own properties the page hears of `exclusive-display` (the display is not the
// desktop's), `external-fallback` (why libmpv plays instead) and `external-waiting` (why the film
// stays paused), `external-next` (what prepare() found out), and of the end reason `closed` (the
// viewer left the film).

#include <QElapsedTimer>
#include <QObject>
#include <QPointer>
#include <QTimer>
#include <QVariantList>
#include <QtQml/qqmlregistration.h>
#include "bridgecontrol.h"
#include "dvplayerlink.h"
#include "exclusivedisplay.h"
#include "filmprobe.h"
#include "mpvcontroller.h"

class ExternalPlayer : public QObject, private MpvStandIn {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(MpvController *player READ player WRITE setPlayer NOTIFY changed)
    // Where the title for the external player's own controls comes from.
    Q_PROPERTY(BridgeControl *control READ control WRITE setControl NOTIFY changed)
    // Settings → Dolby Vision: auto | off. Counts from the next file.
    Q_PROPERTY(QString mode READ mode WRITE setMode NOTIFY changed)
    // Settings → Dolby Vision sound delay, in ms: for a TV that is later with the picture of the
    // external player than the sound is. Counts at once, and for that player only.
    Q_PROPERTY(int soundDelay READ soundDelay WRITE setSoundDelay NOTIFY changed)
    // This machine has the external player.
    Q_PROPERTY(bool offered READ offered NOTIFY offeredChanged)
public:
    struct Times {
        int settle = 400;                // for the page to say where the film resumes
        int start = 75 * 1000;           // until the first picture; the service gives up before
        int answer = 2 * 1000;           // for a play or a pause to show in its events
        int end = 10 * 1000;             // for the service to say why the display came back
        int pausedTooLong = 5 * 60 * 1000;
        int probe = 15 * 1000;           // for a look into the next film
        int next = 2 * 1000;             // from the end of a film to the next one. With settle on top
                                         // it has to stay below the 3 s the display is kept
    };
    // STREMIO_TV_PAUSED_MS, for a test, is another pausedTooLong.
    static Times usualTimes();
    explicit ExternalPlayer(QObject *parent = nullptr) : ExternalPlayer(usualTimes(), parent) {}
    explicit ExternalPlayer(Times times, QObject *parent = nullptr);
    ~ExternalPlayer() override;

    MpvController *player() const { return player_; }
    void setPlayer(MpvController *player);
    BridgeControl *control() const { return control_; }
    void setControl(BridgeControl *control);
    QString mode() const { return mode_; }
    void setMode(const QString &mode);
    int soundDelay() const { return soundDelay_; }
    void setSoundDelay(int ms);
    bool offered() const { return display_.offered(); }
    // The film the page will most likely open after this one.
    Q_INVOKABLE void prepare(const QString &url);

    // For the page's own controls in the film's picture (PlayerUi):
    // the connection, which carries pictures one way and every key the other,
    DvPlayerLink *link() { return &link_; }
    // whether the display is not the desktop's, or about to change hands,
    bool held() const { return held_; }
    // and who the keys are for: forwarded ones go to remoteKey() and not to keyPressed().
    void setForwarding(bool forwarding);

signals:
    void changed();
    // held() is another. Before the display is asked for, and after it is back.
    void heldChanged();
    // The connection is no longer there, and with it the player's film.
    void hungUp();
    // A key as the external player names it (KEY_OK), and what became of it: down, repeat, up.
    void remoteKey(const QString &key, const QString &action);
    void offeredChanged();
    // The external player reads the remote while it has the display. A key it has no use for,
    // under the name a web page knows it by: the page treats it as if it had been pressed there.
    void keyPressed(const QString &key, bool repeat);

private:
    enum class Phase {
        Off,         // libmpv plays, or nothing does
        Asking,      // for the display; with hook_ libmpv still has the file
        Loading,     // the external player opens the stream
        Playing,     // it plays, or is paused
        Adrift,      // the player is gone; the service is about to say why
        Between,     // it is over, the display waits a moment for the next one
        Suspended,   // the desktop has the display, the film waits here
        Leaving,     // the film is over for us, the display is on its way back
        Returning,   // the same, and libmpv takes the film
    };

    bool takeCommand(const QStringList &args) override;
    void takeOption(const QString &name, const QVariant &value) override;
    QVariant property(const QString &name) const override;
    bool passes(const mpv_event &event) override;
    void fileOpened(quint64 hook) override;

    void ask();
    void resume();
    void displayAcquired(const QString &socket);
    void displayRefused(const QString &error);
    void displayBack(const QString &reason);
    void letFileGo();
    void takeFilm();
    void beginFilm();
    void tellNext(const QString &url, bool dolbyVision);
    bool nextFits() const;
    void awaitNext();
    void takeNext();
    void load();
    void onRefused(const QJsonObject &request, const QString &error);
    void returnToLibmpv();

    void onEvent(const QString &event, const QJsonObject &body);
    void onState(const QJsonObject &body);
    void onTracks(const QJsonArray &tracks);
    void onKey(const QJsonObject &body);
    void onEnd(const QJsonObject &body);
    void cutOff();

    void hangUp();
    void suspend(bool pressHome = false);
    void rest();
    void leave(const QString &reason);
    void fail(const QString &code);

    double position() const;
    void setPosition(double seconds);
    void seekTo(double seconds);
    void setPaused(bool paused);
    void setSeeking(bool seeking);
    void setBuffering(bool buffering);
    void setSound(const QString &driver, const QVariantMap &output);
    void setHeld(bool held);
    void choose(const QString &type, const QString &id);
    void addSubtitle(const QStringList &args);
    void placeSubtitles();
    QVariantMap subtitleFile() const;
    void report(const QString &name, const QVariant &value);
    bool passesThrough() const;

    const Times times_;
    QPointer<MpvController> player_;
    QPointer<BridgeControl> control_;
    ExclusiveDisplay display_;
    DvPlayerLink link_;
    FilmProbe probe_;
    QTimer settle_, deadline_, answer_, pausedTooLong_, between_;
    QString mode_ = QStringLiteral("auto");
    int soundDelay_ = 0;       // ms
    bool takesDelay_ = true;   // the player at the other end, as far as it has said
    Phase phase_ = Phase::Off;
    quint64 hook_ = 0;         // libmpv waits in it
    bool forwarding_ = false;  // the keys are for the page's controls in the picture
    bool held_ = false;        // the display is not the desktop's, or about to change hands
    QString endReason_;        // Leaving: what the page hears once the display is back

    FilmProbe::Film next_;     // what prepare() found out
    bool old_ = false;         // the events are still those of the film before

    // The film
    QString url_;
    bool loaded_ = false;      // the external player has been told of it
    bool placesSubtitles_ = false; // this external player can do that
    QVariantMap subtitleOptions_; // as the page set them, by mpv's names
    QJsonObject placed_;       // how it was told to, for this film
    bool paused_ = false;
    bool pauseAsked_ = false;  // its events do not show the last play or pause yet
    bool takeUp_ = false;      // it was playing when another application asked for the display
    bool seeking_ = false;
    bool buffering_ = false;
    double position_ = 0;
    QElapsedTimer since_;      // running: position_ was right when it started
    double duration_ = 0;
    QVariantList tracks_, chapters_;
    QString audio_, subtitle_; // auto, no or a track's number, as the page set them
    QString driver_;           // of the sound output; empty while it is closed
    QVariantMap output_;
    QString error_;            // why the film does not go on in the external player
};
