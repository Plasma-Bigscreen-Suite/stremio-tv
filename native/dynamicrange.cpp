#include "dynamicrange.h"
#include <algorithm>
#include <cmath>

namespace {
constexpr double kPqReferenceWhite = 203;
constexpr int kPqPeak = 10000;
// What HDR titles without metadata are taken to be graded for, and HLG's nominal peak.
constexpr double kUsualPeak = 1000;
} // namespace

QString StreamRange::name() const {
    if (dolbyVisionProfile > 0) return QStringLiteral("DV P%1").arg(dolbyVisionProfile);
    switch (transfer) {
    case Pq: return QStringLiteral("HDR10");
    case Hlg: return QStringLiteral("HLG");
    case Sdr: break;
    }
    return QStringLiteral("SDR");
}

StreamRange streamRange(const QVariantMap &params, const QVariantList &tracks) {
    StreamRange range;
    const QString gamma = params.value(QStringLiteral("gamma")).toString();
    if (gamma == QLatin1String("pq")) range.transfer = StreamRange::Pq;
    else if (gamma == QLatin1String("hlg")) range.transfer = StreamRange::Hlg;

    range.minLuminance = params.value(QStringLiteral("min-luma")).toDouble();
    range.maxLuminance = params.value(QStringLiteral("max-luma")).toDouble();
    range.maxCll = params.value(QStringLiteral("max-cll")).toDouble();
    range.maxFall = params.value(QStringLiteral("max-fall")).toDouble();
    static const char *const kPrimaries[] = {
        "prim-red-x", "prim-red-y", "prim-green-x", "prim-green-y",
        "prim-blue-x", "prim-blue-y", "prim-white-x", "prim-white-y",
    };
    range.hasPrimaries = true;
    for (size_t i = 0; i < range.primaries.size(); ++i) {
        range.primaries[i] = params.value(QLatin1String(kPrimaries[i])).toDouble();
        if (range.primaries[i] <= 0) range.hasPrimaries = false;
    }

    for (const QVariant &entry : tracks) {
        const QVariantMap track = entry.toMap();
        if (track.value(QStringLiteral("type")).toString() == QLatin1String("video")
            && track.value(QStringLiteral("selected")).toBool())
            range.dolbyVisionProfile = track.value(QStringLiteral("dolby-vision-profile")).toInt();
    }
    return range;
}

int dolbyVisionProfile(const QVariantList &tracks) {
    QVariantMap video;
    for (const QVariant &entry : tracks) {
        const QVariantMap track = entry.toMap();
        if (track.value(QStringLiteral("type")).toString() != QLatin1String("video")
            || track.value(QStringLiteral("image")).toBool()) continue;
        if (video.isEmpty() || track.value(QStringLiteral("selected")).toBool()) video = track;
    }
    return video.value(QStringLiteral("dolby-vision-profile")).toInt();
}

QString embeddedReason(const StreamRange &range, bool appliesDolbyVision) {
    if (range.needsDolbyVision() && !appliesDolbyVision)
        return QStringLiteral("Dolby Vision profile %1 is not supported in HDR").arg(range.dolbyVisionProfile);
    if (range.transfer == StreamRange::Sdr) return QStringLiteral("the stream is SDR");
    return {};
}

HdrTarget hdrTarget(const StreamRange &range, double displayPeak) {
    HdrTarget target;
    double peak = range.maxLuminance > 0 ? range.maxLuminance : range.maxCll;
    if (range.transfer == StreamRange::Hlg) peak = kUsualPeak;
    const bool known = peak > 0;
    if (!known) peak = kUsualPeak;
    const bool clamped = displayPeak > 0 && peak > displayPeak;
    if (clamped) peak = displayPeak;
    target.maxLuminance = std::clamp(int(std::lround(peak)), 10, kPqPeak);
    // mpv compresses highlights from the stream's peak to target-peak. Without a known peak it
    // assumes PQ's full 10000 cd/m² and would darken everything: leave those pixels alone.
    target.targetPeak = known ? target.maxLuminance : kPqPeak;
    // Below its peak, as the protocol demands, whatever the stream claims.
    target.minLuminance = range.minLuminance > 0 && range.minLuminance < 1 ? range.minLuminance : 0.005;
    if (range.transfer == StreamRange::Pq) {
        target.maxCll = int(std::lround(std::min(range.maxCll, double(target.maxLuminance))));
        target.maxFall = int(std::lround(std::min(range.maxFall, double(target.maxLuminance))));
    }
    return target;
}

double pqDisplayPeak(double maxLuminance, double referenceWhite) {
    if (maxLuminance <= 0) return 0;
    if (referenceWhite <= 0) return maxLuminance;
    return maxLuminance * kPqReferenceWhite / referenceWhite;
}

QSize nativeBufferSize(const QSizeF &logical, double scale, const QSize &output) {
    QSize size(std::max(1, int(std::lround(logical.width() * scale))),
               std::max(1, int(std::lround(logical.height() * scale))));
    // Half a logical pixel is the most that rounding the logical size can have added.
    const double slack = scale / 2 + 1;
    if (!output.isEmpty() && std::abs(size.width() - output.width()) <= slack
        && std::abs(size.height() - output.height()) <= slack)
        size = output;
    return size;
}
