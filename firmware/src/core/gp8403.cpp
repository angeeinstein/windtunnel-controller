#include "gp8403.hpp"

#include <cmath>
#include <cstring>
#include <string>

namespace wt::gp8403 {
namespace {

bool is_driver(const cJSON* c, const char* name) {
  const cJSON* d = cJSON_GetObjectItemCaseSensitive(c, "driver");
  return cJSON_IsString(d) && std::strcmp(d->valuestring, name) == 0;
}

// A whole number within lo..hi from `obj[key]`; `def` when it is missing,
// false when it is there but not such a number.
bool whole(const cJSON* obj, const char* key, double lo, double hi, double def, double* out) {
  const cJSON* v = cJSON_GetObjectItemCaseSensitive(obj, key);
  if (!v) {
    *out = def;
    return true;
  }
  if (!cJSON_IsNumber(v) || v->valuedouble != std::floor(v->valuedouble) || v->valuedouble < lo || v->valuedouble > hi)
    return false;
  *out = v->valuedouble;
  return true;
}

// An I2C pin of this chip (what config validation allows for sda and scl).
bool i2c_pin(const cJSON* pins, const char* name, const board::Chip& chip, int* gpio) {
  const cJSON* p = cJSON_GetObjectItemCaseSensitive(pins, name);
  if (!cJSON_IsNumber(p) || p->valuedouble != std::floor(p->valuedouble) || p->valuedouble < 0 || p->valuedouble > 63)
    return false;
  std::string warning;
  if (!board::check_pin(chip, int(p->valuedouble), board::PinRole::Io, &warning).empty()) return false;
  *gpio = int(p->valuedouble);
  return true;
}

}  // namespace

std::vector<BootBus> boot_outputs(const cJSON* cfg, const board::Chip& chip) {
  std::vector<BootBus> buses;
  std::vector<std::string> bus_ids;  // of `buses`, in the same order
  const cJSON* comps = cJSON_GetObjectItemCaseSensitive(cfg, "components");
  if (!cJSON_IsArray(comps)) return buses;
  const cJSON* c;
  cJSON_ArrayForEach(c, comps) {
    if (!is_driver(c, "gp8403")) continue;
    const cJSON* params = cJSON_GetObjectItemCaseSensitive(c, "params");
    double address, output;
    if (!whole(params, "address", 88, 95, 88, &address) || !whole(params, "output", 0, 1, 0, &output)) continue;
    const cJSON* use = cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(c, "uses"), "bus");
    if (!cJSON_IsString(use)) continue;
    std::string id = use->valuestring;
    size_t i = 0;
    while (i < bus_ids.size() && bus_ids[i] != id) ++i;
    if (i == bus_ids.size()) {  // the bus's first output: find the bus
      const cJSON* bus = nullptr;
      const cJSON* b;
      cJSON_ArrayForEach(b, comps) {
        const cJSON* bid = cJSON_GetObjectItemCaseSensitive(b, "id");
        if (is_driver(b, "i2c_bus") && cJSON_IsString(bid) && id == bid->valuestring) bus = b;
      }
      if (!bus) continue;
      const cJSON* pins = cJSON_GetObjectItemCaseSensitive(bus, "pins");
      const cJSON* bparams = cJSON_GetObjectItemCaseSensitive(bus, "params");
      BootBus bb;
      double freq;
      if (!i2c_pin(pins, "sda", chip, &bb.sda) || !i2c_pin(pins, "scl", chip, &bb.scl) || bb.sda == bb.scl) continue;
      if (!whole(bparams, "freq_hz", 10000, 1000000, 400000, &freq)) freq = 400000;
      bb.freq_hz = uint32_t(freq);
      const cJSON* pullup = cJSON_GetObjectItemCaseSensitive(bparams, "pullup");
      bb.pullup = !cJSON_IsFalse(pullup);
      buses.push_back(bb);
      bus_ids.push_back(id);
    }
    BootOutput o{uint8_t(address), int(output)};
    bool seen = false;
    for (const BootOutput& x : buses[i].outputs)
      if (x.address == o.address && x.output == o.output) seen = true;
    if (!seen) buses[i].outputs.push_back(o);
  }
  return buses;
}

std::vector<BootBus> removed_outputs(const std::vector<BootBus>& before, const std::vector<BootBus>& after) {
  std::vector<BootBus> out;
  for (const BootBus& b : before) {
    BootBus r = b;
    r.outputs.clear();
    for (const BootOutput& o : b.outputs) {
      bool kept = false;
      for (const BootBus& a : after)
        if (a.sda == b.sda && a.scl == b.scl)
          for (const BootOutput& x : a.outputs)
            if (x.address == o.address && x.output == o.output) kept = true;
      if (!kept) r.outputs.push_back(o);
    }
    if (!r.outputs.empty()) out.push_back(r);
  }
  return out;
}

}  // namespace wt::gp8403
