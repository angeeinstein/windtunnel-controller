// Time sources: monotonic (since boot) for timers, Unix time for samples.
#pragma once

#include <sys/time.h>

#include <cstdint>

#include "esp_timer.h"

namespace wt::clock {

inline int64_t mono_us() { return esp_timer_get_time(); }

// Unix time in microseconds (node clock, set by SNTP or roughly by `welcome`).
inline int64_t unix_us() {
  struct timeval tv;
  gettimeofday(&tv, nullptr);
  return int64_t(tv.tv_sec) * 1000000 + tv.tv_usec;
}

}  // namespace wt::clock
