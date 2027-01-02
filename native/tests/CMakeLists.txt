# Qt Test programs for the native shell: the shell's classes (all but the WebEngine glue in
# embedreferrer.cpp and main.cpp, which the integration level covers) built once into a static
# library, and one tst_<name> program per tst_<name>.cpp.
find_package(Qt6 REQUIRED COMPONENTS Test)
# tst_hdrsurface runs a compositor of its own (fakecompositor.h).
pkg_check_modules(WAYLAND_SERVER REQUIRED IMPORTED_TARGET wayland-server)

set(own_sources)
foreach(source IN LISTS STREMIO_TV_OWN_SOURCES)
    if(NOT source STREQUAL "embedreferrer.cpp")
        get_filename_component(base "${source}" NAME_WE)
        list(APPEND own_sources "../${source}" "../${base}.h")
    endif()
endforeach()

add_library(stremio-tv-testlib STATIC ${own_sources} ../phonesetup_p.h ../picturechannel.h
    ../third_party/qrcodegen/qrcodegen.cpp ../third_party/qrcodegen/qrcodegen.hpp)
target_include_directories(stremio-tv-testlib PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/..")
target_compile_definitions(stremio-tv-testlib PUBLIC
    STREMIO_TV_APP_ID="${STREMIO_TV_APP_ID}"
    STREMIO_TV_VERSION="${PROJECT_VERSION}"
    STREMIO_TV_SOURCE_UI="${STREMIO_TV_UI_SRC}"
    STREMIO_TV_HAVE_DBUS)
target_link_libraries(stremio-tv-testlib PUBLIC
    Qt6::Quick Qt6::Qml Qt6::Network Qt6::OpenGL Qt6::DBus Qt6::GuiPrivate PkgConfig::MPV PkgConfig::MOSQUITTO
    PkgConfig::EGL stremio-tv-wayland PkgConfig::WAYLAND_SERVER)
if(STREMIO_TV_COVERAGE)
    target_compile_options(stremio-tv-testlib PRIVATE --coverage -O0 -fprofile-update=atomic)
    target_link_options(stremio-tv-testlib PUBLIC --coverage)
    # As for the application (source properties belong to the directory that sets them).
    set_source_files_properties(${own_sources} PROPERTIES COMPILE_OPTIONS -fno-exceptions)
endif()

file(GLOB test_sources CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/tst_*.cpp")
foreach(test_source IN LISTS test_sources)
    get_filename_component(name "${test_source}" NAME_WE)
    qt_add_executable(${name} ${test_source} support.h fakecompositor.h fakedisplay.h)
    target_link_libraries(${name} PRIVATE stremio-tv-testlib Qt6::Test)
    target_compile_definitions(${name} PRIVATE TEST_SOURCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/../..")
    # The test's own copy of an inline function from a shell header (available(), core()) is
    # the one the linker keeps, so it carries the counts for those header lines. The test
    # sources themselves are left out of the report.
    if(STREMIO_TV_COVERAGE)
        target_compile_options(${name} PRIVATE --coverage -O0)
    endif()
endforeach()

# The display service and the external player as a program, for test/integration.
qt_add_executable(fake-display fake-display.cpp fakedisplay.h)
target_link_libraries(fake-display PRIVATE Qt6::DBus Qt6::Network Qt6::Gui)
