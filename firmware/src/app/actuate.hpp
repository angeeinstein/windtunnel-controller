// Setpoint intake (`set` messages), leases/failsafe and the 100 Hz
// actuation task (node-protocol.md "Actuators and safety").
#pragma once

#include "cJSON.h"

namespace wt::actuate {

void init();
// `v` of a `set` message: {"<component>.<channel>": value, ...}; {} is a keepalive.
void handle_set(const cJSON* v);
void link_changed(bool up);

}  // namespace wt::actuate
