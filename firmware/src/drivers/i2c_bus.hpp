// i2c_bus driver: one I2C controller (i2c_master) that devices refer to
// with "uses": {"bus": "<id>"}.
#pragma once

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

}  // namespace wt
