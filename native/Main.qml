import QtQuick
import QtQuick.Window
import QtWebEngine
import QtWebChannel
import StremioTV.Native

// libmpv video underneath, the existing remote-first web UI on top. The page
// goes transparent while the player is open so the video shows through.
Window {
    id: window
    visible: true
    visibility: shell.windowed ? Window.Windowed : Window.FullScreen
    width: 1280
    height: 720
    // HDR video is on a surface beneath the window: let it through.
    color: videoOutput.hdrActive ? "transparent" : "black"
    title: "Stremio TV"

    // Kiosk-style: if something drops us out of fullscreen, go back.
    onVisibilityChanged: {
        if (!shell.windowed && window.visibility !== Window.FullScreen && window.visibility !== Window.Hidden)
            Qt.callLater(window.showFullScreen)
    }
    // Losing focus pauses playback (handled in the UI).
    onActiveChanged: active ? shell.windowFocus() : shell.windowBlur()

    ShellBridge {
        id: shell
        WebChannel.id: "native"
        videoDiagnostics: videoOutput.diagnostics
        dolbyVisionOffered: externalPlayer.offered
        onNextAnnounced: (url) => externalPlayer.prepare(url)
    }

    MpvController {
        id: mpv
        WebChannel.id: "mpv"
    }

    HomeAssistant {
        id: homeAssistant
        WebChannel.id: "homeAssistant"
    }

    BridgeControl {
        id: appControl
        WebChannel.id: "bridgeControl"
        player: mpv
        onFocusRequested: {
            if (window.visibility === Window.Minimized) window.showFullScreen()
            window.raise()
            window.requestActivate()
        }
    }

    // MPRIS for desktop tools: reads what appControl was told, steers through it.
    // Not in the web channel: the page cannot call it.
    Mpris {
        control: appControl
        player: mpv
    }

    MpvVideo {
        id: video
        anchors.fill: parent
        controller: mpv
        visible: !videoOutput.hdrActive
    }

    // Moves HDR streams from MpvVideo to an HDR surface where the desktop has them.
    VideoOutput {
        id: videoOutput
        controller: mpv
        item: video
        window: window
        mode: shell.hdrMode
    }

    // Dolby Vision films, through a player that takes the whole display. It stands in for mpv:
    // everything above goes on talking to that.
    ExternalPlayer {
        id: externalPlayer
        player: mpv
        control: appControl
        mode: shell.dolbyVisionMode
        soundDelay: shell.dolbyVisionDelay
        onKeyPressed: (key, repeat) => shell.remoteKey(key, repeat)
    }

    // The page's controls over such a film: while the player has the display the view is drawn
    // off-screen and its parts are sent there.
    PictureChannel {
        id: picture
        WebChannel.id: "picture"
    }

    PlayerUi {
        player: externalPlayer
        channel: picture
        view: web
    }

    WebEngineProfile {
        id: profile
        // Persistent so localStorage (addons, settings, progress) survives.
        storageName: "StremioTV"
        offTheRecord: false
        httpCacheType: WebEngineProfile.DiskHttpCache
        persistentCookiesPolicy: WebEngineProfile.ForcePersistentCookies
    }

    // Trailer previews: YouTube's embedded player needs to know who embeds it.
    EmbedReferrer {
        profile: profile
    }

    WebEngineView {
        id: web
        anchors.fill: parent
        focus: true
        profile: profile
        // Opaque until the page asks for the video layer. Chromium only
        // starts with a cleared, transparent surface when this changes; with
        // it transparent all along, the last opaque frame (dialogs, the
        // detail screen) stayed on screen over the video.
        backgroundColor: shell.videoLayer ? "transparent" : "black"
        settings.localContentCanAccessRemoteUrls: true
        settings.playbackRequiresUserGesture: false
        settings.javascriptCanAccessClipboard: true
        settings.showScrollBars: false
        settings.focusOnNavigationEnabled: true
        webChannel: WebChannel {
            registeredObjects: [shell, mpv, homeAssistant, appControl, picture]
        }

        Component.onCompleted: {
            const script = WebEngine.script()
            script.name = "stremio-tv-bridge"
            script.sourceCode = shell.injectScript
            script.injectionPoint = WebEngineScript.DocumentCreation
            script.worldId = WebEngineScript.MainWorld
            userScripts.insert(script)
            url = shell.uiUrl
            forceActiveFocus()
        }

        onLoadingChanged: request => {
            if (request.status === WebEngineView.LoadStartedStatus) appControl.setReady(false)
        }

        onRenderProcessTerminated: (status, code) => {
            console.warn("Web UI process terminated (" + status + ", " + code + "), reloading")
            appControl.setReady(false)
            mpv.command(["stop"])
            reloadTimer.start()
        }
        Timer {
            id: reloadTimer
            interval: 500
            onTriggered: web.reload()
        }

        // Never navigate away from the UI (e.g. a stray link); open nothing. The main frame
        // holds the web channel, so it only ever shows the UI page; subframes (trailers) are
        // left alone.
        onNewWindowRequested: request => request.action = WebEngineNewWindowRequest.IgnoreRequest
        onNavigationRequested: request => {
            const page = url => url.toString().replace(/[?#].*$/, "")
            if (request.isMainFrame && page(request.url) !== page(shell.uiUrl))
                request.action = WebEngineNavigationRequest.IgnoreRequest
        }
        onFeaturePermissionRequested: (origin, feature) => web.grantFeaturePermission(origin, feature, false)
        onJavaScriptConsoleMessage: (level, message, line, source) => {
            if (shell.testMode || level >= WebEngineView.WarningMessageLevel)
                console.log("[ui]", message, "(" + source + ":" + line + ")")
        }
    }
}
