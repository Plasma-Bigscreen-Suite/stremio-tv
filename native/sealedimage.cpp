#include "sealedimage.h"
#include <fcntl.h>
#include <sys/mman.h>

FileHandle sealedImage(const uchar *pixels, qsizetype stride, QSize size) {
    FileHandle file(::memfd_create("stremio-tv-overlay", MFD_CLOEXEC | MFD_ALLOW_SEALING));
    const qsizetype row = qsizetype(size.width()) * 4;
    bool ok = file.isValid();
    for (int y = 0; ok && y < size.height(); ++y) ok = ::write(file.get(), pixels + y * stride, size_t(row)) == row;
    ok = ok && ::fcntl(file.get(), F_ADD_SEALS, F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE | F_SEAL_SEAL) == 0;
    return ok ? std::move(file) : FileHandle();
}
