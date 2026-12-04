// Addressable RGB LEDs (WS2812, WS2812B, SK6812 RGB) on one data line, sent
// by the RMT: every LED of the strip shows the same colour, set as brightness
// (level, %), hue (degrees) and saturation (sat, %). Changes show at once,
// without a fade. level_cmd, hue_cmd and sat_cmd report what is set
// (level_cmd null while the failsafe has turned the LEDs off).
#include <cmath>
#include <cstring>

#include "actuator.hpp"
#include "colour.hpp"
#include "drivers.hpp"
#include "ws2812.hpp"

namespace wt {
namespace {

constexpr int64_t kReportUs = 1000000;  // each _cmd at least once a second, a change at once
// The frame again once a second, also when nothing changed: an LED that
// caught a glitch, or a strip plugged in later, catches up (300 LEDs: 9 ms).
constexpr int64_t kResendUs = 1000000;
constexpr int kStopWaitMs = 30;  // for the frame being sent, then for black

class RgbLed : public Driver {
 public:
  ~RgbLed() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    pin_ = cfg.pins.at("data");
    limit_ = float(cfg.params.num("limit_pct"));
    level_ = clampf(float(cfg.params.num("initial")), 0, 100);
    hue_ = sat_ = 0;  // white
    // Config validation allows only the catalogue's orders.
    if (!colour_order(cfg.params.str("order"), order_))
      return Status::Error(err::kInvalidConfig, "unknown colour order '" + cfg.params.str("order") + "'");
    Status s = strip_.open(pin_, cfg.params.integer("count"));
    if (!s.ok()) return s;
    show(0);  // the start colour at once
    level_cmd_.ring = ctx.add_input("level_cmd", 1, 10);
    hue_cmd_.ring = ctx.add_input("hue_cmd", 1, 10);
    sat_cmd_.ring = ctx.add_input("sat_cmd", 1, 10);
    return Status::Ok();
  }

  Status start() override {
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (strip_.is_open()) {
      // An LED keeps its colour without data: black first, then the pin goes.
      const uint8_t black[3] = {0, 0, 0};
      strip_.wait(kStopWaitMs);
      if (strip_.send(black)) strip_.wait(kStopWaitMs);
      strip_.close();
      ws2812::leave_low(pin_);
    }
    report_stopped();
  }

  bool set_output(const std::string& channel, float v) override {
    if (!std::isfinite(v)) return false;
    if (channel == "level")
      level_ = clampf(v, 0, 100);
    else if (channel == "hue")
      hue_ = wrap_hue(v);
    else if (channel == "sat")
      sat_ = clampf(v, 0, 100);
    else
      return false;
    disabled_ = false;  // back from the failsafe "disable": shown at the next actuate
    return true;
  }

  void actuate(int64_t mono_us, int64_t unix_us, float dt_s) override {
    (void)dt_s;
    uint8_t want[3];
    frame(want);
    if (!sent_ || std::memcmp(want, last_, 3) != 0 || mono_us - last_sent_us_ >= kResendUs) show(mono_us);
    report(level_cmd_, disabled_ ? NAN : level_, mono_us, unix_us);
    report(hue_cmd_, hue_, mono_us, unix_us);
    report(sat_cmd_, sat_, mono_us, unix_us);
  }

  void failsafe(FailsafeAction a, float value) override {
    switch (a) {
      case FailsafeAction::Hold:
        break;  // setpoints show at once: the colour shown is kept
      case FailsafeAction::Value:
        set_output("level", value);  // the colour is kept
        break;
      case FailsafeAction::Disable:
        // Black at the next actuate. Unlike pwm_out the pin stays driven
        // (low): on a floating data line the LEDs can pick up noise as data.
        disabled_ = true;
        break;
    }
  }

  void add_status(cJSON* o) const override {
    if (disabled_)
      cJSON_AddNullToObject(o, "level");
    else
      cJSON_AddNumberToObject(o, "level", level_);
    cJSON_AddNumberToObject(o, "hue", hue_);
    cJSON_AddNumberToObject(o, "sat", sat_);
  }

 private:
  struct Report {
    SampleRing* ring = nullptr;
    float value = NAN;
    int64_t last_us = 0;
  };

  // The three bytes every LED gets now.
  void frame(uint8_t out[3]) const {
    if (disabled_) {
      std::memset(out, 0, 3);
      return;
    }
    colour_bytes(led_colour(hue_, sat_, level_, limit_), order_, out);
  }

  // Sends the current frame unless the previous one is still going out
  // (then the next actuate tries again).
  void show(int64_t mono_us) {
    uint8_t want[3];
    frame(want);
    if (strip_.send(want)) {
      std::memcpy(last_, want, 3);
      sent_ = true;
      last_sent_us_ = mono_us;
      report_ok();
    } else if (strip_.error()) {
      report_error("cannot send to the LEDs: %s", strip_.error());
    }
  }

  void report(Report& r, float v, int64_t mono_us, int64_t unix_us) {
    bool changed = std::isnan(v) ? !std::isnan(r.value) : v != r.value;
    if (!changed && mono_us - r.last_us < kReportUs) return;
    r.value = v;
    r.last_us = mono_us;
    push(r.ring, {unix_us, v, kStOk});
  }

  int pin_ = -1;
  ws2812::Strip strip_;
  uint8_t order_[3] = {1, 0, 2};  // grb
  float limit_ = 100;
  float level_ = 0, hue_ = 0, sat_ = 0;  // %, degrees, %
  bool disabled_ = false;
  bool sent_ = false;  // last_ holds the last frame sent
  uint8_t last_[3] = {0, 0, 0};
  int64_t last_sent_us_ = 0;
  Report level_cmd_, hue_cmd_, sat_cmd_;
};

}  // namespace

std::unique_ptr<Driver> make_rgb_led() { return std::unique_ptr<Driver>(new RgbLed); }

}  // namespace wt
