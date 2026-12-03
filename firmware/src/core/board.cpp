#include "board.hpp"

#include <cstring>

namespace wt::board {

const char* role_name(PinRole r) {
  switch (r) {
    case PinRole::Input: return "input";
    case PinRole::Output: return "output";
    case PinRole::Io: return "io";
    case PinRole::Analog: return "analog";
  }
  return "?";
}

bool role_from_name(const char* s, PinRole* out) {
  for (PinRole r : {PinRole::Input, PinRole::Output, PinRole::Io, PinRole::Analog}) {
    if (std::strcmp(s, role_name(r)) == 0) {
      *out = r;
      return true;
    }
  }
  return false;
}

bool gpio_exists(int g) {
  if (g < 0 || g > 39) return false;
  return !(g == 20 || g == 24 || (g >= 28 && g <= 31));
}

bool gpio_on_module(int g) { return gpio_exists(g) && g != 37 && g != 38; }
bool gpio_is_flash(int g) { return g >= 6 && g <= 11; }
bool gpio_input_only(int g) { return g >= 34 && g <= 39; }
bool gpio_is_strapping(int g) { return g == 0 || g == 2 || g == 5 || g == 12 || g == 15; }
bool gpio_is_console(int g) { return g == 1 || g == 3; }

int adc1_channel(int g) {
  switch (g) {
    case 36: return 0;
    case 37: return 1;
    case 38: return 2;
    case 39: return 3;
    case 32: return 4;
    case 33: return 5;
    case 34: return 6;
    case 35: return 7;
    default: return -1;
  }
}

std::string check_pin(int g, PinRole role, std::string* warning) {
  if (!gpio_exists(g)) return "GPIO " + std::to_string(g) + " does not exist on the ESP32";
  if (gpio_is_flash(g))
    return "GPIO " + std::to_string(g) + " is reserved for the SPI flash (GPIO 6-11)";
  if (!gpio_on_module(g))
    return "GPIO " + std::to_string(g) +
           " is not brought out on the ESP32-WROOM-32 module (DevKitC has no pin for it)";
  // Strapping pins that a connected device can drive while the chip starts:
  // the level there decides how it starts, so they are refused for inputs.
  if (g == 0 && role == PinRole::Input)
    return "GPIO 0 cannot be an input: a device holding it low while the node starts "
           "puts the ESP32 into download mode, so it does not start (use another pin)";
  if (g == 12 && (role == PinRole::Input || role == PinRole::Io))
    return "GPIO 12 cannot be an input: a device or pull-up holding it high while the node "
           "starts selects 1.8 V for the flash, so the node does not start (use another pin)";
  if ((role == PinRole::Output || role == PinRole::Io) && gpio_input_only(g))
    return "GPIO " + std::to_string(g) + " is input-only (GPIO 34-39) and cannot be an output";
  if (role == PinRole::Analog && adc1_channel(g) < 0)
    return "GPIO " + std::to_string(g) +
           " has no ADC1 channel (use GPIO 32-36 or 39; ADC2 does not work while WiFi is on)";
  if (warning) {
    if (gpio_is_strapping(g))
      *warning = "GPIO " + std::to_string(g) +
                 " is a strapping pin; external pull-ups/downs can stop the node from booting";
    else if (gpio_is_console(g))
      *warning = "GPIO " + std::to_string(g) + " is the USB serial console (UART0)";
  }
  return "";
}

}  // namespace wt::board
