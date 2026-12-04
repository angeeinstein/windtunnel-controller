// Dimmable PWM output on LEDC: an LED strip through a MOSFET, a heater
// through a solid-state relay, or anything else driven by a duty cycle.
// Setpoints in % are clamped to 0..100 and faded at max_rate_pct_s. 0 % and
// 100 % are constant levels, without pulses. duty_cmd reports the duty being
// output (null while the failsafe has disabled the output).
#include <cmath>

#include "actuator.hpp"
#include "drivers.hpp"
#include "ledc_shared.hpp"
#include "soc/soc_caps.h"

namespace wt {
namespace {

constexpr int64_t kReportUs = 1000000;      // duty_cmd at least once a second
constexpr int64_t kFadeReportUs = 100000;  // and at most 10 times a second while it fades

class PwmOut : public Driver {
 public:
  ~PwmOut() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    pin_ = cfg.pins.at("pin");
    uint32_t freq = uint32_t(cfg.params.integer("freq_hz"));
    bool invert = cfg.params.flag("invert");
    rate_ = float(cfg.params.num("max_rate_pct_s"));
    pos_ = target_ = clampf(float(cfg.params.num("initial")), 0, 100);

    // Config validation refuses frequencies the chip cannot make; this is
    // the last line of defence.
    int bits = ledc_pwm_bits(kLedcClockHz, freq, SOC_LEDC_TIMER_BIT_WIDTH);
    if (bits == 0)
      return Status::Error(err::kHwError, "freq_hz " + std::to_string(freq) + " is below the lowest PWM frequency (" +
                                              std::to_string(ledc_pwm_min_hz(kLedcClockHz, SOC_LEDC_TIMER_BIT_WIDTH)) +
                                              " Hz)");
    Status s = ledc::attach(pin_, freq, bits, 0, invert, &out_);
    if (!s.ok()) return s;
    write();  // the initial duty
    // Reported once a second, and up to 10 times a second while fading.
    cmd_ = ctx.add_input("duty_cmd", 1, 1e6 / kFadeReportUs);
    return Status::Ok();
  }

  Status start() override {
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (out_.attached()) {
      ledc::detach(&out_);
      release_pin(pin_);
    }
    report_stopped();
  }

  bool set_output(const std::string& channel, float v) override {
    if (channel != "duty" || !std::isfinite(v)) return false;
    target_ = clampf(v, 0, 100);
    if (disabled_) {
      // Back from the failsafe "disable": fade up from off.
      Status s = ledc::reconnect(out_, 0);
      if (!s.ok()) {
        report_error("%s", s.msg.c_str());
        return true;  // the setpoint was ours; the output stays off
      }
      report_ok();
      disabled_ = false;
      pos_ = 0;
      write();
    }
    return true;
  }

  void actuate(int64_t mono_us, int64_t unix_us, float dt_s) override {
    if (!disabled_) {
      float next = rate_limit(pos_, target_, rate_, dt_s);
      if (next != pos_) {
        pos_ = next;
        write();
      }
    }
    // A change is sent at once (while fading at most every 100 ms; its end
    // value at once), the current duty once a second anyway.
    bool changed = disabled_ ? !std::isnan(reported_) : pos_ != reported_;
    bool settled = disabled_ || pos_ == target_;
    int64_t since = mono_us - last_report_;
    if (since >= kReportUs || (changed && (settled || since >= kFadeReportUs))) {
      last_report_ = mono_us;
      reported_ = disabled_ ? NAN : pos_;
      push(cmd_, {unix_us, reported_, kStOk});
    }
  }

  void failsafe(FailsafeAction a, float value) override {
    switch (a) {
      case FailsafeAction::Hold:
        target_ = pos_;
        break;
      case FailsafeAction::Value:
        set_output("duty", value);  // faded like a setpoint
        break;
      case FailsafeAction::Disable:
        // Off without pulses first, then high impedance: like gpio_out, the
        // pin is no longer driven, and a pull resistor decides its level.
        ledc::set_level(out_, 0);
        release_pin(pin_);
        disabled_ = true;
        pos_ = target_ = 0;
        break;
    }
  }

  void add_status(cJSON* o) const override {
    if (disabled_) {
      cJSON_AddNullToObject(o, "duty");
    } else {
      cJSON_AddNumberToObject(o, "duty", pos_);
      cJSON_AddNumberToObject(o, "target", target_);
    }
  }

 private:
  void write() {
    uint32_t duty = pct_to_duty(pos_, out_.bits);
    if (duty == 0 || duty >= (uint32_t(1) << out_.bits))
      ledc::set_level(out_, duty ? 1 : 0);
    else
      ledc::set_duty(out_, duty);
  }

  int pin_ = -1;
  ledc::Output out_;
  float rate_ = 0;
  float pos_ = 0, target_ = 0;  // duty in %
  bool disabled_ = false;
  float reported_ = NAN;
  int64_t last_report_ = 0;
  SampleRing* cmd_ = nullptr;
};

}  // namespace

std::unique_ptr<Driver> make_pwm_out() { return std::unique_ptr<Driver>(new PwmOut); }

}  // namespace wt
