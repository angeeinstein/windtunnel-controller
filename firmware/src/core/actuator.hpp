// Pure actuator logic: setpoint lease / failsafe timer, rate limiting and
// the servo angle <-> pulse mapping (node-protocol.md "Actuators and safety").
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

// LEDC duty for a pulse width at 50 Hz (20 ms period) and `bits` resolution.
inline uint32_t servo_us_to_duty(float us, int bits) {
  float duty = us * float(1u << bits) / 20000.0f;
  if (duty < 0) duty = 0;
  return static_cast<uint32_t>(duty + 0.5f);
}

}  // namespace wt
