// Handles every non-`set` message from the server on the link_rx worker:
// welcome, cmd (node-protocol.md "Commands (v1)") and unknown types.
#pragma once

#include <cstdint>

#include "cJSON.h"

namespace wt::commands {

// `conn`: the connection the message arrived on (replies go back on it).
void handle(const cJSON* msg, uint32_t conn);

}  // namespace wt::commands
