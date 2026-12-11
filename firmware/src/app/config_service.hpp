// The node's configuration: load at boot, validate/store/apply on
// config.set and welcome, report it (config.get) and its hash.
//
// Stored form: the canonical JSON of the config (core/canonical_json.hpp)
// as a blob in NVS "nvs"/"wt"/"config". config_hash = "sha256:" + sha256
// of exactly those bytes.
#pragma once

#include <string>

#include "cJSON.h"
#include "link.hpp"

namespace wt::config_service {

void boot();
std::string hash();  // "" when the node has no config
uint32_t batch_ms();
std::string name();

void set_from_command(const link::ReplyTo& re, const cJSON* config);  // config.set (replies)
void set_from_welcome(const cJSON* config);                  // emits config.applied
cJSON* get_json();                                           // config.get result
cJSON* warnings_json();  // the remarks of the config it runs ([] without one), for hello
void clear();                                                // factory reset

}  // namespace wt::config_service
