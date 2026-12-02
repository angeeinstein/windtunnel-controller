// Driver catalogue: the static self-description of every driver in this
// firmware (node-protocol.md "Driver catalogue"). It drives config
// validation on the node and form generation in the UI.
#pragma once

#include <string>
#include <vector>

#include "board.hpp"

namespace wt {

struct ComponentConfig;
struct Issue;

enum class ParamType { Int, Float, Bool, Enum, String };

struct ParamSpec {
  std::string name;
  ParamType type = ParamType::Int;
  double min = 0, max = 0;               // Int, Float
  std::vector<double> values;            // Enum with numeric values
  std::vector<std::string> str_values;   // Enum with string values
  double def = 0;                        // default of Int, Float, Bool (0/1), numeric Enum
  std::string str_def;                   // default of String and string Enum
  std::string help;
  size_t max_len = 32;                   // String

  bool is_string_enum() const { return type == ParamType::Enum && !str_values.empty(); }
};

struct PinSpec {
  std::string name;
  board::PinRole role;
  bool required;
};

struct ChannelSpec {
  std::string name;
  bool out;                // false: input (node produces samples), true: output (accepts setpoints)
  std::string unit;
  double nominal_rate_hz;  // inputs only
};

struct ActionSpec {
  std::string name;
  std::vector<ParamSpec> args;
  std::string help;
  // Changes the measurement's zero (zero, tare): the server only runs it with the fan stopped
  // and still air, and keeps the fan from starting meanwhile.
  bool still_air = false;
};

struct UsesSpec {
  std::string name;    // key in the component's "uses" object
  std::string driver;  // driver the referenced component must have
};

// Driver-specific cross-field checks, run after the generic validation.
using CheckFn = void (*)(const ComponentConfig& c, std::vector<Issue>& errors);

struct DriverSpec {
  std::string driver;
  int version = 1;
  std::string title;
  std::vector<PinSpec> pins;
  std::vector<ParamSpec> params;
  std::vector<ChannelSpec> channels;
  std::vector<ActionSpec> actions;
  std::vector<UsesSpec> uses;
  CheckFn check = nullptr;

  bool has_outputs() const;
  const ParamSpec* param(const std::string& name) const;
  const PinSpec* pin(const std::string& name) const;
  const ActionSpec* action(const std::string& name) const;
};

const std::vector<DriverSpec>& catalog();
const DriverSpec* find_driver(const std::string& name);

// Compact JSON array of all driver entries, in the shape of node-protocol.md.
const std::string& catalog_json();
// "sha256:" + sha256 hex of catalog_json(). An opaque cache key for the server.
const std::string& catalog_hash();

// One entry / one parameter as JSON (used by catalog_json, exposed for tests).
void append_param_json(std::string& out, const ParamSpec& p);

}  // namespace wt
