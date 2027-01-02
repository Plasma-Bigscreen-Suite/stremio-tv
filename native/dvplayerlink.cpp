#include "dvplayerlink.h"
#include <QJsonDocument>
#include <cerrno>
#include <cstring>
#include <sys/socket.h>
#include <utility>

namespace {
constexpr int kProtocol = 1;
constexpr qsizetype kMaxLine = 1 << 20;
constexpr size_t kMaxFiles = 8;   // that the player takes with one request
} // namespace

DvPlayerLink::DvPlayerLink(QObject *parent) : QObject(parent) {
    full_.setSingleShot(true);
    full_.setInterval(5);
    connect(&full_, &QTimer::timeout, this, &DvPlayerLink::write);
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
    full_.stop();
    lines_.clear();
    buffer_.clear();
    asked_.clear();
    ready_ = false;
}

void DvPlayerLink::drop(const QString &reason) {
    close();
    emit lost(reason);
}

int DvPlayerLink::send(const QString &command, QJsonObject members, std::vector<FileHandle> files) {
    if (!ready_) return 0;
    members.insert(QStringLiteral("id"), ++sequence_);
    members.insert(QStringLiteral("cmd"), command);
    asked_.insert(sequence_, command);
    Q_ASSERT(files.size() <= kMaxFiles);
    lines_.push_back({QJsonDocument(members).toJson(QJsonDocument::Compact) + '\n', std::move(files)});
    if (!full_.isActive()) write();
    return sequence_;
}

void DvPlayerLink::write() {
    while (!lines_.empty()) {
        Line &line = lines_.front();
        iovec bytes{line.bytes.data(), size_t(line.bytes.size())};
        msghdr message{};
        message.msg_iov = &bytes;
        message.msg_iovlen = 1;
        // The files go with the first byte of their line.
        alignas(cmsghdr) char control[CMSG_SPACE(kMaxFiles * sizeof(int))] = {};
        if (!line.files.empty()) {
            message.msg_control = control;
            message.msg_controllen = CMSG_SPACE(line.files.size() * sizeof(int));
            cmsghdr *header = CMSG_FIRSTHDR(&message);
            header->cmsg_level = SOL_SOCKET;
            header->cmsg_type = SCM_RIGHTS;
            header->cmsg_len = CMSG_LEN(line.files.size() * sizeof(int));
            for (size_t i = 0; i < line.files.size(); ++i) {
                const int fd = line.files[i].get();
                std::memcpy(CMSG_DATA(header) + i * sizeof(int), &fd, sizeof fd);
            }
        }
        const ssize_t written = ::sendmsg(int(socket_.socketDescriptor()), &message, MSG_NOSIGNAL | MSG_DONTWAIT);
        if (written < 0) {
            // Anything but a full socket is its end, of which the socket tells by itself.
            if (errno == EAGAIN || errno == EINTR) full_.start();
            else lines_.clear();
            return;
        }
        line.files.clear();
        line.bytes.remove(0, written);
        if (line.bytes.isEmpty()) lines_.pop_front();
    }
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
        const int request = body.value(QStringLiteral("id")).toInt();
        const QString command = asked_.take(request);
        if (!command.isEmpty()) emit answered(request, body);
        if (!command.isEmpty() && !body.value(QStringLiteral("ok")).toBool())
            emit refused(command, body.value(QStringLiteral("error")).toString());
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
