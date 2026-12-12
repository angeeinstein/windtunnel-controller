#include "catalog.hpp"

#include "actuator.hpp"
#include "config.hpp"
#include "json_fmt.hpp"
#include "sha256.hpp"

namespace wt {
namespace {

using board::PinRole;

ParamSpec p_int(const char* name, double min, double max, double def, const char* help = "") {
  ParamSpec p;
  p.name = name;
  p.type = ParamType::Int;
  p.min = min;
  p.max = max;
  p.def = def;
  p.help = help;
  return p;
}

ParamSpec p_float(const char* name, double min, double max, double def, const char* help = "") {
  ParamSpec p = p_int(name, min, max, def, help);
  p.type = ParamType::Float;
  return p;
}

ParamSpec p_bool(const char* name, bool def, const char* help = "") {
  ParamSpec p;
  p.name = name;
  p.type = ParamType::Bool;
  p.def = def ? 1 : 0;
  p.help = help;
  return p;
}

ParamSpec p_enum(const char* name, std::vector<double> values, double def, const char* help = "") {
  ParamSpec p;
  p.name = name;
  p.type = ParamType::Enum;
  p.values = std::move(values);
  p.def = def;
  p.help = help;
  return p;
}

ParamSpec p_senum(const char* name, std::vector<std::string> values, const char* def,
                  const char* help = "") {
  ParamSpec p;
  p.name = name;
  p.type = ParamType::Enum;
  p.str_values = std::move(values);
  p.str_def = def;
  p.help = help;
  return p;
}

// ---- driver-specific checks ------------------------------------------------

void check_servo(const ComponentConfig& c, const board::Chip&, std::vector<Issue>& errors, std::vector<Issue>&) {
  if (c.params.integer("min_us") >= c.params.integer("max_us"))
    errors.push_back({c.id, "params.max_us", "max_us must be greater than min_us"});
  double lo = c.params.num("min_deg"), hi = c.params.num("max_deg");
  if (lo >= hi) errors.push_back({c.id, "params.max_deg", "max_deg must be greater than min_deg"});
  if (c.failsafe.action == FailsafeAction::Value && (c.failsafe.value < lo || c.failsafe.value > hi))
    errors.push_back({c.id, "failsafe.value", "failsafe value must be within min_deg..max_deg"});
}

void check_gpio_out(const ComponentConfig& c, const board::Chip&, std::vector<Issue>& errors,
                    std::vector<Issue>&) {
  if (c.failsafe.action == FailsafeAction::Value && c.failsafe.value != 0 && c.failsafe.value != 1)
    errors.push_back({c.id, "failsafe.value", "failsafe value must be 0 or 1"});
}

void check_pwm_out(const ComponentConfig& c, const board::Chip& chip, std::vector<Issue>& errors,
                   std::vector<Issue>&) {
  if (c.failsafe.action == FailsafeAction::Value && (c.failsafe.value < 0 || c.failsafe.value > 100))
    errors.push_back({c.id, "failsafe.value", "failsafe value must be within 0..100 (%)"});
  if (ledc_pwm_bits(kLedcClockHz, uint32_t(c.params.integer("freq_hz")), chip.ledc_timer_bits) == 0)
    errors.push_back({c.id, "params.freq_hz",
                      std::string("the ") + chip.title + " cannot make a PWM frequency below " +
                          std::to_string(ledc_pwm_min_hz(kLedcClockHz, chip.ledc_timer_bits)) + " Hz"});
}

void check_gp8403(const ComponentConfig& c, const board::Chip&, std::vector<Issue>& errors, std::vector<Issue>&) {
  if (c.failsafe.action == FailsafeAction::Value && (c.failsafe.value < 0 || c.failsafe.value > 100))
    errors.push_back({c.id, "failsafe.value", "failsafe value must be within 0..100 (% of the range)"});
}

void check_rgb_led(const ComponentConfig& c, const board::Chip&, std::vector<Issue>& errors, std::vector<Issue>&) {
  if (c.failsafe.action == FailsafeAction::Value && (c.failsafe.value < 0 || c.failsafe.value > 100))
    errors.push_back({c.id, "failsafe.value", "failsafe value must be within 0..100 (% brightness)"});
}

// gpio_in and pulse_counter: an internal pull resistor only on a pin that has one.
void check_pull(const ComponentConfig& c, const board::Chip& chip, std::vector<Issue>& errors, std::vector<Issue>&) {
  auto it = c.pins.find("pin");
  if (it != c.pins.end() && board::gpio_no_pulls(chip, it->second) && c.params.str("pull") != "none")
    errors.push_back({c.id, "params.pull",
                      "GPIO " + std::to_string(it->second) + " has no internal pull resistors (GPIO " +
                          board::pin_list(chip.no_pulls) + " on the " + chip.title +
                          "); use pull \"none\" and an external resistor"});
}

void check_pulse_counter(const ComponentConfig& c, const board::Chip& chip, std::vector<Issue>& errors,
                         std::vector<Issue>& warnings) {
  check_pull(c, chip, errors, warnings);
  // ESP32 errata 3.11: GPIO 36 and 39 see short false low pulses whenever the
  // SAR ADC is switched on, and WiFi uses it; ESP-IDF warns against
  // interrupts on them.
  auto pin = c.pins.find("pin");
  if (pin != c.pins.end() && std::string(chip.name) == "esp32" && (pin->second == 36 || pin->second == 39))
    errors.push_back({c.id, "pins.pin",
                      "GPIO " + std::to_string(pin->second) +
                          " of the ESP32 sees false edges while the ADC is used (WiFi uses it); choose another pin"});
  // Two pulses at least min_gap_us apart must fit in the timeout to give a speed.
  if (int64_t(c.params.integer("timeout_ms")) * 1000 <= c.params.integer("min_gap_us"))
    errors.push_back({c.id, "params.timeout_ms",
                      "timeout_ms must be longer than min_gap_us, or no two pulses could ever give a speed"});
}

void check_hx711(const ComponentConfig& c, const board::Chip& chip, std::vector<Issue>&,
                 std::vector<Issue>& warnings) {
  auto it = c.pins.find("dout");
  if (it != c.pins.end() && board::gpio_no_pulls(chip, it->second))
    warnings.push_back({c.id, "pins.dout",
                        "GPIO " + std::to_string(it->second) +
                            " has no internal pull-up, so DOUT floats when the HX711 is "
                            "disconnected; fit a 10 kOhm pull-up from DOUT to 3.3 V or use another pin"});
}

std::vector<DriverSpec> build() {
  std::vector<DriverSpec> v;

  {
    DriverSpec d;
    d.driver = "i2c_bus";
    d.title = "I2C bus";
    d.pins = {{"sda", PinRole::Io, true}, {"scl", PinRole::Io, true}};
    d.params = {p_int("freq_hz", 10000, 1000000, 400000, "SCL clock frequency in Hz"),
                p_bool("pullup", true,
                       "Enable the ESP32's weak internal pull-ups (external 2.2-10 kOhm "
                       "pull-ups are still recommended)")};
    d.actions = {{"scan", {}, "List the 7-bit addresses of all devices that answer on the bus"}};
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "sdp8xx";
    d.title = "Sensirion SDP8xx/SDP3x differential pressure sensor";
    d.uses = {{"bus", "i2c_bus"}};
    d.params = {p_enum("address", {37, 38}, 37, "I2C address: 37 (0x25) or 38 (0x26)"),
                p_int("rate_hz", 1, 500, 100, "Readings per second"),
                p_bool("averaging", true,
                       "Continuous mode with averaging: each reading is the mean of all internal "
                       "conversions since the previous reading")};
    d.channels = {{"dp", false, "Pa", 100}, {"temp", false, "degC", 100}};
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "ads1115";
    d.title = "ADS1115 16-bit ADC (I2C)";
    d.uses = {{"bus", "i2c_bus"}};
    d.params = {p_enum("address", {72, 73, 74, 75}, 72,
                       "I2C address set by the ADDR pin: 72 (0x48) to GND, 73 (0x49) to VDD, 74 (0x4A) to SDA, "
                       "75 (0x4B) to SCL"),
                p_senum("input", {"a0", "a1", "a2", "a3", "a0-a1", "a0-a3", "a1-a3", "a2-a3"}, "a0",
                        "What is measured: one input against GND, or the difference of two"),
                p_enum("range_v", {6.144, 4.096, 2.048, 1.024, 0.512, 0.256}, 4.096,
                       "Full scale in volts (plus or minus for a difference). No input may go above the "
                       "supply voltage."),
                p_int("rate_hz", 1, 250, 10, "Samples per second"),
                p_int("avg", 1, 64, 1, "Average N conversions per sample")};
    d.channels = {{"mv", false, "mV", 10}};
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "bme280";
    d.title = "BME280 air pressure, temperature, humidity (I2C)";
    d.uses = {{"bus", "i2c_bus"}};
    d.params = {p_enum("address", {118, 119}, 118, "I2C address: 118 (0x76, SDO to GND) or 119 (0x77, SDO to VDD)"),
                p_int("rate_hz", 1, 50, 10, "Readings per second"),
                p_enum("filter", {0, 2, 4, 8, 16}, 4, "Smooths pressure against gusts and door slams; 0 = off")};
    d.channels = {{"pressure", false, "hPa", 10}, {"temp", false, "degC", 10}, {"humidity", false, "%", 10}};
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "as5600";
    d.title = "AS5600 magnetic angle sensor (I2C)";
    d.uses = {{"bus", "i2c_bus"}};
    d.params = {p_enum("address", {54, 64}, 54, "I2C address: 54 (0x36, AS5600) or 64 (0x40, AS5600L)"),
                p_int("rate_hz", 1, 200, 50, "Readings per second"),
                p_float("zero_deg", -360, 360, 0,
                        "The reading that counts as 0 degrees: set it to the raw angle with the model at 0 degrees"),
                p_bool("invert", false, "Count the other way round"),
                p_int("avg", 1, 64, 1, "Average N readings per sample")};
    d.channels = {{"angle", false, "deg", 50}, {"raw", false, "deg", 50}};
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "hx711";
    d.title = "HX711 load-cell ADC";
    d.pins = {{"dout", PinRole::Input, true}, {"sck", PinRole::Output, true}};
    d.params = {p_enum("gain", {128, 64, 32}, 128, "128 or 64: channel A, 32: channel B"),
                p_int("avg", 1, 64, 1, "Average N conversions per sample"),
                p_enum("rate_hz", {10, 80}, 10,
                       "Conversion rate set by the board's RATE pin (10 or 80 per second); "
                       "sets the data-ready timeout")};
    d.channels = {{"raw", false, "counts", 10}};
    d.check = check_hx711;
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "servo_pwm";
    d.title = "Servo (50 Hz PWM)";
    d.pins = {{"signal", PinRole::Output, true}};
    d.params = {p_int("min_us", 500, 2500, 1000, "Pulse width in microseconds at min_deg"),
                p_int("max_us", 500, 2500, 2000, "Pulse width in microseconds at max_deg"),
                p_float("min_deg", -360, 360, -45, "Lowest allowed angle in degrees"),
                p_float("max_deg", -360, 360, 45, "Highest allowed angle in degrees"),
                p_float("max_rate_deg_s", 0, 1000, 30,
                        "Rate limit in degrees per second (0 = no limit)")};
    d.channels = {{"angle", true, "deg", 0}, {"angle_cmd", false, "deg", 10}};
    d.check = check_servo;
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "gpio_in";
    d.title = "Digital input";
    d.pins = {{"pin", PinRole::Input, true}};
    d.params = {p_senum("pull", {"none", "up", "down"}, "none", "Internal pull resistor"),
                p_bool("invert", false, "Report 1 for a low level"),
                p_int("debounce_ms", 0, 1000, 10, "A level must be stable this long to count"),
                p_int("poll_hz", 1, 1000, 100, "How often the pin is read"),
                p_int("report_ms", 100, 60000, 1000,
                      "Repeat the current state at least this often; changes are sent at once")};
    d.channels = {{"state", false, "", 1}};
    d.check = check_pull;
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "pulse_counter";
    d.title = "Pulse counter: speed in rpm from a hall or optical sensor (up to 20 kHz)";
    d.pins = {{"pin", PinRole::Input, true}};
    d.params = {p_senum("edge", {"rising", "falling"}, "rising", "Which edge of a pulse counts"),
                p_senum("pull", {"up", "down", "none"}, "up",
                        "Internal pull resistor (up for an open-collector hall sensor such as the A3144)"),
                p_int("pulses_per_rev", 1, 1000, 1, "Pulses per revolution (magnets or marks on the shaft)"),
                p_int("min_gap_us", 0, 100000, 20,
                      "Glitch filter in microseconds: an edge sooner than this after the last one does not count"),
                p_int("timeout_ms", 100, 60000, 2000, "No pulse for this many milliseconds reads as 0 rpm"),
                p_int("rate_hz", 1, 100, 10, "Samples per second")};
    d.channels = {{"rpm", false, "rpm", 10}};
    d.check = check_pulse_counter;
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "gpio_out";
    d.title = "Digital output";
    d.pins = {{"pin", PinRole::Output, true}};
    d.params = {p_bool("initial", false, "Level after start, before the first setpoint"),
                p_bool("invert", false, "Drive the pin low for state 1"),
                p_bool("open_drain", false, "Open-drain output instead of push-pull")};
    d.channels = {{"state", true, "", 0}, {"state_cmd", false, "", 1}};
    d.check = check_gpio_out;
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "pwm_out";
    d.title = "PWM output (dimmable)";
    d.pins = {{"pin", PinRole::Output, true}};
    d.params = {p_int("freq_hz", 1, 40000, 1000,
                      "PWM frequency in Hz (LEDs: 1000 or more avoids flicker; above 20000 is silent)"),
                p_bool("invert", false, "Drive the pin low for 100 %"),
                p_float("initial", 0, 100, 0, "Duty in % after start, before the first setpoint"),
                p_float("max_rate_pct_s", 0, 10000, 0, "Fade: largest change in % per second (0 = at once)")};
    d.channels = {{"duty", true, "%", 0}, {"duty_cmd", false, "%", 1}};
    d.check = check_pwm_out;
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "gp8403";
    d.title = "GP8403 analog output 0-10 V (2-channel 12-bit DAC, I2C)";
    d.uses = {{"bus", "i2c_bus"}};
    d.params = {p_enum("address", {88, 89, 90, 91, 92, 93, 94, 95}, 88,
                       "I2C address set by the A0-A2 switches: 88 (0x58, all off) to 95 (0x5F, all on)"),
                p_enum("output", {0, 1}, 0, "Which of the chip's two outputs: 0 (VOUT0) or 1 (VOUT1)"),
                p_enum("range_v", {10, 5}, 10,
                       "Output range: 10 (0-10 V) or 5 (0-5 V). Both outputs of one chip have the same range."),
                p_float("initial", 0, 100, 0, "Level in % of the range after start, before the first setpoint"),
                p_float("max_rate_pct_s", 0, 10000, 0, "Fade: largest change in % per second (0 = at once)")};
    d.channels = {{"level", true, "%", 0}, {"level_cmd", false, "%", 1}};
    d.check = check_gp8403;
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "rgb_led";
    d.title = "RGB LEDs (WS2812, addressable)";
    d.pins = {{"data", PinRole::Output, true}};
    d.params = {p_int("count", 1, 300, 1, "Number of LEDs on the strip (all show the same colour)"),
                p_senum("order", {"grb", "rgb", "brg", "rbg", "gbr", "bgr"}, "grb",
                        "Colour order the LEDs expect (WS2812: grb)"),
                p_float("limit_pct", 1, 100, 100,
                        "Brightness at 100 %: lower it to limit the current (each LED draws up to about "
                        "60 mA at full white)"),
                p_float("initial", 0, 100, 0, "Brightness in % after start, before the first setpoint (white)")};
    d.channels = {{"level", true, "%", 0},       {"hue", true, "deg", 0},     {"sat", true, "%", 0},
                  {"level_cmd", false, "%", 1}, {"hue_cmd", false, "deg", 1}, {"sat_cmd", false, "%", 1}};
    d.check = check_rgb_led;
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "adc";
    d.title = "Analog input (ADC1)";
    d.pins = {{"pin", PinRole::Analog, true}};
    d.params = {p_enum("atten", {0, 2.5, 6, 12}, 12,
                       "Input attenuation in dB; full scale about 0.95 V (0), 1.25 V (2.5), "
                       "1.75 V (6), 3.1 V (12)"),
                p_int("rate_hz", 1, 1000, 10, "Samples per second"),
                p_int("avg", 1, 64, 4, "Average N conversions per sample")};
    d.channels = {{"raw", false, "counts", 10}, {"mv", false, "mV", 10}};
    v.push_back(d);
  }
  {
    DriverSpec d;
    d.driver = "sim";
    d.title = "Simulated signal (for tests; every sample is flagged as simulated)";
    d.params = {p_senum("waveform", {"sine", "step", "noise"}, "sine", "Signal shape"),
                p_int("rate_hz", 1, 1000, 10, "Samples per second"),
                p_float("amplitude", -1e6, 1e6, 1, "Amplitude (sine, step) or standard "
                                                   "deviation (noise)"),
                p_float("offset", -1e6, 1e6, 0, "Constant added to the signal"),
                p_float("period_s", 0.01, 86400, 10, "Period of sine and step in seconds"),
                p_float("noise", 0, 1e6, 0, "Standard deviation of extra Gaussian noise")};
    d.channels = {{"value", false, "", 10}};
    v.push_back(d);
  }
  return v;
}

void append_kv_bool(std::string& out, const char* key, bool v) {
  out += ",\"";
  out += key;
  out += "\":";
  out += v ? "true" : "false";
}

std::string build_json() {
  std::string o;
  o.reserve(8192);
  o += '[';
  bool first_drv = true;
  for (const DriverSpec& d : catalog()) {
    if (!first_drv) o += ',';
    first_drv = false;
    o += "{\"driver\":";
    json::append_string(o, d.driver);
    o += ",\"version\":";
    json::append_number(o, d.version);
    o += ",\"title\":";
    json::append_string(o, d.title);

    o += ",\"pins\":[";
    for (size_t i = 0; i < d.pins.size(); ++i) {
      if (i) o += ',';
      o += "{\"name\":";
      json::append_string(o, d.pins[i].name);
      o += ",\"role\":";
      json::append_string(o, board::role_name(d.pins[i].role));
      append_kv_bool(o, "required", d.pins[i].required);
      o += '}';
    }
    o += ']';

    if (!d.uses.empty()) {
      o += ",\"uses\":[";
      for (size_t i = 0; i < d.uses.size(); ++i) {
        if (i) o += ',';
        o += "{\"name\":";
        json::append_string(o, d.uses[i].name);
        o += ",\"driver\":";
        json::append_string(o, d.uses[i].driver);
        append_kv_bool(o, "required", true);
        o += '}';
      }
      o += ']';
    }

    o += ",\"params\":[";
    for (size_t i = 0; i < d.params.size(); ++i) {
      if (i) o += ',';
      append_param_json(o, d.params[i]);
    }
    o += ']';

    o += ",\"channels\":[";
    for (size_t i = 0; i < d.channels.size(); ++i) {
      const ChannelSpec& c = d.channels[i];
      if (i) o += ',';
      o += "{\"name\":";
      json::append_string(o, c.name);
      o += c.out ? ",\"dir\":\"out\"" : ",\"dir\":\"in\"";
      o += ",\"unit\":";
      json::append_string(o, c.unit);
      o += ",\"type\":\"float\"";
      if (!c.out) {
        o += ",\"nominal_rate_hz\":";
        json::append_number(o, c.nominal_rate_hz);
      }
      o += '}';
    }
    o += ']';

    o += ",\"actions\":[";
    for (size_t i = 0; i < d.actions.size(); ++i) {
      const ActionSpec& a = d.actions[i];
      if (i) o += ',';
      o += "{\"name\":";
      json::append_string(o, a.name);
      o += ",\"args\":[";
      for (size_t k = 0; k < a.args.size(); ++k) {
        if (k) o += ',';
        append_param_json(o, a.args[k]);
      }
      o += ']';
      if (!a.help.empty()) {
        o += ",\"help\":";
        json::append_string(o, a.help);
      }
      o += '}';
    }
    o += "]}";
  }
  o += ']';
  return o;
}

}  // namespace

void append_param_json(std::string& o, const ParamSpec& p) {
  o += "{\"name\":";
  json::append_string(o, p.name);
  switch (p.type) {
    case ParamType::Int:
    case ParamType::Float:
      o += p.type == ParamType::Int ? ",\"type\":\"int\"" : ",\"type\":\"float\"";
      o += ",\"min\":";
      json::append_number(o, p.min);
      o += ",\"max\":";
      json::append_number(o, p.max);
      o += ",\"default\":";
      json::append_number(o, p.def);
      break;
    case ParamType::Bool:
      o += ",\"type\":\"bool\"";
      append_kv_bool(o, "default", p.def != 0);
      break;
    case ParamType::Enum:
      o += ",\"type\":\"enum\",\"values\":[";
      if (p.is_string_enum()) {
        for (size_t i = 0; i < p.str_values.size(); ++i) {
          if (i) o += ',';
          json::append_string(o, p.str_values[i]);
        }
        o += "],\"default\":";
        json::append_string(o, p.str_def);
      } else {
        for (size_t i = 0; i < p.values.size(); ++i) {
          if (i) o += ',';
          json::append_number(o, p.values[i]);
        }
        o += "],\"default\":";
        json::append_number(o, p.def);
      }
      break;
    case ParamType::String:
      o += ",\"type\":\"string\",\"max_len\":";
      json::append_number(o, static_cast<double>(p.max_len));
      o += ",\"default\":";
      json::append_string(o, p.str_def);
      break;
  }
  if (!p.help.empty()) {
    o += ",\"help\":";
    json::append_string(o, p.help);
  }
  o += '}';
}

bool DriverSpec::has_outputs() const {
  for (const auto& c : channels)
    if (c.out) return true;
  return false;
}

const ParamSpec* DriverSpec::param(const std::string& name) const {
  for (const auto& p : params)
    if (p.name == name) return &p;
  return nullptr;
}

const PinSpec* DriverSpec::pin(const std::string& name) const {
  for (const auto& p : pins)
    if (p.name == name) return &p;
  return nullptr;
}

const ActionSpec* DriverSpec::action(const std::string& name) const {
  for (const auto& a : actions)
    if (a.name == name) return &a;
  return nullptr;
}

const std::vector<DriverSpec>& catalog() {
  static const std::vector<DriverSpec> specs = build();
  return specs;
}

const DriverSpec* find_driver(const std::string& name) {
  for (const auto& d : catalog())
    if (d.driver == name) return &d;
  return nullptr;
}

const std::string& catalog_json() {
  static const std::string s = build_json();
  return s;
}

const std::string& catalog_hash() {
  static const std::string h = "sha256:" + sha256_hex(catalog_json());
  return h;
}

}  // namespace wt
