# Client code for the Wayland extensions the HDR surface speaks (and the server side for the
# compositor the tests run). The XML files are unmodified copies from wayland-protocols 1.48,
# kept here because distributions still ship releases without color-management-v1.
find_program(WAYLAND_SCANNER wayland-scanner REQUIRED)
pkg_check_modules(WAYLAND_CLIENT REQUIRED IMPORTED_TARGET wayland-client)
pkg_check_modules(WAYLAND_EGL REQUIRED IMPORTED_TARGET wayland-egl)

set(sources)
foreach(protocol color-management-v1 viewporter)
    set(xml "${CMAKE_CURRENT_SOURCE_DIR}/${protocol}.xml")
    set(base "${CMAKE_CURRENT_BINARY_DIR}/${protocol}")
    add_custom_command(OUTPUT "${base}-client.h" "${base}-server.h" "${base}.c"
        COMMAND "${WAYLAND_SCANNER}" client-header "${xml}" "${base}-client.h"
        COMMAND "${WAYLAND_SCANNER}" server-header "${xml}" "${base}-server.h"
        COMMAND "${WAYLAND_SCANNER}" private-code "${xml}" "${base}.c"
        DEPENDS "${xml}" VERBATIM)
    list(APPEND sources "${base}.c" "${base}-client.h" "${base}-server.h")
endforeach()

add_library(stremio-tv-wayland STATIC ${sources})
set_target_properties(stremio-tv-wayland PROPERTIES AUTOMOC OFF POSITION_INDEPENDENT_CODE ON)
target_include_directories(stremio-tv-wayland PUBLIC "${CMAKE_CURRENT_BINARY_DIR}")
target_link_libraries(stremio-tv-wayland PUBLIC PkgConfig::WAYLAND_CLIENT PkgConfig::WAYLAND_EGL)
