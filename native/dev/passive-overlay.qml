// A passive overlay for tv-overlay-check.sh: top layer above fullscreen windows, no keyboard,
// no pointer input. It only has to be there.
import QtQuick
import QtQuick.Window
import org.kde.layershell as LayerShell

Window {
    visible: true
    width: 480
    height: 120
    color: "#d0202020"
    flags: Qt.FramelessWindowHint | Qt.WindowDoesNotAcceptFocus | Qt.WindowTransparentForInput
    LayerShell.Window.scope: "stremio-tv-overlay-check"
    LayerShell.Window.layer: LayerShell.Window.LayerOverlay
    LayerShell.Window.anchors: LayerShell.Window.AnchorTop | LayerShell.Window.AnchorRight
    LayerShell.Window.keyboardInteractivity: LayerShell.Window.KeyboardInteractivityNone
    LayerShell.Window.exclusionZone: -1
    Text {
        anchors.centerIn: parent
        color: "white"
        font.pixelSize: 28
        text: "Passive overlay check"
    }
}
