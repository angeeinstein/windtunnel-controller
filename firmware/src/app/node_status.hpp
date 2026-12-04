// Status LED patterns and the periodic `state` message
// (node-firmware.md "Status LED"; node-protocol.md `state`).
#pragma once

#include "cJSON.h"

namespace wt::status {

void init();     // status LED (Kconfig) and the status task
int led_gpio();  // -1 = no LED
bool led_uses_rmt();  // an RGB LED: holds an RMT channel while it is on
// The config uses the LED pin: stop driving it (and give it back after).
void led_claimed_by_config(bool claimed);
void identify(int seconds);  // rapid flash
// Something in the state changed: send `state` soon.
void mark_dirty();

}  // namespace wt::status
