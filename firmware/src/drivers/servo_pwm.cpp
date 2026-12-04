// Hobby servo on LEDC (50 Hz). The node enforces min/max angle and the rate
// limit whatever it receives. Until the first setpoint after start the
// output is not driven (no pulses), because the servo's real position is
// unknown; the first setpoint is applied directly, later ones rate-limited.
#include <cmath>

#include "actuator.hpp"
#include "drivers.hpp"
#include "ledc_shared.hpp"

namespace wt {
namespace {

// 50 Hz at 14 bit (kServoFreqHz, kServoBits): 14 bit is the finest
// resolution every chip has at 50 Hz, steps of 1.2 us, well below what a
// servo resolves. Other servos share the timer.
constexpr int64_t kReportUs = 100000;  // angle_cmd at 10 Hz

class ServoPwm : public Driver {
 public:
  ~ServoPwm() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    pin_ = cfg.pins.at("signal");
    min_us_ = float(cfg.params.integer("min_us"));
    max_us_ = float(cfg.params.integer("max_us"));
    min_deg_ = float(cfg.params.num("min_deg"));
    max_deg_ = float(cfg.params.num("max_deg"));
    rate_ = float(cfg.params.num("max_rate_deg_s"));

    // No pulses until the first setpoint.
    Status s = ledc::attach(pin_, kServoFreqHz, kServoBits, 0, false, &out_);
    if (!s.ok()) return s;
    cmd_ = ctx.add_input("angle_cmd", 1e6 / kReportUs);
    return Status::Ok();
  }

  Status start() override {
    driving_ = false;
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (out_.attached()) {
      ledc::detach(&out_);
      release_pin(pin_);
    }
    driving_ = false;
    report_stopped();
  }

  bool set_output(const std::string& channel, float v) override {
    if (channel != "angle" || !std::isfinite(v)) return false;
    target_ = clampf(v, min_deg_, max_deg_);
    if (!driving_) {
      pos_ = target_;
      driving_ = true;
      write();
    }
    return true;
  }

  void actuate(int64_t mono_us, int64_t unix_us, float dt_s) override {
    if (driving_) {
      float next = rate_limit(pos_, target_, rate_, dt_s);
      if (next != pos_) {
        pos_ = next;
        write();
      }
    }
    if (mono_us - last_report_ >= kReportUs) {
      last_report_ = mono_us;
      push(cmd_, {unix_us, driving_ ? pos_ : NAN, kStOk});
    }
  }

  void failsafe(FailsafeAction a, float value) override {
    switch (a) {
      case FailsafeAction::Hold:
        target_ = pos_;
        break;
      case FailsafeAction::Value:
        if (driving_) {
          target_ = clampf(value, min_deg_, max_deg_);
        } else {
          set_output("angle", value);
        }
        break;
      case FailsafeAction::Disable:
        driving_ = false;
        ledc::set_duty(out_, 0);  // no pulses
        break;
    }
  }

  void add_status(cJSON* o) const override {
    cJSON_AddBoolToObject(o, "driving", driving_);
    if (driving_) {
      cJSON_AddNumberToObject(o, "angle", pos_);
      cJSON_AddNumberToObject(o, "target", target_);
    }
  }

 private:
  void write() {
    float us = servo_deg_to_us(pos_, min_deg_, max_deg_, min_us_, max_us_);
    ledc::set_duty(out_, servo_us_to_duty(us, kServoBits));
  }

  int pin_ = -1;
  ledc::Output out_;
  float min_us_ = 1000, max_us_ = 2000, min_deg_ = -45, max_deg_ = 45, rate_ = 0;
  bool driving_ = false;
  float pos_ = NAN, target_ = NAN;
  int64_t last_report_ = 0;
  SampleRing* cmd_ = nullptr;
};

}  // namespace

std::unique_ptr<Driver> make_servo_pwm() { return std::unique_ptr<Driver>(new ServoPwm); }

}  // namespace wt
