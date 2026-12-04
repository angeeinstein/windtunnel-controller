// ams AS5600 / AS5600L magnetic angle sensor (the model's real angle). Polled
// on acq_poll: the magnet status, then `avg` raw angles back to back,
// averaged across the 0/360 wrap (core/as5600.hpp).
//
// The magnet decides whether a reading counts: none found gives `null`
// samples (sensor error); a field too weak or too strong still gives the
// angle, flagged out of range. Each makes the component report it in plain
// words until the magnet is right. A chip that does not answer is retried as
// I2cRetry describes.
#include <cstdio>

#include "as5600.hpp"
#include "clock.hpp"
#include "drivers.hpp"
#include "i2c_bus.hpp"

namespace wt {
namespace {

class As5600 : public Driver {
 public:
  ~As5600() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    I2cBus* bus = i2c_bus_of(cfg, ctx);
    if (!bus) return Status::Error(err::kHwError, "I2C bus is not available");
    bus_ = bus->handle();
    bus_hz_ = bus->freq_hz();
    address_ = uint16_t(cfg.params.integer("address"));
    int rate = cfg.params.integer("rate_hz");
    period_us_ = 1000000 / rate;
    zero_deg_ = cfg.params.num("zero_deg");
    invert_ = cfg.params.flag("invert");
    avg_ = cfg.params.integer("avg");
    Status s = i2c_add_device(*bus, address_, &dev_);
    if (!s.ok()) return s;
    angle_ = ctx.add_input("angle", rate);
    raw_ = ctx.add_input("raw", rate);
    return Status::Ok();
  }

  Status start() override {
    retry_ = I2cRetry();
    uint8_t status = 0;
    if (!read(as5600::kRegStatus, &status, 1)) {  // polls go on: the next try is in a second
      I2cFailure f = i2c_failure(bus_, address_, "AS5600");
      retry_.failed_at_start(clock::mono_us(), f.st);
      report_error("%s", f.msg);
      return Status::Error(err::kHwError, f.msg);
    }
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (dev_) {
      i2c_master_bus_rm_device(dev_);
      dev_ = nullptr;
    }
    report_stopped();
  }

  int64_t poll_period_us() const override { return period_us_; }

  void poll(int64_t now_us) override {
    int64_t start = clock::mono_us();
    if (retry_.waiting(start)) {  // failing: the bus is tried once a second
      push_invalid(now_us, retry_.st());
      return;
    }
    uint8_t status = 0;
    if (!read(as5600::kRegStatus, &status, 1)) {
      failed(now_us, start);
      return;
    }
    as5600::Magnet m = as5600::magnet(status);
    if (m == as5600::Magnet::None) {
      retry_.succeeded();
      push_invalid(now_us, kStSensorError);
      report_error("no magnet: the AS5600 at 0x%02x finds none (is the magnet on the shaft, over the chip?)",
                   unsigned(address_));
      return;
    }
    float deg[64];
    for (int i = 0; i < avg_; ++i) {
      uint8_t b[2];
      if (!read(as5600::kRegRawAngle, b, 2)) {
        failed(now_us, start);
        return;
      }
      deg[i] = as5600::raw_deg(b[0], b[1]);
    }
    retry_.succeeded();
    if (m == as5600::Magnet::Weak)
      report_error("magnet too far: its field is too weak for the AS5600 at 0x%02x; move it closer",
                   unsigned(address_));
    else if (m == as5600::Magnet::Strong)
      report_error("magnet too close: its field is too strong for the AS5600 at 0x%02x; move it further away",
                   unsigned(address_));
    else
      report_ok();
    // The readings run back to back: stamp their mean at the middle of them.
    int64_t ts = now_us + (clock::mono_us() - start) / 2;
    uint8_t st = m == as5600::Magnet::Ok ? uint8_t(kStOk) : uint8_t(kStOutOfRange);
    double raw = as5600::mean_deg(deg, avg_);
    push(angle_, {ts, float(as5600::angle_deg(raw, zero_deg_, invert_)), st});
    push(raw_, {ts, float(raw), st});
  }

 private:
  bool read(uint8_t reg, uint8_t* d, size_t n) {
    return i2c_master_transmit_receive(dev_, &reg, 1, d, n, i2c_timeout_ms(bus_hz_, n + 3)) == ESP_OK;
  }

  void failed(int64_t now_us, int64_t mono) {
    I2cFailure f = i2c_failure(bus_, address_, "AS5600");
    push_invalid(now_us, f.st);
    if (retry_.failed(mono, f.st)) report_error("%s", f.msg);
  }

  void push_invalid(int64_t ts, uint8_t st) {
    push(angle_, Sample::invalid(ts, st));
    push(raw_, Sample::invalid(ts, st));
  }

  i2c_master_bus_handle_t bus_ = nullptr;
  uint32_t bus_hz_ = 400000;  // its clock: transfer timeouts (i2c_timeout_ms)
  i2c_master_dev_handle_t dev_ = nullptr;
  uint16_t address_ = 0x36;
  int64_t period_us_ = 20000;
  double zero_deg_ = 0;
  bool invert_ = false;
  int avg_ = 1;
  SampleRing* angle_ = nullptr;
  SampleRing* raw_ = nullptr;
  I2cRetry retry_;
};

}  // namespace

std::unique_ptr<Driver> make_as5600() { return std::unique_ptr<Driver>(new As5600); }

}  // namespace wt
