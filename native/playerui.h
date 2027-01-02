#pragma once

// The page's own controls over a film in the external player. While that has the display the page is
// drawn off-screen, its layers go to the player as pictures and the remote's keys come back:
//
//   the display is asked for   the GPU is taken hold of, the window's size and ratio remembered
//   the film shows             the view moves off-screen, the page hears of it and reports
//   page and pictures are well the pictures go over the film and the keys come here
//   the page falls silent      `alive` stops; the player takes the keys and draws its own controls.
//                              Once the page is well again this starts from the line above
//   Back was held              the same, and the player keeps the keys until the next film
//   the display is back        the view moves back, as soon as the desktop has an output
//
// Without a film in the external player nothing of this does anything. Neither does it where the
// move could abort the application (ViewSwitch): see isWanted().

#include <QElapsedTimer>
#include <QObject>
#include <QPointer>
#include <QQuickItem>
#include <QTimer>
#include <QtQml/qqmlregistration.h>
#include <memory>
#include "externalplayer.h"
#include "filmpace.h"
#include "pagelayers.h"
#include "picturechannel.h"
#include "picturewindow.h"
#include "playeroverlays.h"
#include "remotekeys.h"
#include "viewswitch.h"

class PlayerUi : public QObject {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(ExternalPlayer *player READ player WRITE setPlayer NOTIFY changed)
    Q_PROPERTY(PictureChannel *channel READ channel WRITE setChannel NOTIFY changed)
    // The page's view, in the window that is shown.
    Q_PROPERTY(QQuickItem *view READ view WRITE setView NOTIFY changed)
public:
    struct Times {
        int ping = 500;
        int silent = 1500;        // the page's answer, or a picture it has announced
        int again = 1000;         // from falling silent to the next attempt
        int pace = 2000;          // between two looks at how many pictures were shown
        int output = 100;         // between two looks for the desktop's output
    };
    explicit PlayerUi(QObject *parent = nullptr) : PlayerUi(Times(), parent) {}
    explicit PlayerUi(Times times, QObject *parent = nullptr);
    ~PlayerUi() override;

    // STREMIO_TV_PLAYER_UI: on, off, or not set: where Qt Quick draws on one thread.
    static bool isWanted();
    // STREMIO_TV_RENDER_LOOP: Qt Quick's render loop, where Qt's own variable does not name one.
    // Before the application object.
    static void chooseRenderLoop();

    ExternalPlayer *player() const { return player_; }
    void setPlayer(ExternalPlayer *player);
    PictureChannel *channel() const { return channel_; }
    void setChannel(PictureChannel *channel);
    QQuickItem *view() const { return view_; }
    void setView(QQuickItem *view) { view_ = view; emit changed(); }

    // Whether the desktop has an output. A test can say otherwise.
    std::function<bool()> hasOutput;
    // The pictures are over the film and the keys come here.
    bool isLeading() const { return leading_; }

signals:
    void changed();

private:
    void onHeld();
    void onEvent(const QString &event, const QJsonObject &body);
    void onAnswer(int request, const QJsonObject &body);
    void onPong(int n, const QVariantMap &health);
    void layOut();
    void begin();
    void lead();
    void follow(bool forThisFilm);
    void stop();
    void comeBack();
    void moveBack();
    void tell(bool on);
    void lookAtPace(const QJsonObject &state);

    const Times times_;
    const bool wanted_ = isWanted();
    QPointer<ExternalPlayer> player_;
    QPointer<PictureChannel> channel_;
    QPointer<QQuickItem> view_;
    PictureWindow pictures_;
    RemoteKeys keys_;
    // For one player, and gone with it.
    std::unique_ptr<PlayerOverlays> overlays_;
    std::unique_ptr<PageLayers> layers_;
    std::unique_ptr<ViewSwitch> switch_;

    QPointer<QQuickWindow> shown_;  // where the view belongs
    PictureWindow::Layout window_;  // how the page is laid out there
    QVariantMap state_;             // what the page knows
    QSize film_;                    // the picture the display has
    double refresh_ = 0;
    FilmPace pace_;
    QTimer ping_, again_, paceTimer_, output_;
    QElapsedTimer resynced_, paced_;
    double position_ = 0;           // of the film at the last look
    int pings_ = 0;
    int keysAsked_ = 0;             // the request for the keys
    int paceAsked_ = 0;
    int flips_ = -1;                // at the last look; -1: what comes next cannot be compared
    bool seen_ = false;             // something was over the film at the last look
    bool ready_ = false;            // the GPU is ours
    bool takesPictures_ = false;    // this player can do it
    bool running_ = false;          // the film is there and the page is asked to report
    bool leading_ = false;
    bool keepsKeys_ = false;        // the player does, for this film
};
