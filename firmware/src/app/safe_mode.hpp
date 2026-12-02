// Boot-loop guard (README "Safe mode"): counts crashes and brownouts in a
// row across resets and, after three crashes or five brownouts, keeps the
// stored config from being applied at boot. The counting rules are in
// core/boot_guard.hpp.
#pragma once

#include "cJSON.h"

namespace wt::safe_mode {

// Counts this boot's reset. Call before the stored config is applied.
void init();
// True when the stored config should not be applied at this boot.
bool boot_loop();
// The stored config was kept in NVS but not applied: the node is in safe mode.
void enter();
bool active();
// A config from the server is about to be applied: leave safe mode and count
// crashes and brownouts from 0 again.
void config_applied();
// {"reason": "3 crashes in a row (panic)", "crashes": 3, "brownouts": 0} for
// state.safe_mode; nullptr when the node is not in safe mode.
cJSON* state_json();

}  // namespace wt::safe_mode
