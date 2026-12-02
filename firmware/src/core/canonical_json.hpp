// Canonical JSON form of a config document, the input of config_hash.
//
//   * object members sorted by key (byte order of the UTF-8 key),
//   * no whitespace,
//   * numbers as in json::append_number, strings as in json::append_string.
//
// This equals Python's
//   json.dumps(canon(obj), sort_keys=True, separators=(",", ":"),
//              ensure_ascii=False, allow_nan=False)
// where canon() turns floats that are whole numbers (|x| < 2**53) into ints.
#pragma once

#include <string>

#include "cJSON.h"

namespace wt::json {

std::string canonical(const cJSON* item);

// "sha256:" + hex digest of canonical(item).
std::string canonical_hash(const cJSON* item);

}  // namespace wt::json
