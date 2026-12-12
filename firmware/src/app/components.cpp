#include "components.hpp"

#include <algorithm>
#include <atomic>
#include <set>

#include "clock.hpp"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "freertos/task.h"
#include "link.hpp"
#include "node_status.hpp"
#include "registry.hpp"
#include "sampler.hpp"
#include "tasks.hpp"

namespace wt::components {
namespace {

const char* TAG = "components";
SemaphoreHandle_t g_lock;       // the layer lock (components.hpp)
SemaphoreHandle_t g_poll_lock;  // held by acq_poll while it polls
// Changed only with both locks held (the poll lock first); read with either.
std::vector<std::unique_ptr<Component>> g_list;
uint32_t g_batch_ms = 100;

class Ctx : public Context {
 public:
  Ctx(const std::string& id, Component* c) : id_(id), c_(c) {}
  SampleRing* add_input(const char* channel, double rate_hz, double peak_hz) override {
    c_->rates.emplace_back(channel, rate_hz);
    return sampler::add_channel(id_ + "." + channel, ring_capacity(std::max(rate_hz, peak_hz), g_batch_ms));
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
    // Only the poll lock: the layer lock stays free for setpoints, keepalives
    // and the failsafe checks, however long a poll takes. The list and its
    // drivers cannot change meanwhile (apply and stop_all wait for this lock).
    if (xSemaphoreTake(g_poll_lock, pdMS_TO_TICKS(50)) == pdTRUE) {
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
      xSemaphoreGive(g_poll_lock);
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
  g_poll_lock = xSemaphoreCreateMutex();
  xTaskCreatePinnedToCore(acq_poll_task, "acq_poll", 4096, nullptr, tasks::kPrioAcq, nullptr, tasks::kCoreAcq);
}

void apply(const NodeConfig& cfg) {
  // Waits for a poll in progress to end (the drivers' timeouts bound it)
  // without holding the layer lock meanwhile.
  xSemaphoreTake(g_poll_lock, portMAX_DELAY);
  xSemaphoreTake(g_lock, portMAX_DELAY);

  // Components whose own config is unchanged keep running: an actuator keeps
  // its output and lease, an input its samples. One that uses a rebuilt
  // component is rebuilt too (it holds a pointer to it). A new batch_ms
  // changes every buffer size, so then all are rebuilt.
  std::set<std::string> keep;
  if (cfg.batch_ms == g_batch_ms) {
    for (const auto& cc : cfg.components)
      for (const auto& c : g_list)
        if (c->running() && c->cfg == cc) keep.insert(cc.id);
    for (bool again = true; again;) {
      again = false;
      for (const auto& cc : cfg.components)
        for (const auto& u : cc.uses)
          if (keep.count(cc.id) && !keep.count(u.second)) {
            keep.erase(cc.id);
            again = true;
          }
    }
  }
  // Stop the others, users before the buses they use (the list has buses first).
  for (auto it = g_list.rbegin(); it != g_list.rend(); ++it) {
    if (keep.count((*it)->cfg.id)) continue;
    if ((*it)->drv) (*it)->drv->stop();
    sampler::remove_channels((*it)->cfg.id);
  }
  g_list.erase(std::remove_if(g_list.begin(), g_list.end(),
                              [&](const std::unique_ptr<Component>& c) { return !keep.count(c->cfg.id); }),
               g_list.end());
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
  std::vector<Component*> started;
  for (const ComponentConfig* cc : order) {
    if (keep.count(cc->id)) continue;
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
    started.push_back(c.get());
    g_list.push_back(std::move(c));
  }
  for (Component* c : started) {
    if (!c->running()) continue;
    Status s = c->drv->start();
    if (!s.ok()) ESP_LOGW(TAG, "%s: start: %s", c->cfg.id.c_str(), s.msg.c_str());
  }
  xSemaphoreGive(g_lock);
  xSemaphoreGive(g_poll_lock);
  ESP_LOGI(TAG, "%u component(s): %u kept running, %u (re)started", unsigned(cfg.components.size()),
           unsigned(keep.size()), unsigned(started.size()));
  status::mark_dirty();
}

std::vector<gp8403::BootBus> off_removed_dacs(const std::vector<gp8403::BootBus>& outs,
                                              std::vector<gp8403::BootBus>* failed) {
  xSemaphoreTake(g_poll_lock, portMAX_DELAY);
  xSemaphoreTake(g_lock, portMAX_DELAY);
  auto pin = [](const Component& c, const char* name) {
    auto it = c.cfg.pins.find(name);
    return it == c.cfg.pins.end() ? -1 : it->second;
  };
  std::vector<gp8403::BootBus> rest;
  for (const gp8403::BootBus& b : outs) {
    gp8403::BootBus r = b, bad = b;
    r.outputs.clear();
    bad.outputs.clear();
    for (const gp8403::BootOutput& o : b.outputs) {
      bool found = false;
      for (auto& c : g_list) {
        if (c->cfg.driver != "gp8403" || !c->running() || c->cfg.params.integer("address") != o.address ||
            c->cfg.params.integer("output") != o.output)
          continue;
        auto use = c->cfg.uses.find("bus");
        for (auto& bus : g_list)
          if (use != c->cfg.uses.end() && bus->cfg.id == use->second && pin(*bus, "sda") == b.sda &&
              pin(*bus, "scl") == b.scl)
            found = true;
        if (!found) continue;
        if (!c->drv->off_before_removal()) {
          ESP_LOGE(TAG, "%s: could not set its output to 0 V before the new config", c->cfg.id.c_str());
          bad.outputs.push_back(o);
        }
        break;
      }
      if (!found) r.outputs.push_back(o);
    }
    if (!bad.outputs.empty()) failed->push_back(bad);
    if (r.outputs.empty()) continue;
    // Not driven by a running component (in safe mode none runs): through a
    // bus of the caller's own, unless a running component uses those pins.
    bool pins_used = false;
    for (auto& c : g_list)
      if (c->running())
        for (const auto& p : c->cfg.pins)
          if (p.second == b.sda || p.second == b.scl) pins_used = true;
    if (pins_used) {
      ESP_LOGE(TAG, "GP8403 outputs on SDA %d / SCL %d not set to 0 V before the new config: their pins are in use",
               b.sda, b.scl);
      failed->push_back(r);
    } else
      rest.push_back(r);
  }
  xSemaphoreGive(g_lock);
  xSemaphoreGive(g_poll_lock);
  return rest;
}

namespace {
void restart_task(void*) {
  stop_all();
  esp_restart();
}
}  // namespace

void restart(const char* why) {
  static std::atomic<bool> started{false};
  if (started.exchange(true)) return;
  ESP_LOGW(TAG, "restarting (%s): stopping the components first", why);
  // Should stopping hang, the node restarts anyway.
  static esp_timer_handle_t fallback = nullptr;
  esp_timer_create_args_t a = {};
  a.callback = [](void*) { esp_restart(); };
  a.name = "restart";
  if (esp_timer_create(&a, &fallback) == ESP_OK) esp_timer_start_once(fallback, kRestartFallbackUs);
  if (xTaskCreatePinnedToCore(restart_task, "restart", 4096, nullptr, tasks::kPrioActuate, nullptr, tasks::kCoreAcq) !=
      pdPASS)
    esp_restart();
}

void stop_all() {
  xSemaphoreTake(g_poll_lock, portMAX_DELAY);
  xSemaphoreTake(g_lock, portMAX_DELAY);
  stop_all_locked();
  xSemaphoreGive(g_lock);
  xSemaphoreGive(g_poll_lock);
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
