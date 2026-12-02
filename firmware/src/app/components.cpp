#include "components.hpp"

#include <algorithm>

#include "clock.hpp"
#include "esp_log.h"
#include "esp_task_wdt.h"
#include "freertos/task.h"
#include "link.hpp"
#include "node_status.hpp"
#include "registry.hpp"
#include "sampler.hpp"
#include "store.hpp"
#include "tasks.hpp"

namespace wt::components {
namespace {

const char* TAG = "components";
SemaphoreHandle_t g_lock;
std::vector<std::unique_ptr<Component>> g_list;  // guarded by g_lock
uint32_t g_batch_ms = 100;

class Ctx : public Context {
 public:
  Ctx(const std::string& id, Component* c) : id_(id), c_(c) {}
  SampleRing* add_input(const char* channel, double rate_hz) override {
    c_->rates.emplace_back(channel, rate_hz);
    return sampler::add_channel(id_ + "." + channel, ring_capacity(rate_hz, g_batch_ms));
  }
  Driver* component(const std::string& id) override {
    for (auto& c : g_list)
      if (c->cfg.id == id && c->running()) return c->drv.get();
    return nullptr;
  }

 private:
  std::string id_;
  Component* c_;
};

void stop_all_locked() {
  for (auto it = g_list.rbegin(); it != g_list.rend(); ++it)
    if ((*it)->drv) (*it)->drv->stop();
  g_list.clear();
  sampler::clear_channels();
}

void acq_poll_task(void*) {
  esp_task_wdt_add(nullptr);
  for (;;) {
    esp_task_wdt_reset();
    int64_t next = clock::mono_us() + 100000;
    {
      Guard g(pdMS_TO_TICKS(50));
      if (g.held()) {
        for (auto& c : g_list) {
          if (!c->running()) continue;
          int64_t period = c->drv->poll_period_us();
          if (period <= 0) continue;
          int64_t now = clock::mono_us();
          if (now >= c->next_poll_us) {
            c->drv->poll(clock::unix_us());
            c->next_poll_us += period;
            int64_t after = clock::mono_us();  // a poll can take long (I2C timeout)
            if (c->next_poll_us <= after) c->next_poll_us = after + period;  // fell behind: skip
          }
          next = std::min(next, c->next_poll_us);
        }
      }
    }
    // Clamp while still signed: a deadline in the past must not become a huge unsigned delay
    // (that would starve the task watchdog and reboot the node).
    int64_t wait_ms = std::clamp<int64_t>((next - clock::mono_us()) / 1000, 0, 100);
    vTaskDelay(std::max<TickType_t>(1, pdMS_TO_TICKS(wait_ms)));
  }
}

}  // namespace

Guard::Guard(TickType_t wait) : held_(xSemaphoreTake(g_lock, wait) == pdTRUE) {}
Guard::~Guard() {
  if (held_) xSemaphoreGive(g_lock);
}
std::vector<std::unique_ptr<Component>>& Guard::list() { return g_list; }

void init() {
  g_lock = xSemaphoreCreateMutex();
  xTaskCreatePinnedToCore(acq_poll_task, "acq_poll", 4096, nullptr, tasks::kPrioAcq, nullptr, tasks::kCoreAcq);
}

void apply(const NodeConfig& cfg) {
  xSemaphoreTake(g_lock, portMAX_DELAY);
  stop_all_locked();
  g_batch_ms = cfg.batch_ms;
  sampler::set_batch_ms(cfg.batch_ms);

  bool led_used = false;
  for (const auto& cc : cfg.components)
    for (const auto& p : cc.pins)
      if (p.second == status::led_gpio()) led_used = true;
  status::led_claimed_by_config(led_used);

  // Components that others refer to (buses) are configured first.
  std::vector<const ComponentConfig*> order;
  for (const auto& cc : cfg.components)
    if (cc.spec->uses.empty()) order.push_back(&cc);
  for (const auto& cc : cfg.components)
    if (!cc.spec->uses.empty()) order.push_back(&cc);

  int64_t now = clock::mono_us();
  for (const ComponentConfig* cc : order) {
    std::unique_ptr<Component> c(new Component);
    c->cfg = *cc;
    c->drv = registry::create(cc->driver);
    c->next_poll_us = now;
    if (!c->drv) {
      c->setup_error = "driver not built into this firmware";
    } else {
      c->drv->set_id(cc->id);
      Ctx ctx(cc->id, c.get());
      Status s = c->drv->configure(*cc, ctx);
      if (!s.ok()) {
        c->setup_error = s.msg;
        c->drv->stop();
      } else if (cc->spec->has_outputs()) {
        c->lease.reset(new Lease(cc->failsafe.timeout_ms));
      }
    }
    if (!c->setup_error.empty()) {
      ESP_LOGE(TAG, "%s (%s): %s", cc->id.c_str(), cc->driver.c_str(), c->setup_error.c_str());
      cJSON* d = cJSON_CreateObject();
      cJSON_AddStringToObject(d, "component", cc->id.c_str());
      cJSON_AddStringToObject(d, "msg", c->setup_error.c_str());
      link::post_event("component.error", d);
    }
    g_list.push_back(std::move(c));
  }
  for (auto& c : g_list) {
    if (!c->running()) continue;
    Status s = c->drv->start();
    if (!s.ok()) ESP_LOGW(TAG, "%s: start: %s", c->cfg.id.c_str(), s.msg.c_str());
  }
  std::vector<std::string> ids;
  for (const auto& cc : cfg.components) ids.push_back(cc.id);
  xSemaphoreGive(g_lock);
  store::keep_offsets_of(ids);
  ESP_LOGI(TAG, "%u component(s) running", unsigned(cfg.components.size()));
  status::mark_dirty();
}

void stop_all() {
  xSemaphoreTake(g_lock, portMAX_DELAY);
  stop_all_locked();
  xSemaphoreGive(g_lock);
  status::led_claimed_by_config(false);
}

Status action(const std::string& component, const std::string& action, const cJSON* args, cJSON* result) {
  // Actions run on the command worker, which is also the only task that
  // applies configs, so the component cannot disappear meanwhile. The layer
  // lock is not held: actions wait for samples from the acquisition tasks.
  Component* comp = nullptr;
  {
    Guard g(pdMS_TO_TICKS(1000));
    if (!g.held()) return Status::Error(err::kBusy, "component layer is busy");
    for (auto& c : g_list)
      if (c->cfg.id == component) comp = c.get();
  }
  if (!comp) return Status::Error(err::kInvalidArgs, "no component '" + component + "'");
  const ActionSpec* spec = comp->cfg.spec->action(action);
  if (!spec) return Status::Error(err::kUnsupported, comp->cfg.driver + " has no action '" + action + "'");
  if (!comp->running()) return Status::Error(err::kHwError, "component is not running: " + comp->setup_error);
  Params p;
  std::string e, name;
  if (!parse_params(spec->args, args, &p, &e, &name)) return Status::Error(err::kInvalidArgs, e);
  return comp->drv->action(action, p, result);
}

cJSON* status_json() {
  cJSON* o = cJSON_CreateObject();
  Guard g(pdMS_TO_TICKS(100));
  if (!g.held()) return o;
  for (auto& c : g_list) {
    cJSON* s = cJSON_AddObjectToObject(o, c->cfg.id.c_str());
    cJSON_AddStringToObject(s, "driver", c->cfg.driver.c_str());
    if (!c->running()) {
      cJSON_AddStringToObject(s, "state", "error");
      cJSON_AddStringToObject(s, "error", c->setup_error.c_str());
      continue;
    }
    bool fs = c->lease && c->lease->state() == Lease::State::Failsafe;
    Health h = c->drv->health();
    cJSON_AddStringToObject(s, "state", fs && h == Health::Ok ? "failsafe" : health_name(h));
    if (h == Health::Error) cJSON_AddStringToObject(s, "error", c->drv->error_msg().c_str());
    if (c->lease) {
      static const char* kLease[] = {"idle", "active", "failsafe"};
      cJSON_AddStringToObject(s, "lease", kLease[int(c->lease->state())]);
    }
    if (!c->rates.empty()) {
      cJSON* r = cJSON_AddObjectToObject(s, "rates");
      for (const auto& [name, hz] : c->rates) cJSON_AddNumberToObject(r, name.c_str(), hz);
    }
    c->drv->add_status(s);
  }
  return o;
}

bool has_problem() {
  Guard g(pdMS_TO_TICKS(20));
  if (!g.held()) return false;
  for (auto& c : g_list) {
    if (!c->running() || c->drv->health() == Health::Error) return true;
    if (c->lease && c->lease->state() == Lease::State::Failsafe) return true;
  }
  return false;
}

}  // namespace wt::components
