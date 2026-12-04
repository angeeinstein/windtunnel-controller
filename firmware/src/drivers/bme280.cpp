// Bosch BME280 air pressure, temperature and humidity sensor; a BMP280 (the
// same without humidity) works too. Polled on acq_poll.
//
// The chip runs in normal mode (core/bme280.hpp has the settings): it
// measures on its own and a read takes its latest result, so a poll never
// waits for a measurement. The chip ID tells a BME280 (0x60) from a BMP280
// (0x58); a BMP280 sends no humidity and says so in its status. Every read
// also reads the chip's settings back: a chip that restarted (a power dip
// puts it back to sleep) is set up again. A failing chip is retried as
// I2cRetry describes, set up again at each try.
#include <atomic>
#include <cmath>
#include <cstdio>

#include "bme280.hpp"
#include "clock.hpp"
#include "drivers.hpp"
#include "esp_log.h"
#include "i2c_bus.hpp"

namespace wt {
namespace {

const char* TAG = "bme280";

class Bme280 : public Driver {
 public:
  ~Bme280() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    I2cBus* bus = i2c_bus_of(cfg, ctx);
    if (!bus) return Status::Error(err::kHwError, "I2C bus is not available");
    bus_ = bus->handle();
    bus_hz_ = bus->freq_hz();
    address_ = uint16_t(cfg.params.integer("address"));
    int rate = cfg.params.integer("rate_hz");
    period_us_ = 1000000 / rate;
    bme280::Settings s = bme280::settings_for(rate);
    ctrl_meas_ = bme280::ctrl_meas(s);
    config_ = bme280::config_reg(s, cfg.params.integer("filter"));
    ctrl_hum_ = bme280::osrs_code(s.osrs_h);
    first_result_us_ = int64_t(s.max_measure_ms * 1000) + 1000;
    Status st = i2c_add_device(*bus, address_, &dev_);
    if (!st.ok()) return st;
    pressure_ = ctx.add_input("pressure", rate);
    temp_ = ctx.add_input("temp", rate);
    humidity_ = ctx.add_input("humidity", rate);
    return Status::Ok();
  }

  Status start() override {
    retry_ = I2cRetry();
    I2cFailure f;
    if (!set_up(&f)) {  // polls go on: the next try is in a second
      retry_.failed_at_start(clock::mono_us(), f.st);
      report_error("%s", f.msg);
      return Status::Error(err::kHwError, f.msg);
    }
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (dev_) {
      write(bme280::kRegCtrlMeas, 0);  // sleep: it stops measuring
      i2c_master_bus_rm_device(dev_);
      dev_ = nullptr;
    }
    report_stopped();
  }

  int64_t poll_period_us() const override { return period_us_; }

  void poll(int64_t now_us) override {
    int64_t mono = clock::mono_us();
    if (mono < ready_at_) return;  // its first measurement after set-up is not done yet
    if (retry_.waiting(mono)) {    // failing: the bus is tried once a second
      push_invalid(now_us, retry_.st());
      return;
    }
    I2cFailure f;
    if (!set_up_) {
      if (!set_up(&f)) failed(now_us, mono, f);
      return;  // results come once its first measurement is done
    }
    // Status, ctrl_meas, config, (F6), then the data: 8 bytes, 6 on a BMP280.
    // The chip keeps the data of one measurement together during a burst read.
    uint8_t reg = bme280::kRegStatus;
    uint8_t d[12] = {};
    if (i2c_master_transmit_receive(dev_, &reg, 1, d, bmp_ ? 10 : 12, i2c_timeout_ms(bus_hz_, (bmp_ ? 10 : 12) + 3)) != ESP_OK) {
      failed(now_us, mono, i2c_failure(bus_, address_, name()));
      return;
    }
    if (d[1] != ctrl_meas_ || d[2] != config_) {  // it restarted and sleeps: set it up again
      set_up_ = false;
      failed(now_us, mono, failure("the %s at 0x%02x restarted (a power dip?)"));
      return;
    }
    bme280::Raw r = bme280::parse_raw(d + 4);
    if (r.t == bme280::kSkipped20 || r.p == bme280::kSkipped20) {
      failed(now_us, mono, failure("the %s at 0x%02x sends no measurements"));
      return;
    }
    retry_.succeeded();
    report_ok();
    // The latest measurement, at most one measuring cycle old: stamped at the read.
    int32_t t_fine = 0;
    double t = bme280::temperature(calib_, r.t, &t_fine);
    push(temp_, {now_us, float(t), kStOk});
    double p = bme280::pressure(calib_, r.p, t_fine);
    push(pressure_, !std::isnan(p) ? Sample{now_us, float(p / 100.0), kStOk} : Sample::invalid(now_us, kStSensorError));
    if (!bmp_) push(humidity_, {now_us, float(bme280::humidity(calib_, r.h, t_fine)), kStOk});
  }

