// Runtime data in NVS partition "nvs", namespace "wt":
//   config   blob, the canonical config JSON (see README "Config hash")
//   dac_zero blob, GP8403 outputs still to be set to 0 V (gp8403::list_json);
//            kept across a factory reset: it is about hardware, not settings
#pragma once

#include <string>

#include "status.hpp"

namespace wt::store {

void init();  // nvs_flash_init of the default partition
bool load_config(std::string* json);
Status save_config(const std::string& json);
void erase_config();

bool load_dac_list(std::string* json);
Status save_dac_list(const std::string& json);  // "" erases it

void erase_all();  // factory reset of the "wt" namespace

}  // namespace wt::store
