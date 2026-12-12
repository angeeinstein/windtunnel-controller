// The component layer: driver instances built from the config, the shared
// polling task (acq_poll) and its two locks. Applying a config rebuilds the
// changed components without a reboot.
//
// Locks:
//  * the layer lock (Guard): leases, actuator outputs and the status of the
//    components; actuate, setpoints and `state` take it, each only briefly;
//  * the poll lock: acq_poll holds it while it polls the drivers. A poll can
//    take long (an I2C timeout on a stuck bus), so it does not hold up
//    setpoints, keepalives and the failsafe checks.
// apply() and stop_all() take both (the poll lock first), so the component
// list and its drivers change only while neither a poll nor a layer-lock
// holder uses them. Either lock is therefore enough to read the list.
#pragma once

#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "actuator.hpp"
#include "cJSON.h"
#include "config.hpp"
#include "driver.hpp"
#include "gp8403.hpp"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

namespace wt::components {

struct Component {
  ComponentConfig cfg;
  std::unique_ptr<Driver> drv;
  std::unique_ptr<Lease> lease;  // actuators only
  std::string setup_error;       // configure() failed: the driver is not running
  int64_t next_poll_us = 0;      // acq_poll only (under the poll lock)
  // Effective sample rate of each input channel as configured (e.g. HX711 rate_hz / avg). Reported
  // in the status so the server knows when a channel's data is late.
  std::vector<std::pair<std::string, double>> rates;
  bool running() const { return drv && setup_error.empty(); }
};

void init();  // the locks and the acq_poll task
// Builds the components of `cfg`. Running components whose own config is
// unchanged (and the components they use) keep running; the others are
// stopped and built anew.
void apply(const NodeConfig& cfg);
void stop_all();

// Restarts the node, stopping every component first, so each output goes to
// its stopped state at once (a GP8403 to 0 V) rather than after the restart.
// Runs in a task of its own and returns at once, so any task may call it,
// an esp_timer callback too; later calls do nothing. Should stopping hang,
// the node restarts after kRestartFallbackUs anyway.
constexpr int64_t kRestartFallbackUs = 2000000;
void restart(const char* why);

// A new config is about to be stored that no longer names the GP8403
// outputs `outs` (gp8403::removed_outputs): each running component that
// drives one sets it to 0 V now (Driver::off_before_removal). Returns the
// outputs no running component drives and whose bus pins no running
// component uses (in safe mode, all): the caller sets those through a bus of
// its own (config_service). Adds to *failed those it could not set: the
// component's write failed, or no component drives it and its pins are in
// use.
std::vector<gp8403::BootBus> off_removed_dacs(const std::vector<gp8403::BootBus>& outs,
                                              std::vector<gp8403::BootBus>* failed);

// component.action; runs on the command worker.
Status action(const std::string& component, const std::string& action, const cJSON* args, cJSON* result);

// {"<id>": {"driver": .., "state": "ok|error|stopped|failsafe", "error": .., "rates": {"<channel>": Hz}, ...}}
cJSON* status_json();
bool has_problem();  // a component error or an active failsafe

// Holds the layer lock; the component list may only be used while held.
// A driver's poll() may run meanwhile (on acq_poll, without this lock), so
// what a polled driver shares with its other methods must be atomic.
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
