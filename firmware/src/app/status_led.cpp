#include "status_led.hpp"

#include "driver.hpp"
#include "driver/gpio.h"
#include "esp_log.h"
#include "sdkconfig.h"

#if CONFIG_WT_STATUS_LED_RGB
#include "led_strip.h"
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
led_strip_handle_t g_strip = nullptr;
}  // namespace

int gpio() { return CONFIG_WT_STATUS_LED_PIN; }

void attach(Colour c) {
  if (g_strip) return;
  led_strip_config_t sc = {};
  sc.strip_gpio_num = CONFIG_WT_STATUS_LED_PIN;
  sc.max_leds = 1;
  sc.led_model = LED_MODEL_WS2812;
  sc.color_component_format = LED_STRIP_COLOR_COMPONENT_FMT_GRB;
  led_strip_rmt_config_t rc = {};
  rc.clk_src = RMT_CLK_SRC_DEFAULT;
  rc.resolution_hz = 10 * 1000 * 1000;  // 0.1 us steps for the WS2812 timing
  esp_err_t e = led_strip_new_rmt_device(&sc, &rc, &g_strip);
  if (e != ESP_OK) {
    g_strip = nullptr;
    ESP_LOGW(TAG, "cannot drive the RGB LED on GPIO %d: %s", CONFIG_WT_STATUS_LED_PIN, esp_err_to_name(e));
    return;
  }
  show(c);
}

void detach() {
  if (g_strip) {
    // A WS2812 keeps its colour without data: switch it off before the pin goes.
    led_strip_clear(g_strip);
    led_strip_del(g_strip);
    g_strip = nullptr;
  }
  release_pin(CONFIG_WT_STATUS_LED_PIN);
}

void show(Colour c) {
  if (!g_strip) return;
  led_strip_set_pixel(g_strip, 0, c.r, c.g, c.b);
  led_strip_refresh(g_strip);
}

#else  // no status LED

int gpio() { return -1; }
void attach(Colour) {}
void detach() {}
void show(Colour) {}

#endif

}  // namespace wt::status_led
