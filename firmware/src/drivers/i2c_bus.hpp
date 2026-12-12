// i2c_bus driver: one I2C controller (i2c_master) that devices refer to
// with "uses": {"bus": "<id>"}, and what the device drivers share: adding a
// device, plain words for a failed transfer and the slow retry of a failing
// device.
//
// ESP-IDF's i2c_master driver serialises the transactions on a bus with its
// own bus lock, so devices on one bus never garble each other's transfers.
// A device that needs several transfers as one unit (the ADS1115: start a
// conversion, wait, read it) keeps them in one task (drivers/ads1115.cpp).
#pragma once

#include <cstdint>

#include "driver.hpp"
#include "driver/i2c_master.h"

namespace wt {

class I2cBus : public Driver {
 public:
  ~I2cBus() override { stop(); }
  Status configure(const ComponentConfig& cfg, Context& ctx) override;
  void stop() override;
  Status action(const std::string& name, const Params& args, cJSON* result) override;

  i2c_master_bus_handle_t handle() const { return bus_; }
  uint32_t freq_hz() const { return freq_hz_; }

 private:
  i2c_master_bus_handle_t bus_ = nullptr;
  int sda_ = -1, scl_ = -1;  // claimed pins, -1 when none
  uint32_t freq_hz_ = 400000;
};

// Timeout of one short transfer to a device (a probe, a command).
constexpr int kI2cXferTimeoutMs = 10;
// Timeout of one transaction of `bytes` bytes (address and register bytes
// included) at the bus clock: its transfer time (9 clocks a byte) on top of
// kI2cXferTimeoutMs, so that long reads on a slow bus (the BME280's 26-byte
// calibration at 10 kHz takes 26 ms) are not cut off.
inline int i2c_timeout_ms(uint32_t freq_hz, size_t bytes) {
  return kI2cXferTimeoutMs + int((uint64_t(bytes) * 9 * 1000 + freq_hz - 1) / freq_hz);
}

// The bus a component refers to with "uses": {"bus": …}, or null when it is
// not running.
I2cBus* i2c_bus_of(const ComponentConfig& cfg, Context& ctx);

// Adds the device at `address` to `bus`, at the bus's clock. On failure *dev
// is null and the result says why.
Status i2c_add_device(const I2cBus& bus, uint16_t address, i2c_master_dev_handle_t* dev);

// What went wrong with a failed transfer, found with an address probe: the
// message in plain words (`device` names the chip, e.g. "BME280") and the
// sample status. IDF 5.5 gives the same error (ESP_ERR_INVALID_RESPONSE)
// whether the device does not answer or the bus is stuck, so the probe tells
// them apart. A probe timeout may also mean another device on the bus kept it
// busy, so that message names both. `answers`: the chip answered the probe
// (a driver whose chip is never read words that case itself).
struct I2cFailure {
  uint8_t st;
  bool answers = false;
  char msg[96];
};
I2cFailure i2c_failure(i2c_master_bus_handle_t bus, uint16_t address, const char* device);

// The slow retry of a failing device. After 10 bad reads in a row the
// component reports an error and the device is tried only once a second
// until a good reading comes back; the polls in between give `null` samples
// (with the status of the last bad read) without touching the bus. A stuck
// bus then costs one failed transfer a second instead of one every poll.
class I2cRetry {
 public:
  static constexpr int kErrorsBeforeSlow = 10;
  static constexpr int64_t kSlowRetryUs = 1000000;

  // True while failing and the next try is not due: leave the bus alone.
  bool waiting(int64_t mono_us) const { return errors_ >= kErrorsBeforeSlow && mono_us < next_try_; }
  void succeeded() { errors_ = 0; }
  // Counts a bad read. True from the 10th in a row on: report the error now
  // (and set the device up again, it may have restarted); the next try is a
  // second later.
  bool failed(int64_t mono_us, uint8_t st) {
    last_st_ = st;
    if (++errors_ < kErrorsBeforeSlow) return false;
    errors_ = kErrorsBeforeSlow;
    next_try_ = mono_us + kSlowRetryUs;
    return true;
  }
  // The device failed at start: report at once, retry in a second.
  void failed_at_start(int64_t mono_us, uint8_t st) {
    errors_ = kErrorsBeforeSlow - 1;
    failed(mono_us, st);
  }
  uint8_t st() const { return last_st_; }  // status of the last bad read

 private:
  int errors_ = 0;  // bad reads in a row
  int64_t next_try_ = 0;
  uint8_t last_st_ = kStOk;
};

}  // namespace wt
