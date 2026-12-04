#include "ledc_shared.hpp"

#include <string>

#include "driver/ledc.h"
#include "esp_clk_tree.h"
#include "esp_log.h"
#include "soc/soc_caps.h"

namespace wt::ledc {
namespace {

const char* TAG = "ledc";
constexpr ledc_mode_t kMode = LEDC_LOW_SPEED_MODE;

// One clock for every timer. The chips after the ESP32-S2 have a single
// clock for all LEDC timers; with ESP-IDF's automatic choice, a frequency that
// needs another clock than the timers already running fails ("timer clock
// conflict"). 80 MHz gives 14 bit up to 4.8 kHz and 10 bit at 40 kHz.
#if SOC_LEDC_SUPPORT_APB_CLOCK
constexpr ledc_clk_cfg_t kClock = LEDC_USE_APB_CLK;
#elif SOC_LEDC_SUPPORT_PLL_DIV_CLOCK
constexpr ledc_clk_cfg_t kClock = LEDC_USE_PLL_DIV_CLK;  // PLL_F80M on the ESP32-C5/C6
#else
#error "no 80 MHz LEDC clock known for this chip"
#endif

constexpr int kChannels = SOC_LEDC_CHANNEL_NUM;  // 8, or 6 on the ESP32-C3/C5/C6
constexpr int kTimers = SOC_LEDC_TIMER_NUM;      // 4
static_assert(kChannels <= 8, "g_channels has 8 bits");

struct Timer {
  uint32_t freq_hz = 0;
  int bits = 0;
  int users = 0;  // 0: free
};

uint8_t g_channels = 0;  // bit n: channel n in use
Timer g_timers[kTimers];

ledc_channel_t ch(const Output& o) { return static_cast<ledc_channel_t>(o.channel); }

Status connect(const Output& o, uint32_t duty) {
  ledc_channel_config_t c = {};
  c.gpio_num = o.gpio;
  c.speed_mode = kMode;
  c.channel = ch(o);
  c.timer_sel = static_cast<ledc_timer_t>(o.timer);
  c.duty = duty;
  c.flags.output_invert = o.invert;
  esp_err_t e = ledc_channel_config(&c);
  if (e != ESP_OK) return Status::Error(err::kHwError, std::string("LEDC channel: ") + esp_err_to_name(e));
  return Status::Ok();
}

// A running timer at this frequency and resolution, or a new one.
Status take_timer(uint32_t freq_hz, int bits, int* out) {
  for (int t = 0; t < kTimers; ++t) {
    if (g_timers[t].users > 0 && g_timers[t].freq_hz == freq_hz && g_timers[t].bits == bits) {
      ++g_timers[t].users;
      *out = t;
      return Status::Ok();
    }
  }
  for (int t = 0; t < kTimers; ++t) {
    if (g_timers[t].users > 0) continue;
    ledc_timer_config_t c = {};
    c.speed_mode = kMode;
    c.duty_resolution = static_cast<ledc_timer_bit_t>(bits);
    c.timer_num = static_cast<ledc_timer_t>(t);
    c.freq_hz = freq_hz;
    c.clk_cfg = kClock;
    esp_err_t e = ledc_timer_config(&c);
    if (e != ESP_OK)
      return Status::Error(err::kHwError, "LEDC timer for " + std::to_string(freq_hz) + " Hz at " +
                                              std::to_string(bits) + " bit: " + esp_err_to_name(e));
    g_timers[t] = {freq_hz, bits, 1};
    *out = t;
    return Status::Ok();
  }
  return Status::Error(err::kHwError, "no free LEDC timer: at most " + std::to_string(kTimers) +
                                          " different PWM frequencies on one node");
}

void give_timer(int t) {
  if (--g_timers[t].users > 0) return;
  // Stopped and unconfigured, so its clock is free again.
  ledc_timer_pause(kMode, static_cast<ledc_timer_t>(t));
  ledc_timer_config_t c = {};
  c.speed_mode = kMode;
  c.timer_num = static_cast<ledc_timer_t>(t);
  c.deconfigure = true;
  esp_err_t e = ledc_timer_config(&c);
  if (e != ESP_OK) ESP_LOGW(TAG, "timer %d not released: %s", t, esp_err_to_name(e));
  g_timers[t] = {};
}

}  // namespace

Status attach(int gpio, uint32_t freq_hz, int bits, uint32_t duty, bool invert, Output* out) {
  int channel = -1;
  for (int c = 0; c < kChannels; ++c) {
    if (!(g_channels & (1u << c))) {
      channel = c;
      break;
    }
  }
  if (channel < 0)
    return Status::Error(err::kHwError, "no free LEDC channel: at most " + std::to_string(kChannels) +
                                            " PWM outputs and servos on one node");
  int timer = -1;
  Status s = take_timer(freq_hz, bits, &timer);
  if (!s.ok()) return s;
  Output o;
  o.channel = channel;
  o.timer = timer;
  o.bits = bits;
  o.gpio = gpio;
  o.invert = invert;
  s = connect(o, duty);
  if (!s.ok()) {
    give_timer(timer);
    return s;
  }
  g_channels |= uint8_t(1u << channel);
  *out = o;
  return Status::Ok();
}

Status reconnect(const Output& o, uint32_t duty) { return connect(o, duty); }

void detach(Output* o) {
  if (!o->attached()) return;
  ledc_stop(kMode, ch(*o), 0);
  g_channels &= uint8_t(~(1u << o->channel));
  give_timer(o->timer);
  *o = Output();
}

void set_duty(const Output& o, uint32_t duty) {
  if (!o.attached()) return;
  ledc_set_duty(kMode, ch(o), duty);
  ledc_update_duty(kMode, ch(o));
}

void set_level(const Output& o, int level) {
  if (o.attached()) ledc_stop(kMode, ch(o), level ? 1 : 0);
}

uint32_t clock_hz() {
  uint32_t hz = 0;
  esp_clk_tree_src_get_freq_hz(static_cast<soc_module_clk_t>(kClock), ESP_CLK_TREE_SRC_FREQ_PRECISION_CACHED, &hz);
  return hz;
}

}  // namespace wt::ledc
