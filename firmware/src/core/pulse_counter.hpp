// The pure part of the pulse_counter driver (drivers/pulse_counter.cpp): which
// edges count, and the speed they give. Host-tested.
//
// The GPIO interrupt calls count_edge() for every edge; each sample period
// the driver takes the edges of that period (take()) and turns them into a
// frequency (frequency_hz()). The frequency comes from the time between the
// first and the last edge of the period, not from the number of edges per
// period, which would be too coarse at low speed (one edge more or less in a
// 100 ms period is 10 Hz).
#pragma once

#include <cstdint>

namespace wt::pulse_counter {

constexpr int64_t kNever = INT64_MIN;  // no such edge yet

// The ISR counts up to about this many edges per second reliably (each one
// is an interrupt); the default min_gap_us of 50 also caps it there.
constexpr int kMaxHz = 20000;

struct Edges {
  uint32_t n = 0;             // edges counted since the last take()
  int64_t first_us = kNever;  // the first of them (esp_timer, microseconds since boot)
  int64_t last_us = kNever;   // the latest counted edge, of this period or an earlier one
  int64_t prev_us = kNever;   // the counted edge before it
};

// An edge at `t_us`. It does not count when it comes less than `min_gap_us`
// after the last counted one (a glitch, contact bounce or ringing on the
// line), nor in the same microsecond. Returns whether it counted. Called from
// the interrupt, so it is forced inline (into the ISR's IRAM).
[[gnu::always_inline]] inline bool count_edge(Edges& e, int64_t t_us, int64_t min_gap_us) {
  if (e.last_us != kNever) {
    int64_t gap = t_us - e.last_us;
    if (gap <= 0 || gap < min_gap_us) return false;
  }
  if (e.n == 0) e.first_us = t_us;
  ++e.n;
  e.prev_us = e.last_us;
  e.last_us = t_us;
  return true;
}

// The edges of the period that ends now; the next period starts empty but
// remembers the latest two edges.
[[gnu::always_inline]] inline Edges take(Edges& e) {
  Edges out = e;
  e.n = 0;
  e.first_us = kNever;
  return out;
}

// The pulse frequency in Hz at `now_us` from the edges of one period:
// - two or more edges: (n - 1) intervals over the time from the first to the
//   last;
// - fewer (a slow pulse, spanning periods): the last interval, from the edge
//   before the last one to the last, if that interval is shorter than
//   `timeout_us`. While no new edge comes for longer than that interval, the
//   speed is lower than it says: then at most one pulse in the time since the
//   last edge, so the reading falls off smoothly when the shaft stops;
// - no edge for `timeout_us`: 0.
inline double frequency_hz(const Edges& e, int64_t now_us, int64_t timeout_us) {
  if (e.last_us == kNever || now_us - e.last_us >= timeout_us) return 0;
  if (e.n >= 2) return double(e.n - 1) * 1e6 / double(e.last_us - e.first_us);
  if (e.prev_us == kNever) return 0;  // a single edge: no interval yet
  int64_t interval = e.last_us - e.prev_us;
  if (interval >= timeout_us) return 0;  // the first edge after a stop
  int64_t since = now_us - e.last_us;
  return 1e6 / double(since > interval ? since : interval);
}

// Revolutions per minute from the pulse frequency.
inline double rpm(double hz, int pulses_per_rev) { return hz * 60.0 / pulses_per_rev; }

}  // namespace wt::pulse_counter
