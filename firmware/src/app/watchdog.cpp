#include "watchdog.hpp"

#include "clock.hpp"
#include "esp_log.h"
#include "esp_timer.h"

namespace wt::watchdog {
namespace {

const char* TAG = "watchdog";
constexpr int kMaxWatches = 4;
std::atomic<Watch*> g_watches[kMaxWatches];  // filled at start-up, never emptied
esp_timer_handle_t g_timer = nullptr;

void tick_all(void*) {
  int64_t now = clock::mono_us();
  for (auto& w : g_watches)
    if (Watch* p = w.load()) p->tick(now);
}

bool start_timer() {
  if (g_timer) return true;
  esp_timer_create_args_t a = {};
  a.callback = tick_all;
  a.name = "watchdog";
  if (esp_timer_create(&a, &g_timer) != ESP_OK) {
    g_timer = nullptr;
    return false;
  }
  if (esp_timer_start_periodic(g_timer, 1000000) != ESP_OK) {
    esp_timer_delete(g_timer);
    g_timer = nullptr;
    return false;
  }
  return true;
}

}  // namespace

Watch::Watch(const char* name, int timeout_s) : name_(name), timeout_s_(timeout_s) {
  feed();
  if (!start_timer()) {
    ESP_LOGE(TAG, "%s: cannot start the watchdog timer; this task is not watched", name);
    return;
  }
  esp_err_t e = esp_task_wdt_add_user(name, &user_);
  if (e != ESP_OK) {
    user_ = nullptr;
    ESP_LOGE(TAG, "%s: cannot add a task watchdog user (%s); this task is not watched", name, esp_err_to_name(e));
    return;
  }
  for (auto& w : g_watches) {
    Watch* none = nullptr;
    if (w.compare_exchange_strong(none, this)) return;
  }
  esp_task_wdt_delete_user(user_);
  user_ = nullptr;
  ESP_LOGE(TAG, "%s: more than %d watched tasks; this one is not watched", name, kMaxWatches);
}

void Watch::allow(int seconds) { deadline_us_ = clock::mono_us() + int64_t(seconds) * 1000000; }

void Watch::tick(int64_t now_us) {
  if (now_us <= deadline_us_.load()) {
    if (late_) ESP_LOGW(TAG, "task '%s' is running again", name_);
    late_ = false;
    esp_task_wdt_reset_user(user_);
    return;
  }
  if (!late_)
    ESP_LOGE(TAG, "task '%s' has not checked in within its time limit: the task watchdog restarts the node", name_);
  late_ = true;
}

}  // namespace wt::watchdog
