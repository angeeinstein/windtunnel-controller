// The pure part of the pulse_counter driver (drivers/pulse_counter.cpp): which
// edges count, the speed they give and when it was, and the pause when there
// are too many edges. Host-tested.
//
// The GPIO interrupt calls on_edge() for every edge; each sample period the
// driver takes the edges of that period (take()) and turns them into a
// reading (reading()). The frequency comes from the time between the first
// and the last edge of the period, not from the number of edges per period,
// which would be too coarse at low speed (one edge more or less in a 100 ms
// period is 10 Hz).
#pragma once

#include <cstdint>

namespace wt::pulse_counter {

constexpr int64_t kNever = INT64_MIN;  // no such edge yet

// The node is meant for up to about this many pulses per second: each edge is
// an interrupt of a few microseconds.
constexpr int kMaxHz = 20000;

// Interrupts allowed in each window of kWindowUs: twice what kMaxHz gives.
// Noise on the line (an open input, a cable beside the motor's power wiring)
// or a source far above kMaxHz could otherwise keep a core busy with
// interrupts alone, starve WiFi and trip the watchdog. Above it the interrupt
// is switched off and the input paused (Pause). min_gap_us does not help
// there: it only decides which edges count, every edge is still an interrupt.
// The window is the interrupt's own, not the sample period: a sample taken
// late (another driver holding the acquisition task) must not make a real
// 20 kHz look like noise.
constexpr int64_t kWindowUs = 10000;
constexpr uint32_t kWindowBudget = uint32_t(2 * kMaxHz * kWindowUs / 1000000);

struct Edges {
  int64_t window_us = kNever;  // start of the current interrupt window
  uint32_t window_irqs = 0;    // interrupts in it, counted or not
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

enum class Edge : uint8_t { Counted, Ignored, TooMany };

// What the interrupt does with an edge: counts it (count_edge), or reports
// that its window has had more than kWindowBudget interrupts, and the
// interrupt must be switched off.
[[gnu::always_inline]] inline Edge on_edge(Edges& e, int64_t t_us, int64_t min_gap_us) {
  if (e.window_us == kNever || t_us - e.window_us >= kWindowUs) {
    e.window_us = t_us;
    e.window_irqs = 0;
  }
  if (++e.window_irqs > kWindowBudget) return Edge::TooMany;
  return count_edge(e, t_us, min_gap_us) ? Edge::Counted : Edge::Ignored;
}

// The edges of the period that ends now; the next period starts empty but
// remembers the latest two edges.
[[gnu::always_inline]] inline Edges take(Edges& e) {
  Edges out = e;
  e.n = 0;
  e.first_us = kNever;
  return out;
}

struct Reading {
  double hz;      // pulse frequency
  int64_t at_us;  // the time it stands for (esp_timer)
};

// The pulse frequency at `now_us` from the edges of one period, and the time
// it stands for:
// - two or more edges: (n - 1) intervals over the time from the first to the
//   last, at the middle of them;
// - one edge (a slow pulse, spanning periods): the interval from the edge
//   before it, if that is shorter than `timeout_us`, at its middle;
// - no new edge: the last interval still, at `now_us` (what is known now);
// - with one edge or none, once no edge has come for longer than the last
//   interval, the speed is lower than it says: at most one pulse in the time
//   since the last edge, at `now_us`, so the reading falls off smoothly when
//   the shaft stops;
// - no edge for `timeout_us`, or the first one after a stop: 0, at `now_us`.
inline Reading reading(const Edges& e, int64_t now_us, int64_t timeout_us) {
  if (e.last_us == kNever || now_us - e.last_us >= timeout_us) return {0, now_us};
  if (e.n >= 2) return {double(e.n - 1) * 1e6 / double(e.last_us - e.first_us), e.first_us + (e.last_us - e.first_us) / 2};
  if (e.prev_us == kNever) return {0, now_us};  // a single edge: no interval yet
  int64_t interval = e.last_us - e.prev_us;
  if (interval >= timeout_us) return {0, now_us};  // the first edge after a stop
  int64_t since = now_us - e.last_us;
  if (since > interval) return {1e6 / double(since), now_us};
  return {1e6 / double(interval), e.n == 1 ? e.prev_us + interval / 2 : now_us};
}

// Revolutions per minute from the pulse frequency.
inline double rpm(double hz, int pulses_per_rev) { return hz * 60.0 / pulses_per_rev; }

// The pause after too many edges: the interrupt stays off for 1 s, twice as
// long each time it happens again (at most 30 s), and back to 1 s once the
// input has run without trouble for as long as the last pause.
class Pause {
 public:
  static constexpr int64_t kFirstUs = 1000000;
  static constexpr int64_t kMaxUs = 30000000;

  bool paused() const { return resume_us_ != kNever; }
  int64_t length_us() const { return length_us_; }

  // Too many edges at `now_us`: the interrupt has been switched off.
  void too_many(int64_t now_us) {
    length_us_ = length_us_ ? (2 * length_us_ < kMaxUs ? 2 * length_us_ : kMaxUs) : kFirstUs;
    resume_us_ = now_us + length_us_;
  }
  // Whether the pause is over at `now_us` (then the interrupt goes back on).
  bool resume(int64_t now_us) {
    if (!paused() || now_us < resume_us_) return false;
    resume_us_ = kNever;
    resumed_us_ = now_us;
    return true;
  }
  // A period without too many edges at `now_us`.
  void fine(int64_t now_us) {
    if (length_us_ && now_us - resumed_us_ >= length_us_) length_us_ = 0;
  }

 private:
  int64_t length_us_ = 0;        // of the last pause; 0: none lately
  int64_t resume_us_ = kNever;   // paused until then; kNever: running
  int64_t resumed_us_ = 0;       // when the last pause ended
};

// The timestamp of a sample: `at_us`, or just after the one before when that
// would not be later (a sample standing for the middle of its pulses can come
// after one stamped at its poll time). Samples of a channel never go back.
inline int64_t after(int64_t at_us, int64_t prev_us) { return prev_us != kNever && at_us <= prev_us ? prev_us + 1 : at_us; }

}  // namespace wt::pulse_counter
