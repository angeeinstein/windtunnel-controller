// Sensirion SDP8xx / SDP3x differential pressure sensor in continuous mode.
// Polled on acq_poll; every read returns the latest (averaged) measurement.
#include <cmath>

#include "clock.hpp"
#include "codecs.hpp"
#include "drivers.hpp"
#include "esp_rom_sys.h"
#include "i2c_bus.hpp"
#include "store.hpp"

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
    offset_ = store::offset(id_, "zero", 0.0f);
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
    uint8_t f[9];
    esp_err_t e = i2c_master_receive(dev_, f, sizeof f, kXferTimeoutMs);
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
      zero_.feed(dp);
      push(dp_, {now_us, dp - offset_, kStOk});
      push(temp_, {now_us, t, kStOk});
      return;
    }
    push(dp_, Sample::invalid(now_us, st));
    push(temp_, Sample::invalid(now_us, st));
    if (++errors_ >= kErrorsBeforeRestart) {
      report_error("no valid reading from the sensor at 0x%02x (%s)", unsigned(addr()),
                   e == ESP_OK ? "CRC error" : esp_err_to_name(e));
      if (mono - last_restart_ >= kRestartIntervalUs) {
        last_restart_ = mono;
        begin_continuous();
      }
    }
  }

  Status action(const std::string& name, const Params& args, cJSON* result) override {
    if (name == "zero_clear") {
      offset_ = 0;
      store::set_offset(id_, "zero", NAN);
      cJSON_AddNumberToObject(result, "offset", 0);
      return Status::Ok();
    }
    if (name != "zero") return Driver::action(name, args, result);
    int n = args.integer("samples");
    double mean = 0;
    uint32_t timeout_ms = static_cast<uint32_t>(n * period_us_ / 1000 * 2 + 1000);
    if (!zero_.collect(n, timeout_ms, &mean))
      return Status::Error(err::kHwError, "not enough valid readings for the zero offset");
    offset_ = static_cast<float>(mean);
    Status s = store::set_offset(id_, "zero", offset_);
    if (!s.ok()) return s;
    cJSON_AddNumberToObject(result, "offset", offset_);
    cJSON_AddStringToObject(result, "unit", "Pa");
    return Status::Ok();
  }

  void add_status(cJSON* o) const override { cJSON_AddNumberToObject(o, "zero_offset", offset_); }

 private:
  uint16_t addr() const { return address_; }

  bool begin_continuous() {
    i2c_master_transmit(dev_, kCmdStop, 2, kXferTimeoutMs);  // may NACK if not running
    esp_rom_delay_us(600);                                    // stop needs 500 us
    esp_err_t e = i2c_master_transmit(dev_, averaging_ ? kCmdStartAvg : kCmdStartNoAvg, 2, kXferTimeoutMs);
    ready_at_ = clock::mono_us() + kWarmupUs;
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
  int64_t last_restart_ = 0;
  int errors_ = 0;
  float offset_ = 0;
  SampleCollector zero_;
};

}  // namespace

std::unique_ptr<Driver> make_sdp8xx() { return std::unique_ptr<Driver>(new Sdp8xx); }

}  // namespace wt
