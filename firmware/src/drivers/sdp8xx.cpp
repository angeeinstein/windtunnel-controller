// Sensirion SDP8xx / SDP3x differential pressure sensor in continuous mode.
// Polled on acq_poll; every read returns the latest (averaged) measurement.
#include <cmath>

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
constexpr int kErrorsBeforeRestart = 10;
constexpr int64_t kRestartIntervalUs = 1000000;
constexpr int64_t kWarmupUs = 20000;  // first result is ready 8 ms after start

class Sdp8xx : public Driver {
 public:
  ~Sdp8xx() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    auto* bus = static_cast<I2cBus*>(ctx.component(cfg.uses.at("bus")));
    if (!bus || !bus->handle()) return Status::Error(err::kHwError, "I2C bus is not available");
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
    if (!begin_continuous()) {
      report_error("sensor does not answer at address 0x%02x", unsigned(addr()));
      return Status::Error(err::kHwError, "sensor does not answer");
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
    // With averaging, a reading is the mean of all the sensor's measurements
    // since the previous read (or since the start): it is stamped at the
    // middle of that window, as the HX711's are. Without averaging it is the
    // latest measurement (under 1 ms old), stamped at the read.
    int64_t ts = averaging_ ? now_us - (mono - window_start_) / 2 : now_us;
    uint8_t f[9];
    esp_err_t e = i2c_master_receive(dev_, f, sizeof f, kXferTimeoutMs);
    if (e == ESP_OK) window_start_ = mono;  // read out (also with a CRC error): a new window starts
    float dp = NAN, t = NAN;
    uint8_t st = kStOk;
    if (e == ESP_ERR_TIMEOUT) {
      st = kStTimeout;
    } else if (e != ESP_OK) {
      st = kStSensorError;
    } else {
      SdpDecode d = sdp_decode(f, &dp, &t);
      if (d != SdpDecode::Ok) {
        st = kStSensorError;
        dp = t = NAN;
      }
    }
    if (st == kStOk) {
      errors_ = 0;
      report_ok();
      push(dp_, {ts, dp, kStOk});  // the zero offset is calibration data on the server
      push(temp_, {ts, t, kStOk});
      return;
    }
    push(dp_, Sample::invalid(ts, st));
    push(temp_, Sample::invalid(ts, st));
    if (++errors_ >= kErrorsBeforeRestart) {
      report_error("no valid reading from the sensor at 0x%02x (%s)", unsigned(addr()),
                   e == ESP_OK ? "CRC error" : esp_err_to_name(e));
      if (mono - last_restart_ >= kRestartIntervalUs) {
        last_restart_ = mono;
        begin_continuous();
      }
    }
  }

 private:
  uint16_t addr() const { return address_; }

  bool begin_continuous() {
    i2c_master_transmit(dev_, kCmdStop, 2, kXferTimeoutMs);  // may NACK if not running
    esp_rom_delay_us(600);                                    // stop needs 500 us
    esp_err_t e = i2c_master_transmit(dev_, averaging_ ? kCmdStartAvg : kCmdStartNoAvg, 2, kXferTimeoutMs);
    window_start_ = clock::mono_us();  // averaging starts with the measurement
    ready_at_ = window_start_ + kWarmupUs;
    errors_ = 0;
    return e == ESP_OK;
  }

  i2c_master_dev_handle_t dev_ = nullptr;
  SampleRing* dp_ = nullptr;
  SampleRing* temp_ = nullptr;
  bool averaging_ = true;
  uint16_t address_ = 0x25;
  int64_t period_us_ = 10000;
  int64_t ready_at_ = 0;
  int64_t window_start_ = 0;  // mono time of the last read-out or start: the averaging window begins
  int64_t last_restart_ = 0;
  int errors_ = 0;
};

}  // namespace

std::unique_ptr<Driver> make_sdp8xx() { return std::unique_ptr<Driver>(new Sdp8xx); }

}  // namespace wt
