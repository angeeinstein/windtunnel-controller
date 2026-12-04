// The LED PWM peripheral (LEDC), shared by servo_pwm and pwm_out. It hands
// out channels (one per output) and timers (one per frequency and
// resolution): components with the same frequency and resolution share a
// timer, a different one takes the next free timer. configure() and stop(),
// which take and free them, run on one task (the component layer's), so the
// bookkeeping needs no lock.
#pragma once

#include <cstdint>

#include "status.hpp"

namespace wt::ledc {

// One output: a channel, the timer it runs on, and its pin.
struct Output {
  int channel = -1;  // -1: not attached
  int timer = -1;
  int bits = 0;  // duty resolution: duty 0 .. 2^bits
  int gpio = -1;
  bool invert = false;
  bool attached() const { return channel >= 0; }
};

// Takes a free channel and a timer running at freq_hz with `bits`
// resolution, and connects `gpio` to it with `duty` (0 .. 2^bits - 1).
// `invert` inverts the pin (the GPIO matrix does it, so a duty of 0 is a
// constant high level from the first moment). On an error nothing is held.
Status attach(int gpio, uint32_t freq_hz, int bits, uint32_t duty, bool invert, Output* out);

// Connects the pin to its channel again, after release_pin() let it go
// (pwm_out's failsafe "disable"), with `duty`.
Status reconnect(const Output& o, uint32_t duty);

// Stops the output (the pin goes to the inactive level), frees the channel,
// and the timer when no other output uses it. The pin itself is not
// released: the driver does that with release_pin().
void detach(Output* o);

// New duty from the next PWM period on (0 .. 2^bits - 1).
void set_duty(const Output& o, uint32_t duty);

// A constant level instead of pulses (before the inversion): 1 is the same
// as 100 %, which the chips cannot make as a duty at their widest
// resolution, 0 the same as a duty of 0.
void set_level(const Output& o, int level);

// The frequency of the clock every timer counts (kLedcClockHz, 80 MHz;
// registry::self_check compares).
uint32_t clock_hz();

}  // namespace wt::ledc
