// Hobby servo on LEDC (50 Hz). The node enforces min/max angle and the rate
// limit whatever it receives. Until the first setpoint after start the
// output is not driven (no pulses), because the servo's real position is
// unknown; the first setpoint is applied directly, later ones rate-limited.
#include <cmath>

#include "actuator.hpp"
#include "driver/ledc.h"
#include "drivers.hpp"
#include "soc/soc_caps.h"

namespace wt {
namespace {

constexpr ledc_mode_t kMode = LEDC_LOW_SPEED_MODE;
constexpr ledc_timer_t kTimer = LEDC_TIMER_0;
// 14 bit is the finest resolution every chip has at 50 Hz: steps of 1.2 us,
// well below what a servo resolves.
constexpr ledc_timer_bit_t kBits = LEDC_TIMER_14_BIT;
constexpr int kChannels = SOC_LEDC_CHANNEL_NUM;  // 8, or 6 on the ESP32-C3/C5/C6
static_assert(kChannels <= 8, "g_used has 8 bits");
constexpr int64_t kReportUs = 100000;  // angle_cmd at 10 Hz

uint8_t g_used = 0;  // LEDC channels in use (configure/stop run on one task)
int g_timer_users = 0;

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

    for (int c = 0; c < kChannels; ++c) {
      if (!(g_used & (1u << c))) {
        channel_ = c;
        break;
      }
    }
    if (channel_ < 0) return Status::Error(err::kHwError, "no free LEDC channel");

    if (g_timer_users == 0) {
      ledc_timer_config_t t = {};
      t.speed_mode = kMode;
      t.duty_resolution = kBits;
      t.timer_num = kTimer;
      t.freq_hz = 50;
      t.clk_cfg = LEDC_AUTO_CLK;
      esp_err_t e = ledc_timer_config(&t);
      if (e != ESP_OK) return Status::Error(err::kHwError, std::string("LEDC timer: ") + esp_err_to_name(e));
    }
    ledc_channel_config_t ch = {};
    ch.gpio_num = pin_;
    ch.speed_mode = kMode;
    ch.channel = static_cast<ledc_channel_t>(channel_);
    ch.timer_sel = kTimer;
    ch.duty = 0;  // no pulses until the first setpoint
    esp_err_t e = ledc_channel_config(&ch);
    if (e != ESP_OK) return Status::Error(err::kHwError, std::string("LEDC channel: ") + esp_err_to_name(e));
    g_used |= uint8_t(1u << channel_);
    ++g_timer_users;
    claimed_ = true;
    cmd_ = ctx.add_input("angle_cmd", 1e6 / kReportUs);
    return Status::Ok();
  }

  Status start() override {
    driving_ = false;
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (claimed_) {
      ledc_stop(kMode, static_cast<ledc_channel_t>(channel_), 0);
      g_used &= uint8_t(~(1u << channel_));
      --g_timer_users;
      release_pin(pin_);
      claimed_ = false;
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
        ledc_set_duty(kMode, static_cast<ledc_channel_t>(channel_), 0);
        ledc_update_duty(kMode, static_cast<ledc_channel_t>(channel_));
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
    ledc_set_duty(kMode, static_cast<ledc_channel_t>(channel_), servo_us_to_duty(us, kBits));
    ledc_update_duty(kMode, static_cast<ledc_channel_t>(channel_));
  }

  int pin_ = -1, channel_ = -1;
  bool claimed_ = false;
  float min_us_ = 1000, max_us_ = 2000, min_deg_ = -45, max_deg_ = 45, rate_ = 0;
  bool driving_ = false;
  float pos_ = NAN, target_ = NAN;
  int64_t last_report_ = 0;
  SampleRing* cmd_ = nullptr;
};

}  // namespace

std::unique_ptr<Driver> make_servo_pwm() { return std::unique_ptr<Driver>(new ServoPwm); }

}  // namespace wt
