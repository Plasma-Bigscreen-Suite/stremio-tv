cmake_minimum_required(VERSION 3.21)
project(StremioTVNative VERSION 0.9.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(STREMIO_TV_APP_ID "io.github.shreyasajj.StremioTV" CACHE STRING "Desktop file / Wayland app id")

# From Qt 6.10 on the private headers (the window's wl_surface) are a package of their own.
find_package(Qt6 6.6 REQUIRED COMPONENTS Gui)
if(Qt6_VERSION VERSION_GREATER_EQUAL 6.10)
    find_package(Qt6 REQUIRED COMPONENTS GuiPrivate)
endif()
find_package(Qt6 6.6 REQUIRED COMPONENTS Quick Qml Network OpenGL WebEngineCore WebEngineQuick WebChannel DBus)
find_package(PkgConfig REQUIRED)
pkg_check_modules(MPV REQUIRED IMPORTED_TARGET mpv)
pkg_check_modules(MOSQUITTO REQUIRED IMPORTED_TARGET libmosquitto)
pkg_check_modules(EGL REQUIRED IMPORTED_TARGET egl)
add_subdirectory(third_party/wayland-protocols)

qt_standard_project_setup(REQUIRES 6.6)

qt_add_executable(stremio-tv-native main.cpp)
qt_add_qml_module(stremio-tv-native
    URI StremioTV.Native
    VERSION 1.0
    QML_FILES Main.qml
    RESOURCES bridge.js
    SOURCES
        mpvcontroller.cpp mpvcontroller.h
        mpvitem.cpp mpvitem.h
        dynamicrange.cpp dynamicrange.h
        mpvrenderer.h
        hdrsurface.cpp hdrsurface.h
        videooutput.cpp videooutput.h
        shellbridge.cpp shellbridge.h
        dvplayerlink.cpp dvplayerlink.h
        exclusivedisplay.cpp exclusivedisplay.h
        filmprobe.cpp filmprobe.h
        externalplayer.cpp externalplayer.h
        sealedimage.cpp sealedimage.h
        playeroverlays.cpp playeroverlays.h
        picturewindow.cpp picturewindow.h
        pagelayers.cpp pagelayers.h
        picturechannel.h
        viewswitch.cpp viewswitch.h
        remotekeys.cpp remotekeys.h
        filmpace.cpp filmpace.h
        playerui.cpp playerui.h
        embedreferrer.cpp embedreferrer.h
        bridgecontrol.cpp bridgecontrol.h
        mpris.cpp mpris.h
        homeassistant.cpp homeassistant.h
        phonesetup.cpp phonesetup.h
        third_party/qrcodegen/qrcodegen.cpp third_party/qrcodegen/qrcodegen.hpp
)

# The web UI lives one directory up.
get_filename_component(STREMIO_TV_UI_SRC "${CMAKE_CURRENT_SOURCE_DIR}/../ui" ABSOLUTE)
target_compile_definitions(stremio-tv-native PRIVATE
    STREMIO_TV_APP_ID="${STREMIO_TV_APP_ID}"
    STREMIO_TV_VERSION="${PROJECT_VERSION}"
    STREMIO_TV_SOURCE_UI="${STREMIO_TV_UI_SRC}")

target_link_libraries(stremio-tv-native PRIVATE
    Qt6::Quick Qt6::Qml Qt6::Network Qt6::OpenGL Qt6::WebEngineCore Qt6::WebEngineQuick Qt6::WebChannel
    Qt6::GuiPrivate PkgConfig::MPV PkgConfig::MOSQUITTO PkgConfig::EGL stremio-tv-wayland)
if(TARGET Qt6::DBus)
    target_link_libraries(stremio-tv-native PRIVATE Qt6::DBus)
    target_compile_definitions(stremio-tv-native PRIVATE STREMIO_TV_HAVE_DBUS)
endif()

# Test builds only (native/dev/run-tests.sh with COVERAGE=ON): gcov counters,
# written when the process ends.
option(STREMIO_TV_COVERAGE "Instrument the shell for line coverage" OFF)
set(STREMIO_TV_OWN_SOURCES mpvcontroller.cpp mpvitem.cpp dynamicrange.cpp hdrsurface.cpp videooutput.cpp shellbridge.cpp embedreferrer.cpp
    bridgecontrol.cpp mpris.cpp homeassistant.cpp phonesetup.cpp dvplayerlink.cpp exclusivedisplay.cpp filmprobe.cpp externalplayer.cpp
    sealedimage.cpp playeroverlays.cpp picturewindow.cpp pagelayers.cpp viewswitch.cpp remotekeys.cpp filmpace.cpp playerui.cpp)
if(STREMIO_TV_COVERAGE)
    target_compile_options(stremio-tv-native PRIVATE --coverage -O0 -fprofile-update=atomic)
    target_link_options(stremio-tv-native PRIVATE --coverage)
    target_compile_definitions(stremio-tv-native PRIVATE STREMIO_TV_COVERAGE)
    # Our sources neither throw nor catch. Without exceptions the compiler emits no clean-up
    # blocks for them, which gcov would count as lines that no test can reach.
    set_source_files_properties(main.cpp ${STREMIO_TV_OWN_SOURCES} PROPERTIES COMPILE_OPTIONS -fno-exceptions)
endif()

# The Qt Test programs in tests/ (native/dev/run-tests.sh unit|component). Never in the Flatpak.
option(STREMIO_TV_TESTS "Build the Qt Test programs" OFF)
if(STREMIO_TV_TESTS)
    add_subdirectory(tests)
endif()

include(GNUInstallDirs)
install(TARGETS stremio-tv-native RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
install(DIRECTORY "${STREMIO_TV_UI_SRC}/" DESTINATION ${CMAKE_INSTALL_DATADIR}/stremio-tv/ui)
install(FILES packaging/${STREMIO_TV_APP_ID}.desktop DESTINATION ${CMAKE_INSTALL_DATADIR}/applications)
install(FILES packaging/${STREMIO_TV_APP_ID}.metainfo.xml DESTINATION ${CMAKE_INSTALL_DATADIR}/metainfo)
install(FILES packaging/${STREMIO_TV_APP_ID}.svg
        DESTINATION ${CMAKE_INSTALL_DATADIR}/icons/hicolor/scalable/apps)
install(FILES ../LICENSE ../THIRD_PARTY_NOTICES.md
        DESTINATION ${CMAKE_INSTALL_DATADIR}/licenses/stremio-tv)
install(FILES third_party/qrcodegen/LICENSE
        DESTINATION ${CMAKE_INSTALL_DATADIR}/licenses/stremio-tv/qrcodegen)
install(FILES ../ui/fonts/OFL.txt
        DESTINATION ${CMAKE_INSTALL_DATADIR}/licenses/stremio-tv/inter)
