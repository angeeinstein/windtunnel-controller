// Sensirion SDP8xx / SDP3x differential pressure sensor in continuous mode.
// Polled on acq_poll; every read returns the latest (averaged) measurement.
// A failing sensor is retried as I2cRetry describes, restarting the
// measurement at each try.
#include <cmath>
#include <cstdio>

#include "clock.hpp"
#include "codecs.hpp"
#include "drivers.hpp"
#include "esp_rom_sys.h"
#include "i2c_bus.hpp"

namespace wt {
namespace {

constexpr uint8_t kCmdStartAvg[2] = {0x36, 0x15};    // differential pressure, average till read
constexpr uint8_t kCmdStartNoAvg[2] = {0x36, 0x1E};  // differential pressure, no averaging
constexpr uint8_t kCmdStop[2] = {0x3F, 0xF9};
constexpr int64_t kWarmupUs = 20000;            // first result is ready 8 ms after start

class Sdp8xx : public Driver {
 public:
  ~Sdp8xx() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    I2cBus* bus = i2c_bus_of(cfg, ctx);
    if (!bus) return Status::Error(err::kHwError, "I2C bus is not available");
    bus_ = bus->handle();
    bus_hz_ = bus->freq_hz();
    averaging_ = cfg.params.flag("averaging");
    period_us_ = 1000000 / cfg.params.integer("rate_hz");
    address_ = static_cast<uint16_t>(cfg.params.integer("address"));
    Status s = i2c_add_device(*bus, address_, &dev_);
    if (!s.ok()) return s;
    double rate = cfg.params.integer("rate_hz");
    dp_ = ctx.add_input("dp", rate);
    temp_ = ctx.add_input("temp", rate);
    return Status::Ok();
  }

  Status start() override {
    retry_ = I2cRetry();
    esp_err_t e = begin_continuous();
    if (e != ESP_OK) {  // polls go on: the next try is in a second
      I2cFailure f = classify(e);
      retry_.failed_at_start(clock::mono_us(), f.st);
      report_error("%s", f.msg);
      return Status::Error(err::kHwError, f.msg);
    }
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (dev_) {
      i2c_master_transmit(dev_, kCmdStop, 2, kI2cXferTimeoutMs);
      i2c_master_bus_rm_device(dev_);
      dev_ = nullptr;
    }
    report_stopped();
  }

  int64_t poll_period_us() const override { return period_us_; }

  void poll(int64_t now_us) override {
    int64_t mono = clock::mono_us();
    if (mono < ready_at_) return;  // warming up after (re)start
    if (retry_.waiting(mono)) {    // failing: the bus is tried once a second
      push(dp_, Sample::invalid(now_us, retry_.st()));
      push(temp_, Sample::invalid(now_us, retry_.st()));
      return;
    }
    // With averaging, a reading is the mean of all the sensor's measurements
    // since the previous read (or since the start): it is stamped at the
    // middle of that window, as the HX711's are. Without averaging it is the
    // latest measurement (under 1 ms old), stamped at the read.
    int64_t ts = averaging_ ? now_us - (mono - window_start_) / 2 : now_us;
    uint8_t f[9];
    esp_err_t e = i2c_master_receive(dev_, f, sizeof f, i2c_timeout_ms(bus_hz_, sizeof f + 1));
    if (e == ESP_OK) window_start_ = mono;  // read out (also with a CRC error): a new window starts
    float dp = NAN, t = NAN;
    if (e == ESP_OK && sdp_decode(f, &dp, &t) == SdpDecode::Ok) {
      retry_.succeeded();
      report_ok();
      push(dp_, {ts, dp, kStOk});  // the zero offset is calibration data on the server
      push(temp_, {ts, t, kStOk});
      return;
    }
    I2cFailure fail = classify(e);
    push(dp_, Sample::invalid(ts, fail.st));
    push(temp_, Sample::invalid(ts, fail.st));
    if (retry_.failed(mono, fail.st)) {
      report_error("%s", fail.msg);
      begin_continuous();  // the sensor may have restarted (power dip) and stopped measuring
    }
  }

 private:
  // Plain words for a failed read (`e`, or a bad CRC when `e` is ESP_OK).
  I2cFailure classify(esp_err_t e) {
    if (e != ESP_OK) return i2c_failure(bus_, address_, "sensor");
    I2cFailure f;
    f.st = kStSensorError;
    std::snprintf(f.msg, sizeof f.msg, "the sensor at 0x%02x sends garbled data (check the wiring)", unsigned(address_));
    return f;
  }

  esp_err_t begin_continuous() {
    i2c_master_transmit(dev_, kCmdStop, 2, kI2cXferTimeoutMs);  // may NACK if not running
    esp_rom_delay_us(600);                                       // stop needs 500 us
    esp_err_t e = i2c_master_transmit(dev_, averaging_ ? kCmdStartAvg : kCmdStartNoAvg, 2, kI2cXferTimeoutMs);
    window_start_ = clock::mono_us();  // averaging starts with the measurement
    ready_at_ = window_start_ + kWarmupUs;
    return e;
  }

  i2c_master_bus_handle_t bus_ = nullptr;
  uint32_t bus_hz_ = 400000;  // its clock: transfer timeouts (i2c_timeout_ms)
  i2c_master_dev_handle_t dev_ = nullptr;
  SampleRing* dp_ = nullptr;
  SampleRing* temp_ = nullptr;
  bool averaging_ = true;
  uint16_t address_ = 0x25;
  int64_t period_us_ = 10000;
  int64_t ready_at_ = 0;
  int64_t window_start_ = 0;  // mono time of the last read-out or start: the averaging window begins
  I2cRetry retry_;
};

}  // namespace

std::unique_ptr<Driver> make_sdp8xx() { return std::unique_ptr<Driver>(new Sdp8xx); }

}  // namespace wt
