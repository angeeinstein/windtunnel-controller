// Factories of the built-in drivers (one file per driver in this directory).
#pragma once

#include <memory>

#include "driver.hpp"

namespace wt {

std::unique_ptr<Driver> make_i2c_bus();
std::unique_ptr<Driver> make_sdp8xx();
std::unique_ptr<Driver> make_ads1115();
std::unique_ptr<Driver> make_bme280();
std::unique_ptr<Driver> make_as5600();
std::unique_ptr<Driver> make_hx711();
std::unique_ptr<Driver> make_servo_pwm();
std::unique_ptr<Driver> make_gpio_in();
std::unique_ptr<Driver> make_pulse_counter();
std::unique_ptr<Driver> make_gpio_out();
std::unique_ptr<Driver> make_pwm_out();
std::unique_ptr<Driver> make_gp8403();
std::unique_ptr<Driver> make_rgb_led();
std::unique_ptr<Driver> make_adc();
std::unique_ptr<Driver> make_sim();

}  // namespace wt
