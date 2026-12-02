#include "i2c_bus.hpp"

#include "drivers.hpp"

namespace wt {

static constexpr int kProbeTimeoutMs = 20;

Status I2cBus::configure(const ComponentConfig& cfg, Context& ctx) {
  (void)ctx;
  freq_hz_ = static_cast<uint32_t>(cfg.params.integer("freq_hz"));
  i2c_master_bus_config_t bc = {};
  bc.i2c_port = -1;  // any free controller
  sda_ = cfg.pins.at("sda");
  scl_ = cfg.pins.at("scl");
  bc.sda_io_num = static_cast<gpio_num_t>(sda_);
  bc.scl_io_num = static_cast<gpio_num_t>(scl_);
  bc.clk_source = I2C_CLK_SRC_DEFAULT;
  bc.glitch_ignore_cnt = 7;
  bc.flags.enable_internal_pullup = cfg.params.flag("pullup");
  esp_err_t e = i2c_new_master_bus(&bc, &bus_);
  if (e != ESP_OK) {
    bus_ = nullptr;
    return Status::Error(err::kHwError, std::string("cannot create I2C bus: ") + esp_err_to_name(e));
  }
  return Status::Ok();
}

void I2cBus::stop() {
  if (bus_) {
    i2c_del_master_bus(bus_);
    bus_ = nullptr;
  }
  // i2c_del_master_bus() leaves the pins as they were, internal pull-ups
  // included; a released pin floats. (Also after a failed configure: the
  // driver may have set the pins up before it failed.)
  if (sda_ >= 0) release_pin(sda_);
  if (scl_ >= 0) release_pin(scl_);
  sda_ = scl_ = -1;
  report_stopped();
}

Status I2cBus::action(const std::string& name, const Params& args, cJSON* result) {
  if (name != "scan") return Driver::action(name, args, result);
  if (!bus_) return Status::Error(err::kHwError, "bus is not running");
  cJSON* found = cJSON_AddArrayToObject(result, "addresses");
  for (uint16_t a = 0x08; a < 0x78; ++a)
    if (i2c_master_probe(bus_, a, kProbeTimeoutMs) == ESP_OK) cJSON_AddItemToArray(found, cJSON_CreateNumber(a));
  return Status::Ok();
}

std::unique_ptr<Driver> make_i2c_bus() { return std::unique_ptr<Driver>(new I2cBus); }

}  // namespace wt
