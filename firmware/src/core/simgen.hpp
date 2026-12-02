// Signal generator of the `sim` driver.
#pragma once

#include <cmath>
#include <cstdint>
#include <string>

namespace wt {

class SimGen {
 public:
  enum class Wave { Sine, Step, Noise };

  SimGen(Wave w, double amplitude, double offset, double period_s, double noise,
         uint32_t seed = 0x9E3779B9u)
      : wave_(w), amp_(amplitude), off_(offset), period_(period_s), noise_(noise),
        rng_(seed ? seed : 1) {}

  static Wave wave_from_name(const std::string& s) {
    return s == "step" ? Wave::Step : (s == "noise" ? Wave::Noise : Wave::Sine);
  }

  // Value at time t_s (seconds since start).
  double value(double t_s) {
    double v = off_;
    switch (wave_) {
      case Wave::Sine: v += amp_ * std::sin(2 * M_PI * t_s / period_); break;
      case Wave::Step: v += std::fmod(t_s, period_) < period_ / 2 ? amp_ : -amp_; break;
      case Wave::Noise: v += amp_ * gauss(); break;
    }
    if (noise_ > 0) v += noise_ * gauss();
    return v;
  }

 private:
  double uniform() {  // (0, 1], xorshift32
    rng_ ^= rng_ << 13;
    rng_ ^= rng_ >> 17;
    rng_ ^= rng_ << 5;
    return (rng_ + 1.0) / 4294967296.0;
  }
  double gauss() {  // Box-Muller
    return std::sqrt(-2.0 * std::log(uniform())) * std::cos(2 * M_PI * uniform());
  }

  Wave wave_;
  double amp_, off_, period_, noise_;
  uint32_t rng_;
};

}  // namespace wt
