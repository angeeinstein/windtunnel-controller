// Runtime data in NVS partition "nvs", namespace "wt":
//   config   blob, the canonical config JSON (see README "Config hash")
//   offsets  string, JSON {"<component>": {"tare": 123.0}, ...}
#pragma once

#include <string>
#include <vector>

#include "status.hpp"

namespace wt::store {

void init();  // nvs_flash_init of the default partition
bool load_config(std::string* json);
Status save_config(const std::string& json);
void erase_config();

// Zero/tare offsets of driver actions, kept across reboots.
float offset(const std::string& component, const char* key, float def);
Status set_offset(const std::string& component, const char* key, float value);  // NaN removes
void keep_offsets_of(const std::vector<std::string>& component_ids);

void erase_all();  // factory reset of the "wt" namespace

}  // namespace wt::store
