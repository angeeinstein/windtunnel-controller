// Firmware update over HTTP with rollback (node-protocol.md "OTA update").
#pragma once

#include "cJSON.h"

namespace wt::ota {

// At boot: a freshly installed image (pending verify) must receive `welcome`
// within 120 s, otherwise the node reboots and the bootloader rolls back.
void boot_check();
void on_welcome();  // confirms a pending image
bool busy();
const char* image_state();  // "valid", "pending_verify", ...
// ota.start {url, sha256, size, version}: runs in its own task, sends
// ota.progress events and the reply when the image is written and
// verified, then reboots.
void start(double cmd_id, const cJSON* args);

}  // namespace wt::ota
