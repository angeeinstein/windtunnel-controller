// Digital output with failsafe. state_cmd reports the commanded level
// (null while the output is disabled by the failsafe).
#include <cmath>

#include "driver/gpio.h"
#include "drivers.hpp"

namespace wt {
namespace {

constexpr int64_t kReportUs = 1000000;

class GpioOut : public Driver {
 public:
  ~GpioOut() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    pin_ = static_cast<gpio_num_t>(cfg.pins.at("pin"));
    invert_ = cfg.params.flag("invert");
    open_drain_ = cfg.params.flag("open_drain");
    state_ = cfg.params.flag("initial");
    cmd_ = ctx.add_input("state_cmd", 1);
    return Status::Ok();
  }

  Status start() override {
    enable();
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (configured_) {
      release_pin(pin_);
      configured_ = false;
    }
    report_stopped();
  }

  bool set_output(const std::string& channel, float v) override {
    if (channel != "state" || !std::isfinite(v)) return false;
    bool s = v >= 0.5f;
    if (s != state_ || disabled_) changed_ = true;
    state_ = s;
    if (disabled_) enable();
    write();
    return true;
  }

  void actuate(int64_t mono_us, int64_t unix_us, float dt_s) override {
    (void)dt_s;
    if (changed_ || mono_us - last_report_ >= kReportUs) {
      changed_ = false;
      last_report_ = mono_us;
      push(cmd_, {unix_us, disabled_ ? NAN : (state_ ? 1.0f : 0.0f), kStOk});
    }
  }

  void failsafe(FailsafeAction a, float value) override {
    if (a == FailsafeAction::Value) {
      set_output("state", value);
    } else if (a == FailsafeAction::Disable) {
      gpio_set_direction(pin_, GPIO_MODE_DISABLE);  // high impedance
      disabled_ = true;
      changed_ = true;
    }
  }

  void add_status(cJSON* o) const override {
    if (disabled_)
      cJSON_AddNullToObject(o, "state");
    else
      cJSON_AddNumberToObject(o, "state", state_ ? 1 : 0);
  }

 private:
  void enable() {
    gpio_config_t c = {};
    c.pin_bit_mask = 1ULL << pin_;
    c.mode = open_drain_ ? GPIO_MODE_OUTPUT_OD : GPIO_MODE_OUTPUT;
    gpio_set_level(pin_, state_ != invert_);  // set the level before enabling the driver
    gpio_config(&c);
    write();
    configured_ = true;
    disabled_ = false;
    changed_ = true;
  }
  void write() { gpio_set_level(pin_, state_ != invert_ ? 1 : 0); }

  gpio_num_t pin_ = GPIO_NUM_NC;
  bool invert_ = false, open_drain_ = false, state_ = false;
  bool configured_ = false, disabled_ = false, changed_ = true;
  int64_t last_report_ = 0;
  SampleRing* cmd_ = nullptr;
};

}  // namespace

std::unique_ptr<Driver> make_gpio_out() { return std::unique_ptr<Driver>(new GpioOut); }

}  // namespace wt
