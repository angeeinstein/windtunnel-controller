#include "node_status.hpp"

#include <atomic>
#include <mutex>

#include "clock.hpp"
#include "components.hpp"
#include "config_service.hpp"
#include "driver.hpp"
#include "driver/gpio.h"
#include "esp_heap_caps.h"
#include "esp_task_wdt.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "json_fmt.hpp"
#include "link.hpp"
#include "net.hpp"
#include "ota.hpp"
#include "safe_mode.hpp"
#include "sdkconfig.h"
#include "tasks.hpp"
#include "timesync.hpp"

namespace wt::status {
namespace {

enum class Pattern { FastBlink, DoubleBlink, SlowPulse, Solid, RapidFlash, ShortLong };

// On/off durations in ms, starting with "on". {0} = solid.
struct Steps {
  int n;
  int ms[4];
};
const Steps kSteps[] = {
    {2, {100, 100}},             // FastBlink: connecting to WiFi
    {4, {100, 150, 100, 650}},   // DoubleBlink: WiFi ok, server not connected
    {2, {150, 1850}},            // SlowPulse: connected, adopted, running
    {1, {0}},                    // Solid: not adopted
    {2, {50, 50}},               // RapidFlash: node.identify
    {4, {150, 250, 600, 500}},   // ShortLong: component error, failsafe or safe mode
};

#ifdef CONFIG_WT_STATUS_LED_ACTIVE_LOW
constexpr bool kLedActiveLow = true;
#else
constexpr bool kLedActiveLow = false;
#endif

constexpr int kTickMs = 10;
constexpr int64_t kStateEveryUs = 5000000;
constexpr int64_t kStateMinGapUs = 250000;

int g_led = -1;
// The LED pin may be handed to a component (gpio_out on GPIO 2, say). The
// status task checks and writes under this lock, and the hand-over takes it,
// so once led_enable(false) has returned the status task no longer touches
// the pin.
std::mutex g_led_mu;
bool g_led_enabled = false;  // guarded by g_led_mu
bool g_led_on = false;       // guarded by g_led_mu
std::atomic<bool> g_dirty{true};
std::atomic<int64_t> g_identify_until{0};

int led_level(bool on) { return (on != kLedActiveLow) ? 1 : 0; }

void led_set(bool on) {
  std::lock_guard<std::mutex> l(g_led_mu);
  g_led_on = on;
  if (g_led_enabled) gpio_set_level(gpio_num_t(g_led), led_level(on));
}

void led_enable(bool en) {
  if (g_led < 0) return;
  std::lock_guard<std::mutex> l(g_led_mu);
  if (en && !g_led_enabled) {
    gpio_set_level(gpio_num_t(g_led), led_level(g_led_on));  // level first, then drive
    gpio_config_t c = {};
    c.pin_bit_mask = 1ULL << g_led;
    c.mode = GPIO_MODE_OUTPUT;  // no pulls
    gpio_config(&c);
    g_led_enabled = true;
  } else if (!en && g_led_enabled) {
    g_led_enabled = false;
    release_pin(g_led);  // floating, like any released pin (gpio_reset_pin would pull it up)
  }
}

Pattern current_pattern() {
  if (clock::mono_us() < g_identify_until) return Pattern::RapidFlash;
  if (!net::up()) return Pattern::FastBlink;
  if (!link::in_session()) return Pattern::DoubleBlink;
  if (components::has_problem() || safe_mode::active()) return Pattern::ShortLong;
  if (!link::adopted()) return Pattern::Solid;
  return Pattern::SlowPulse;
}

std::string state_json() {
  cJSON* s = cJSON_CreateObject();
  cJSON_AddStringToObject(s, "t", "state");
  cJSON_AddNumberToObject(s, "ts", double(clock::unix_us()));
  cJSON_AddNumberToObject(s, "uptime_s", double(clock::mono_us() / 1000000));
  cJSON_AddNumberToObject(s, "heap_free", heap_caps_get_free_size(MALLOC_CAP_DEFAULT));
  cJSON_AddNumberToObject(s, "heap_min", heap_caps_get_minimum_free_size(MALLOC_CAP_DEFAULT));
  cJSON_AddNumberToObject(s, "rssi", net::rssi());
  cJSON_AddBoolToObject(s, "time_synced", timesync::synced());
  cJSON_AddStringToObject(s, "time_source", timesync::source());
  cJSON_AddNumberToObject(s, "time_offset_us", double(timesync::last_offset_us()));
  std::string h = config_service::hash();
  if (h.empty())
    cJSON_AddNullToObject(s, "config_hash");
  else
    cJSON_AddStringToObject(s, "config_hash", h.c_str());
  cJSON_AddBoolToObject(s, "adopted", link::adopted());
  cJSON_AddStringToObject(s, "ota", ota::image_state());
  cJSON_AddBoolToObject(s, "problem", components::has_problem() || safe_mode::active());
  if (cJSON* sm = safe_mode::state_json()) cJSON_AddItemToObject(s, "safe_mode", sm);  // absent when not in safe mode
  cJSON_AddItemToObject(s, "components", components::status_json());
  char* p = cJSON_PrintUnformatted(s);
  std::string out = p ? p : "";
  cJSON_free(p);
  cJSON_Delete(s);
  return out;
}

void status_task(void*) {
  esp_task_wdt_add(nullptr);
  Pattern pat = Pattern::FastBlink;
  int step = 0, left_ms = 0;
  int64_t last_state = 0;
  int pattern_check = 0;
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(kTickMs));
    esp_task_wdt_reset();

    if (--pattern_check <= 0) {  // re-evaluate 10x per second
      pattern_check = 10;
      Pattern p = current_pattern();
      if (p != pat) {
        pat = p;
        step = 0;
        left_ms = 0;
      }
    }
    const Steps& st = kSteps[int(pat)];
    if (st.ms[0] == 0) {
      led_set(true);
    } else {
      left_ms -= kTickMs;
      if (left_ms <= 0) {
        step = (step + 1) % st.n;
        left_ms = st.ms[step];
        led_set(step % 2 == 0);
      }
    }

    int64_t now = clock::mono_us();
    bool due = now - last_state >= kStateEveryUs || (g_dirty && now - last_state >= kStateMinGapUs);
    if (due && link::in_session()) {
      g_dirty = false;
      last_state = now;
      link::send(state_json());
    }
  }
}

}  // namespace

void init(int led_gpio) {
  g_led = led_gpio;
  led_enable(true);
  xTaskCreatePinnedToCore(status_task, "status", 4096, nullptr, tasks::kPrioStatus, nullptr, tasks::kCoreNet);
}

int led_gpio() { return g_led; }
void led_claimed_by_config(bool claimed) { led_enable(!claimed); }

void identify(int seconds) {
  g_identify_until = clock::mono_us() + int64_t(seconds) * 1000000;
}

void mark_dirty() { g_dirty = true; }

}  // namespace wt::status
