#include "dvplayerlink.h"
#include <QJsonDocument>

namespace {
constexpr int kProtocol = 1;
constexpr qsizetype kMaxLine = 1 << 20;
} // namespace

DvPlayerLink::DvPlayerLink(QObject *parent) : QObject(parent) {
    connect(&socket_, &QLocalSocket::readyRead, this, &DvPlayerLink::read);
    connect(&socket_, &QLocalSocket::disconnected, this, [this] { drop(QStringLiteral("the connection ended")); });
    connect(&socket_, &QLocalSocket::errorOccurred, this, [this](QLocalSocket::LocalSocketError error) {
        // The end of a connection comes as disconnected() as well, after what was still to read.
        if (error != QLocalSocket::PeerClosedError) drop(QStringLiteral("no connection"));
    });
}

// Quietly, and while everything is still there: a socket that is destroyed says disconnected().
DvPlayerLink::~DvPlayerLink() { close(); }

void DvPlayerLink::open(const QString &path) {
    close();
    socket_.connectToServer(path);
}

void DvPlayerLink::close() {
    const QSignalBlocker quiet(&socket_);
    socket_.abort();
    buffer_.clear();
    asked_.clear();
    ready_ = false;
}

void DvPlayerLink::drop(const QString &reason) {
    close();
    emit lost(reason);
}

void DvPlayerLink::send(const QString &command, QJsonObject members) {
    if (!ready_) return;
    members.insert(QStringLiteral("id"), ++sequence_);
    members.insert(QStringLiteral("cmd"), command);
    asked_.insert(sequence_, members);
    socket_.write(QJsonDocument(members).toJson(QJsonDocument::Compact) + '\n');
}

void DvPlayerLink::read() {
    buffer_ += socket_.readAll();
    for (qsizetype end; (end = buffer_.indexOf('\n')) >= 0;) {
        const QByteArray line = buffer_.left(end);
        buffer_.remove(0, end + 1);
        // Whoever is told can close the link, which empties the buffer.
        take(line);
    }
    if (buffer_.size() > kMaxLine) drop(QStringLiteral("an endless line"));
}

void DvPlayerLink::take(const QByteArray &line) {
    const QJsonObject body = QJsonDocument::fromJson(line).object();
    const QString event = body.value(QStringLiteral("event")).toString();
    if (event.isEmpty()) {
        const QJsonObject request = asked_.take(body.value(QStringLiteral("id")).toInt());
        if (!request.isEmpty() && !body.value(QStringLiteral("ok")).toBool())
            emit refused(request, body.value(QStringLiteral("error")).toString());
    } else if (event == QLatin1String("hello")) {
        if (body.value(QStringLiteral("protocol")).toInt() != kProtocol) {
            drop(QStringLiteral("another protocol"));
            return;
        }
        ready_ = true;
        emit ready();
    } else if (event == QLatin1String("refused")) {
        drop(QStringLiteral("it has another client"));
    } else if (ready_) {
        emit received(event, body);
    }
}
