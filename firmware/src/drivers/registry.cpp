#include "registry.hpp"

#include "catalog.hpp"
#include "drivers.hpp"
#include "esp_log.h"

namespace wt::registry {

namespace {

struct Entry {
  const char* name;
  std::unique_ptr<Driver> (*make)();
};

const Entry kFactories[] = {
    {"i2c_bus", make_i2c_bus}, {"sdp8xx", make_sdp8xx},     {"hx711", make_hx711},
    {"servo_pwm", make_servo_pwm}, {"gpio_in", make_gpio_in}, {"gpio_out", make_gpio_out},
    {"adc", make_adc},         {"sim", make_sim},
};

}  // namespace

std::unique_ptr<Driver> create(const std::string& driver) {
  for (const Entry& e : kFactories)
    if (driver == e.name) return e.make();
  return nullptr;
}

void self_check() {
  for (const DriverSpec& d : catalog()) {
    bool found = false;
    for (const Entry& e : kFactories)
      if (d.driver == e.name) found = true;
    if (!found) ESP_LOGE("registry", "driver '%s' is in the catalogue but has no factory", d.driver.c_str());
  }
}

}  // namespace wt::registry
