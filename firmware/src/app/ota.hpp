// Firmware update over HTTP with rollback (node-protocol.md "OTA update").
#pragma once

#include "cJSON.h"
#include "link.hpp"

namespace wt::ota {

// At boot: a freshly installed image (pending verify) is confirmed once it
// has kept a session with the server for 45 s without a restart. If that has
// not happened 150 s after boot, the node reboots and the bootloader rolls
// back; so does any crash or reset before then.
void boot_check();
bool busy();
const char* image_state();  // "valid", "pending_verify", ...
// ota.start {url, sha256, size, version}: runs in its own task, sends
// ota.progress events and the reply when the image is written and
// verified, then reboots.
void start(const link::ReplyTo& re, const cJSON* args);

}  // namespace wt::ota
