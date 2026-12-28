#pragma once

// Which of mpv's video renderers a render context draws with. libmpv has two since client API
// 2.7 (mpv after 0.42): "gpu", the only one before, and "gpu-next", which applies Dolby Vision
// metadata and is what a context gets when it does not ask.

#include <mpv/client.h>
#include <mpv/render.h>

// MPV_RENDER_PARAM_RENDERER, a string: spelled out to build against older headers as well. An
// older libmpv skips parameters it does not know, and draws with "gpu".
inline constexpr auto kMpvRenderer = static_cast<mpv_render_param_type>(23);

// Whether a libmpv with this mpv_client_api_version() has "gpu-next".
constexpr bool hasGpuNext(unsigned long clientApi) { return clientApi >= MPV_MAKE_VERSION(2, 7); }
