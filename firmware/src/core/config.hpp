// Node configuration model (node-protocol.md "Configuration model"):
// parsing, validation against the catalogue, and defaults.
#pragma once

#include <cstdint>
#include <map>
#include <string>
#include <vector>

#include "cJSON.h"
#include "catalog.hpp"

namespace wt {

constexpr int kConfigSchema = 1;
constexpr size_t kMaxComponents = 16;
constexpr size_t kMaxConfigBytes = 8192;  // canonical JSON, stored in NVS

struct ParamValue {
  double num = 0;   // Int, Float, Bool (0/1), numeric Enum
  std::string str;  // String, string Enum
};

class Params {
 public:
  std::map<std::string, ParamValue> values;
  double num(const char* name) const;
  int integer(const char* name) const;
  bool flag(const char* name) const;
  const std::string& str(const char* name) const;
};

enum class FailsafeAction { Hold, Value, Disable };
const char* failsafe_action_name(FailsafeAction a);

struct FailsafeConfig {
  bool given = false;  // false: the defaults below were used
  uint32_t timeout_ms = 1000;
  FailsafeAction action = FailsafeAction::Hold;
  double value = 0;
};

struct ComponentConfig {
  std::string id;
  std::string driver;
  const DriverSpec* spec = nullptr;
  std::map<std::string, int> pins;
  Params params;
  std::map<std::string, std::string> uses;
  FailsafeConfig failsafe;
};

// Same id, driver, pins, params, uses and failsafe behaviour: the component
// would run exactly as before (`failsafe.given` only changes warnings).
bool operator==(const ComponentConfig& a, const ComponentConfig& b);
inline bool operator!=(const ComponentConfig& a, const ComponentConfig& b) { return !(a == b); }

struct NodeConfig {
  int schema = kConfigSchema;
  std::string name;
  uint32_t batch_ms = 100;
  std::vector<ComponentConfig> components;
};

// One validation finding. `component` is the component id ("" for the
// document itself); `field` is e.g. "pins.sda", "params.gain".
struct Issue {
  std::string component;
  std::string field;
  std::string msg;
};

struct ValidationResult {
  NodeConfig config;
  std::vector<Issue> errors;
  std::vector<Issue> warnings;
  bool ok() const { return errors.empty(); }
};

struct ValidateOptions {
  const board::Chip& chip;   // pin rules and peripheral counts of this node's chip
  int status_led_gpio = -1;  // a component using this pin disables the LED (warning)
  bool status_led_rmt = false;  // the LED is an RGB LED and holds an RMT channel while it is on
};

ValidationResult validate_config(const cJSON* root, const ValidateOptions& opt);

// Parses `args` against a list of specs (params or action args), filling in
// defaults. Returns false on the first problem, with a message in *err and the
// parameter's name (empty if the object itself is wrong) in *name.
bool parse_params(const std::vector<ParamSpec>& specs, const cJSON* obj, Params* out,
                  std::string* err, std::string* name);

// [{"component": "aoa", "field": "pins.signal", "msg": "..."}], component null for "".
cJSON* issues_to_json(const std::vector<Issue>& issues);
// "aoa: pins.signal: ...; 2 more" for error.msg
std::string issues_summary(const std::vector<Issue>& issues);

}  // namespace wt
