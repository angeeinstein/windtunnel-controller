#include "gp8403.hpp"

#include <cmath>
#include <cstdio>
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

std::vector<BootBus> merge_outputs(std::vector<BootBus> a, const std::vector<BootBus>& b) {
  for (const BootBus& nb : b) {
    BootBus* bus = nullptr;
    for (BootBus& x : a)
      if (x.sda == nb.sda && x.scl == nb.scl) bus = &x;
    if (!bus) {
      a.push_back(nb);
      continue;
    }
    bus->freq_hz = nb.freq_hz;
    bus->pullup = nb.pullup;
    for (const BootOutput& o : nb.outputs) {
      bool seen = false;
      for (const BootOutput& x : bus->outputs)
        if (x.address == o.address && x.output == o.output) seen = true;
      if (!seen) bus->outputs.push_back(o);
    }
  }
  return a;
}

std::vector<BootBus> common_outputs(const std::vector<BootBus>& a, const std::vector<BootBus>& b) {
  return removed_outputs(a, removed_outputs(a, b));
}

std::vector<BootBus> still_to_zero(const std::vector<BootBus>& list, const std::vector<BootBus>& failed,
                                   const std::vector<BootBus>& named) {
  return removed_outputs(common_outputs(list, failed), named);
}

std::string list_json(const std::vector<BootBus>& list) {
  if (list.empty()) return "";
  cJSON* arr = cJSON_CreateArray();
  for (const BootBus& b : list) {
    cJSON* o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "sda", b.sda);
    cJSON_AddNumberToObject(o, "scl", b.scl);
    cJSON_AddNumberToObject(o, "freq_hz", b.freq_hz);
    cJSON_AddBoolToObject(o, "pullup", b.pullup);
    cJSON* outs = cJSON_AddArrayToObject(o, "outputs");
    for (const BootOutput& x : b.outputs) {
      cJSON* pair = cJSON_CreateArray();
      cJSON_AddItemToArray(pair, cJSON_CreateNumber(x.address));
      cJSON_AddItemToArray(pair, cJSON_CreateNumber(x.output));
      cJSON_AddItemToArray(outs, pair);
    }
    cJSON_AddItemToArray(arr, o);
  }
  char* p = cJSON_PrintUnformatted(arr);
  std::string out = p ? p : "";
  cJSON_free(p);
  cJSON_Delete(arr);
  return out;
}

std::vector<BootBus> list_from_json(const std::string& text, const board::Chip& chip) {
  std::vector<BootBus> list;
  cJSON* arr = cJSON_ParseWithLength(text.data(), text.size());
  const cJSON* entries = cJSON_IsArray(arr) ? arr : nullptr;
  const cJSON* b;
  cJSON_ArrayForEach(b, entries) {
    BootBus bb;
    double freq;
    if (!i2c_pin(b, "sda", chip, &bb.sda) || !i2c_pin(b, "scl", chip, &bb.scl) || bb.sda == bb.scl) continue;
    if (!whole(b, "freq_hz", 10000, 1000000, 400000, &freq)) freq = 400000;
    bb.freq_hz = uint32_t(freq);
    bb.pullup = !cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(b, "pullup"));
    const cJSON* o;
    cJSON_ArrayForEach(o, cJSON_GetObjectItemCaseSensitive(b, "outputs")) {
      const cJSON* a = cJSON_GetArrayItem(o, 0);
      const cJSON* n = cJSON_GetArrayItem(o, 1);
      if (!cJSON_IsArray(o) || cJSON_GetArraySize(o) != 2 || !cJSON_IsNumber(a) || !cJSON_IsNumber(n)) continue;
      if (a->valuedouble != std::floor(a->valuedouble) || a->valuedouble < 88 || a->valuedouble > 95) continue;
      if (n->valuedouble != 0 && n->valuedouble != 1) continue;
      bb.outputs.push_back({uint8_t(a->valuedouble), int(n->valuedouble)});
    }
    if (!bb.outputs.empty()) list = merge_outputs(list, {bb});
  }
  cJSON_Delete(arr);
  return list;
}

std::string not_zeroed_msg(const BootBus& bus, const BootOutput& o) {
  char b[256];
  std::snprintf(b, sizeof b,
                "GP8403 at 0x%02x, output %d (SDA %d / SCL %d), removed from the config, could not be set to 0 V: it "
                "may still give a voltage. Check its wiring; the node tries again at every start and config change.",
                unsigned(o.address), o.output, bus.sda, bus.scl);
  return b;
}

}  // namespace wt::gp8403
