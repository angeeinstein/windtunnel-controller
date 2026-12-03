#include "sampler.hpp"

#include <algorithm>
#include <atomic>
#include <memory>
#include <vector>

#include "batch.hpp"
#include "clock.hpp"
#include "esp_log.h"
#include "esp_task_wdt.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "link.hpp"
#include "logfwd.hpp"
#include "tasks.hpp"

namespace wt::sampler {
namespace {

struct Channel {
  std::string name;
  std::unique_ptr<SampleRing> ring;
};

SemaphoreHandle_t g_mu;
std::vector<Channel> g_channels;  // guarded by g_mu
std::atomic<uint32_t> g_batch_ms{100};
std::atomic<bool> g_reset{true};
TaskHandle_t g_task = nullptr;

const char* TAG = "sampler";

void link_tx_task(void*) {
  esp_task_wdt_add(nullptr);
  uint32_t seq = 0;
  uint32_t skipped = 0;  // data messages not sent since the last one that was
  std::vector<ChannelSamples> batch;
  int64_t next = clock::mono_us();
  for (;;) {
    next += int64_t(g_batch_ms) * 1000;
    int64_t wait = next - clock::mono_us();
    if (wait < 0) {
      next = clock::mono_us();
      wait = 0;
    }
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait / 1000));
    esp_task_wdt_reset();

    link::flush_events();
    logfwd::flush();

    bool session = link::in_session();
    bool send = session && link::adopted();
    uint32_t drops = 0;
    batch.clear();
    xSemaphoreTake(g_mu, portMAX_DELAY);
    bool reset = g_reset.exchange(false);
    for (auto& ch : g_channels) {
      size_t n = ch.ring->size();
      uint32_t d = ch.ring->take_drops();
      if (!send || reset) {  // no receiver: discard
        Sample tmp[32];
        while (ch.ring->pop(tmp, 32) > 0) {
        }
        continue;
      }
      drops += d;
      if (n == 0) continue;
      batch.emplace_back();
      batch.back().name = ch.name;
      batch.back().samples.resize(n);
      batch.back().samples.resize(ch.ring->pop(batch.back().samples.data(), n));
    }
    xSemaphoreGive(g_mu);
    if (reset) {
      seq = 0;
      skipped = 0;
    }
    if (!send) continue;
    for (const std::string& m : encode_data(batch, &seq, drops, clock::unix_us())) {
      esp_task_wdt_reset();
      if (!link::send_data(m)) {
        ++skipped;  // its seq stays unused: the server counts it as dropped
      } else if (skipped) {
        ESP_LOGW(TAG, "%u data messages were skipped while the link was slow", unsigned(skipped));
        skipped = 0;
      }
    }
  }
}

}  // namespace

void init() {
  g_mu = xSemaphoreCreateMutex();
  xTaskCreatePinnedToCore(link_tx_task, "link_tx", 6144, nullptr, tasks::kPrioLinkTx, &g_task, tasks::kCoreNet);
}

SampleRing* add_channel(const std::string& name, size_t capacity) {
  xSemaphoreTake(g_mu, portMAX_DELAY);
  g_channels.push_back({name, std::unique_ptr<SampleRing>(new SampleRing(capacity))});
  SampleRing* r = g_channels.back().ring.get();
  xSemaphoreGive(g_mu);
  return r;
}

void remove_channels(const std::string& component) {
  std::string prefix = component + ".";
  xSemaphoreTake(g_mu, portMAX_DELAY);
  g_channels.erase(std::remove_if(g_channels.begin(), g_channels.end(),
                                  [&](const Channel& c) { return c.name.compare(0, prefix.size(), prefix) == 0; }),
                   g_channels.end());
  xSemaphoreGive(g_mu);
}

void clear_channels() {
  xSemaphoreTake(g_mu, portMAX_DELAY);
  g_channels.clear();
  xSemaphoreGive(g_mu);
}

void set_batch_ms(uint32_t ms) { g_batch_ms = ms; }
void session_start() { g_reset = true; }

void notify() {
  if (g_task) xTaskNotifyGive(g_task);
}

}  // namespace wt::sampler
