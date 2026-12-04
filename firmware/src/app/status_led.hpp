// Status LED hardware, chosen in Kconfig ("Status LED"): a plain LED on a
// GPIO, an addressable RGB LED (WS2812, sent by the RMT through
// drivers/ws2812.cpp like rgb_led), or none. node_status.cpp decides what it
// shows and serialises the calls.
#pragma once

#include <cstdint>

namespace wt::status_led {

struct Colour {
  uint8_t r, g, b;
  bool off() const { return r == 0 && g == 0 && b == 0; }
  bool operator==(const Colour& o) const { return r == o.r && g == o.g && b == o.b; }
};

int gpio();              // the LED's pin; -1 when there is none
bool uses_rmt();         // an RGB LED: holds an RMT channel while attached
void attach(Colour c);   // takes the pin and shows c
void detach();           // dark, and the pin released (floating) for a component
void show(Colour c);     // a plain LED is on for every colour but off

}  // namespace wt::status_led
