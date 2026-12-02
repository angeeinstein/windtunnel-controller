// Digital input, polled with debouncing. Sends each debounced change at once
// and repeats the current state every report_ms.
#include <algorithm>
#include <atomic>

#include "clock.hpp"
#include "driver/gpio.h"
#include "drivers.hpp"

namespace wt {
namespace {

class GpioIn : public Driver {
 public:
  ~GpioIn() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    pin_ = static_cast<gpio_num_t>(cfg.pins.at("pin"));
    invert_ = cfg.params.flag("invert");
    debounce_us_ = int64_t(cfg.params.integer("debounce_ms")) * 1000;
    report_us_ = int64_t(cfg.params.integer("report_ms")) * 1000;
    int poll_hz = cfg.params.integer("poll_hz");
    period_us_ = 1000000 / poll_hz;
    const std::string& pull = cfg.params.str("pull");
    gpio_config_t c = {};
    c.pin_bit_mask = 1ULL << pin_;
    c.mode = GPIO_MODE_INPUT;
    c.pull_up_en = pull == "up" ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE;
    c.pull_down_en = pull == "down" ? GPIO_PULLDOWN_ENABLE : GPIO_PULLDOWN_DISABLE;
    if (gpio_config(&c) != ESP_OK) return Status::Error(err::kHwError, "cannot configure the pin");
    configured_ = true;
    // Guaranteed: one sample every report_ms; changes can come faster.
    ring_ = ctx.add_input("state", 1e6 / double(report_us_), std::min(poll_hz, 100));
    return Status::Ok();
  }

  Status start() override {
    first_ = true;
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

  int64_t poll_period_us() const override { return period_us_; }

  void poll(int64_t now_us) override {
    int64_t mono = clock::mono_us();
    bool level = (gpio_get_level(pin_) != 0) != invert_;
    if (first_) {
      first_ = false;
      stable_ = candidate_ = level;
      since_ = mono;
      emit(now_us, mono);
      return;
    }
    if (level != candidate_) {
      candidate_ = level;
      since_ = mono;
    }
    if (candidate_ != stable_ && mono - since_ >= debounce_us_) {
      stable_ = candidate_;
      emit(now_us, mono);
    } else if (mono - last_emit_ >= report_us_) {
      emit(now_us, mono);
    }
  }

  void add_status(cJSON* o) const override { cJSON_AddNumberToObject(o, "state", stable_ ? 1 : 0); }

 private:
  void emit(int64_t now_us, int64_t mono) {
    last_emit_ = mono;
    push(ring_, {now_us, stable_ ? 1.0f : 0.0f, kStOk});
  }

  gpio_num_t pin_ = GPIO_NUM_NC;
  bool invert_ = false, configured_ = false, first_ = true;
  std::atomic<bool> stable_{false};  // add_status() reads it while poll() may run
  bool candidate_ = false;
  int64_t debounce_us_ = 0, report_us_ = 1000000, period_us_ = 10000, since_ = 0, last_emit_ = 0;
  SampleRing* ring_ = nullptr;
};

}  // namespace

std::unique_ptr<Driver> make_gpio_in() { return std::unique_ptr<Driver>(new GpioIn); }

}  // namespace wt
