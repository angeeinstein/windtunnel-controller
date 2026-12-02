#include "driver.hpp"

#include <cstdarg>
#include <cstdio>

#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "link.hpp"
#include "sampler.hpp"
#include "node_status.hpp"

namespace wt {

static const char* TAG = "driver";

const char* health_name(Health h) {
  switch (h) {
    case Health::Ok: return "ok";
    case Health::Error: return "error";
    case Health::Stopped: return "stopped";
  }
  return "?";
}

Status Driver::action(const std::string& name, const Params& args, cJSON* result) {
  (void)args;
  (void)result;
  return Status::Error(err::kUnsupported, "no action '" + name + "'");
}

std::string Driver::error_msg() const {
  std::lock_guard<std::mutex> l(err_mu_);
  return health_ == Health::Error ? err_ : std::string();
}

void Driver::report_ok() {
  if (health_.exchange(Health::Ok) != Health::Ok) {
    ESP_LOGI(TAG, "%s: recovered", id_.c_str());
    status::mark_dirty();
  }
}

void Driver::report_error(const char* fmt, ...) {
  char buf[128];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof buf, fmt, ap);
  va_end(ap);
  {
    std::lock_guard<std::mutex> l(err_mu_);
    err_ = buf;
  }
  if (health_.exchange(Health::Error) != Health::Error) {
    ESP_LOGW(TAG, "%s: %s", id_.c_str(), buf);
    cJSON* d = cJSON_CreateObject();
    cJSON_AddStringToObject(d, "component", id_.c_str());
    cJSON_AddStringToObject(d, "msg", buf);
    link::post_event("component.error", d);
    status::mark_dirty();
  }
}

void Driver::push(SampleRing* ring, const Sample& s) {
  if (!ring) return;
  ring->push(s);
  if (ring->size() * 4 >= ring->capacity() * 3) sampler::notify();
}

// ---------------------------------------------------------------------------

struct SampleCollector::Impl {
  portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
  SemaphoreHandle_t done = xSemaphoreCreateBinary();
  int want = 0;
  int have = 0;
  double sum = 0;
};

SampleCollector::SampleCollector() : impl_(new Impl) {}
SampleCollector::~SampleCollector() { vSemaphoreDelete(impl_->done); }

bool SampleCollector::collect(int n, uint32_t timeout_ms, double* mean) {
  xSemaphoreTake(impl_->done, 0);
  taskENTER_CRITICAL(&impl_->mux);
  impl_->want = n;
  impl_->have = 0;
  impl_->sum = 0;
  taskEXIT_CRITICAL(&impl_->mux);
  bool ok = xSemaphoreTake(impl_->done, pdMS_TO_TICKS(timeout_ms)) == pdTRUE;
  taskENTER_CRITICAL(&impl_->mux);
  if (ok) *mean = impl_->sum / impl_->have;
  impl_->want = 0;
  taskEXIT_CRITICAL(&impl_->mux);
  return ok;
}

void SampleCollector::feed(double v) {
  bool finished = false;
  taskENTER_CRITICAL(&impl_->mux);
  if (impl_->want > 0 && impl_->have < impl_->want) {
    impl_->sum += v;
    finished = ++impl_->have == impl_->want;
  }
  taskEXIT_CRITICAL(&impl_->mux);
  if (finished) xSemaphoreGive(impl_->done);
}

}  // namespace wt
