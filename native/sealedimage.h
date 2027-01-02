#pragma once

// Pixels for another process: a file in memory that nobody can change or cut short any more, which
// is what the external player asks of an image it is handed.

#include <QSize>
#include <unistd.h>
#include <utility>

// An open file that is closed with its owner.
class FileHandle {
public:
    FileHandle() = default;
    explicit FileHandle(int fd) : fd_(fd) {}
    FileHandle(FileHandle &&other) noexcept : fd_(std::exchange(other.fd_, -1)) {}
    FileHandle &operator=(FileHandle &&other) noexcept { std::swap(fd_, other.fd_); return *this; }
    ~FileHandle() { if (fd_ >= 0) ::close(fd_); }
    int get() const { return fd_; }
    bool isValid() const { return fd_ >= 0; }

private:
    int fd_ = -1;
};

// size pixels of four bytes, row after row without gaps, from rows that are stride bytes apart.
// Not valid when the system has no file or no memory to give.
FileHandle sealedImage(const uchar *pixels, qsizetype stride, QSize size);
