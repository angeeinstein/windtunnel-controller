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
#include "sample.hpp"
#include "status.hpp"

namespace wt {

class Driver;

// What a driver may ask for while it is being configured.
class Context {
 public:
  virtual ~Context() = default;
  // Registers the input channel "<component>.<channel>" and returns its ring.
  virtual SampleRing* add_input(const char* channel, double rate_hz) = 0;
  // The driver of an already configured component (for `uses` references).
  virtual Driver* component(const std::string& id) = 0;
};

enum class Health : uint8_t { Ok, Error, Stopped };
const char* health_name(Health h);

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
  // acq_poll task (core 1). 0 = not polled.
  virtual int64_t poll_period_us() const { return 0; }
  virtual void poll(int64_t now_us) { (void)now_us; }

  // Driver actions (component.action). `result` is an object to fill.
  virtual Status action(const std::string& name, const Params& args, cJSON* result);

  // Actuators. set_output() takes an already limited value; it returns
  // false for an unknown channel. actuate() runs at 100 Hz on core 1.
  virtual bool set_output(const std::string& channel, float value) {
    (void)channel;
    (void)value;
    return false;
  }
  virtual void actuate(int64_t now_us, float dt_s) {
    (void)now_us;
    (void)dt_s;
  }
  virtual void failsafe(FailsafeAction action, float value) {
    (void)action;
    (void)value;
  }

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

// Waits for N samples from an acquisition task (tare / zero actions).
class SampleCollector {
 public:
  SampleCollector();
  ~SampleCollector();
  // Called by the action handler: collect n samples, wait up to timeout_ms.
  bool collect(int n, uint32_t timeout_ms, double* mean);
  // Called by the acquisition task for every valid raw value.
  void feed(double v);

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

}  // namespace wt
