// Handles every non-`set` message from the server on the link_rx worker:
// welcome, cmd (node-protocol.md "Commands (v1)") and unknown types.
#pragma once

#include "cJSON.h"

namespace wt::commands {

void handle(const cJSON* msg);

}  // namespace wt::commands
