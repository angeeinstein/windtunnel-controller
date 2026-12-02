// Runtime data in NVS partition "nvs", namespace "wt":
//   config   blob, the canonical config JSON (see README "Config hash")
#pragma once

#include <string>

#include "status.hpp"

namespace wt::store {

void init();  // nvs_flash_init of the default partition
bool load_config(std::string* json);
Status save_config(const std::string& json);
void erase_config();

void erase_all();  // factory reset of the "wt" namespace

}  // namespace wt::store
