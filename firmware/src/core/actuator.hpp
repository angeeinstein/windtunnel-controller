// Pure actuator logic: setpoint lease / failsafe timer, rate limiting, the
// servo angle <-> pulse mapping and the LED PWM (LEDC) arithmetic of servo_pwm
// and pwm_out (node-protocol.md "Actuators and safety").
#pragma once

#include <cmath>
#include <cstdint>

namespace wt {

enum class FailsafeReason { None, Timeout, LinkDown };
const char* failsafe_reason_name(FailsafeReason r);

// Lease of one actuator.
//   Idle     - no setpoint yet since start: the output is in its start state.
//   Active   - setpoints arrive; any `set` message (even {}) renews the lease.
//   Failsafe - lease expired or link dropped; only a `set` with a value for
//              this actuator brings it back to Active.
class Lease {
 public:
  enum class State { Idle, Active, Failsafe };

  explicit Lease(uint32_t timeout_ms) : timeout_us_(int64_t(timeout_ms) * 1000) {}

  // A `set` with a value for this actuator.
  void on_setpoint(int64_t now_us) {
    state_ = State::Active;
    last_us_ = now_us;
  }
  // Any `set` message, including the {} keepalive.
  void on_keepalive(int64_t now_us) {
    if (state_ == State::Active) last_us_ = now_us;
  }
  // Called periodically. Returns the reason exactly once, when the actuator
  // enters failsafe; otherwise FailsafeReason::None.
  FailsafeReason check(int64_t now_us, bool link_up) {
    if (state_ != State::Active) return FailsafeReason::None;
    FailsafeReason r = FailsafeReason::None;
    if (!link_up)
      r = FailsafeReason::LinkDown;
    else if (now_us - last_us_ > timeout_us_)
      r = FailsafeReason::Timeout;
    if (r != FailsafeReason::None) state_ = State::Failsafe;
    return r;
  }

  State state() const { return state_; }

 private:
  int64_t timeout_us_;
  int64_t last_us_ = 0;
  State state_ = State::Idle;
};

// Moves `current` toward `target` by at most max_rate_per_s * dt_s.
// max_rate_per_s <= 0 means no limit.
inline float rate_limit(float current, float target, float max_rate_per_s, float dt_s) {
  if (max_rate_per_s <= 0 || !std::isfinite(current)) return target;
  float step = max_rate_per_s * dt_s;
  if (target > current + step) return current + step;
  if (target < current - step) return current - step;
  return target;
}

inline float clampf(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }

// Linear map of an angle in [min_deg, max_deg] to a pulse in [min_us, max_us];
// angles outside are clamped.
inline float servo_deg_to_us(float deg, float min_deg, float max_deg, float min_us,
                             float max_us) {
  float d = clampf(deg, min_deg, max_deg);
  return min_us + (d - min_deg) * (max_us - min_us) / (max_deg - min_deg);
}

// ---- LED PWM (LEDC) ---------------------------------------------------------

// Every LEDC timer counts the same 80 MHz clock (APB, or PLL_F80M on the
// ESP32-C5/C6; drivers/ledc_shared.cpp selects it). With one clock for all,
// timers of different frequencies can run side by side, and the resolution
// follows from the frequency alone, so config validation can check it.
constexpr uint32_t kLedcClockHz = 80000000;

// The servo's timer: 50 Hz (20 ms frame), 14 bit (steps of 1.2 us).
constexpr uint32_t kServoFreqHz = 50;
constexpr int kServoBits = 14;

// LEDC duty for a pulse width at 50 Hz (20 ms period) and `bits` resolution.
inline uint32_t servo_us_to_duty(float us, int bits) {
  float duty = us * float(1u << bits) / 20000.0f;
  if (duty < 0) duty = 0;
  return static_cast<uint32_t>(duty + 0.5f);
}

// The clock divider ESP-IDF's LEDC driver computes for a frequency and
// resolution (fixed point, 8 fractional bits), and whether the hardware has
// it: from 1.0 up to just under 1024.
inline uint32_t ledc_divider(uint32_t clk_hz, uint32_t freq_hz, int bits) {
  uint64_t steps = uint64_t(freq_hz) << bits;
  return static_cast<uint32_t>(((uint64_t(clk_hz) << 8) + steps / 2) / steps);
}
inline bool ledc_divider_ok(uint32_t div) { return div >= 256 && div <= 0x3FFFF; }

// Duty resolution (bits) of a pwm_out at freq_hz: the finest the frequency
// allows, up to 14 bit (steps of 0.006 %), at least 1 bit. At 40 kHz that is
// 10 bit, at 1 kHz 14 bit. Below about 5 Hz, 14 bit would need a larger
// divider than the hardware has; there more bits help, up to timer_bits (the
// chip's widest: 20 on the ESP32, C5 and C6, which so reach 1 Hz; 14 on the
// S2, S3 and C3, whose lowest frequency is 5 Hz). 0: the chip cannot make
// this frequency.
inline int ledc_pwm_bits(uint32_t clk_hz, uint32_t freq_hz, int timer_bits) {
  if (freq_hz == 0) return 0;
  int bits = 1;
  while (bits < 14 && bits < timer_bits && (uint64_t(freq_hz) << (bits + 1)) <= clk_hz) ++bits;
  for (; bits <= timer_bits; ++bits)
    if (ledc_divider_ok(ledc_divider(clk_hz, freq_hz, bits))) return bits;
  return 0;
}

// Lowest whole frequency in Hz a pwm_out can have on a chip (for messages).
inline uint32_t ledc_pwm_min_hz(uint32_t clk_hz, int timer_bits) {
  uint32_t f = 1;
  while (f < clk_hz && ledc_pwm_bits(clk_hz, f, timer_bits) == 0) ++f;
  return f;
}

// LEDC duty for a duty cycle in % at `bits` resolution: 0 (always off) to
// 2^bits (always on). Out-of-range and NaN values are clamped (NaN to 0).
inline uint32_t pct_to_duty(float pct, int bits) {
  float p = pct > 0 ? (pct < 100 ? pct : 100) : 0;
  float full = float(uint32_t(1) << bits);
  return static_cast<uint32_t>(p * full / 100.0f + 0.5f);
}

}  // namespace wt
