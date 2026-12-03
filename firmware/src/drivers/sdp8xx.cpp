// Sensirion SDP8xx / SDP3x differential pressure sensor in continuous mode.
// Polled on acq_poll; every read returns the latest (averaged) measurement.
//
// After 10 bad reads in a row the component reports an error and the bus is
// tried only once a second (restarting the measurement each time) until a
// good reading comes back; the polls in between give `null` samples without
// touching the bus. A stuck bus then costs one failed transfer a second
// instead of one every poll.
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
constexpr int kXferTimeoutMs = 10;
constexpr int kErrorsBeforeSlow = 10;           // bad reads in a row before the error is reported
constexpr int64_t kSlowRetryUs = 1000000;       // then one try a second
constexpr int64_t kWarmupUs = 20000;            // first result is ready 8 ms after start

// What went wrong with a read, from the read's result and an address probe.
// IDF 5.5's i2c_master_receive() gives the same error (ESP_ERR_INVALID_RESPONSE)
// whether the sensor does not answer or the bus is stuck, so the probe tells
// them apart. A probe timeout may also mean another device on the bus kept it
// busy, so that message names both.
struct ReadError {
  uint8_t st;
  char msg[96];
};

class Sdp8xx : public Driver {
 public:
  ~Sdp8xx() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    auto* bus = static_cast<I2cBus*>(ctx.component(cfg.uses.at("bus")));
    if (!bus || !bus->handle()) return Status::Error(err::kHwError, "I2C bus is not available");
    bus_ = bus->handle();
    averaging_ = cfg.params.flag("averaging");
    period_us_ = 1000000 / cfg.params.integer("rate_hz");
    i2c_device_config_t dc = {};
    dc.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    address_ = static_cast<uint16_t>(cfg.params.integer("address"));
    dc.device_address = address_;
    dc.scl_speed_hz = bus->freq_hz();
    esp_err_t e = i2c_master_bus_add_device(bus->handle(), &dc, &dev_);
    if (e != ESP_OK) {
      dev_ = nullptr;
      return Status::Error(err::kHwError, std::string("cannot add I2C device: ") + esp_err_to_name(e));
    }
    double rate = cfg.params.integer("rate_hz");
    dp_ = ctx.add_input("dp", rate);
    temp_ = ctx.add_input("temp", rate);
    return Status::Ok();
  }

  Status start() override {
    errors_ = 0;
    esp_err_t e = begin_continuous();
    if (e != ESP_OK) {  // polls go on: the next try is in a second
      ReadError re = classify(e);
      errors_ = kErrorsBeforeSlow;
      last_st_ = re.st;
      next_try_ = clock::mono_us() + kSlowRetryUs;
      report_error("%s", re.msg);
      return Status::Error(err::kHwError, re.msg);
    }
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (dev_) {
      i2c_master_transmit(dev_, kCmdStop, 2, kXferTimeoutMs);
      i2c_master_bus_rm_device(dev_);
      dev_ = nullptr;
    }
    report_stopped();
  }

  int64_t poll_period_us() const override { return period_us_; }

  void poll(int64_t now_us) override {
    int64_t mono = clock::mono_us();
    if (mono < ready_at_) return;  // warming up after (re)start
    if (errors_ >= kErrorsBeforeSlow && mono < next_try_) {  // failing: the bus is tried once a second
      push(dp_, Sample::invalid(now_us, last_st_));
      push(temp_, Sample::invalid(now_us, last_st_));
      return;
    }
    // With averaging, a reading is the mean of all the sensor's measurements
    // since the previous read (or since the start): it is stamped at the
    // middle of that window, as the HX711's are. Without averaging it is the
    // latest measurement (under 1 ms old), stamped at the read.
    int64_t ts = averaging_ ? now_us - (mono - window_start_) / 2 : now_us;
    uint8_t f[9];
    esp_err_t e = i2c_master_receive(dev_, f, sizeof f, kXferTimeoutMs);
    if (e == ESP_OK) window_start_ = mono;  // read out (also with a CRC error): a new window starts
    float dp = NAN, t = NAN;
    if (e == ESP_OK && sdp_decode(f, &dp, &t) == SdpDecode::Ok) {
      errors_ = 0;
      report_ok();
      push(dp_, {ts, dp, kStOk});  // the zero offset is calibration data on the server
      push(temp_, {ts, t, kStOk});
      return;
    }
    ReadError re = classify(e);
    last_st_ = re.st;
    push(dp_, Sample::invalid(ts, re.st));
    push(temp_, Sample::invalid(ts, re.st));
    if (++errors_ >= kErrorsBeforeSlow) {
      report_error("%s", re.msg);
      next_try_ = mono + kSlowRetryUs;
      begin_continuous();  // the sensor may have restarted (power dip) and stopped measuring
    }
  }

 private:
  // Plain words for a failed read (`e`, or a bad CRC when `e` is ESP_OK).
  ReadError classify(esp_err_t e) {
    ReadError r;
    unsigned a = address_;
    if (e == ESP_OK) {
      r.st = kStSensorError;
      std::snprintf(r.msg, sizeof r.msg, "the sensor at 0x%02x sends garbled data (check the wiring)", a);
      return r;
    }
    switch (i2c_master_probe(bus_, address_, kXferTimeoutMs)) {
      case ESP_ERR_NOT_FOUND:
        r.st = kStSensorError;
        std::snprintf(r.msg, sizeof r.msg, "no sensor answers at 0x%02x (is it plugged in?)", a);
        break;
      case ESP_OK:
        r.st = kStSensorError;
        std::snprintf(r.msg, sizeof r.msg, "the sensor at 0x%02x answers but sends no reading", a);
        break;
      default:  // ESP_ERR_TIMEOUT: a line is held low
        r.st = kStTimeout;
        std::snprintf(r.msg, sizeof r.msg, "the I2C bus is stuck or busy (check the wiring and pull-ups)");
        break;
    }
    return r;
  }

  esp_err_t begin_continuous() {
    i2c_master_transmit(dev_, kCmdStop, 2, kXferTimeoutMs);  // may NACK if not running
    esp_rom_delay_us(600);                                    // stop needs 500 us
    esp_err_t e = i2c_master_transmit(dev_, averaging_ ? kCmdStartAvg : kCmdStartNoAvg, 2, kXferTimeoutMs);
    window_start_ = clock::mono_us();  // averaging starts with the measurement
    ready_at_ = window_start_ + kWarmupUs;
    return e;
  }

  i2c_master_bus_handle_t bus_ = nullptr;
  i2c_master_dev_handle_t dev_ = nullptr;
  SampleRing* dp_ = nullptr;
  SampleRing* temp_ = nullptr;
  bool averaging_ = true;
  uint16_t address_ = 0x25;
  int64_t period_us_ = 10000;
  int64_t ready_at_ = 0;
  int64_t window_start_ = 0;  // mono time of the last read-out or start: the averaging window begins
  int64_t next_try_ = 0;      // mono time of the next bus access while failing
  int errors_ = 0;            // bad reads in a row
  uint8_t last_st_ = kStOk;   // status of the last bad read
};

}  // namespace

std::unique_ptr<Driver> make_sdp8xx() { return std::unique_ptr<Driver>(new Sdp8xx); }

}  // namespace wt
