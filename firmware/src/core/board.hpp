// GPIO capability table of the target chip (ESP32 / ESP-WROOM-32).
// Kept separate so other chips (S3, C3, C6) can get their own table later.
#pragma once

#include <string>

namespace wt::board {

enum class PinRole { Input, Output, Io, Analog };

const char* role_name(PinRole r);
bool role_from_name(const char* s, PinRole* out);

bool gpio_exists(int gpio);       // pad exists on the chip
bool gpio_is_flash(int gpio);     // 6..11, wired to the SPI flash
bool gpio_input_only(int gpio);   // 34..39
bool gpio_is_strapping(int gpio); // 0, 2, 5, 12, 15
bool gpio_is_console(int gpio);   // 1, 3 (UART0 TX/RX)
int adc1_channel(int gpio);       // ADC1 channel or -1 (ADC2 is unusable with WiFi)

// Checks a pin for a role. Returns an error message, or "" when allowed.
// A non-fatal remark (strapping pin, console pin) goes to *warning.
std::string check_pin(int gpio, PinRole role, std::string* warning);

}  // namespace wt::board
