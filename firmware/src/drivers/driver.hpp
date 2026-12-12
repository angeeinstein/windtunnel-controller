// Driver interface (node-firmware.md "Driver interface"). A driver instance is
// one configured component. Drivers never block without a timeout.
#pragma once

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>

#include "cJSON.h"
#include "config.hpp"
#include "esp_err.h"
#include "sample.hpp"
#include "status.hpp"

namespace wt {

class Driver;

// What a driver may ask for while it is being configured.
class Context {
 public:
  virtual ~Context() = default;
  // Registers the input channel "<component>.<channel>" and returns its ring.
  // `rate_hz` is the rate the channel is guaranteed to send at (the server
  // judges staleness by it); `peak_hz`, if higher, sizes the buffer for bursts.
  virtual SampleRing* add_input(const char* channel, double rate_hz, double peak_hz = 0) = 0;
  // The driver of an already configured component (for `uses` references).
  virtual Driver* component(const std::string& id) = 0;
};

enum class Health : uint8_t { Ok, Error, Stopped };
const char* health_name(Health h);

// Releases a pin: no input, no output, no pull resistors (high impedance).
// Used instead of gpio_reset_pin(), which turns the internal pull-up on and
// could switch on a MOSFET gate or relay driver wired to the pin.
void release_pin(int gpio);

// Installs the GPIO interrupt service that hx711 and pulse_counter share
// (once; later calls find it there and return ESP_OK). Call it before any
// gpio_config() with an interrupt type: the first GPIO interrupt call decides
// the core. It is allocated on the acquisition core, away from WiFi on the
// dual-core chips, and in IRAM, so the interrupts keep running while the
// flash is written (a config being saved, a firmware update); the handlers,
// and everything they call, must be in IRAM.
esp_err_t install_gpio_isr_service();

class Driver {
 public:
  virtual ~Driver() = default;

  // Reads params, claims hardware and registers channels. No samples yet.
  virtual Status configure(const ComponentConfig& cfg, Context& ctx) = 0;
  // Starts acquisition / output. A hardware failure here is reported as a
  // component error; the component stays configured and may recover.
  virtual Status start() { return Status::Ok(); }
  // Stops all activity and releases hardware. Must return within ~1 s.
  virtual void stop() {}

  // Polled drivers return their period; poll() then runs on the shared
  // acq_poll task (acquisition core). 0 = not polled. poll() runs outside the layer
  // lock, so it may overlap add_status() and health(): state they share must
  // be atomic. It never overlaps configure(), start() or stop().
  virtual int64_t poll_period_us() const { return 0; }
  virtual void poll(int64_t now_us) { (void)now_us; }

  // Driver actions (component.action). `result` is an object to fill.
  virtual Status action(const std::string& name, const Params& args, cJSON* result);

  // Actuators. set_output() takes an already limited value; it returns
  // false for an unknown channel. actuate() runs at 100 Hz on the acquisition core; it
  // schedules by `mono_us` (monotonic) and timestamps samples with `unix_us`,
  // which can step when the clock is set.
  virtual bool set_output(const std::string& channel, float value) {
    (void)channel;
    (void)value;
    return false;
  }
  virtual void actuate(int64_t mono_us, int64_t unix_us, float dt_s) {
    (void)mono_us;
    (void)unix_us;
    (void)dt_s;
  }
  virtual void failsafe(FailsafeAction action, float value) {
    (void)action;
    (void)value;
  }

  // A config that no longer has this component is about to be stored (and
  // then applied): drive the output now to what stop() leaves it at. For an
  // output that outlives the node's control (a GP8403 keeps its voltage
  // while the node restarts): should the node restart before stop(), the
  // stored config no longer names it, and nothing would set it again. Called
  // with both component locks held. False: it could not.
  virtual bool off_before_removal() { return true; }

  // Extra fields for this component in `state` / config.applied.
  virtual void add_status(cJSON* obj) const { (void)obj; }

  void set_id(const std::string& id) { id_ = id; }
  const std::string& id() const { return id_; }
  Health health() const { return health_.load(); }
  std::string error_msg() const;

 protected:
  // Health transitions; a transition to Error emits `component.error`.
  void report_ok();
  void report_error(const char* fmt, ...) __attribute__((format(printf, 2, 3)));
  void report_stopped() { health_ = Health::Stopped; }
  // Pushes a sample and wakes the batcher when the ring fills up.
  static void push(SampleRing* ring, const Sample& s);

  std::string id_;

 private:
  std::atomic<Health> health_{Health::Ok};
  mutable std::mutex err_mu_;
  std::string err_;
};

}  // namespace wt
