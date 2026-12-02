// The component layer: driver instances built from the config, the shared
// polling task (acq_poll) and the layer lock. Applying a config rebuilds the
// changed components without a reboot.
#pragma once

#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "actuator.hpp"
#include "cJSON.h"
#include "config.hpp"
#include "driver.hpp"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

namespace wt::components {

struct Component {
  ComponentConfig cfg;
  std::unique_ptr<Driver> drv;
  std::unique_ptr<Lease> lease;  // actuators only
  std::string setup_error;       // configure() failed: the driver is not running
  int64_t next_poll_us = 0;
  // Effective sample rate of each input channel as configured (e.g. HX711 rate_hz / avg). Reported
  // in the status so the server knows when a channel's data is late.
  std::vector<std::pair<std::string, double>> rates;
  bool running() const { return drv && setup_error.empty(); }
};

void init();  // layer lock and the acq_poll task
// Builds the components of `cfg`. Running components whose own config is
// unchanged (and the components they use) keep running; the others are
// stopped and built anew.
void apply(const NodeConfig& cfg);
void stop_all();

// component.action; runs on the command worker.
Status action(const std::string& component, const std::string& action, const cJSON* args, cJSON* result);

// {"<id>": {"driver": .., "state": "ok|error|stopped|failsafe", "error": .., "rates": {"<channel>": Hz}, ...}}
cJSON* status_json();
bool has_problem();  // a component error or an active failsafe

// Holds the layer lock; the component list may only be used while held.
class Guard {
 public:
  explicit Guard(TickType_t wait);
  ~Guard();
  Guard(const Guard&) = delete;
  Guard& operator=(const Guard&) = delete;
  bool held() const { return held_; }
  std::vector<std::unique_ptr<Component>>& list();

 private:
  bool held_;
};

}  // namespace wt::components
