#pragma once

// The connection to the external Dolby Vision player (`dvplayer`): one JSON object per line over
// a Unix socket, requests one way, answers and events the other. It only speaks the protocol;
// ExternalPlayer decides what to say.
//
// Requests carry the stream's address, which can hold credentials: nothing sent or received is
// ever logged, error messages of the player included.

#include <QHash>
#include <QJsonObject>
#include <QLocalSocket>
#include <QObject>

class DvPlayerLink : public QObject {
    Q_OBJECT
public:
    explicit DvPlayerLink(QObject *parent = nullptr);
    ~DvPlayerLink() override;

    // Connects and waits for the player's hello, then ready().
    void open(const QString &path);
    // Hangs up without a word: the player ends its film and gives the display back.
    void close();
    bool isReady() const { return ready_; }
    // Nothing is sent before ready().
    void send(const QString &command, QJsonObject members = {});

signals:
    void ready();
    void received(const QString &event, const QJsonObject &body);
    // The player did not take a request; error is its code.
    // request is what was sent, its address included.
    void refused(const QJsonObject &request, const QString &error);
    // The connection is over, other than by close(). reason holds no private data.
    void lost(const QString &reason);

private:
    void read();
    void take(const QByteArray &line);
    void drop(const QString &reason);
    QLocalSocket socket_;
    QByteArray buffer_;
    QHash<int, QJsonObject> asked_; // requests without an answer yet
    int sequence_ = 0;
    bool ready_ = false;
};
