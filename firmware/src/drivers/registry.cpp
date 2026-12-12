#include "registry.hpp"

#include "actuator.hpp"
#include "catalog.hpp"
#include "device.hpp"
#include "drivers.hpp"
#include "esp_log.h"
#include "ledc_shared.hpp"
#include "soc/soc_caps.h"

namespace wt::registry {

namespace {

struct Entry {
  const char* name;
  std::unique_ptr<Driver> (*make)();
};

const Entry kFactories[] = {
    {"i2c_bus", make_i2c_bus},     {"sdp8xx", make_sdp8xx},     {"ads1115", make_ads1115},
    {"bme280", make_bme280},       {"as5600", make_as5600},     {"hx711", make_hx711},
    {"servo_pwm", make_servo_pwm}, {"gpio_in", make_gpio_in},   {"pulse_counter", make_pulse_counter},
    {"gpio_out", make_gpio_out},   {"pwm_out", make_pwm_out},   {"gp8403", make_gp8403},
    {"rgb_led", make_rgb_led},     {"adc", make_adc},           {"sim", make_sim},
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
  // Config validation limits components by the chip's pin table; it must
  // agree with what the drivers find on the chip.
  const board::Chip& c = device::chip();
  if (c.i2c_buses != SOC_HP_I2C_NUM || c.ledc_channels != SOC_LEDC_CHANNEL_NUM)
    ESP_LOGE("registry", "the pin table of the %s says %d I2C / %d LEDC, the chip has %d / %d", c.title, c.i2c_buses,
             c.ledc_channels, int(SOC_HP_I2C_NUM), int(SOC_LEDC_CHANNEL_NUM));
  if (c.ledc_timers != SOC_LEDC_TIMER_NUM || c.ledc_timer_bits != SOC_LEDC_TIMER_BIT_WIDTH)
    ESP_LOGE("registry", "the pin table of the %s says %d LEDC timers of %d bit, the chip has %d of %d", c.title,
             c.ledc_timers, c.ledc_timer_bits, int(SOC_LEDC_TIMER_NUM), int(SOC_LEDC_TIMER_BIT_WIDTH));
  if (c.rmt_tx_channels != int(SOC_RMT_GROUPS * SOC_RMT_TX_CANDIDATES_PER_GROUP))
    ESP_LOGE("registry", "the pin table of the %s says %d RMT channels that can send, the chip has %d", c.title,
             c.rmt_tx_channels, int(SOC_RMT_GROUPS * SOC_RMT_TX_CANDIDATES_PER_GROUP));
  // pwm_out's resolution (and its validation) assume this clock.
  if (ledc::clock_hz() != kLedcClockHz)
    ESP_LOGE("registry", "the LEDC clock runs at %u Hz, not %u Hz", unsigned(ledc::clock_hz()), unsigned(kLedcClockHz));
}

}  // namespace wt::registry
