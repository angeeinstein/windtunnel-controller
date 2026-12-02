#include "actuate.hpp"

#include <atomic>
#include <cstring>
#include <string>

#include "clock.hpp"
#include "components.hpp"
#include "esp_log.h"
#include "esp_task_wdt.h"
#include "freertos/task.h"
#include "link.hpp"
#include "node_status.hpp"
#include "tasks.hpp"

namespace wt::actuate {
namespace {

const char* TAG = "actuate";
constexpr TickType_t kPeriod = pdMS_TO_TICKS(10);  // 100 Hz
std::atomic<bool> g_link_up{false};
int64_t g_last_warn = 0;

void warn_limited(const std::string& msg) {
  int64_t now = clock::mono_us();
  if (now - g_last_warn < 5000000) return;
  g_last_warn = now;
  ESP_LOGW(TAG, "%s", msg.c_str());
}

void actuate_task(void*) {
  esp_task_wdt_add(nullptr);
  TickType_t wake = xTaskGetTickCount();
  int64_t last = clock::mono_us();
  for (;;) {
    vTaskDelayUntil(&wake, kPeriod);
    esp_task_wdt_reset();
    components::Guard g(pdMS_TO_TICKS(5));
    if (!g.held()) continue;
    int64_t now = clock::mono_us();
    float dt = float(now - last) / 1e6f;
    last = now;
    bool link = g_link_up;
    for (auto& c : g.list()) {
      if (!c->running() || !c->lease) continue;
      FailsafeReason r = c->lease->check(now, link);
      if (r != FailsafeReason::None) {
        const FailsafeConfig& fs = c->cfg.failsafe;
        c->drv->failsafe(fs.action, float(fs.value));
        ESP_LOGW(TAG, "%s: failsafe '%s' (%s)", c->cfg.id.c_str(), failsafe_action_name(fs.action),
                 failsafe_reason_name(r));
        cJSON* d = cJSON_CreateObject();
        cJSON_AddStringToObject(d, "component", c->cfg.id.c_str());
        cJSON_AddStringToObject(d, "action", failsafe_action_name(fs.action));
        cJSON_AddStringToObject(d, "reason", failsafe_reason_name(r));
        if (fs.action == FailsafeAction::Value) cJSON_AddNumberToObject(d, "value", fs.value);
        link::post_event("actuator.failsafe", d);
        status::mark_dirty();
      }
      c->drv->actuate(now, clock::unix_us(), dt);
    }
  }
}

}  // namespace

void init() {
  xTaskCreatePinnedToCore(actuate_task, "actuate", 4096, nullptr, tasks::kPrioActuate, nullptr, tasks::kCoreAcq);
}

void handle_set(const cJSON* v) {
  int64_t now = clock::mono_us();
  components::Guard g(pdMS_TO_TICKS(20));
  if (!g.held()) {
    warn_limited("set dropped: component layer busy");
    return;
  }
  // Setpoints count only within a session. A `set` right behind `welcome`
  // reaches this task before the worker has begun the session; applied, it
  // would make the lease active while the link is still down, and the next
  // tick would put the actuator straight back into failsafe. The server
  // sends setpoints continuously, so the next one is applied.
  if (!g_link_up) {
    ESP_LOGD(TAG, "set ignored: the session has not started yet");
    return;
  }
  for (auto& c : g.list())
    if (c->lease) c->lease->on_keepalive(now);
  if (!cJSON_IsObject(v)) return;
  for (const cJSON* m = v->child; m; m = m->next) {
    const char* dot = std::strchr(m->string, '.');
    if (!dot || !cJSON_IsNumber(m)) {
      warn_limited(std::string("set: ignoring '") + m->string + "' (want \"<component>.<channel>\": number)");
      continue;
    }
    std::string comp(m->string, dot - m->string), channel(dot + 1);
    components::Component* target = nullptr;
    for (auto& c : g.list())
      if (c->cfg.id == comp) target = c.get();
    bool is_output = false;
    if (target)
      for (const auto& ch : target->cfg.spec->channels)
        if (ch.out && ch.name == channel) is_output = true;
    if (!target || !is_output || !target->running() || !target->lease) {
      warn_limited(std::string("set: '") + m->string + "' is not an output of a running component");
      continue;
    }
    bool was_failsafe = target->lease->state() == Lease::State::Failsafe;
    if (target->drv->set_output(channel, float(m->valuedouble))) {
      target->lease->on_setpoint(now);
      if (was_failsafe) {
        ESP_LOGI(TAG, "%s: setpoints resumed", comp.c_str());
        status::mark_dirty();
      }
    }
  }
}

void link_changed(bool up) { g_link_up = up; }

}  // namespace wt::actuate
