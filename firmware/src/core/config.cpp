#include "config.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <set>

#include "actuator.hpp"
#include "ads1115.hpp"
#include "as5600.hpp"
#include "board.hpp"
#include "gp8403.hpp"

namespace wt {
namespace {

// The share of an I2C bus's time its devices may take together.
constexpr double kMaxBusShare = 0.6;

// Clock cycles per second a device takes on its bus (9 a byte, address and
// register bytes included).
double bus_clocks_per_s(const ComponentConfig& cc) {
  if (cc.driver == "ads1115")
    return double(cc.params.integer("rate_hz")) * cc.params.integer("avg") * ads1115::kTransferClocks;
  if (cc.driver == "as5600")
    return double(cc.params.integer("rate_hz")) * (cc.params.integer("avg") + 1) * as5600::kReadClocks;
  if (cc.driver == "sdp8xx") return double(cc.params.integer("rate_hz")) * 10 * 9;  // its 9-byte reading
  if (cc.driver == "bme280") return double(cc.params.integer("rate_hz")) * 20 * 9;  // its data and settings read back
  if (cc.driver == "gp8403") return gp8403::kBusClocksPerS;  // at most one write per actuator tick
  return 0;
}


const ParamValue& lookup(const Params& p, const char* name) {
  static const ParamValue empty;
  auto it = p.values.find(name);
  return it == p.values.end() ? empty : it->second;
}

bool is_integer(double v) { return std::isfinite(v) && v == std::floor(v); }

std::string fmt_num(double v) {
  char b[32];
  if (is_integer(v) && std::fabs(v) < 1e15)
    std::snprintf(b, sizeof b, "%.0f", v);
  else
    std::snprintf(b, sizeof b, "%g", v);
  return b;
}

// Parses one value against its spec. Returns "" or an error message.
std::string parse_value(const ParamSpec& s, const cJSON* v, ParamValue* out) {
  switch (s.type) {
    case ParamType::Int:
    case ParamType::Float: {
      if (!cJSON_IsNumber(v)) return "must be a number";
      double d = v->valuedouble;
      if (s.type == ParamType::Int && !is_integer(d)) return "must be a whole number";
      if (d < s.min || d > s.max)
        return "must be between " + fmt_num(s.min) + " and " + fmt_num(s.max);
      out->num = d;
      return "";
    }
    case ParamType::Bool:
      if (!cJSON_IsBool(v)) return "must be true or false";
      out->num = cJSON_IsTrue(v) ? 1 : 0;
      return "";
    case ParamType::Enum:
      if (s.is_string_enum()) {
        if (cJSON_IsString(v)) {
          for (const auto& sv : s.str_values) {
            if (sv == v->valuestring) {
              out->str = sv;
              return "";
            }
          }
        }
        std::string allowed;
        for (const auto& sv : s.str_values) allowed += (allowed.empty() ? "" : ", ") + sv;
        return "must be one of: " + allowed;
      } else {
        if (cJSON_IsNumber(v)) {
          for (double ev : s.values) {
            if (ev == v->valuedouble) {
              out->num = ev;
              return "";
            }
          }
        }
        std::string allowed;
        for (double ev : s.values) allowed += (allowed.empty() ? "" : ", ") + fmt_num(ev);
        return "must be one of: " + allowed;
      }
    case ParamType::String:
      if (!cJSON_IsString(v)) return "must be a string";
      if (std::strlen(v->valuestring) > s.max_len)
        return "must be at most " + std::to_string(s.max_len) + " characters";
      out->str = v->valuestring;
      return "";
  }
  return "unsupported type";
}

ParamValue default_value(const ParamSpec& s) {
  ParamValue pv;
  pv.num = s.def;
  pv.str = s.str_def;
  return pv;
}

// Letters, digits and _: the id becomes part of channel names (<node>.<id>.<channel>), which
// formulas on the server refer to; a '-' would read as a minus there.
bool valid_id(const char* s) {
  size_t n = std::strlen(s);
  if (n < 1 || n > 32) return false;
  if (!((s[0] >= 'a' && s[0] <= 'z') || (s[0] >= 'A' && s[0] <= 'Z'))) return false;
  for (size_t i = 1; i < n; ++i) {
    char c = s[i];
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
              c == '_';
    if (!ok) return false;
  }
  return true;
}

void warn_unknown_keys(const cJSON* obj, std::initializer_list<const char*> known,
                       const std::string& comp, std::vector<Issue>& warnings) {
  for (const cJSON* m = obj->child; m; m = m->next) {
    bool found = false;
    for (const char* k : known)
      if (std::strcmp(k, m->string) == 0) found = true;
    if (!found) warnings.push_back({comp, m->string, "unknown field, ignored"});
  }
}

}  // namespace

double Params::num(const char* name) const { return lookup(*this, name).num; }
int Params::integer(const char* name) const { return static_cast<int>(lookup(*this, name).num); }
bool Params::flag(const char* name) const { return lookup(*this, name).num != 0; }
const std::string& Params::str(const char* name) const { return lookup(*this, name).str; }

const char* failsafe_action_name(FailsafeAction a) {
  switch (a) {
    case FailsafeAction::Hold: return "hold";
    case FailsafeAction::Value: return "value";
    case FailsafeAction::Disable: return "disable";
  }
  return "?";
}

bool parse_params(const std::vector<ParamSpec>& specs, const cJSON* obj, Params* out,
                  std::string* err, std::string* name) {
  out->values.clear();
  name->clear();
  if (obj && !cJSON_IsNull(obj) && !cJSON_IsObject(obj)) {
    *err = "must be an object";
    return false;
  }
  if (obj && cJSON_IsObject(obj)) {
    for (const cJSON* m = obj->child; m; m = m->next) {
      bool known = false;
      for (const auto& s : specs)
        if (s.name == m->string) known = true;
      if (!known) {
        *name = m->string;
        *err = std::string("unknown parameter '") + m->string + "'";
        return false;
      }
    }
  }
  for (const auto& s : specs) {
    const cJSON* v = cJSON_IsObject(obj) ? cJSON_GetObjectItemCaseSensitive(obj, s.name.c_str())
                                         : nullptr;
    if (!v) {
      out->values[s.name] = default_value(s);
      continue;
    }
    ParamValue pv;
    std::string e = parse_value(s, v, &pv);
    if (!e.empty()) {
      *name = s.name;
      *err = s.name + " " + e;
      return false;
    }
    out->values[s.name] = pv;
  }
  return true;
}

ValidationResult validate_config(const cJSON* root, const ValidateOptions& opt) {
  ValidationResult r;
  auto& errors = r.errors;
  auto& warnings = r.warnings;
  NodeConfig& cfg = r.config;

  if (!cJSON_IsObject(root)) {
    errors.push_back({"", "", "config must be a JSON object"});
    return r;
  }
  warn_unknown_keys(root, {"schema", "name", "batch_ms", "components"}, "", warnings);

  const cJSON* schema = cJSON_GetObjectItemCaseSensitive(root, "schema");
  if (!cJSON_IsNumber(schema) || schema->valuedouble != kConfigSchema) {
    errors.push_back({"", "schema", "schema must be " + std::to_string(kConfigSchema)});
    return r;
  }
  const cJSON* name = cJSON_GetObjectItemCaseSensitive(root, "name");
  if (name && !cJSON_IsNull(name)) {
    if (!cJSON_IsString(name) || std::strlen(name->valuestring) > 64)
      errors.push_back({"", "name", "name must be a string of at most 64 characters"});
    else
      cfg.name = name->valuestring;
  }
  const cJSON* batch = cJSON_GetObjectItemCaseSensitive(root, "batch_ms");
  if (batch) {
    if (!cJSON_IsNumber(batch) || !is_integer(batch->valuedouble) || batch->valuedouble < 20 ||
        batch->valuedouble > 1000)
      errors.push_back({"", "batch_ms", "batch_ms must be a whole number between 20 and 1000"});
    else
      cfg.batch_ms = static_cast<uint32_t>(batch->valuedouble);
  }

  const cJSON* comps = cJSON_GetObjectItemCaseSensitive(root, "components");
  if (!cJSON_IsArray(comps)) {
    errors.push_back({"", "components", "components must be an array"});
    return r;
  }
  if (static_cast<size_t>(cJSON_GetArraySize(comps)) > kMaxComponents) {
    errors.push_back({"", "components",
                      "at most " + std::to_string(kMaxComponents) + " components are supported"});
    return r;
  }

  // First pass: ids and drivers, so `uses` can refer to any component.
  std::map<std::string, const DriverSpec*> drivers_by_id;
  int index = 0;
  for (const cJSON* c = comps->child; c; c = c->next, ++index) {
    std::string label = "#" + std::to_string(index);
    if (!cJSON_IsObject(c)) {
      errors.push_back({label, "", "component must be an object"});
      continue;
    }
    const cJSON* id = cJSON_GetObjectItemCaseSensitive(c, "id");
    if (!cJSON_IsString(id) || !valid_id(id->valuestring)) {
      errors.push_back({label, "id",
                        "id must be 1-32 characters: a letter, then letters, digits or _"});
      continue;
    }
    if (drivers_by_id.count(id->valuestring)) {
      errors.push_back({id->valuestring, "id", "duplicate component id"});
      continue;
    }
    const cJSON* drv = cJSON_GetObjectItemCaseSensitive(c, "driver");
    const DriverSpec* spec = cJSON_IsString(drv) ? find_driver(drv->valuestring) : nullptr;
    if (!spec) {
      errors.push_back({id->valuestring, "driver",
                        cJSON_IsString(drv)
                            ? std::string("unknown driver '") + drv->valuestring + "'"
                            : std::string("driver is missing")});
    }
    drivers_by_id[id->valuestring] = spec;
  }

  std::map<int, std::string> pin_owner;  // gpio -> "component.pin"
  std::set<std::string> bad_params;      // components whose params were refused (and are incomplete)
  index = 0;
  for (const cJSON* c = comps->child; c; c = c->next, ++index) {
    if (!cJSON_IsObject(c)) continue;
    const cJSON* idj = cJSON_GetObjectItemCaseSensitive(c, "id");
    if (!cJSON_IsString(idj) || !valid_id(idj->valuestring)) continue;
    std::string id = idj->valuestring;
    const DriverSpec* spec = drivers_by_id[id];
    if (!spec) continue;
    // Skip the second of two duplicates (already reported).
    bool dup = false;
    for (const auto& done : cfg.components)
      if (done.id == id) dup = true;
    if (dup) continue;

    ComponentConfig cc;
    cc.id = id;
    cc.driver = spec->driver;
    cc.spec = spec;
    warn_unknown_keys(c, {"id", "driver", "version", "pins", "params", "failsafe", "uses"}, id,
                      warnings);

    const cJSON* ver = cJSON_GetObjectItemCaseSensitive(c, "version");
    if (ver && !(cJSON_IsNumber(ver) && ver->valuedouble == spec->version)) {
      errors.push_back({id, "version",
                        "this firmware has " + spec->driver + " version " +
                            std::to_string(spec->version) + " only"});
    }

    // Pins
    const cJSON* pins = cJSON_GetObjectItemCaseSensitive(c, "pins");
    if (pins && !cJSON_IsObject(pins)) {
      errors.push_back({id, "pins", "pins must be an object"});
      pins = nullptr;
    }
    if (pins) {
      for (const cJSON* p = pins->child; p; p = p->next) {
        std::string field = std::string("pins.") + p->string;
        const PinSpec* ps = spec->pin(p->string);
        if (!ps) {
          errors.push_back({id, field, std::string("unknown pin '") + p->string + "'"});
          continue;
        }
        if (!cJSON_IsNumber(p) || !is_integer(p->valuedouble)) {
          errors.push_back({id, field, "pin must be a GPIO number"});
          continue;
        }
        int gpio = static_cast<int>(p->valuedouble);
        std::string warn;
        std::string e = board::check_pin(opt.chip, gpio, ps->role, &warn);
        if (!e.empty()) {
          errors.push_back({id, field, e});
          continue;
        }
        if (!warn.empty()) warnings.push_back({id, field, warn});
        auto owner = pin_owner.find(gpio);
        if (owner != pin_owner.end()) {
          errors.push_back(
              {id, field, "GPIO " + std::to_string(gpio) + " is already used by " + owner->second});
          continue;
        }
        pin_owner[gpio] = id + "." + p->string;
        if (gpio == opt.status_led_gpio)
          warnings.push_back({id, field,
                              "GPIO " + std::to_string(gpio) +
                                  " is the status LED; the LED is disabled while this config runs"});
        cc.pins[p->string] = gpio;
      }
    }
    for (const auto& ps : spec->pins) {
      if (ps.required && !cc.pins.count(ps.name) &&
          !(pins && cJSON_GetObjectItemCaseSensitive(pins, ps.name.c_str())))
        errors.push_back({id, "pins." + ps.name, "required pin is missing"});
    }

    // Params
    const cJSON* params = cJSON_GetObjectItemCaseSensitive(c, "params");
    std::string perr, pname;
    bool params_ok = parse_params(spec->params, params, &cc.params, &perr, &pname);
    if (!params_ok) {
      errors.push_back({id, pname.empty() ? "params" : "params." + pname, perr});
      bad_params.insert(id);
    }

    // Uses (bus references)
    const cJSON* uses = cJSON_GetObjectItemCaseSensitive(c, "uses");
    if (uses && !cJSON_IsObject(uses)) {
      errors.push_back({id, "uses", "uses must be an object"});
      uses = nullptr;
    }
    if (uses) {
      for (const cJSON* u = uses->child; u; u = u->next) {
        bool known = false;
        for (const auto& us : spec->uses)
          if (us.name == u->string) known = true;
        if (!known)
          errors.push_back({id, std::string("uses.") + u->string,
                            std::string("unknown reference '") + u->string + "'"});
      }
    }
    for (const auto& us : spec->uses) {
      const cJSON* u = uses ? cJSON_GetObjectItemCaseSensitive(uses, us.name.c_str()) : nullptr;
      std::string field = "uses." + us.name;
      if (!cJSON_IsString(u)) {
        errors.push_back({id, field, "missing reference to a " + us.driver + " component"});
        continue;
      }
      auto target = drivers_by_id.find(u->valuestring);
      if (target == drivers_by_id.end()) {
        errors.push_back(
            {id, field, std::string("there is no component '") + u->valuestring + "'"});
        continue;
      }
      if (target->second && target->second->driver != us.driver) {
        errors.push_back({id, field,
                          std::string("'") + u->valuestring + "' is not a " + us.driver +
                              " component"});
        continue;
      }
      cc.uses[us.name] = u->valuestring;
    }

    // Failsafe (actuators only)
    const cJSON* fs = cJSON_GetObjectItemCaseSensitive(c, "failsafe");
    if (fs && !cJSON_IsNull(fs)) {
      if (!spec->has_outputs()) {
        errors.push_back({id, "failsafe", spec->driver + " has no outputs, so no failsafe"});
      } else if (!cJSON_IsObject(fs)) {
        errors.push_back({id, "failsafe", "failsafe must be an object"});
      } else {
        cc.failsafe.given = true;
        const cJSON* to = cJSON_GetObjectItemCaseSensitive(fs, "timeout_ms");
        if (to) {
          if (!cJSON_IsNumber(to) || !is_integer(to->valuedouble) || to->valuedouble < 50 ||
              to->valuedouble > 600000)
            errors.push_back({id, "failsafe.timeout_ms",
                              "timeout_ms must be a whole number between 50 and 600000"});
          else
            cc.failsafe.timeout_ms = static_cast<uint32_t>(to->valuedouble);
        }
        const cJSON* act = cJSON_GetObjectItemCaseSensitive(fs, "action");
        const char* a = cJSON_IsString(act) ? act->valuestring : "";
        if (!std::strcmp(a, "hold")) {
          cc.failsafe.action = FailsafeAction::Hold;
        } else if (!std::strcmp(a, "value")) {
          cc.failsafe.action = FailsafeAction::Value;
          const cJSON* val = cJSON_GetObjectItemCaseSensitive(fs, "value");
          if (!cJSON_IsNumber(val))
            errors.push_back({id, "failsafe.value", "action \"value\" needs a numeric value"});
          else
            cc.failsafe.value = val->valuedouble;
        } else if (!std::strcmp(a, "disable")) {
          cc.failsafe.action = FailsafeAction::Disable;
        } else {
          errors.push_back(
              {id, "failsafe.action", "action must be one of: hold, value, disable"});
        }
      }
    } else if (spec->has_outputs()) {
      warnings.push_back({id, "failsafe",
                          "no failsafe given; the output holds its position 1000 ms after the "
                          "last setpoint or when the link drops"});
    }

    if (spec->check && params_ok) spec->check(cc, opt.chip, errors, warnings);
    cfg.components.push_back(std::move(cc));
  }

  // Cross-component checks.
  // I2C addresses: one device per address on a bus. Several ads1115
  // components at one address are inputs of the same chip; together they may
  // need at most the chip's time (ads1115.hpp). Two gp8403 components at one
  // address are the chip's two outputs, which have one range.
  std::map<std::pair<std::string, int>, const ComponentConfig*> i2c_addrs;
  struct AdsChip {
    std::vector<const ComponentConfig*> inputs;
    uint32_t bus_hz = 0;
  };
  double as5600_share = 0;  // of the polling task, all AS5600s together (as5600.hpp)
  // Clock cycles per second each bus carries (9 a byte, address and register
  // bytes included).
  std::map<std::string, double> bus_clocks;
  std::string as5600_last;
  std::map<std::pair<std::string, int>, AdsChip> ads_chips;
  std::map<std::pair<std::string, int>, std::vector<const ComponentConfig*>> dac_chips;  // gp8403 outputs
  std::map<std::string, uint32_t> bus_hz;
  for (const auto& cc : cfg.components)
    if (cc.driver == "i2c_bus" && !bad_params.count(cc.id)) bus_hz[cc.id] = uint32_t(cc.params.integer("freq_hz"));
  // LED PWM: one channel per servo_pwm and pwm_out, one timer per
  // frequency and resolution (drivers/ledc_shared.cpp hands them out alike).
  const board::Chip& chip = opt.chip;
  int buses = 0, pwm_outputs = 0, rgb_leds = 0;
  bool led_pin_used = false;  // the status LED is then off and its RMT channel free
  std::set<std::pair<uint32_t, int>> pwm_timers;
  for (const auto& cc : cfg.components) {
    if (cc.driver == "i2c_bus") ++buses;
    if (cc.driver == "rgb_led") ++rgb_leds;
    for (const auto& p : cc.pins)
      if (p.second == opt.status_led_gpio) led_pin_used = true;
    if (cc.driver == "servo_pwm") {
      ++pwm_outputs;
      pwm_timers.insert({kServoFreqHz, kServoBits});
    }
    if (cc.driver == "pwm_out") {
      ++pwm_outputs;
      uint32_t f = uint32_t(cc.params.integer("freq_hz"));
      int bits = ledc_pwm_bits(kLedcClockHz, f, chip.ledc_timer_bits);
      if (bits) pwm_timers.insert({f, bits});  // 0: check_pwm_out has refused the frequency
    }
    auto bus = cc.uses.find("bus");
    if (bus != cc.uses.end() && cc.spec->param("address") && !bad_params.count(cc.id)) {
      std::pair<std::string, int> key{bus->second, cc.params.integer("address")};
      auto [it, added] = i2c_addrs.insert({key, &cc});
      bool same_chip = !added && cc.driver == it->second->driver && (cc.driver == "ads1115" || cc.driver == "gp8403");
      if (!added && !same_chip)
        errors.push_back({cc.id, "params.address",
                          "another device on bus '" + bus->second + "' has the same address (" + it->second->id + ")"});
      if (cc.driver == "gp8403") {
        std::vector<const ComponentConfig*>& outs = dac_chips[key];
        char where[96];
        std::snprintf(where, sizeof where, "the GP8403 at 0x%02x on bus '%s'", unsigned(key.second), key.first.c_str());
        for (const ComponentConfig* other : outs) {
          if (cc.params.integer("output") == other->params.integer("output")) {
            errors.push_back({cc.id, "params.output",
                              "output " + std::to_string(cc.params.integer("output")) + " of " + where +
                                  " is already used by " + other->id});
            break;
          }
          if (cc.params.num("range_v") != other->params.num("range_v")) {
            errors.push_back({cc.id, "params.range_v",
                              std::string("both outputs of ") + where + " have one range: set range_v to " +
                                  fmt_num(other->params.num("range_v")) + " as " + other->id + " has"});
            break;
          }
        }
        outs.push_back(&cc);
      }
      auto hz = bus_hz.find(bus->second);
      if (double clocks = bus_clocks_per_s(cc); clocks > 0) {
        bus_clocks[bus->second] += clocks;
      }
      if (cc.driver == "ads1115" && hz != bus_hz.end()) {
        AdsChip& ads = ads_chips[key];
        ads.inputs.push_back(&cc);
        ads.bus_hz = hz->second;
      }
      if (cc.driver == "as5600" && hz != bus_hz.end()) {
        int avg = cc.params.integer("avg");
        int64_t us = as5600::sample_us(avg, hz->second);
        if (us > as5600::kMaxSampleUs) {
          char msg[256];
          std::snprintf(msg, sizeof msg,
                        "averaging %d readings takes %.1f ms on a %u kHz bus, at most %.0f ms leaves the other "
                        "sensors their turn; lower avg or raise the bus clock",
                        avg, us / 1000.0, unsigned(hz->second / 1000), as5600::kMaxSampleUs / 1000.0);
          errors.push_back({cc.id, "params.avg", msg});
        }
        as5600_share += cc.params.integer("rate_hz") * double(us) / 1e6;
        as5600_last = cc.id;
      }
    }
  }
  for (const auto& [key, ads] : ads_chips) {
    int fastest = 1;
    for (const ComponentConfig* in : ads.inputs) fastest = std::max(fastest, int(in->params.integer("rate_hz")));
    double load = 0;
    for (const ComponentConfig* in : ads.inputs)
      load += ads1115::load(in->params.integer("rate_hz"), in->params.integer("avg"), fastest, ads.bus_hz);
    if (load <= ads1115::kMaxLoad) continue;
    char msg[256];
    std::snprintf(msg, sizeof msg,
                  "the ADS1115 at 0x%02x on bus '%s' cannot convert that fast: its inputs together need %.0f %% "
                  "of its time, at most %.0f %% is possible; lower rate_hz or avg of its inputs",
                  unsigned(key.second), key.first.c_str(), load * 100, ads1115::kMaxLoad * 100);
    errors.push_back({ads.inputs.back()->id, "params.rate_hz", msg});
  }
  // On the bus, whose clock is the one setting every device has a part in.
  for (const auto& [bus, clocks] : bus_clocks) {
    auto hz = bus_hz.find(bus);
    if (hz == bus_hz.end() || clocks <= kMaxBusShare * hz->second) continue;
    char msg[320];
    std::snprintf(msg, sizeof msg,
                  "the devices on this bus together would keep it busy %.0f %% of the time at %u kHz, at most %.0f %% "
                  "leaves room for retries; raise freq_hz, lower rate_hz or avg of its sensors, or move devices to "
                  "another bus (a gp8403 output counts as 100 writes a second)",
                  clocks / hz->second * 100, unsigned(hz->second / 1000), kMaxBusShare * 100);
    errors.push_back({bus, "params.freq_hz", msg});
  }
  if (as5600_share > as5600::kMaxShare) {
    char msg[256];
    std::snprintf(msg, sizeof msg,
                  "the AS5600s together would take %.0f %% of the time the I2C sensors are read in, at most %.0f %% "
                  "leaves the others their turn; lower rate_hz or avg",
                  as5600_share * 100, as5600::kMaxShare * 100);
    errors.push_back({as5600_last, "params.rate_hz", msg});
  }
  if (buses > chip.i2c_buses)
    errors.push_back({"", "components",
                      std::string("the ") + chip.title + " has only " + std::to_string(chip.i2c_buses) +
                          (chip.i2c_buses == 1 ? " I2C controller" : " I2C controllers")});
  if (pwm_outputs > chip.ledc_channels)
    errors.push_back({"", "components",
                      "at most " + std::to_string(chip.ledc_channels) +
                          " servo_pwm and pwm_out components together are supported on the " + chip.title});
  if (int(pwm_timers.size()) > chip.ledc_timers)
    errors.push_back({"", "components",
                      "at most " + std::to_string(chip.ledc_timers) + " different PWM frequencies are supported on the " +
                          chip.title + " (servo_pwm runs at " + std::to_string(kServoFreqHz) + " Hz)"});
  // RMT: one sending channel per rgb_led, and one for the RGB status LED
  // while no component uses its pin.
  bool led_holds_rmt = opt.status_led_rmt && !led_pin_used;
  int rmt_free = chip.rmt_tx_channels - (led_holds_rmt ? 1 : 0);
  if (rgb_leds > rmt_free) {
    std::string msg = "at most " + std::to_string(rmt_free) +
                      (rmt_free == 1 ? " rgb_led component is" : " rgb_led components are") + " supported on the " +
                      chip.title;
    if (led_holds_rmt)
      msg += " (it has " + std::to_string(chip.rmt_tx_channels) + " RMT channels, and the status LED on GPIO " +
             std::to_string(opt.status_led_gpio) + " uses one; an rgb_led on that pin takes it over)";
    errors.push_back({"", "components", msg});
  }
  return r;
}

bool operator==(const ComponentConfig& a, const ComponentConfig& b) {
  auto same_params = [](const Params& x, const Params& y) {
    if (x.values.size() != y.values.size()) return false;
    for (const auto& [name, v] : x.values) {
      auto it = y.values.find(name);
      if (it == y.values.end() || it->second.num != v.num || it->second.str != v.str) return false;
    }
    return true;
  };
  return a.id == b.id && a.driver == b.driver && a.pins == b.pins && same_params(a.params, b.params) &&
         a.uses == b.uses && a.failsafe.timeout_ms == b.failsafe.timeout_ms &&
         a.failsafe.action == b.failsafe.action && a.failsafe.value == b.failsafe.value;
}

cJSON* issues_to_json(const std::vector<Issue>& issues) {
  cJSON* arr = cJSON_CreateArray();
  for (const auto& i : issues) {
    cJSON* o = cJSON_CreateObject();
    if (i.component.empty())
      cJSON_AddNullToObject(o, "component");
    else
      cJSON_AddStringToObject(o, "component", i.component.c_str());
    cJSON_AddStringToObject(o, "field", i.field.c_str());
    cJSON_AddStringToObject(o, "msg", i.msg.c_str());
    cJSON_AddItemToArray(arr, o);
  }
  return arr;
}

std::string issues_summary(const std::vector<Issue>& issues) {
  if (issues.empty()) return "";
  const Issue& i = issues.front();
  std::string s;
  if (!i.component.empty()) s += i.component + ": ";
  if (!i.field.empty()) s += i.field + ": ";
  s += i.msg;
  if (issues.size() > 1) s += " (and " + std::to_string(issues.size() - 1) + " more)";
  return s;
}

}  // namespace wt
