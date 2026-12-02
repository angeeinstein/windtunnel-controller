#include "canonical_json.hpp"

#include <algorithm>
#include <cstring>
#include <vector>

#include "json_fmt.hpp"
#include "sha256.hpp"

namespace wt::json {
namespace {

void write(std::string& out, const cJSON* it) {
  if (cJSON_IsObject(it)) {
    std::vector<const cJSON*> members;
    for (const cJSON* c = it->child; c; c = c->next) members.push_back(c);
    std::stable_sort(members.begin(), members.end(), [](const cJSON* a, const cJSON* b) {
      return std::strcmp(a->string, b->string) < 0;
    });
    out += '{';
    bool first = true;
    for (const cJSON* m : members) {
      if (!first) out += ',';
      first = false;
      append_string(out, m->string);
      out += ':';
      write(out, m);
    }
    out += '}';
  } else if (cJSON_IsArray(it)) {
    out += '[';
    bool first = true;
    for (const cJSON* c = it->child; c; c = c->next) {
      if (!first) out += ',';
      first = false;
      write(out, c);
    }
    out += ']';
  } else if (cJSON_IsString(it)) {
    append_string(out, it->valuestring);
  } else if (cJSON_IsNumber(it)) {
    append_number(out, it->valuedouble);
  } else if (cJSON_IsTrue(it)) {
    out += "true";
  } else if (cJSON_IsFalse(it)) {
    out += "false";
  } else {
    out += "null";
  }
}

}  // namespace

std::string canonical(const cJSON* item) {
  std::string out;
  out.reserve(1024);
  write(out, item);
  return out;
}

std::string canonical_hash(const cJSON* item) { return "sha256:" + sha256_hex(canonical(item)); }

}  // namespace wt::json
