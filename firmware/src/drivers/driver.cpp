#include "driver.hpp"

#include <cstdarg>
#include <cstdio>

#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_private/esp_gpio_reserve.h"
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

void release_pin(int gpio) {
  gpio_config_t c = {};
  c.pin_bit_mask = 1ULL << gpio;
  c.mode = GPIO_MODE_DISABLE;  // pulls and interrupt off
  gpio_config(&c);
  esp_gpio_revoke(1ULL << gpio);  // LEDC reserves the pins it drives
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

}  // namespace wt
