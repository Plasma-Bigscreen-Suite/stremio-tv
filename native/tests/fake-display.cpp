// FakeDisplay as a program of its own, for test/integration: what is asked of it goes to stdout,
// one JSON object per line ({"call": ...} for the service, {"request": ...} for the player), and
// each line on stdin makes it do something:
//   refuse NAME | refuse       Acquire fails with that error, or works again
//   key NAME [ACTION]          a key the player has no use for
//   home | back | eof          Home, Back and the end of the film
//   play | pause               with the remote
//   error CODE                 the player gives up
//   profile N                  the Dolby Vision profile it finds in what it loads next; 0: none
//   yield | endyield           another application wants the desktop, and is done with it
//   keys silent|back           it takes the keys back from the page, and why
//   crash                      it is gone in the middle of the film
//   stall                      it waits for more of the film; play and pause end that
//   screen WIDTH HEIGHT        the display it takes with the next film
//   film FILE                  a still of the film, for look; black without one
//   look [FILE]                what the television shows, as a PNG; answered with {"look": ...}:
//                              the names of the pictures over the film and what was counted
#include "fakedisplay.h"
#include <QCoreApplication>
#include <QSocketNotifier>
#include <cstdio>
#include <unistd.h>

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    FakeDisplay display;
    const auto say = [](const QJsonObject &what) {
        std::puts(QJsonDocument(what).toJson(QJsonDocument::Compact).constData());
        std::fflush(stdout);
    };
    QObject::connect(&display, &FakeDisplay::called, &app, [&](const QString &call) { say({{"call", call}}); });
    QObject::connect(&display.player, &FakeDvPlayer::asked, &app, [&](const QJsonObject &request) { say({{"request", request}}); });

    QByteArray input;
    QSocketNotifier stdinReady(STDIN_FILENO, QSocketNotifier::Read);
    QObject::connect(&stdinReady, &QSocketNotifier::activated, &app, [&] {
        char bytes[512];
        const auto n = ::read(STDIN_FILENO, bytes, sizeof bytes);
        if (n <= 0) return app.quit();
        input.append(bytes, n);
        for (qsizetype i; (i = input.indexOf('\n')) >= 0;) {
            const QStringList words = QString::fromUtf8(input.left(i)).split(u' ');
            input.remove(0, i + 1);
            const QString what = words.first(), with = words.value(1);
            auto &player = display.player;
            if (what == QLatin1String("refuse")) display.refuse = with;
            else if (what == QLatin1String("key")) player.key(with, false, words.value(2, QStringLiteral("down")));
            else if (what == QLatin1String("home")) player.home();
            else if (what == QLatin1String("back")) player.end(QStringLiteral("stop"), QStringLiteral("key"));
            else if (what == QLatin1String("eof")) player.end(QStringLiteral("eof"));
            else if (what == QLatin1String("play")) player.tellState(QStringLiteral("playing"));
            else if (what == QLatin1String("pause")) player.tellState(QStringLiteral("paused"));
            else if (what == QLatin1String("stall")) player.tellState(player.state, true);
            else if (what == QLatin1String("screen")) player.screen = QSize(with.toInt(), words.value(2).toInt());
            else if (what == QLatin1String("film")) player.film = QImage(with);
            else if (what == QLatin1String("error")) player.end(QStringLiteral("error"), {}, with);
            else if (what == QLatin1String("profile")) player.profile = with.toInt();
            else if (what == QLatin1String("yield")) display.yield();
            else if (what == QLatin1String("endyield")) display.endYield();
            else if (what == QLatin1String("keys")) player.takeKeys(with);
            else if (what == QLatin1String("crash")) {
                player.hangUp();
                display.over(QStringLiteral("player-exited"));
            } else if (what == QLatin1String("look")) {
                const bool saved = !with.isEmpty() && player.picture().save(with);
                say({{"look", QJsonObject{{"saved", saved}, {"overlays", QJsonArray::fromStringList(player.overlays.keys())},
                                          {"showing", QJsonArray::fromStringList(player.showing())}, {"state", player.state}, {"held", player.held},
                                          {"batches", player.batches.size()}, {"bytes", player.bytesSent}, {"alives", player.alives},
                                          {"refused", QJsonArray::fromStringList(player.refused)}, {"forward", player.forward}}}});
            }
        }
    });
    say({{"ready", true}});
    return app.exec();
}
