// Identity and build information of this node (hello / node.info).
#pragma once

#include <string>

#include "board.hpp"
#include "cJSON.h"

namespace wt::device {

void init();
const std::string& id();          // "wt-" + 12 lowercase hex digits of the base MAC
const char* fw_version();         // firmware/VERSION
const std::string& build_time();  // ISO 8601, UTC
const char* reset_reason();
const char* running_partition();
// The pin rules and peripheral counts of this chip (CONFIG_IDF_TARGET).
const board::Chip& chip();

// Adds the identity fields shared by hello and node.info:
// device_id, fw{version,build,idf,partition}, hw{chip,cores,rev,flash_mb,board}, reset_reason.
void add_identity(cJSON* obj);

}  // namespace wt::device