  void add_status(cJSON* o) const override {
    if (bmp_) cJSON_AddStringToObject(o, "note", "BMP280: no humidity sensor");
  }

 private:
  const char* name() const { return bmp_ ? "BMP280" : "BME280"; }

  I2cFailure failure(const char* fmt) {
    I2cFailure f;
    f.st = kStSensorError;
    std::snprintf(f.msg, sizeof f.msg, fmt, name(), unsigned(address_));
    return f;
  }

  // A bad read (or set-up): `null` samples; from the 10th in a row on, the
  // error is reported and the next try sets the chip up again.
  void failed(int64_t now_us, int64_t mono, const I2cFailure& f) {
    push_invalid(now_us, f.st);
    if (retry_.failed(mono, f.st)) {
      report_error("%s", f.msg);
      set_up_ = false;
    }
  }

  void push_invalid(int64_t ts, uint8_t st) {
    push(pressure_, Sample::invalid(ts, st));
    push(temp_, Sample::invalid(ts, st));
    if (!bmp_) push(humidity_, Sample::invalid(ts, st));
  }

  bool read(uint8_t reg, uint8_t* d, size_t n) {
    return i2c_master_transmit_receive(dev_, &reg, 1, d, n, i2c_timeout_ms(bus_hz_, n + 3)) == ESP_OK;
  }
  bool write(uint8_t reg, uint8_t v) {
    const uint8_t b[2] = {reg, v};
    return i2c_master_transmit(dev_, b, 2, i2c_timeout_ms(bus_hz_, 3)) == ESP_OK;
  }

  // Reads the chip ID and the calibration and starts the measurements.
  bool set_up(I2cFailure* f) {
    uint8_t id = 0, status = 0;
    if (!read(bme280::kRegChipId, &id, 1) || !read(bme280::kRegStatus, &status, 1)) {
      *f = i2c_failure(bus_, address_, name());
      return false;
    }
    if (id != bme280::kChipIdBme280 && id != bme280::kChipIdBmp280) {
      f->st = kStSensorError;
      std::snprintf(f->msg, sizeof f->msg, "the chip at 0x%02x is not a BME280 or BMP280 (its chip ID is 0x%02x)",
                    unsigned(address_), unsigned(id));
      return false;
    }
    bool bmp = id == bme280::kChipIdBmp280;
    if (bmp != bmp_) {
      bmp_ = bmp;
      ESP_LOGI(TAG, "%s: a %s at 0x%02x", id_.c_str(), name(), unsigned(address_));
    }
    if (status & bme280::kStatusImUpdate) {  // just powered on: the calibration is still being copied
      *f = failure("the %s at 0x%02x is still starting up");
      return false;
    }
    uint8_t a[26], b[7];
    if (!read(bme280::kRegCalib1, a, sizeof a) || (!bmp_ && !read(bme280::kRegCalib2, b, sizeof b))) {
      *f = i2c_failure(bus_, address_, name());
      return false;
    }
    calib_ = bme280::parse_calib(a, bmp_ ? nullptr : b);
    if (calib_.t1 == 0 || calib_.p1 == 0) {
      *f = failure("the %s at 0x%02x sends garbled calibration data (check the wiring)");
      return false;
    }
    // The config register takes writes only in sleep mode; ctrl_hum takes
    // effect with the next write of ctrl_meas.
    bool ok = write(bme280::kRegCtrlMeas, 0) && (bmp_ || write(bme280::kRegCtrlHum, ctrl_hum_)) &&
              write(bme280::kRegConfig, config_) && write(bme280::kRegCtrlMeas, ctrl_meas_);
    if (!ok) {
      *f = i2c_failure(bus_, address_, name());
      return false;
    }
    set_up_ = true;
    ready_at_ = clock::mono_us() + first_result_us_;
    return true;
  }

  i2c_master_bus_handle_t bus_ = nullptr;
  uint32_t bus_hz_ = 400000;  // its clock: transfer timeouts (i2c_timeout_ms)
  i2c_master_dev_handle_t dev_ = nullptr;
  uint16_t address_ = 0x76;
  int64_t period_us_ = 100000;
  int64_t first_result_us_ = 50000;  // set-up to the first result
  int64_t ready_at_ = 0;
  uint8_t ctrl_meas_ = 0, config_ = 0, ctrl_hum_ = 0;
  bool set_up_ = false;
  std::atomic<bool> bmp_{false};  // read by add_status() on another task
  bme280::Calib calib_;
  SampleRing* pressure_ = nullptr;
  SampleRing* temp_ = nullptr;
  SampleRing* humidity_ = nullptr;
  I2cRetry retry_;
};

}  // namespace

std::unique_ptr<Driver> make_bme280() { return std::unique_ptr<Driver>(new Bme280); }

}  // namespace wt
