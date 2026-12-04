// GPIO rules of each supported chip: which pins exist, which a config may use
// for what, and the limits of the peripherals the drivers use. Pure data and
// checks, so the host tests cover every chip; the firmware picks its table by
// CONFIG_IDF_TARGET (device::chip()).
//
// The tables assume Espressif's modules (WROOM / MINI and the DevKits built on
// them), 4 MB flash or more. Pins that some module variants wire to flash or
// PSRAM inside the module are refused on every variant, so one firmware works
// on all of them; the message says why.
#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace wt::board {

enum class PinRole { Input, Output, Io, Analog };

const char* role_name(PinRole r);
bool role_from_name(const char* s, PinRole* out);

// Roles a rule applies to (bit per PinRole).
constexpr uint8_t kIn = 1u << int(PinRole::Input);
constexpr uint8_t kOut = 1u << int(PinRole::Output);
constexpr uint8_t kIo = 1u << int(PinRole::Io);
constexpr uint8_t kAnalog = 1u << int(PinRole::Analog);
constexpr uint8_t kAnyRole = kIn | kOut | kIo | kAnalog;

// A set of GPIOs, bit n = GPIO n.
using PinSet = uint64_t;

// Pins that a rule names, for the roles it applies to. `why` follows
// "GPIO <n> " in the message, in plain words.
struct PinRule {
  PinSet pins;
  uint8_t roles;
  const char* why;
};

struct Chip {
  const char* name;   // CONFIG_IDF_TARGET: "esp32", "esp32s3", ...
  const char* title;  // "ESP32-S3"
  PinSet gpios;       // pads the chip has
  PinSet input_only;  // cannot drive an output
  PinSet no_pulls;    // have no internal pull-up/pull-down resistors
  std::vector<int> adc1;     // GPIO of ADC1 channel 0, 1, ...
  bool has_adc2;             // ADC2 exists but cannot be used while WiFi is on
  int i2c_buses;             // I2C controllers (i2c_bus components)
  int ledc_channels;         // LED PWM channels (servo_pwm and pwm_out components)
  int ledc_timers;           // LED PWM timers: one per PWM frequency in use
  int ledc_timer_bits;       // widest LED PWM resolution (bits), limits the lowest frequency
  int rmt_tx_channels;       // RMT channels that can send (rgb_led components and the RGB status LED)
  std::vector<PinRule> errors;    // refused; the first rule that matches decides
  std::vector<PinRule> warnings;  // allowed with a remark; the first that matches
};

// The supported chips, and the one with this CONFIG_IDF_TARGET (nullptr if none).
const std::vector<Chip>& chips();
const Chip* find_chip(const std::string& name);

inline bool has(PinSet s, int gpio) { return gpio >= 0 && gpio < 64 && ((s >> gpio) & 1u); }

bool gpio_exists(const Chip& c, int gpio);
bool gpio_input_only(const Chip& c, int gpio);
bool gpio_no_pulls(const Chip& c, int gpio);
int adc1_channel(const Chip& c, int gpio);  // -1: none

// "34-39", "32-36 or 39", "1, 3 or 5-7"
std::string pin_list(PinSet s);

// Checks a pin for a role. Returns an error message, or "" when allowed; a
// non-fatal remark (a strapping pin, the console) goes to *warning.
std::string check_pin(const Chip& c, int gpio, PinRole role, std::string* warning);

// What check_pin allows, for the node's setup screen (hello hw.pins): the pins
// each role may use, and the remarks (a strapping pin, the console) with the
// pins they are about. `text` follows "GPIO <n> ", as in the messages.
struct PinNote {
  std::vector<int> pins;
  std::string text;
};
struct PinMap {
  std::vector<int> allowed[4];  // by PinRole
  std::vector<PinNote> notes;
};
PinMap pin_map(const Chip& c);
// The same as JSON, as `hello` sends it in hw.pins:
// {"input":[..],"output":[..],"io":[..],"analog":[..],"notes":[{"pins":[..],"text":".."}]}
std::string pin_map_json(const Chip& c);

}  // namespace wt::board
