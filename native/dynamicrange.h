#pragma once

// What kind of picture a stream carries and how it is described to the compositor: pure
// functions over mpv's `video-params` and `track-list`. No player, no Wayland.

#include <QSize>
#include <QSizeF>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <array>

struct StreamRange {
    enum Transfer { Sdr, Pq, Hlg };
    Transfer transfer = Sdr;
    // The container's Dolby Vision profile; 0 without one.
    int dolbyVisionProfile = 0;
    // HDR10 static metadata in cd/m²; 0 where the stream has none.
    double minLuminance = 0;
    double maxLuminance = 0;
    double maxCll = 0;
    double maxFall = 0;
    // The mastering display's red, green, blue and white point (CIE 1931 x, y).
    bool hasPrimaries = false;
    std::array<double, 8> primaries {};

    // Without the Dolby Vision metadata its colours are wrong: profile 5 has no HDR10 or HLG
    // picture underneath, and profile 10 (AV1) does not say whether it has.
    bool needsDolbyVision() const { return dolbyVisionProfile == 5 || dolbyVisionProfile == 10; }
    // SDR, HDR10, HLG, or DV P<profile>.
    QString name() const;
};

StreamRange streamRange(const QVariantMap &videoParams, const QVariantList &tracks);

// The Dolby Vision profile of the video that a file will play, from the stream's own
// configuration record (mpv's `dolby-vision-profile`); 0 without one. Works before mpv has
// chosen a track: then the file's first video counts, as it does for mpv.
int dolbyVisionProfile(const QVariantList &tracks);

// Why this stream stays in the embedded (SDR) picture; empty when the HDR surface can show it.
// appliesDolbyVision: mpv has a renderer that applies Dolby Vision metadata (hasGpuNext()).
QString embeddedReason(const StreamRange &range, bool appliesDolbyVision);

// Everything mpv and the compositor have to agree on about the HDR surface.
struct HdrTarget {
    int targetPeak = 0;       // mpv's target-peak, cd/m²
    double minLuminance = 0;  // the image description's mastering volume
    int maxLuminance = 0;
    int maxCll = 0;           // 0: unknown, left out
    int maxFall = 0;
};
// displayPeak: the brightest the compositor can show of this surface (0: it did not say).
HdrTarget hdrTarget(const StreamRange &range, double displayPeak);

// The compositor's peak on PQ's own scale: it shows a surface's reference white (203 cd/m² in
// PQ) at its own reference white, so the headroom above that is what counts.
double pqDisplayPeak(double maxLuminance, double referenceWhite);

// The buffer that fills a window of this logical size one to one. A fractional scale rounds
// (1707 x 2.25 is 3841, on a 3840 wide output): next to the output's own size it is the
// output's size.
QSize nativeBufferSize(const QSizeF &logical, double scale, const QSize &outputPixels);
