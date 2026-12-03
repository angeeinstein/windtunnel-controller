#include "safe_mode.hpp"

#include <mutex>
#include <string>

#include "boot_guard.hpp"
#include "clock.hpp"
#include "esp_attr.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "link.hpp"
#include "node_status.hpp"

namespace wt::safe_mode {
namespace {

const char* TAG = "safe_mode";

// Survives panics, watchdog, brownout and software resets (ESP-IDF restarts
// the chip by software after a brownout); garbage after power-on (boot_guard
// tells the two apart).
RTC_NOINIT_ATTR boot_guard::Record g_record;

std::mutex g_mu;       // g_record, g_active, g_reason, g_crashes, g_brownouts
bool g_active = false;
std::string g_reason;  // fixed when safe mode starts
uint32_t g_crashes = 0;
uint32_t g_brownouts = 0;

esp_timer_handle_t g_timer = nullptr;
int64_t g_session_since = 0;  // timer task only; 0 = no session

boot_guard::ResetKind classify(esp_reset_reason_t r) {
  using K = boot_guard::ResetKind;
  switch (r) {
    case ESP_RST_PANIC: return K::Panic;
    case ESP_RST_INT_WDT: return K::IntWdt;
    case ESP_RST_TASK_WDT: return K::TaskWdt;
    case ESP_RST_WDT: return K::OtherWdt;
    case ESP_RST_CPU_LOCKUP: return K::Panic;
    // Someone chose to restart the node, or it lost power: a fresh start.
    case ESP_RST_POWERON:
    case ESP_RST_EXT:
    case ESP_RST_SW:
    case ESP_RST_DEEPSLEEP:
    case ESP_RST_USB:
    case ESP_RST_JTAG: return K::Fresh;
    // A weak supply, or a servo or ESC that draws too much current at
    // start-up: counted apart from crashes, with a higher limit. The power
    // glitch detector of the ESP32-C5/C6 reports the same kind of dip.
    case ESP_RST_BROWNOUT:
    case ESP_RST_PWR_GLITCH: return K::Brownout;
    // A cause unknown: says nothing about the config, so the counts stay as they are.
    default: return K::Neutral;
  }
}

void stop_timer() {
  if (g_timer) esp_timer_stop(g_timer);
}

// Once a second while crashes or brownouts are counted. The stored config was
// applied at boot, so it has run for the whole uptime; a config applied later
// clears the counts itself (config_applied).
void check_stable(void*) {
  int64_t now = clock::mono_us();
  if (!link::in_session())
    g_session_since = 0;
  else if (g_session_since == 0)
    g_session_since = now;
  std::lock_guard<std::mutex> l(g_mu);
  if (g_active) return;  // a callback that was already waiting when safe mode began
  if (!boot_guard::stable(now, g_session_since ? now - g_session_since : 0)) return;
  ESP_LOGI(TAG, "the config has run stably: counts cleared (%u crashes, %u brownouts)",
           unsigned(boot_guard::crashes(g_record)), unsigned(boot_guard::brownouts(g_record)));
  boot_guard::clear(&g_record);
  stop_timer();
}

}  // namespace

void init() {
  std::lock_guard<std::mutex> l(g_mu);
  boot_guard::on_boot(&g_record, classify(esp_reset_reason()));
  if (boot_guard::crashes(g_record) == 0 && boot_guard::brownouts(g_record) == 0) return;
  ESP_LOGW(TAG, "%s", boot_guard::reason(g_record).c_str());
  esp_timer_create_args_t a = {};
  a.callback = check_stable;
  a.name = "boot_guard";
  if (esp_timer_create(&a, &g_timer) == ESP_OK)
    esp_timer_start_periodic(g_timer, 1000000);
  else
    g_timer = nullptr;
}

bool boot_loop() {
  std::lock_guard<std::mutex> l(g_mu);
  return boot_guard::boot_loop(g_record);
}

void enter() {
  {
    std::lock_guard<std::mutex> l(g_mu);
    g_active = true;
    g_crashes = boot_guard::crashes(g_record);
    g_brownouts = boot_guard::brownouts(g_record);
    g_reason = boot_guard::reason(g_record);
    stop_timer();  // nothing runs, so there is nothing to prove stable
    ESP_LOGE(TAG,
             "safe mode: %s, so the stored config is not applied (it stays stored). A config from the server "
             "(config.set, or welcome with a different config) ends safe mode; so does a restart (node.reboot).",
             g_reason.c_str());
  }
  status::mark_dirty();
}

bool active() {
  std::lock_guard<std::mutex> l(g_mu);
  return g_active;
}

void config_applied() {
  bool was_active;
  {
    std::lock_guard<std::mutex> l(g_mu);
    was_active = g_active;
    g_active = false;
    boot_guard::clear(&g_record);
    stop_timer();
  }
  if (was_active) {
    ESP_LOGI(TAG, "new config from the server: leaving safe mode");
    status::mark_dirty();
  }
}

cJSON* state_json() {
  std::lock_guard<std::mutex> l(g_mu);
  if (!g_active) return nullptr;
  cJSON* o = cJSON_CreateObject();
  cJSON_AddStringToObject(o, "reason", g_reason.c_str());
  cJSON_AddNumberToObject(o, "crashes", g_crashes);
  cJSON_AddNumberToObject(o, "brownouts", g_brownouts);
  return o;
}

}  // namespace wt::safe_mode
