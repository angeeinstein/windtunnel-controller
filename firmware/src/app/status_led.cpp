#include "status_led.hpp"

#include "driver.hpp"
#include "driver/gpio.h"
#include "esp_log.h"
#include "sdkconfig.h"

#if CONFIG_WT_STATUS_LED_RGB
#include "ws2812.hpp"
#endif

namespace wt::status_led {
namespace {

[[maybe_unused]] const char* TAG = "status_led";

}  // namespace

#if CONFIG_WT_STATUS_LED_GPIO

namespace {
#if CONFIG_WT_STATUS_LED_ACTIVE_LOW
constexpr bool kActiveLow = true;
#else
constexpr bool kActiveLow = false;
#endif
constexpr gpio_num_t kPin = gpio_num_t(CONFIG_WT_STATUS_LED_PIN);
int level(Colour c) { return (!c.off() != kActiveLow) ? 1 : 0; }
}  // namespace

int gpio() { return CONFIG_WT_STATUS_LED_PIN; }
bool uses_rmt() { return false; }

void attach(Colour c) {
  gpio_set_level(kPin, level(c));  // level first, then drive
  gpio_config_t g = {};
  g.pin_bit_mask = 1ULL << kPin;
  g.mode = GPIO_MODE_OUTPUT;  // no pulls
  gpio_config(&g);
}

void detach() { release_pin(kPin); }  // floating, like any released pin (gpio_reset_pin would pull it up)

void show(Colour c) { gpio_set_level(kPin, level(c)); }

#elif CONFIG_WT_STATUS_LED_RGB

namespace {
ws2812::Strip g_strip;  // one LED
constexpr int kWaitMs = 5;  // a frame of one LED takes 0.3 ms
}  // namespace

int gpio() { return CONFIG_WT_STATUS_LED_PIN; }
bool uses_rmt() { return true; }

void attach(Colour c) {
  if (g_strip.is_open()) return;
  Status s = g_strip.open(CONFIG_WT_STATUS_LED_PIN, 1);
  if (!s.ok()) {
    ESP_LOGW(TAG, "cannot drive the RGB LED on GPIO %d: %s", CONFIG_WT_STATUS_LED_PIN, s.msg.c_str());
    return;
  }
  show(c);
}

void detach() {
  if (g_strip.is_open()) {
    // A WS2812 keeps its colour without data: switch it off before the pin goes.
    show(Colour{0, 0, 0});
    g_strip.wait(kWaitMs);
    g_strip.close();
  }
  release_pin(CONFIG_WT_STATUS_LED_PIN);
}

void show(Colour c) {
  if (!g_strip.is_open()) return;
  const uint8_t grb[3] = {c.g, c.r, c.b};  // the WS2812's byte order
  g_strip.wait(kWaitMs);
  g_strip.send(grb);
}

#else  // no status LED

int gpio() { return -1; }
bool uses_rmt() { return false; }
void attach(Colour) {}
void detach() {}
void show(Colour) {}

#endif

}  // namespace wt::status_led
