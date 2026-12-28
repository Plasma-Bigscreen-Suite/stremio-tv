# Licensing and third-party notices

The Stremio TV source license is MIT, as declared in package.json and the AppStream
metadata. The root LICENSE supplies that existing license text. It does not replace
the licenses of bundled fonts, vendored code, linked libraries or the Flatpak runtime.

| Component | Source and notice | Distribution notes |
|---|---|---|
| QR Code generator library | Project Nayuki; native/third_party/qrcodegen/LICENSE and the existing source headers | MIT. Preserve Project Nayuki's notice. |
| Wayland protocol definitions | wayland-protocols 1.48 (color-management-v1, viewporter); the copyright and license are in the XML files under native/third_party/wayland-protocols | MIT. Preserve the notices in the files. |
| Inter font | ui/fonts/OFL.txt; copyright 2016 The Inter Project Authors | SIL Open Font License 1.1. The font keeps its own license. |
| Qt and Qt WebEngine/Chromium | [Qt licensing](https://doc.qt.io/qt-6/licensing.html), [Qt WebEngine 6.10 licensing and third-party list](https://doc.qt.io/qt-6.10/qtwebengine-licensing.html) | The KDE runtime and Qt WebEngine BaseApp have their own licenses and third-party notices. |
| FFmpeg | [FFmpeg licensing](https://ffmpeg.org/legal.html); source revision and build options in native/packaging/flatpak/io.github.shreyasajj.StremioTV.yml | The manifest enables GPL and version-3 components. This build must not be described as an entirely MIT-licensed binary distribution. |
| libmpv | [mpv copyright and license inventory at the bundled revision](https://github.com/mpv-player/mpv/blob/37d7b139af0a00027b46b2435fa7d108014c820f/Copyright) | The manifest records the exact revision and carries the SPDIF pause patch under native/packaging/flatpak/patches. Preserve the upstream terms and the patch's attribution. |
| Other libraries built by the Flatpak manifest | dav1d, libass, libplacebo and Eclipse Mosquitto; source repositories and revisions in the manifest | Retain their own copyright and license notices when redistributing the built components. |

The native install places this document, the application license, the Nayuki notice
and the Inter font license under share/licenses/stremio-tv. The existing font notice
also remains with the installed UI. These application notices do not replace the
runtime's own notice files or a complete inventory of the finished bundle.

For a binary release, retain the exact source, build recipe and modifications for
the distributed libraries. The manifest and the checked-in mpv patch identify the
inputs; they are not a verified corresponding-source archive. A release-specific
source and notice inventory is still required before claiming complete licensing
compliance for the Flatpak. No third-party code is relicensed by this change.
