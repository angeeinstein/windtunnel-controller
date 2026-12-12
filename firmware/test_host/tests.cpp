#include <algorithm>
// Host unit tests for src/core. Plain C++17, no test framework.
//
//   ./build/tests               run all tests
//   ./build/tests --hash F      print the config_hash of the JSON file F
//   ./build/tests --catalog     print the driver catalogue JSON and its hash
//   ./build/tests --pins CHIP   print the pins CHIP allows per role (hello hw.pins)

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <sstream>
#include <string>

#include "actuator.hpp"
#include "ads1115.hpp"
#include "as5600.hpp"
#include "gp8403.hpp"
#include "batch.hpp"
#include "bme280.hpp"
#include "board.hpp"
#include "boot_guard.hpp"
#include "cJSON.h"
#include "canonical_json.hpp"
#include "catalog.hpp"
#include "codecs.hpp"
#include "colour.hpp"
#include "config.hpp"
#include "json_fmt.hpp"
#include "json_limits.hpp"
#include "pulse_counter.hpp"
#include "sample.hpp"
#include "sha256.hpp"
#include "simgen.hpp"
#include "ws_message.hpp"

using namespace wt;

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond)                                                    \
  do {                                                                 \
    ++g_checks;                                                        \
    if (!(cond)) {                                                     \
      ++g_failures;                                                    \
      std::printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);    \
    }                                                                  \
  } while (0)

#define CHECK_EQ(a, b)                                                                  \
  do {                                                                                  \
    ++g_checks;                                                                         \
    auto va = (a);                                                                      \
    auto vb = (b);                                                                      \
    if (!(va == vb)) {                                                                  \
      ++g_failures;                                                                     \
      std::printf("  FAIL %s:%d: %s == %s\n", __FILE__, __LINE__, #a, #b);              \
      std::ostringstream sa, sb;                                                        \
      sa << va;                                                                         \
      sb << vb;                                                                         \
      std::printf("       got  %s\n       want %s\n", sa.str().c_str(), sb.str().c_str()); \
    }                                                                                   \
  } while (0)

static std::string read_file(const char* path) {
  std::ifstream f(path, std::ios::binary);
  std::stringstream ss;
  ss << f.rdbuf();
  return ss.str();
}

struct Json {  // owns a parsed cJSON tree
  cJSON* p;
  explicit Json(const std::string& s) : p(cJSON_Parse(s.c_str())) {}
  ~Json() { cJSON_Delete(p); }
  Json(const Json&) = delete;
  Json& operator=(const Json&) = delete;
};

static std::string num(double v) {
  std::string s;
  json::append_number(s, v);
  return s;
}
static std::string flt(float v) {
  std::string s;
  json::append_float(s, v);
  return s;
}

// ---------------------------------------------------------------------------

static void test_sha256() {
  CHECK_EQ(sha256_hex(""), std::string("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
  CHECK_EQ(sha256_hex("abc"), std::string("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
  std::string million(1000000, 'a');
  CHECK_EQ(sha256_hex(million), std::string("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"));
}

static void test_json_fmt() {
  CHECK_EQ(num(100.0), std::string("100"));
  CHECK_EQ(num(-15), std::string("-15"));
  CHECK_EQ(num(0.1), std::string("0.1"));
  CHECK_EQ(num(7.5), std::string("7.5"));
  CHECK_EQ(num(1e-05), std::string("1e-05"));
  CHECK_EQ(num(-1.5e-7), std::string("-1.5e-07"));
  CHECK_EQ(num(1.0 / 3), std::string("0.3333333333333333"));
  CHECK_EQ(num(400000.0), std::string("400000"));
  CHECK_EQ(num(1e20), std::string("1e+20"));
  // Whole numbers from 2^53 up to 1e16 keep ".0", like Python's repr(float).
  CHECK_EQ(num(9007199254740991.0), std::string("9007199254740991"));
  CHECK_EQ(num(9007199254740992.0), std::string("9007199254740992.0"));
  CHECK_EQ(num(9.1e15), std::string("9100000000000000.0"));
  CHECK_EQ(num(-9999999999999998.0), std::string("-9999999999999998.0"));
  CHECK_EQ(num(1e16), std::string("1e+16"));
  CHECK_EQ(num(1.5e16), std::string("1.5e+16"));
  CHECK_EQ(flt(81234.0f), std::string("81234"));
  CHECK_EQ(flt(0.1f), std::string("0.1"));
  CHECK_EQ(flt(-4410.5f), std::string("-4410.5"));
  CHECK_EQ(flt(8388607.0f), std::string("8388607"));
  CHECK_EQ(flt(NAN), std::string("null"));
  CHECK_EQ(flt(INFINITY), std::string("null"));
  float f = 3.14159274f;
  CHECK_EQ(std::strtof(flt(f).c_str(), nullptr), f);
  std::string s;
  json::append_string(s, "a\"b\\c\n\t\x01 ü/");
  CHECK_EQ(s, std::string("\"a\\\"b\\\\c\\n\\t\\u0001 ü/\""));
}

static void test_canonical() {
  Json j(R"({"b":1,"a":[1.0,2.5,"x\n"],"c":{"z":true,"y":null}})");
  CHECK(j.p != nullptr);
  CHECK_EQ(json::canonical(j.p), std::string(R"({"a":[1,2.5,"x\n"],"b":1,"c":{"y":null,"z":true}})"));
  // Key order and whitespace do not change the hash.
  Json k(R"({ "c": {"y": null, "z": true}, "a": [1, 2.5, "x\n"], "b": 1.0 })");
  CHECK_EQ(json::canonical_hash(j.p), json::canonical_hash(k.p));
  CHECK(json::canonical_hash(j.p).rfind("sha256:", 0) == 0);
  CHECK_EQ(json::canonical_hash(j.p).size(), size_t(7 + 64));
}

static const board::Chip& chip(const char* name) {
  const board::Chip* c = board::find_chip(name);
  if (!c) {
    std::printf("  no pin table for %s\n", name);
    std::abort();
  }
  return *c;
}

// The error for a pin ("" = allowed); *warning gets the remark, if any.
static std::string pin_error(const char* chip_name, int gpio, board::PinRole role, std::string* warning = nullptr) {
  std::string w;
  std::string e = board::check_pin(chip(chip_name), gpio, role, &w);
  if (warning) *warning = w;
  return e;
}

static bool contains(const std::string& s, const char* part) { return s.find(part) != std::string::npos; }

static void test_pin_map() {
  // What the setup screen offers is exactly what check_pin allows.
  for (const board::Chip& c : board::chips()) {
    board::PinMap m = board::pin_map(c);
    for (int i = 0; i < 4; ++i)
      for (int g = 0; g < 64; ++g) {
        bool listed = std::find(m.allowed[i].begin(), m.allowed[i].end(), g) != m.allowed[i].end();
        CHECK_EQ(listed, board::gpio_exists(c, g) && board::check_pin(c, g, board::PinRole(i), nullptr).empty());
      }
  }
  board::PinMap e = board::pin_map(*board::find_chip("esp32"));
  const auto& out = e.allowed[int(board::PinRole::Output)];
  const auto& analog = e.allowed[int(board::PinRole::Analog)];
  CHECK(std::find(out.begin(), out.end(), 34) == out.end());
  CHECK(std::find(out.begin(), out.end(), 6) == out.end());
  CHECK((analog == std::vector<int>{32, 33, 34, 35, 36, 39}));
  bool strapping = false;
  for (const board::PinNote& n : e.notes)
    if (contains(n.text, "strapping")) strapping = std::find(n.pins.begin(), n.pins.end(), 15) != n.pins.end();
  CHECK(strapping);
}

static void test_board() {
  using board::PinRole;
  std::string w;
  CHECK(contains(pin_error("esp32", 6, PinRole::Input), "flash"));
  CHECK(contains(pin_error("esp32", 11, PinRole::Output), "flash"));
  CHECK(contains(pin_error("esp32", 34, PinRole::Output), "input-only (GPIO 34-39)"));
  CHECK(contains(pin_error("esp32", 39, PinRole::Io), "input-only"));
  CHECK(pin_error("esp32", 34, PinRole::Input).empty());
  CHECK(contains(pin_error("esp32", 20, PinRole::Input), "does not exist on the ESP32"));
  CHECK(contains(pin_error("esp32", 40, PinRole::Input), "does not exist"));
  CHECK(contains(pin_error("esp32", 25, PinRole::Analog), "ADC1 channel (use GPIO 32-36 or 39; ADC2"));
  CHECK(pin_error("esp32", 36, PinRole::Analog, &w).empty());
  CHECK(w.empty());
  for (int g : {0, 2, 5, 12, 15}) {
    CHECK(pin_error("esp32", g, PinRole::Output, &w).empty());
    CHECK(contains(w, "strapping"));
  }
  // A device on GPIO 0 or 12 can stop the node from starting: refused for inputs.
  CHECK(contains(pin_error("esp32", 0, PinRole::Input), "download mode"));
  CHECK(contains(pin_error("esp32", 12, PinRole::Input), "1.8 V"));
  CHECK(contains(pin_error("esp32", 12, PinRole::Io), "1.8 V"));
  CHECK(pin_error("esp32", 0, PinRole::Io, &w).empty());  // I2C pull-ups hold it high: normal start
  CHECK(contains(w, "strapping"));
  for (int g : {2, 5, 15}) {
    CHECK(pin_error("esp32", g, PinRole::Input, &w).empty());
    CHECK(contains(w, "strapping"));
  }
  // GPIO 37 and 38 exist on the chip but have no pin on the WROOM-32 module.
  for (int g : {37, 38}) {
    CHECK(contains(pin_error("esp32", g, PinRole::Input), "not brought out"));
    CHECK(contains(pin_error("esp32", g, PinRole::Analog), "not brought out"));
  }
  CHECK(pin_error("esp32", 39, PinRole::Analog).empty());
  CHECK(pin_error("esp32", 21, PinRole::Io, &w).empty());
  CHECK(w.empty());
  CHECK(pin_error("esp32", 1, PinRole::Output, &w).empty());
  CHECK(contains(w, "console"));

  // ESP32-S2: GPIO 46 is input-only without pull resistors, 26 is the PSRAM chip select.
  CHECK(contains(pin_error("esp32s2", 46, PinRole::Output), "input-only (GPIO 46)"));
  CHECK(pin_error("esp32s2", 46, PinRole::Input, &w).empty());
  CHECK(contains(w, "strapping"));
  CHECK(board::gpio_no_pulls(chip("esp32s2"), 46));
  CHECK(contains(pin_error("esp32s2", 26, PinRole::Output), "PSRAM"));
  CHECK(contains(pin_error("esp32s2", 30, PinRole::Output), "flash"));
  CHECK(contains(pin_error("esp32s2", 22, PinRole::Output), "does not exist on the ESP32-S2"));
  CHECK(contains(pin_error("esp32s2", 0, PinRole::Input), "download mode"));
  CHECK(contains(pin_error("esp32s2", 45, PinRole::Io), "1.8 V"));
  CHECK(pin_error("esp32s2", 19, PinRole::Output, &w).empty());
  CHECK(contains(w, "USB"));
  CHECK(pin_error("esp32s2", 33, PinRole::Output).empty());
  CHECK(pin_error("esp32s2", 10, PinRole::Analog).empty());
  CHECK(contains(pin_error("esp32s2", 11, PinRole::Analog), "use GPIO 1-10; ADC2"));

  // ESP32-S3: octal PSRAM/flash pins and the USB port are refused.
  for (int g : {33, 34, 35, 36, 37}) CHECK(contains(pin_error("esp32s3", g, PinRole::Output), "octal"));
  for (int g : {26, 32}) CHECK(contains(pin_error("esp32s3", g, PinRole::Input), "flash"));
  for (int g : {19, 20}) CHECK(contains(pin_error("esp32s3", g, PinRole::Io), "USB"));
  CHECK(contains(pin_error("esp32s3", 0, PinRole::Input), "download mode"));
  CHECK(contains(pin_error("esp32s3", 45, PinRole::Input), "1.8 V"));
  CHECK(pin_error("esp32s3", 46, PinRole::Output, &w).empty());
  CHECK(contains(w, "strapping"));
  CHECK(pin_error("esp32s3", 48, PinRole::Output, &w).empty());
  CHECK(contains(w, "1.8 V"));
  w.clear();
  CHECK(pin_error("esp32s3", 40, PinRole::Output, &w).empty());
  CHECK(w.empty());
  CHECK(pin_error("esp32s3", 43, PinRole::Output, &w).empty());
  CHECK(contains(w, "console"));
  CHECK(pin_error("esp32s3", 1, PinRole::Analog).empty());
  CHECK(contains(pin_error("esp32s3", 11, PinRole::Analog), "use GPIO 1-10; ADC2"));
  CHECK(contains(pin_error("esp32s3", 22, PinRole::Input), "does not exist"));
  CHECK(contains(pin_error("esp32s3", 49, PinRole::Input), "does not exist"));

  // ESP32-C3
  CHECK(contains(pin_error("esp32c3", 11, PinRole::Output), "VDD_SPI"));
  for (int g : {12, 17}) CHECK(contains(pin_error("esp32c3", g, PinRole::Output), "flash"));
  for (int g : {18, 19}) CHECK(contains(pin_error("esp32c3", g, PinRole::Output), "USB"));
  CHECK(contains(pin_error("esp32c3", 9, PinRole::Input), "download mode"));
  CHECK(pin_error("esp32c3", 9, PinRole::Output, &w).empty());
  CHECK(contains(w, "strapping"));
  CHECK(pin_error("esp32c3", 4, PinRole::Analog).empty());
  CHECK(contains(pin_error("esp32c3", 5, PinRole::Analog), "use GPIO 0-4; ADC2"));
  CHECK(contains(pin_error("esp32c3", 22, PinRole::Input), "does not exist on the ESP32-C3"));
  CHECK(pin_error("esp32c3", 21, PinRole::Output, &w).empty());
  CHECK(contains(w, "console"));

  // ESP32-C5: boot mode on GPIO 28, flash and PSRAM on 15-22
  CHECK(contains(pin_error("esp32c5", 28, PinRole::Input), "download mode"));
  CHECK(pin_error("esp32c5", 27, PinRole::Output, &w).empty());
  CHECK(contains(w, "strapping"));
  for (int g : {15, 19, 22}) CHECK(contains(pin_error("esp32c5", g, PinRole::Output), "flash"));
  for (int g : {13, 14}) CHECK(contains(pin_error("esp32c5", g, PinRole::Output), "USB"));
  CHECK(pin_error("esp32c5", 6, PinRole::Analog).empty());
  CHECK(contains(pin_error("esp32c5", 0, PinRole::Analog), "use GPIO 1-6)"));  // no ADC2
  CHECK(contains(pin_error("esp32c5", 29, PinRole::Input), "does not exist"));
  CHECK(pin_error("esp32c5", 23, PinRole::Io, &w).empty());
  CHECK(w.empty());

  // ESP32-C6
  CHECK(contains(pin_error("esp32c6", 9, PinRole::Input), "download mode"));
  for (int g : {24, 27, 30}) CHECK(contains(pin_error("esp32c6", g, PinRole::Output), "flash"));
  for (int g : {12, 13}) CHECK(contains(pin_error("esp32c6", g, PinRole::Output), "USB"));
  CHECK(pin_error("esp32c6", 6, PinRole::Analog).empty());
  CHECK(contains(pin_error("esp32c6", 7, PinRole::Analog), "use GPIO 0-6)"));
  CHECK(contains(pin_error("esp32c6", 31, PinRole::Input), "does not exist"));
  CHECK(pin_error("esp32c6", 15, PinRole::Output, &w).empty());
  CHECK(contains(w, "strapping"));

  // Every chip: the table is consistent, and its status LED pin (Kconfig
  // default, src/Kconfig.projbuild) is an allowed output.
  const struct {
    const char* name;
    int led;
  } kLeds[] = {{"esp32", 2}, {"esp32s2", 18}, {"esp32s3", 38}, {"esp32c3", 8}, {"esp32c5", 27}, {"esp32c6", 8}};
  CHECK_EQ(board::chips().size(), sizeof kLeds / sizeof kLeds[0]);
  for (const auto& l : kLeds) {
    const board::Chip& c = chip(l.name);
    CHECK(pin_error(l.name, l.led, PinRole::Output).empty());
    for (const auto* rules : {&c.errors, &c.warnings})
      for (const auto& r : *rules) CHECK((r.pins & ~c.gpios) == 0);  // only pins that exist
    CHECK((c.input_only & ~c.gpios) == 0);
    CHECK((c.no_pulls & ~c.gpios) == 0);
    CHECK(!c.adc1.empty());
    for (int g : c.adc1) CHECK(board::gpio_exists(c, g));
    CHECK(c.i2c_buses >= 1 && c.ledc_channels >= 6);
    CHECK(c.ledc_timers == 4 && (c.ledc_timer_bits == 14 || c.ledc_timer_bits == 20));
  }
  // RMT channels that can send (SOC_RMT_TX_CANDIDATES_PER_GROUP; registry::self_check compares on the chip)
  CHECK_EQ(chip("esp32").rmt_tx_channels, 8);
  CHECK_EQ(chip("esp32s2").rmt_tx_channels, 4);
  CHECK_EQ(chip("esp32s3").rmt_tx_channels, 4);
  for (const char* n : {"esp32c3", "esp32c5", "esp32c6"}) CHECK_EQ(chip(n).rmt_tx_channels, 2);
  CHECK(board::find_chip("esp32h2") == nullptr);
  CHECK(board::find_chip("esp32c2") == nullptr);

  CHECK_EQ(board::pin_list(0x3full << 34), std::string("34-39"));
  CHECK_EQ(board::pin_list((1ull << 1) | (1ull << 3) | (7ull << 5)), std::string("1, 3 or 5-7"));
  CHECK_EQ(board::pin_list(1ull << 46), std::string("46"));
}

static const cJSON* find_by(const cJSON* arr, const char* key, const char* value) {
  for (const cJSON* e = arr ? arr->child : nullptr; e; e = e->next) {
    const cJSON* v = cJSON_GetObjectItemCaseSensitive(e, key);
    if (cJSON_IsString(v) && std::strcmp(v->valuestring, value) == 0) return e;
  }
  return nullptr;
}

static void test_catalog() {
  const std::string& js = catalog_json();
  // One message (at most 16 KiB, node-protocol.md) with the envelope and room for more drivers.
  CHECK(js.size() < 14 * 1024);
  Json j(js);
  CHECK(cJSON_IsArray(j.p));
  for (const char* d : {"i2c_bus", "sdp8xx", "ads1115", "bme280", "as5600", "hx711", "servo_pwm", "gpio_in",
                        "pulse_counter", "gpio_out", "pwm_out", "gp8403", "rgb_led", "adc", "sim"})
    CHECK(find_by(j.p, "driver", d) != nullptr);

  // hx711 entry in the shape of node-protocol.md
  const cJSON* hx = find_by(j.p, "driver", "hx711");
  CHECK_EQ(cJSON_GetObjectItem(hx, "version")->valueint, 1);
  CHECK_EQ(std::string(cJSON_GetObjectItem(hx, "title")->valuestring), std::string("HX711 load-cell ADC"));
  const cJSON* pins = cJSON_GetObjectItem(hx, "pins");
  const cJSON* dout = find_by(pins, "name", "dout");
  CHECK_EQ(std::string(cJSON_GetObjectItem(dout, "role")->valuestring), std::string("input"));
  CHECK(cJSON_IsTrue(cJSON_GetObjectItem(dout, "required")));
  const cJSON* sck = find_by(pins, "name", "sck");
  CHECK_EQ(std::string(cJSON_GetObjectItem(sck, "role")->valuestring), std::string("output"));
  const cJSON* gain = find_by(cJSON_GetObjectItem(hx, "params"), "name", "gain");
  CHECK_EQ(std::string(cJSON_GetObjectItem(gain, "type")->valuestring), std::string("enum"));
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(gain, "values")), 3);
  CHECK_EQ(cJSON_GetArrayItem(cJSON_GetObjectItem(gain, "values"), 0)->valueint, 128);
  CHECK_EQ(cJSON_GetObjectItem(gain, "default")->valueint, 128);
  const cJSON* avg = find_by(cJSON_GetObjectItem(hx, "params"), "name", "avg");
  CHECK_EQ(std::string(cJSON_GetObjectItem(avg, "type")->valuestring), std::string("int"));
  CHECK_EQ(cJSON_GetObjectItem(avg, "min")->valueint, 1);
  CHECK_EQ(cJSON_GetObjectItem(avg, "max")->valueint, 64);
  CHECK_EQ(cJSON_GetObjectItem(avg, "default")->valueint, 1);
  CHECK(cJSON_IsString(cJSON_GetObjectItem(avg, "help")));
  const cJSON* raw = find_by(cJSON_GetObjectItem(hx, "channels"), "name", "raw");
  CHECK_EQ(std::string(cJSON_GetObjectItem(raw, "dir")->valuestring), std::string("in"));
  CHECK_EQ(std::string(cJSON_GetObjectItem(raw, "unit")->valuestring), std::string("counts"));
  CHECK_EQ(std::string(cJSON_GetObjectItem(raw, "type")->valuestring), std::string("float"));
  CHECK_EQ(cJSON_GetObjectItem(raw, "nominal_rate_hz")->valueint, 10);
  // Tare and zero are calibration data on the server: the load cell has no actions.
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(hx, "actions")), 0);
  const cJSON* i2c = find_by(j.p, "driver", "i2c_bus");
  const cJSON* scan = find_by(cJSON_GetObjectItem(i2c, "actions"), "name", "scan");
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(scan, "args")), 0);
  CHECK(cJSON_IsString(cJSON_GetObjectItem(scan, "help")));

  // servo: output channel has no nominal rate; sdp8xx declares its bus
  const cJSON* servo = find_by(j.p, "driver", "servo_pwm");
  const cJSON* angle = find_by(cJSON_GetObjectItem(servo, "channels"), "name", "angle");
  CHECK_EQ(std::string(cJSON_GetObjectItem(angle, "dir")->valuestring), std::string("out"));
  CHECK(cJSON_GetObjectItem(angle, "nominal_rate_hz") == nullptr);
  // pwm_out: duty in %, its commanded value reported at least once a second
  const cJSON* pwm = find_by(j.p, "driver", "pwm_out");
  CHECK_EQ(std::string(cJSON_GetObjectItem(pwm, "title")->valuestring), std::string("PWM output (dimmable)"));
  const cJSON* ppin = find_by(cJSON_GetObjectItem(pwm, "pins"), "name", "pin");
  CHECK_EQ(std::string(cJSON_GetObjectItem(ppin, "role")->valuestring), std::string("output"));
  CHECK(cJSON_IsTrue(cJSON_GetObjectItem(ppin, "required")));
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(pwm, "params")), 4);
  const cJSON* freq = find_by(cJSON_GetObjectItem(pwm, "params"), "name", "freq_hz");
  CHECK_EQ(std::string(cJSON_GetObjectItem(freq, "type")->valuestring), std::string("int"));
  CHECK_EQ(cJSON_GetObjectItem(freq, "min")->valueint, 1);
  CHECK_EQ(cJSON_GetObjectItem(freq, "max")->valueint, 40000);
  CHECK_EQ(cJSON_GetObjectItem(freq, "default")->valueint, 1000);
  const cJSON* inv = find_by(cJSON_GetObjectItem(pwm, "params"), "name", "invert");
  CHECK_EQ(std::string(cJSON_GetObjectItem(inv, "type")->valuestring), std::string("bool"));
  CHECK(cJSON_IsFalse(cJSON_GetObjectItem(inv, "default")));
  const cJSON* init = find_by(cJSON_GetObjectItem(pwm, "params"), "name", "initial");
  CHECK_EQ(std::string(cJSON_GetObjectItem(init, "type")->valuestring), std::string("float"));
  CHECK_EQ(cJSON_GetObjectItem(init, "max")->valueint, 100);
  CHECK_EQ(cJSON_GetObjectItem(init, "default")->valueint, 0);
  const cJSON* fade = find_by(cJSON_GetObjectItem(pwm, "params"), "name", "max_rate_pct_s");
  CHECK_EQ(cJSON_GetObjectItem(fade, "max")->valueint, 10000);
  CHECK_EQ(cJSON_GetObjectItem(fade, "default")->valueint, 0);
  const cJSON* duty = find_by(cJSON_GetObjectItem(pwm, "channels"), "name", "duty");
  CHECK_EQ(std::string(cJSON_GetObjectItem(duty, "dir")->valuestring), std::string("out"));
  CHECK_EQ(std::string(cJSON_GetObjectItem(duty, "unit")->valuestring), std::string("%"));
  CHECK(cJSON_GetObjectItem(duty, "nominal_rate_hz") == nullptr);
  const cJSON* duty_cmd = find_by(cJSON_GetObjectItem(pwm, "channels"), "name", "duty_cmd");
  CHECK_EQ(std::string(cJSON_GetObjectItem(duty_cmd, "dir")->valuestring), std::string("in"));
  CHECK_EQ(std::string(cJSON_GetObjectItem(duty_cmd, "unit")->valuestring), std::string("%"));
  CHECK_EQ(cJSON_GetObjectItem(duty_cmd, "nominal_rate_hz")->valueint, 1);
  // gp8403: on an I2C bus, no pins; level in % of the range, level_cmd at least once a second
  const cJSON* dac = find_by(j.p, "driver", "gp8403");
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(dac, "pins")), 0);
  const cJSON* dac_bus = find_by(cJSON_GetObjectItem(dac, "uses"), "name", "bus");
  CHECK(dac_bus && std::string(cJSON_GetObjectItem(dac_bus, "driver")->valuestring) == "i2c_bus");
  const cJSON* dparams = cJSON_GetObjectItem(dac, "params");
  CHECK_EQ(cJSON_GetArraySize(dparams), 5);
  const cJSON* daddr = find_by(dparams, "name", "address");
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(daddr, "values")), 8);
  CHECK_EQ(cJSON_GetArrayItem(cJSON_GetObjectItem(daddr, "values"), 0)->valueint, 0x58);
  CHECK_EQ(cJSON_GetArrayItem(cJSON_GetObjectItem(daddr, "values"), 7)->valueint, 0x5F);
  CHECK_EQ(cJSON_GetObjectItem(daddr, "default")->valueint, 0x58);
  const cJSON* dout_p = find_by(dparams, "name", "output");
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(dout_p, "values")), 2);
  CHECK_EQ(cJSON_GetObjectItem(dout_p, "default")->valueint, 0);
  const cJSON* drange = find_by(dparams, "name", "range_v");
  CHECK_EQ(cJSON_GetArrayItem(cJSON_GetObjectItem(drange, "values"), 0)->valueint, 10);
  CHECK_EQ(cJSON_GetArrayItem(cJSON_GetObjectItem(drange, "values"), 1)->valueint, 5);
  CHECK_EQ(cJSON_GetObjectItem(drange, "default")->valueint, 10);
  const cJSON* dinit = find_by(dparams, "name", "initial");
  CHECK_EQ(std::string(cJSON_GetObjectItem(dinit, "type")->valuestring), std::string("float"));
  CHECK_EQ(cJSON_GetObjectItem(dinit, "max")->valueint, 100);
  CHECK_EQ(cJSON_GetObjectItem(dinit, "default")->valueint, 0);
  const cJSON* dfade = find_by(dparams, "name", "max_rate_pct_s");
  CHECK_EQ(cJSON_GetObjectItem(dfade, "default")->valueint, 0);
  const cJSON* dlevel = find_by(cJSON_GetObjectItem(dac, "channels"), "name", "level");
  CHECK_EQ(std::string(cJSON_GetObjectItem(dlevel, "dir")->valuestring), std::string("out"));
  CHECK_EQ(std::string(cJSON_GetObjectItem(dlevel, "unit")->valuestring), std::string("%"));
  const cJSON* dcmd = find_by(cJSON_GetObjectItem(dac, "channels"), "name", "level_cmd");
  CHECK_EQ(std::string(cJSON_GetObjectItem(dcmd, "dir")->valuestring), std::string("in"));
  CHECK_EQ(cJSON_GetObjectItem(dcmd, "nominal_rate_hz")->valueint, 1);
  // rgb_led: one data pin; level, hue and sat, each with its _cmd reported at least once a second
  const cJSON* rgb = find_by(j.p, "driver", "rgb_led");
  CHECK_EQ(std::string(cJSON_GetObjectItem(rgb, "title")->valuestring), std::string("RGB LEDs (WS2812, addressable)"));
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(rgb, "pins")), 1);
  const cJSON* data = find_by(cJSON_GetObjectItem(rgb, "pins"), "name", "data");
  CHECK_EQ(std::string(cJSON_GetObjectItem(data, "role")->valuestring), std::string("output"));
  CHECK(cJSON_IsTrue(cJSON_GetObjectItem(data, "required")));
  const cJSON* rparams = cJSON_GetObjectItem(rgb, "params");
  CHECK_EQ(cJSON_GetArraySize(rparams), 4);
  const cJSON* count = find_by(rparams, "name", "count");
  CHECK_EQ(std::string(cJSON_GetObjectItem(count, "type")->valuestring), std::string("int"));
  CHECK_EQ(cJSON_GetObjectItem(count, "min")->valueint, 1);
  CHECK_EQ(cJSON_GetObjectItem(count, "max")->valueint, 300);
  CHECK_EQ(cJSON_GetObjectItem(count, "default")->valueint, 1);
  const cJSON* order = find_by(rparams, "name", "order");
  CHECK_EQ(std::string(cJSON_GetObjectItem(order, "type")->valuestring), std::string("enum"));
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(order, "values")), 6);
  CHECK_EQ(std::string(cJSON_GetObjectItem(order, "default")->valuestring), std::string("grb"));
  const cJSON* limit = find_by(rparams, "name", "limit_pct");
  CHECK_EQ(std::string(cJSON_GetObjectItem(limit, "type")->valuestring), std::string("float"));
  CHECK_EQ(cJSON_GetObjectItem(limit, "min")->valueint, 1);
  CHECK_EQ(cJSON_GetObjectItem(limit, "default")->valueint, 100);
  const cJSON* rinit = find_by(rparams, "name", "initial");
  CHECK_EQ(cJSON_GetObjectItem(rinit, "max")->valueint, 100);
  CHECK_EQ(cJSON_GetObjectItem(rinit, "default")->valueint, 0);
  const struct {
    const char* name;
    const char* dir;
    const char* unit;
  } kRgbChannels[] = {{"level", "out", "%"},      {"hue", "out", "deg"},     {"sat", "out", "%"},
                      {"level_cmd", "in", "%"}, {"hue_cmd", "in", "deg"}, {"sat_cmd", "in", "%"}};
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(rgb, "channels")), 6);
  for (const auto& c : kRgbChannels) {
    const cJSON* ch = find_by(cJSON_GetObjectItem(rgb, "channels"), "name", c.name);
    CHECK(ch != nullptr);
    if (!ch) continue;
    CHECK_EQ(std::string(cJSON_GetObjectItem(ch, "dir")->valuestring), std::string(c.dir));
    CHECK_EQ(std::string(cJSON_GetObjectItem(ch, "unit")->valuestring), std::string(c.unit));
    const cJSON* rate = cJSON_GetObjectItem(ch, "nominal_rate_hz");
    CHECK(std::strcmp(c.dir, "in") == 0 ? rate && rate->valueint == 1 : rate == nullptr);
  }
  const cJSON* sdp = find_by(j.p, "driver", "sdp8xx");
  const cJSON* bus = find_by(cJSON_GetObjectItem(sdp, "uses"), "name", "bus");
  CHECK_EQ(std::string(cJSON_GetObjectItem(bus, "driver")->valuestring), std::string("i2c_bus"));
  CHECK(find_by(cJSON_GetObjectItem(sdp, "channels"), "name", "dp") != nullptr);
  CHECK(find_by(cJSON_GetObjectItem(sdp, "channels"), "name", "temp") != nullptr);
  const cJSON* addr = find_by(cJSON_GetObjectItem(sdp, "params"), "name", "address");
  CHECK_EQ(cJSON_GetArrayItem(cJSON_GetObjectItem(addr, "values"), 1)->valueint, 0x26);
  // The I2C sensors declare their bus; their addresses are numbers, as sdp8xx's are
  for (const char* d : {"ads1115", "bme280", "as5600"}) {
    const cJSON* e = find_by(j.p, "driver", d);
    const cJSON* b = find_by(cJSON_GetObjectItem(e, "uses"), "name", "bus");
    CHECK(b && std::string(cJSON_GetObjectItem(b, "driver")->valuestring) == "i2c_bus");
    CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(e, "pins")), 0);
    CHECK(find_by(cJSON_GetObjectItem(e, "params"), "name", "address") != nullptr);
  }
  auto unit = [&](const cJSON* drv, const char* ch) {
    return std::string(cJSON_GetObjectItem(find_by(cJSON_GetObjectItem(drv, "channels"), "name", ch), "unit")->valuestring);
  };
  const cJSON* ads = find_by(j.p, "driver", "ads1115");
  CHECK_EQ(std::string(cJSON_GetObjectItem(ads, "title")->valuestring), std::string("ADS1115 16-bit ADC (I2C)"));
  const cJSON* ads_addr = find_by(cJSON_GetObjectItem(ads, "params"), "name", "address");
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(ads_addr, "values")), 4);
  CHECK_EQ(cJSON_GetObjectItem(ads_addr, "default")->valueint, 0x48);
  const cJSON* input = find_by(cJSON_GetObjectItem(ads, "params"), "name", "input");
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(input, "values")), 8);
  CHECK_EQ(std::string(cJSON_GetObjectItem(input, "default")->valuestring), std::string("a0"));
  const cJSON* range = find_by(cJSON_GetObjectItem(ads, "params"), "name", "range_v");
  CHECK_EQ(cJSON_GetArrayItem(cJSON_GetObjectItem(range, "values"), 0)->valuedouble, 6.144);
  CHECK_EQ(cJSON_GetObjectItem(range, "default")->valuedouble, 4.096);
  CHECK_EQ(unit(ads, "mv"), std::string("mV"));
  const cJSON* bme = find_by(j.p, "driver", "bme280");
  CHECK_EQ(unit(bme, "pressure"), std::string("hPa"));
  CHECK_EQ(unit(bme, "temp"), unit(sdp, "temp"));  // degC, as the SDP8xx's
  CHECK_EQ(unit(bme, "humidity"), std::string("%"));
  CHECK_EQ(cJSON_GetObjectItem(find_by(cJSON_GetObjectItem(bme, "params"), "name", "filter"), "default")->valueint, 4);
  const cJSON* as = find_by(j.p, "driver", "as5600");
  CHECK_EQ(unit(as, "angle"), std::string("deg"));
  CHECK_EQ(unit(as, "raw"), std::string("deg"));
  const cJSON* zero = find_by(cJSON_GetObjectItem(as, "params"), "name", "zero_deg");
  CHECK_EQ(std::string(cJSON_GetObjectItem(zero, "type")->valuestring), std::string("float"));
  CHECK_EQ(cJSON_GetObjectItem(zero, "min")->valueint, -360);
  CHECK_EQ(cJSON_GetObjectItem(zero, "max")->valueint, 360);
  // pulse_counter: one input pin, one channel in rpm
  const cJSON* pc = find_by(j.p, "driver", "pulse_counter");
  CHECK_EQ(unit(pc, "rpm"), std::string("rpm"));
  CHECK_EQ(cJSON_GetArraySize(cJSON_GetObjectItem(pc, "channels")), 1);
  const cJSON* pc_pin = find_by(cJSON_GetObjectItem(pc, "pins"), "name", "pin");
  CHECK_EQ(std::string(cJSON_GetObjectItem(pc_pin, "role")->valuestring), std::string("input"));
  const cJSON* pc_params = cJSON_GetObjectItem(pc, "params");
  CHECK_EQ(std::string(cJSON_GetObjectItem(find_by(pc_params, "name", "edge"), "default")->valuestring), std::string("rising"));
  CHECK_EQ(std::string(cJSON_GetObjectItem(find_by(pc_params, "name", "pull"), "default")->valuestring), std::string("up"));
  const cJSON* ppr = find_by(pc_params, "name", "pulses_per_rev");
  CHECK_EQ(cJSON_GetObjectItem(ppr, "min")->valueint, 1);
  CHECK_EQ(cJSON_GetObjectItem(ppr, "max")->valueint, 1000);
  CHECK_EQ(cJSON_GetObjectItem(ppr, "default")->valueint, 1);
  const cJSON* gap = find_by(pc_params, "name", "min_gap_us");
  CHECK_EQ(cJSON_GetObjectItem(gap, "default")->valueint, 20);
  CHECK_EQ(cJSON_GetObjectItem(gap, "max")->valueint, 100000);
  const cJSON* pto = find_by(pc_params, "name", "timeout_ms");
  CHECK_EQ(cJSON_GetObjectItem(pto, "min")->valueint, 100);
  CHECK_EQ(cJSON_GetObjectItem(pto, "max")->valueint, 60000);
  CHECK_EQ(cJSON_GetObjectItem(pto, "default")->valueint, 2000);
  CHECK(find_by(pc_params, "name", "rate_hz") != nullptr);
  const cJSON* adc = find_by(j.p, "driver", "adc");
  const cJSON* atten = find_by(cJSON_GetObjectItem(adc, "params"), "name", "atten");
  CHECK_EQ(cJSON_GetArrayItem(cJSON_GetObjectItem(atten, "values"), 1)->valuedouble, 2.5);
  const cJSON* sim = find_by(j.p, "driver", "sim");
  const cJSON* wave = find_by(cJSON_GetObjectItem(sim, "params"), "name", "waveform");
  CHECK_EQ(std::string(cJSON_GetObjectItem(wave, "default")->valuestring), std::string("sine"));

  CHECK_EQ(catalog_hash(), "sha256:" + sha256_hex(js));
}

// ---------------------------------------------------------------------------

static ValidationResult validate(const std::string& text, int led = 2, const char* chip_name = "esp32",
                                 bool led_rmt = false) {
  Json j(text);
  ValidateOptions opt{chip(chip_name), led, led_rmt};
  return validate_config(j.p, opt);
}

static bool has_issue(const std::vector<Issue>& v, const char* comp, const char* field,
                      const char* text = "") {
  for (const auto& i : v)
    if (i.component == comp && i.field == field && i.msg.find(text) != std::string::npos)
      return true;
  return false;
}

static void dump(const std::vector<Issue>& v) {
  for (const auto& i : v) std::printf("    %s %s: %s\n", i.component.c_str(), i.field.c_str(), i.msg.c_str());
}

static void test_config_valid() {
  ValidationResult r = validate(read_file("fixtures/force_balance.json"));
  if (!r.ok()) dump(r.errors);
  CHECK(r.ok());
  CHECK_EQ(r.config.components.size(), size_t(5));
  CHECK_EQ(r.config.batch_ms, 100u);
  CHECK_EQ(r.config.name, std::string("Force balance"));
  const ComponentConfig& aoa = r.config.components[4];
  CHECK_EQ(aoa.params.integer("min_us"), 1000);
  CHECK_EQ(aoa.params.num("min_deg"), -15.0);
  CHECK(aoa.failsafe.action == FailsafeAction::Hold);
  CHECK_EQ(aoa.failsafe.timeout_ms, 1000u);
  CHECK(aoa.failsafe.given);
  // defaults are filled in
  CHECK_EQ(r.config.components[1].params.integer("avg"), 1);
  CHECK(r.config.components[0].params.flag("pullup"));
  // drag.sck on GPIO 5 is a strapping pin: warning only
  CHECK(has_issue(r.warnings, "drag", "pins.sck", "strapping"));

  ValidationResult p = validate(read_file("fixtures/pitot.json"));
  if (!p.ok()) dump(p.errors);
  CHECK(p.ok());
  CHECK_EQ(p.config.components[1].uses.at("bus"), std::string("i2c0"));
  CHECK_EQ(p.config.components[1].params.integer("address"), 38);
  CHECK_EQ(p.config.components[2].params.str("waveform"), std::string("sine"));
}

static void test_config_errors() {
  auto one = [](const char* comps) {
    return validate(std::string(R"({"schema":1,"components":[)") + comps + "]}");
  };
  CHECK(has_issue(one(R"({"id":"x","driver":"nope"})").errors, "x", "driver", "unknown driver"));
  CHECK(has_issue(one(R"({"id":"x","driver":"gpio_in","pins":{"pin":6}})").errors, "x", "pins.pin", "flash"));
  CHECK(has_issue(one(R"({"id":"x","driver":"gpio_out","pins":{"pin":34}})").errors, "x", "pins.pin", "input-only"));
  CHECK(has_issue(one(R"({"id":"x","driver":"servo_pwm","pins":{"signal":36}})").errors, "x", "pins.signal", "input-only"));
  CHECK(has_issue(one(R"({"id":"x","driver":"gpio_in","pins":{"pin":34}})").errors, "x", "pins.pin") == false);
  CHECK(has_issue(one(R"({"id":"x","driver":"gpio_in","pins":{"pin":"a"}})").errors, "x", "pins.pin", "GPIO number"));
  CHECK(has_issue(one(R"({"id":"x","driver":"gpio_in","pins":{"pin":26}},{"id":"y","driver":"gpio_out","pins":{"pin":26}})").errors,
                  "y", "pins.pin", "already used by x.pin"));
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":16,"sck":16}})").errors, "x", "pins.sck", "already used"));
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":16}})").errors, "x", "pins.sck", "missing"));
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":16,"sck":4,"rate":2}})").errors, "x", "pins.rate", "unknown pin"));
  CHECK(has_issue(one(R"({"id":"x","driver":"sdp8xx"})").errors, "x", "uses.bus", "missing"));
  CHECK(has_issue(one(R"({"id":"x","driver":"sdp8xx","uses":{"bus":"i2c9"}})").errors, "x", "uses.bus", "no component"));
  CHECK(has_issue(one(R"({"id":"s","driver":"sim"},{"id":"x","driver":"sdp8xx","uses":{"bus":"s"}})").errors, "x", "uses.bus", "not a i2c_bus"));
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":16,"sck":4},"params":{"gain":100}})").errors, "x", "params.gain", "one of"));
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":16,"sck":4},"params":{"avg":65}})").errors, "x", "params.avg", "between 1 and 64"));
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":16,"sck":4},"params":{"avg":2.5}})").errors, "x", "params.avg", "whole number"));
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":16,"sck":4},"params":{"gian":64}})").errors, "x", "params.gian", "unknown parameter"));
  CHECK(has_issue(one(R"({"id":"x","driver":"sim","params":{"waveform":"square"}})").errors, "x", "params.waveform", "sine, step, noise"));
  CHECK(has_issue(one(R"({"id":"x","driver":"sim"},{"id":"x","driver":"sim"})").errors, "x", "id", "duplicate"));
  CHECK(has_issue(one(R"({"id":"a.b","driver":"sim"})").errors, "#0", "id"));
  CHECK(has_issue(one(R"({"id":"load-cell","driver":"sim"})").errors, "#0", "id"));  // '-' reads as minus in formulas
  CHECK(one(R"({"id":"load_cell_2","driver":"sim"})").errors.empty());
  CHECK(has_issue(one(R"({"id":"x","driver":"sim","version":2})").errors, "x", "version"));
  CHECK(has_issue(one(R"({"id":"x","driver":"sim","failsafe":{"action":"hold"}})").errors, "x", "failsafe", "no outputs"));
  CHECK(has_issue(one(R"({"id":"x","driver":"servo_pwm","pins":{"signal":25},"params":{"min_us":2000,"max_us":1000}})").errors, "x", "params.max_us"));
  CHECK(has_issue(one(R"({"id":"x","driver":"servo_pwm","pins":{"signal":25},"failsafe":{"action":"value","value":90}})").errors, "x", "failsafe.value", "min_deg"));
  CHECK(has_issue(one(R"({"id":"x","driver":"servo_pwm","pins":{"signal":25},"failsafe":{"action":"value"}})").errors, "x", "failsafe.value", "numeric"));
  CHECK(has_issue(one(R"({"id":"x","driver":"servo_pwm","pins":{"signal":25},"failsafe":{"action":"stop"}})").errors, "x", "failsafe.action"));
  CHECK(has_issue(one(R"({"id":"x","driver":"servo_pwm","pins":{"signal":25},"failsafe":{"action":"hold","timeout_ms":10}})").errors, "x", "failsafe.timeout_ms"));
  // pwm_out: failsafe value in %, frequency within the catalogue's range
  CHECK(one(R"({"id":"x","driver":"pwm_out","pins":{"pin":25},"failsafe":{"action":"value","value":100}})").ok());
  CHECK(one(R"({"id":"x","driver":"pwm_out","pins":{"pin":25},"failsafe":{"action":"value","value":0}})").ok());
  CHECK(has_issue(one(R"({"id":"x","driver":"pwm_out","pins":{"pin":25},"failsafe":{"action":"value","value":101}})").errors, "x", "failsafe.value", "0..100"));
  CHECK(has_issue(one(R"({"id":"x","driver":"pwm_out","pins":{"pin":25},"failsafe":{"action":"value","value":-1}})").errors, "x", "failsafe.value", "0..100"));
  CHECK(has_issue(one(R"({"id":"x","driver":"pwm_out","pins":{"pin":25},"params":{"freq_hz":40001}})").errors, "x", "params.freq_hz"));
  CHECK(has_issue(one(R"({"id":"x","driver":"pwm_out","pins":{"pin":34}})").errors, "x", "pins.pin", "input-only"));
  CHECK(one(R"({"id":"x","driver":"pwm_out","pins":{"pin":25},"params":{"freq_hz":1,"invert":true,"initial":50,"max_rate_pct_s":20},"failsafe":{"action":"disable"}})").ok());
  CHECK(has_issue(one(R"({"id":"x","driver":"gpio_in","pins":{"pin":35},"params":{"pull":"up"}})").errors, "x", "params.pull"));
  // pulse_counter: pull resistors only where the pin has them, the parameters' ranges
  CHECK(one(R"({"id":"fan","driver":"pulse_counter","pins":{"pin":27}})").ok());
  CHECK(one(R"({"id":"x","driver":"pulse_counter","pins":{"pin":34},"params":{"pull":"none","edge":"falling","pulses_per_rev":2,"min_gap_us":0,"timeout_ms":100,"rate_hz":100}})").ok());
  CHECK(has_issue(one(R"({"id":"x","driver":"pulse_counter","pins":{"pin":34}})").errors, "x", "params.pull", "no internal pull resistors"));
  CHECK(has_issue(one(R"({"id":"x","driver":"pulse_counter","pins":{"pin":27},"params":{"edge":"both"}})").errors, "x", "params.edge", "rising, falling"));
  CHECK(has_issue(one(R"({"id":"x","driver":"pulse_counter","pins":{"pin":27},"params":{"pulses_per_rev":0}})").errors, "x", "params.pulses_per_rev", "between 1 and 1000"));
  CHECK(has_issue(one(R"({"id":"x","driver":"pulse_counter","pins":{"pin":27},"params":{"timeout_ms":50}})").errors, "x", "params.timeout_ms", "between 100 and 60000"));
  CHECK(has_issue(one(R"({"id":"x","driver":"pulse_counter","pins":{"pin":27},"params":{"min_gap_us":100000,"timeout_ms":100}})").errors, "x", "params.timeout_ms", "longer than min_gap_us"));
  CHECK(one(R"({"id":"x","driver":"pulse_counter","pins":{"pin":27},"params":{"min_gap_us":99999,"timeout_ms":100}})").ok());
  CHECK(has_issue(one(R"({"id":"x","driver":"pulse_counter"})").errors, "x", "pins.pin", "missing"));
  // ESP32 errata 3.11: false edges on GPIO 36 and 39 while the ADC is on
  CHECK(has_issue(one(R"({"id":"x","driver":"pulse_counter","pins":{"pin":36},"params":{"pull":"none"}})").errors, "x", "pins.pin",
                  "GPIO 36 of the ESP32 sees false edges while the ADC is used"));
  CHECK(has_issue(one(R"({"id":"x","driver":"pulse_counter","pins":{"pin":39},"params":{"pull":"none"}})").errors, "x", "pins.pin", "false edges"));
  CHECK(one(R"({"id":"x","driver":"gpio_in","pins":{"pin":36}})").ok());  // polled, not an interrupt
  CHECK(has_issue(one(R"({"id":"x","driver":"pulse_counter","pins":{"pin":6}})").errors, "x", "pins.pin", "flash"));
  // rgb_led: failsafe value in %, the catalogue's ranges and orders
  CHECK(one(R"({"id":"x","driver":"rgb_led","pins":{"data":25},"params":{"count":300,"order":"bgr","limit_pct":1,"initial":100},"failsafe":{"action":"value","value":100}})").ok());
  CHECK(one(R"({"id":"x","driver":"rgb_led","pins":{"data":25},"failsafe":{"action":"disable"}})").ok());
  CHECK(has_issue(one(R"({"id":"x","driver":"rgb_led","pins":{"data":25},"failsafe":{"action":"value","value":101}})").errors, "x", "failsafe.value", "0..100"));
  CHECK(has_issue(one(R"({"id":"x","driver":"rgb_led","pins":{"data":25},"failsafe":{"action":"value","value":-1}})").errors, "x", "failsafe.value", "0..100"));
  CHECK(has_issue(one(R"({"id":"x","driver":"rgb_led","pins":{"data":25},"params":{"count":0}})").errors, "x", "params.count", "between 1 and 300"));
  CHECK(has_issue(one(R"({"id":"x","driver":"rgb_led","pins":{"data":25},"params":{"count":301}})").errors, "x", "params.count"));
  CHECK(has_issue(one(R"({"id":"x","driver":"rgb_led","pins":{"data":25},"params":{"order":"rgbw"}})").errors, "x", "params.order", "grb, rgb, brg, rbg, gbr, bgr"));
  CHECK(has_issue(one(R"({"id":"x","driver":"rgb_led","pins":{"data":25},"params":{"limit_pct":0}})").errors, "x", "params.limit_pct", "between 1 and 100"));
  CHECK(has_issue(one(R"({"id":"x","driver":"rgb_led","pins":{"data":25},"params":{"initial":101}})").errors, "x", "params.initial"));
  CHECK(has_issue(one(R"({"id":"x","driver":"rgb_led","pins":{"data":34}})").errors, "x", "pins.data", "input-only"));
  CHECK(has_issue(one(R"({"id":"x","driver":"rgb_led"})").errors, "x", "pins.data", "missing"));
  // HX711 DOUT on a pin without pull-up: allowed, with a warning
  ValidationResult hx = one(R"({"id":"x","driver":"hx711","pins":{"dout":34,"sck":4}})");
  CHECK(hx.ok());
  CHECK(has_issue(hx.warnings, "x", "pins.dout", "pull-up"));
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":18,"sck":4}})").warnings, "x", "pins.dout") == false);
  // GPIO 16/17: fine on the WROOM-32 (the tunnel's nodes), wired inside WROVER and PICO: a warning
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":16,"sck":4}})").warnings, "x", "pins.dout", "WROVER"));
  CHECK(has_issue(one(R"({"id":"x","driver":"adc","pins":{"pin":25}})").errors, "x", "pins.pin", "ADC1"));
  CHECK(has_issue(one(R"({"id":"x","driver":"adc","pins":{"pin":37}})").errors, "x", "pins.pin", "not brought out"));
  // Strapping pins that a connected device could hold at the wrong level while the node starts
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":0,"sck":4}})").errors, "x", "pins.dout", "download mode"));
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":12,"sck":4}})").errors, "x", "pins.dout", "1.8 V"));
  CHECK(has_issue(one(R"({"id":"x","driver":"gpio_in","pins":{"pin":0},"params":{"pull":"up"}})").errors, "x", "pins.pin", "GPIO 0"));
  CHECK(has_issue(one(R"({"id":"x","driver":"gpio_in","pins":{"pin":12}})").errors, "x", "pins.pin", "GPIO 12"));
  CHECK(has_issue(one(R"({"id":"x","driver":"i2c_bus","pins":{"sda":12,"scl":22}})").errors, "x", "pins.sda", "GPIO 12"));
  CHECK(has_issue(one(R"({"id":"x","driver":"hx711","pins":{"dout":16,"sck":12}})").errors, "x", "pins.sck") == false);
  CHECK(has_issue(one(R"({"id":"b","driver":"i2c_bus","pins":{"sda":21,"scl":22}},{"id":"p","driver":"sdp8xx","uses":{"bus":"b"}},{"id":"q","driver":"sdp8xx","uses":{"bus":"b"}})").errors,
                  "q", "params.address", "same address"));

  // warnings: strapping pin, LED pin, missing failsafe
  ValidationResult w = one(R"({"id":"x","driver":"servo_pwm","pins":{"signal":2}})");
  CHECK(w.ok());
  CHECK(has_issue(w.warnings, "x", "pins.signal", "strapping"));
  CHECK(has_issue(w.warnings, "x", "pins.signal", "status LED"));
  CHECK(has_issue(w.warnings, "x", "failsafe", "no failsafe"));
  CHECK(w.config.components[0].failsafe.action == FailsafeAction::Hold);

  // document level
  CHECK(has_issue(validate(R"({"schema":2,"components":[]})").errors, "", "schema"));
  CHECK(has_issue(validate(R"({"schema":1})").errors, "", "components"));
  CHECK(has_issue(validate(R"({"schema":1,"batch_ms":5,"components":[]})").errors, "", "batch_ms"));
  CHECK(has_issue(validate(R"([1,2])").errors, "", ""));
  CHECK(validate(R"({"schema":1,"components":[],"template":"x"})").ok());
  CHECK(has_issue(validate(R"({"schema":1,"components":[],"template":"x"})").warnings, "", "template"));

  // issue JSON for error.details
  ValidationResult e = one(R"({"id":"x","driver":"nope"})");
  cJSON* d = issues_to_json(e.errors);
  char* s = cJSON_PrintUnformatted(d);
  CHECK_EQ(std::string(s), std::string(R"([{"component":"x","field":"driver","msg":"unknown driver 'nope'"}])"));
  cJSON_free(s);
  cJSON_Delete(d);
  CHECK_EQ(issues_summary(e.errors), std::string("x: driver: unknown driver 'nope'"));
}

// Limits and pin rules that depend on the chip.
static void test_config_chips() {
  auto on = [](const char* chip_name, const std::string& comps) {
    return validate(R"({"schema":1,"components":[)" + comps + "]}", -1, chip_name);
  };
  auto servos = [](int n, int first_pin) {
    std::string s;
    for (int i = 0; i < n; ++i)
      s += std::string(i ? "," : "") + R"({"id":"s)" + std::to_string(i) + R"(","driver":"servo_pwm","pins":{"signal":)" +
           std::to_string(first_pin + i) + "}}";
    return s;
  };
  const std::string two_buses =
      R"({"id":"a","driver":"i2c_bus","pins":{"sda":4,"scl":5}},{"id":"b","driver":"i2c_bus","pins":{"sda":6,"scl":7}})";
  CHECK(on("esp32s3", two_buses).ok());
  CHECK(has_issue(on("esp32c3", two_buses).errors, "", "components", "the ESP32-C3 has only 1 I2C controller"));
  CHECK(has_issue(on("esp32c6", two_buses).errors, "", "components", "only 1 I2C controller"));
  CHECK(has_issue(on("esp32", two_buses + R"(,{"id":"c","driver":"i2c_bus","pins":{"sda":21,"scl":22}})").errors, "",
                  "components", "the ESP32 has only 2 I2C controllers"));
  auto pwm = [](const char* id, int pin, int freq_hz) {
    return std::string(R"(,{"id":")") + id + R"(","driver":"pwm_out","pins":{"pin":)" + std::to_string(pin) +
           R"(},"params":{"freq_hz":)" + std::to_string(freq_hz) + "}}";
  };
  CHECK(on("esp32c6", servos(6, 0)).ok());
  CHECK(has_issue(on("esp32c6", servos(7, 0)).errors, "", "components",
                  "at most 6 servo_pwm and pwm_out components together are supported on the ESP32-C6"));
  CHECK(on("esp32s3", servos(8, 1)).ok());
  CHECK(has_issue(on("esp32s3", servos(9, 1)).errors, "", "components", "at most 8"));
  // Servos and PWM outputs share the LED PWM: channels in total, a timer per frequency.
  CHECK(on("esp32c6", servos(5, 0) + pwm("p", 10, 1000)).ok());
  CHECK(has_issue(on("esp32c6", servos(6, 0) + pwm("p", 10, 1000)).errors, "", "components", "at most 6 servo_pwm and pwm_out"));
  CHECK(on("esp32s3", servos(1, 1) + pwm("a", 4, 50) + pwm("b", 5, 1000) + pwm("c", 6, 1000) + pwm("d", 7, 25000) +
                          pwm("e", 8, 200)).ok());  // 50 Hz shares the servos' timer
  CHECK(has_issue(on("esp32s3", servos(1, 1) + pwm("b", 5, 1000) + pwm("d", 7, 25000) + pwm("e", 8, 200) +
                                    pwm("f", 9, 300)).errors,
                  "", "components", "at most 4 different PWM frequencies are supported on the ESP32-S3"));
  // The lowest frequency depends on the chip's widest timer: 1 Hz on the ESP32, 5 Hz on the S3.
  CHECK(on("esp32", pwm("p", 25, 1).substr(1)).ok());
  CHECK(on("esp32c6", pwm("p", 10, 1).substr(1)).ok());
  CHECK(on("esp32s3", pwm("p", 4, 5).substr(1)).ok());
  CHECK(has_issue(on("esp32s3", pwm("p", 4, 4).substr(1)).errors, "p", "params.freq_hz",
                  "the ESP32-S3 cannot make a PWM frequency below 5 Hz"));
  CHECK(has_issue(on("esp32c3", pwm("p", 4, 1).substr(1)).errors, "p", "params.freq_hz", "below 5 Hz"));
  // Pull resistors: GPIO 46 of the ESP32-S2 has none, every pin of the C3 has them.
  CHECK(has_issue(on("esp32s2", R"({"id":"x","driver":"gpio_in","pins":{"pin":46},"params":{"pull":"up"}})").errors, "x",
                  "params.pull", "GPIO 46 has no internal pull resistors (GPIO 46 on the ESP32-S2)"));
  CHECK(on("esp32c3", R"({"id":"x","driver":"gpio_in","pins":{"pin":3},"params":{"pull":"up"}})").ok());
  // GPIO 36 and 39 are refused for pulse_counter on the ESP32 only
  CHECK(on("esp32s2", R"({"id":"x","driver":"pulse_counter","pins":{"pin":36}})").ok());
  CHECK(on("esp32s2", R"({"id":"x","driver":"pulse_counter","pins":{"pin":39}})").ok());
  ValidationResult hx = on("esp32s2", R"({"id":"x","driver":"hx711","pins":{"dout":46,"sck":4}})");
  CHECK(hx.ok());
  CHECK(has_issue(hx.warnings, "x", "pins.dout", "pull-up"));
  CHECK(has_issue(on("esp32c3", R"({"id":"x","driver":"hx711","pins":{"dout":9,"sck":4}})").errors, "x", "pins.dout",
                  "download mode"));
  CHECK(has_issue(on("esp32s3", R"({"id":"x","driver":"adc","pins":{"pin":36}})").errors, "x", "pins.pin", "octal"));
  CHECK(on("esp32c6", R"({"id":"x","driver":"adc","pins":{"pin":2}})").ok());
  // RGB LEDs: one RMT channel each, and one for the RGB status LED unless an rgb_led takes its pin.
  auto rgbs = [](std::vector<int> pins, const char* id = "l") {
    std::string s;
    for (size_t i = 0; i < pins.size(); ++i)
      s += std::string(i ? "," : "") + R"({"id":")" + id + std::to_string(i) + R"(","driver":"rgb_led","pins":{"data":)" +
           std::to_string(pins[i]) + "}}";
    return s;
  };
  auto on_led = [](const char* chip_name, int led, const std::string& comps) {
    return validate(R"({"schema":1,"components":[)" + comps + "]}", led, chip_name, true);
  };
  CHECK(on("esp32", rgbs({4, 5, 13, 14, 16, 17, 18, 19})).ok());
  CHECK(has_issue(on("esp32", rgbs({4, 5, 13, 14, 16, 17, 18, 19, 21})).errors, "", "components",
                  "at most 8 rgb_led components are supported on the ESP32"));
  CHECK(on("esp32c3", rgbs({4, 5})).ok());
  CHECK(has_issue(on("esp32c3", rgbs({4, 5, 6})).errors, "", "components",
                  "at most 2 rgb_led components are supported on the ESP32-C3"));
  CHECK(on_led("esp32c3", 8, rgbs({4})).ok());
  CHECK(has_issue(on_led("esp32c3", 8, rgbs({4, 5})).errors, "", "components",
                  "at most 1 rgb_led component is supported on the ESP32-C3 (it has 2 RMT channels, and the status LED "
                  "on GPIO 8 uses one; an rgb_led on that pin takes it over)"));
  CHECK(on_led("esp32c3", 8, rgbs({4}) + "," + rgbs({8}, "m")).ok());  // the LED's pin: its channel is free
  CHECK(on_led("esp32s3", 38, rgbs({4, 5, 6})).ok());
  CHECK(has_issue(on_led("esp32s3", 38, rgbs({4, 5, 6, 7})).errors, "", "components", "at most 3 rgb_led components"));
  CHECK(on_led("esp32s3", 38, rgbs({4, 5, 6, 7}) + R"(,{"id":"o","driver":"gpio_out","pins":{"pin":38}})").ok());
  // The tunnel's node templates (ESP32 pins) on the ESP32.
  CHECK(on("esp32", R"({"id":"b","driver":"i2c_bus","pins":{"sda":16,"scl":5}})").ok());
}

// I2C sensors: addresses on a bus, the ADS1115's inputs sharing a chip, the AS5600's reads.
static void test_config_i2c() {
  auto on = [](const std::string& comps, int bus_hz = 400000) {
    return validate(R"({"schema":1,"components":[{"id":"b","driver":"i2c_bus","pins":{"sda":21,"scl":22},"params":{"freq_hz":)" +
                    std::to_string(bus_hz) + "}}," + comps + "]}");
  };
  auto ads = [](const char* id, const char* input, int rate_hz, int address = 72, int avg = 1) {
    return std::string(R"({"id":")") + id + R"(","driver":"ads1115","uses":{"bus":"b"},"params":{"address":)" +
           std::to_string(address) + R"(,"input":")" + input + R"(","rate_hz":)" + std::to_string(rate_hz) +
           R"(,"avg":)" + std::to_string(avg) + "}}";
  };
  // Defaults, and every setting of an input
  ValidationResult d = on(R"({"id":"p","driver":"ads1115","uses":{"bus":"b"}})");
  if (!d.ok()) dump(d.errors);
  CHECK(d.ok());
  const ComponentConfig& p = d.config.components[1];
  CHECK_EQ(p.params.integer("address"), 0x48);
  CHECK_EQ(p.params.str("input"), std::string("a0"));
  CHECK_EQ(p.params.num("range_v"), 4.096);
  CHECK_EQ(p.params.integer("rate_hz"), 10);
  CHECK_EQ(p.params.integer("avg"), 1);
  CHECK(on(R"({"id":"p","driver":"ads1115","uses":{"bus":"b"},"params":{"address":75,"input":"a2-a3","range_v":0.256,"rate_hz":250,"avg":1}})").ok());
  CHECK(has_issue(on(R"({"id":"p","driver":"ads1115","uses":{"bus":"b"},"params":{"input":"a1-a2"}})").errors, "p",
                  "params.input", "a0, a1, a2, a3, a0-a1, a0-a3, a1-a3, a2-a3"));
  CHECK(has_issue(on(R"({"id":"p","driver":"ads1115","uses":{"bus":"b"},"params":{"range_v":5}})").errors, "p", "params.range_v"));
  CHECK(has_issue(on(R"({"id":"p","driver":"ads1115","uses":{"bus":"b"},"params":{"address":76}})").errors, "p", "params.address"));
  CHECK(has_issue(on(R"({"id":"p","driver":"ads1115","uses":{"bus":"b"},"params":{"rate_hz":251}})").errors, "p", "params.rate_hz"));
  CHECK(has_issue(on(R"({"id":"p","driver":"ads1115"})").errors, "p", "uses.bus", "missing"));

  // Inputs at one address share the chip: four at 100 Hz fit at 400 kHz, a fifth does not
  std::string four = ads("p1", "a0", 100) + "," + ads("p2", "a1", 100) + "," + ads("p3", "a2", 100) + "," + ads("p4", "a3", 100);
  ValidationResult r4 = on(four);
  if (!r4.ok()) dump(r4.errors);
  CHECK(r4.ok());
  ValidationResult r5 = on(four + "," + ads("p5", "a0-a1", 100));
  CHECK(has_issue(r5.errors, "p5", "params.rate_hz", "the ADS1115 at 0x48 on bus 'b' cannot convert that fast"));
  CHECK_EQ(r5.errors.size(), size_t(1));
  // ... on another chip it fits
  CHECK(on(four + "," + ads("p5", "a0-a1", 100, 73)).ok());
  // ... and at 100 kHz the transfers take longer: four no longer fit
  CHECK(has_issue(on(four, 100000).errors, "p4", "params.rate_hz", "lower rate_hz or avg"));
  // Eight inputs at 10 Hz fit on one chip
  std::string eight;
  int n = 0;
  for (const char* in : {"a0", "a1", "a2", "a3", "a0-a1", "a0-a3", "a1-a3", "a2-a3"}) {
    eight += std::string(n ? "," : "") + ads(("i" + std::to_string(n)).c_str(), in, 10);
    ++n;
  }
  CHECK(on(eight).ok());
  // One input alone: 250 per second fits, averaging 4 at 250 does not
  CHECK(on(ads("p", "a0", 250)).ok());
  CHECK(has_issue(on(ads("p", "a0", 250, 72, 4)).errors, "p", "params.rate_hz", "cannot convert that fast"));

  // All devices on a bus together: four chips with three inputs at 100 Hz each
  // fit at 400 kHz, not at 120 kHz (each chip alone would)
  std::string twelve;
  for (int chip = 0; chip < 4; ++chip)
    for (const char* in : {"a0", "a1", "a2"})
      twelve += std::string(twelve.empty() ? "" : ",") +
                ads((std::string("c") + std::to_string(chip) + in).c_str(), in, 100, 72 + chip);
  CHECK(on(twelve).ok());
  ValidationResult slow_bus = on(twelve, 120000);
  CHECK(has_issue(slow_bus.errors, "b", "params.freq_hz", "the devices on this bus together"));
  CHECK(has_issue(slow_bus.errors, "b", "params.freq_hz", "raise freq_hz, lower rate_hz or avg of its sensors"));
  CHECK(!has_issue(slow_bus.errors, "c0a2", "params.rate_hz", "cannot convert that fast"));

  // Other devices need addresses of their own
  CHECK(has_issue(on(R"({"id":"x","driver":"bme280","uses":{"bus":"b"}},{"id":"y","driver":"bme280","uses":{"bus":"b"}})").errors,
                  "y", "params.address", "same address (x)"));
  CHECK(on(R"({"id":"x","driver":"bme280","uses":{"bus":"b"}},{"id":"y","driver":"bme280","uses":{"bus":"b"},"params":{"address":119}})").ok());
  CHECK(has_issue(on(R"({"id":"x","driver":"as5600","uses":{"bus":"b"}},{"id":"y","driver":"as5600","uses":{"bus":"b"}})").errors,
                  "y", "params.address", "same address"));
  CHECK(on(R"({"id":"s","driver":"sdp8xx","uses":{"bus":"b"}},{"id":"x","driver":"bme280","uses":{"bus":"b"}},)"
           R"({"id":"a","driver":"as5600","uses":{"bus":"b"}},{"id":"l","driver":"as5600","uses":{"bus":"b"},"params":{"address":64}},)" +
           ads("p", "a0", 100))
            .ok());
  // BME280 settings
  CHECK(has_issue(on(R"({"id":"x","driver":"bme280","uses":{"bus":"b"},"params":{"filter":3}})").errors, "x", "params.filter"));
  CHECK(has_issue(on(R"({"id":"x","driver":"bme280","uses":{"bus":"b"},"params":{"rate_hz":51}})").errors, "x", "params.rate_hz"));
  CHECK(has_issue(on(R"({"id":"x","driver":"bme280","uses":{"bus":"b"},"params":{"address":118.5}})").errors, "x", "params.address"));
  // AS5600: one sample at most 2 ms of the polling task, all of them at most a tenth of it
  CHECK(on(R"({"id":"x","driver":"as5600","uses":{"bus":"b"},"params":{"rate_hz":100,"avg":5,"zero_deg":-123.4,"invert":true}})").ok());
  CHECK(has_issue(on(R"({"id":"x","driver":"as5600","uses":{"bus":"b"},"params":{"rate_hz":15,"avg":64}})").errors, "x",
                  "params.avg", "lower avg or raise the bus clock"));
  CHECK(has_issue(on(R"({"id":"x","driver":"as5600","uses":{"bus":"b"},"params":{"avg":4}})", 100000).errors, "x",
                  "params.avg", "on a 100 kHz bus"));
  CHECK(has_issue(on(R"({"id":"x","driver":"as5600","uses":{"bus":"b"},"params":{"rate_hz":200,"avg":8}})").errors, "x",
                  "params.rate_hz", "the AS5600s together"));
  CHECK(has_issue(on(R"({"id":"x","driver":"as5600","uses":{"bus":"b"},"params":{"rate_hz":70,"avg":4}},)"
                     R"({"id":"y","driver":"as5600","uses":{"bus":"b"},"params":{"address":64,"rate_hz":70,"avg":4}})").errors,
                  "y", "params.rate_hz", "the AS5600s together"));
  CHECK(has_issue(on(R"({"id":"x","driver":"as5600","uses":{"bus":"b"},"params":{"zero_deg":361}})").errors, "x", "params.zero_deg"));

  // GP8403: the two outputs of one chip share its address and its range
  auto dac = [](const char* id, int output, int range_v = 10, int address = 88) {
    return std::string(R"({"id":")") + id + R"(","driver":"gp8403","uses":{"bus":"b"},"params":{"address":)" +
           std::to_string(address) + R"(,"output":)" + std::to_string(output) + R"(,"range_v":)" +
           std::to_string(range_v) + "}}";
  };
  ValidationResult g = on(R"({"id":"fan","driver":"gp8403","uses":{"bus":"b"}})");
  if (!g.ok()) dump(g.errors);
  CHECK(g.ok());
  const ComponentConfig& fan = g.config.components[1];
  CHECK_EQ(fan.params.integer("address"), 0x58);
  CHECK_EQ(fan.params.integer("output"), 0);
  CHECK_EQ(fan.params.num("range_v"), 10.0);
  CHECK_EQ(fan.params.num("initial"), 0.0);
  CHECK_EQ(fan.params.num("max_rate_pct_s"), 0.0);
  CHECK(has_issue(g.warnings, "fan", "failsafe", "no failsafe given"));  // an output
  CHECK(on(dac("a", 0) + "," + dac("c", 1)).ok());
  CHECK(on(dac("a", 0, 5) + "," + dac("c", 1, 5)).ok());
  CHECK(has_issue(on(dac("a", 0) + "," + dac("c", 0)).errors, "c", "params.output",
                  "output 0 of the GP8403 at 0x58 on bus 'b' is already used by a"));
  CHECK(has_issue(on(dac("a", 0) + "," + dac("c", 1, 5)).errors, "c", "params.range_v",
                  "both outputs of the GP8403 at 0x58 on bus 'b' have one range: set range_v to 10 as a has"));
  // a third output on one chip always repeats one of the two
  CHECK(has_issue(on(dac("a", 0) + "," + dac("c", 1) + "," + dac("d", 1)).errors, "d", "params.output", "already used by c"));
  CHECK(on(dac("a", 0) + "," + dac("c", 0, 5, 89) + "," + dac("d", 1, 10, 95)).ok());  // other chips, other ranges
  CHECK(has_issue(on(dac("a", 0, 10, 87)).errors, "a", "params.address"));
  CHECK(has_issue(on(dac("a", 2)).errors, "a", "params.output"));
  CHECK(has_issue(on(dac("a", 0, 12)).errors, "a", "params.range_v"));
  CHECK(has_issue(on(R"({"id":"a","driver":"gp8403"})").errors, "a", "uses.bus", "missing"));
  CHECK(has_issue(on(R"({"id":"a","driver":"gp8403","uses":{"bus":"b"},"params":{"initial":101}})").errors, "a", "params.initial"));
  CHECK(on(R"({"id":"a","driver":"gp8403","uses":{"bus":"b"},"params":{"initial":100,"max_rate_pct_s":10000},)"
           R"("failsafe":{"timeout_ms":1000,"action":"value","value":0}})").ok());
  CHECK(on(R"({"id":"a","driver":"gp8403","uses":{"bus":"b"},"failsafe":{"action":"disable"}})").ok());
  CHECK(has_issue(on(R"({"id":"a","driver":"gp8403","uses":{"bus":"b"},"failsafe":{"action":"value","value":101}})").errors,
                  "a", "failsafe.value", "0..100"));
  CHECK(has_issue(on(R"({"id":"a","driver":"gp8403","uses":{"bus":"b"},"failsafe":{"action":"value","value":-1}})").errors,
                  "a", "failsafe.value", "0..100"));
  // Bus time: at most 100 writes a second each; one fits even at 10 kHz, two do not
  CHECK(on(dac("a", 0), 10000).ok());
  CHECK(has_issue(on(dac("a", 0) + "," + dac("c", 1), 10000).errors, "b", "params.freq_hz",
                  "(a gp8403 output counts as 100 writes a second)"));
  std::string many;
  for (int a = 88; a <= 90; ++a)
    for (int o = 0; o < 2; ++o)
      many += std::string(many.empty() ? "" : ",") + dac(("d" + std::to_string(a) + std::to_string(o)).c_str(), o, 10, a);
  CHECK(on(many).ok());
  CHECK(has_issue(on(many, 10000).errors, "b", "params.freq_hz", "the devices on this bus together"));
}

// Applying a config keeps components whose own config compares equal.
static void test_config_equal() {
  auto comp = [](const char* c) {
    ValidationResult r = validate(std::string(R"({"schema":1,"components":[)") + c + "]}");
    if (!r.ok()) dump(r.errors);
    return r.config.components.at(0);
  };
  ComponentConfig a = comp(R"({"id":"aoa","driver":"servo_pwm","pins":{"signal":25},"params":{"max_rate_deg_s":20}})");
  CHECK(a == comp(R"({"driver":"servo_pwm","params":{"max_rate_deg_s":20.0},"id":"aoa","pins":{"signal":25}})"));
  // explicit default failsafe = no failsafe given; explicit default param = omitted
  CHECK(a == comp(R"({"id":"aoa","driver":"servo_pwm","pins":{"signal":25},"params":{"max_rate_deg_s":20,"min_us":1000},"failsafe":{"timeout_ms":1000,"action":"hold"}})"));
  CHECK(a != comp(R"({"id":"aoa","driver":"servo_pwm","pins":{"signal":25},"params":{"max_rate_deg_s":30}})"));
  CHECK(a != comp(R"({"id":"aoa","driver":"servo_pwm","pins":{"signal":26},"params":{"max_rate_deg_s":20}})"));
  CHECK(a != comp(R"({"id":"aoa2","driver":"servo_pwm","pins":{"signal":25},"params":{"max_rate_deg_s":20}})"));
  CHECK(a != comp(R"({"id":"aoa","driver":"servo_pwm","pins":{"signal":25},"params":{"max_rate_deg_s":20},"failsafe":{"action":"disable"}})"));
  CHECK(comp(R"({"id":"s","driver":"sim","params":{"waveform":"step"}})") != comp(R"({"id":"s","driver":"sim"})"));
  CHECK(comp(R"({"id":"p","driver":"sdp8xx","uses":{"bus":"b"}},{"id":"b","driver":"i2c_bus","pins":{"sda":21,"scl":22}})") !=
        comp(R"({"id":"p","driver":"sdp8xx","uses":{"bus":"c"}},{"id":"c","driver":"i2c_bus","pins":{"sda":21,"scl":22}})"));
}

static void test_action_args() {
  ParamSpec samples;
  samples.name = "samples";
  samples.type = ParamType::Int;
  samples.min = 1;
  samples.max = 1000;
  samples.def = 20;
  const std::vector<ParamSpec> args = {samples};  // an action with one argument
  Params p;
  std::string err, name;
  CHECK(parse_params(args, nullptr, &p, &err, &name));
  CHECK_EQ(p.integer("samples"), 20);
  Json a(R"({"samples":5})");
  CHECK(parse_params(args, a.p, &p, &err, &name));
  CHECK_EQ(p.integer("samples"), 5);
  Json b(R"({"samples":0})");
  CHECK(!parse_params(args, b.p, &p, &err, &name));
  CHECK_EQ(name, std::string("samples"));
  CHECK(find_driver("i2c_bus")->action("scan") != nullptr);
  CHECK(find_driver("hx711")->action("tare") == nullptr);
}

// ---------------------------------------------------------------------------

static void test_ring() {
  SampleRing r(16);
  CHECK_EQ(r.capacity(), size_t(16));
  for (int i = 0; i < 20; ++i) r.push({i, float(i), 0});
  CHECK_EQ(r.size(), size_t(16));
  CHECK_EQ(r.take_drops(), 4u);
  CHECK_EQ(r.take_drops(), 0u);
  Sample out[32];
  CHECK_EQ(r.pop(out, 10), size_t(10));
  CHECK_EQ(out[0].ts_us, int64_t(0));
  CHECK_EQ(out[9].v, 9.0f);
  CHECK_EQ(r.pop(out, 32), size_t(6));
  CHECK_EQ(out[5].ts_us, int64_t(15));
  CHECK_EQ(r.size(), size_t(0));
  // wrap-around of the 32-bit counters
  for (int k = 0; k < 1000; ++k) {
    r.push({k, 0, 0});
    CHECK_EQ(r.pop(out, 1), size_t(1));
  }
  CHECK_EQ(ring_capacity(10, 100), size_t(16));
  CHECK_EQ(ring_capacity(100, 100), size_t(64));
  CHECK_EQ(ring_capacity(1000, 1000), size_t(1024));
}

static void test_batch() {
  std::vector<ChannelSamples> ch(3);
  ch[0].name = "lift_front.raw";
  ch[0].samples = {{1000100, 81234.0f, 0}, {1100112, 81240.5f, 0}, Sample::invalid(1200109, kStTimeout)};
  ch[1].name = "drag.raw";
  ch[1].samples = {{1003200, -4410.0f, 0}, {1103210, -4402.0f, 0}};
  ch[2].name = "empty.raw";
  uint32_t seq = 7;
  auto msgs = encode_data(ch, &seq, 3, 999);
  CHECK_EQ(msgs.size(), size_t(1));
  CHECK_EQ(seq, 8u);
  CHECK_EQ(msgs[0], std::string(
      R"({"t":"data","seq":7,"t0":1000100,"ch":{"lift_front.raw":{"dt":[0,100012,200009],"v":[81234,81240.5,null],"st":[0,0,2]},)"
      R"("drag.raw":{"dt":[3100,103110],"v":[-4410,-4402]}},"drops":3})"));

  // nothing to send
  std::vector<ChannelSamples> none(1);
  none[0].name = "a.b";
  CHECK(encode_data(none, &seq, 0, 5).empty());
  auto d = encode_data(none, &seq, 4, 5);
  CHECK_EQ(d.size(), size_t(1));
  CHECK_EQ(d[0], std::string(R"({"t":"data","seq":8,"t0":5,"ch":{},"drops":4})"));

  // splitting: many worst-case samples, small limit
  std::vector<ChannelSamples> big(2);
  big[0].name = "a.long_channel_name";
  big[1].name = "b.x";
  for (int i = 0; i < 500; ++i) {
    big[0].samples.push_back({int64_t(1) << 50, -1.17549435e-38f, 5});
    big[1].samples.push_back({int64_t(1) << 50, 123456.789f, 0});
  }
  big[0].samples[0].ts_us = -(int64_t(1) << 62);  // dt becomes huge
  seq = 0;
  auto parts = encode_data(big, &seq, 9, 0, 2048);
  CHECK(parts.size() > 10);
  CHECK_EQ(seq, uint32_t(parts.size()));
  size_t total = 0;
  for (size_t i = 0; i < parts.size(); ++i) {
    CHECK(parts[i].size() <= 2048);
    Json j(parts[i]);
    CHECK(j.p != nullptr);
    CHECK_EQ(cJSON_GetObjectItem(j.p, "seq")->valueint, int(i));
    CHECK_EQ(cJSON_GetObjectItem(j.p, "drops")->valueint, i == 0 ? 9 : 0);
    for (const cJSON* c = cJSON_GetObjectItem(j.p, "ch")->child; c; c = c->next) {
      int n = cJSON_GetArraySize(cJSON_GetObjectItem(c, "v"));
      CHECK_EQ(n, cJSON_GetArraySize(cJSON_GetObjectItem(c, "dt")));
      total += size_t(n);
    }
  }
  CHECK_EQ(total, size_t(1000));
  // default limit is 16 KiB
  seq = 0;
  for (const auto& m : encode_data(big, &seq, 0, 0)) CHECK(m.size() <= kMaxMessageBytes);
}

static void test_lease() {
  Lease l(1000);
  CHECK(l.state() == Lease::State::Idle);
  CHECK(l.check(10'000'000, false) == FailsafeReason::None);  // idle never fails safe
  l.on_setpoint(0);
  CHECK(l.check(500'000, true) == FailsafeReason::None);
  l.on_keepalive(900'000);
  CHECK(l.check(1'800'000, true) == FailsafeReason::None);
  CHECK(l.check(1'900'001, true) == FailsafeReason::Timeout);
  CHECK(l.state() == Lease::State::Failsafe);
  CHECK(l.check(5'000'000, true) == FailsafeReason::None);  // reported once
  l.on_keepalive(5'000'000);
  CHECK(l.state() == Lease::State::Failsafe);  // keepalive alone does not resume
  l.on_setpoint(5'000'000);
  CHECK(l.state() == Lease::State::Active);
  CHECK(l.check(5'000'010, false) == FailsafeReason::LinkDown);
  CHECK_EQ(std::string(failsafe_reason_name(FailsafeReason::LinkDown)), std::string("link_down"));
}

static void test_actuator_math() {
  CHECK_EQ(rate_limit(0, 10, 10, 0.1f), 1.0f);
  CHECK_EQ(rate_limit(0, -10, 10, 0.1f), -1.0f);
  CHECK_EQ(rate_limit(0, 0.5f, 10, 0.1f), 0.5f);
  CHECK_EQ(rate_limit(0, 10, 0, 0.1f), 10.0f);
  CHECK_EQ(rate_limit(NAN, 3, 10, 0.1f), 3.0f);
  CHECK_EQ(servo_deg_to_us(-15, -15, 25, 1000, 2000), 1000.0f);
  CHECK_EQ(servo_deg_to_us(25, -15, 25, 1000, 2000), 2000.0f);
  CHECK_EQ(servo_deg_to_us(5, -15, 25, 1000, 2000), 1500.0f);
  CHECK_EQ(servo_deg_to_us(90, -15, 25, 1000, 2000), 2000.0f);
  CHECK_EQ(servo_us_to_duty(1500, 16), 4915u);
  CHECK_EQ(servo_us_to_duty(20000, 16), 65536u);
  CHECK_EQ(servo_us_to_duty(1500, 14), 1229u);  // the resolution the servo driver uses
  CHECK_EQ(servo_us_to_duty(1500, kServoBits), 1229u);
  CHECK(ledc_divider_ok(ledc_divider(kLedcClockHz, kServoFreqHz, kServoBits)));

  // pwm_out duty: % of 2^bits, clamped, rounded
  CHECK_EQ(pct_to_duty(0, 14), 0u);
  CHECK_EQ(pct_to_duty(100, 14), 16384u);
  CHECK_EQ(pct_to_duty(50, 14), 8192u);
  CHECK_EQ(pct_to_duty(25, 10), 256u);
  CHECK_EQ(pct_to_duty(33.3f, 10), 341u);
  CHECK_EQ(pct_to_duty(150, 10), 1024u);
  CHECK_EQ(pct_to_duty(-5, 10), 0u);
  CHECK_EQ(pct_to_duty(NAN, 10), 0u);
  CHECK_EQ(pct_to_duty(0.001f, 14), 0u);  // rounds to off: a constant level
  CHECK_EQ(pct_to_duty(100, 17), 131072u);
  CHECK_EQ(pct_to_duty(50, 1), 1u);

  // ESP-IDF's divider: 80 MHz / (50 Hz * 2^14) = 97.66 -> 25000 / 256
  CHECK_EQ(ledc_divider(kLedcClockHz, 50, 14), 25000u);
  CHECK(!ledc_divider_ok(255));
  CHECK(ledc_divider_ok(256));
  CHECK(ledc_divider_ok(0x3FFFF));
  CHECK(!ledc_divider_ok(0x40000));
  // pwm_out resolution: the finest the frequency allows, at most 14 bit ...
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 1000, 14), 14);
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 1000, 20), 14);
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 4882, 20), 14);  // 80 MHz / 2^14
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 4883, 20), 13);
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 20000, 14), 11);
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 25000, 14), 11);
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 40000, 14), 10);
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 50, 14), kServoBits);  // shares the servos' timer
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 50, 20), kServoBits);
  // ... more at very low frequencies where the chip has them, else none.
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 5, 14), 14);
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 4, 14), 0);
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 4, 20), 15);
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 1, 20), 17);
  CHECK_EQ(ledc_pwm_bits(kLedcClockHz, 0, 20), 0);
  CHECK_EQ(ledc_pwm_min_hz(kLedcClockHz, 14), 5u);
  CHECK_EQ(ledc_pwm_min_hz(kLedcClockHz, 20), 1u);
  // Every frequency the catalogue allows works on the chips with a 20-bit timer,
  // from 5 Hz on the others, always with a valid divider.
  for (int width : {14, 20}) {
    bool all_ok = true;
    for (uint32_t f = 1; f <= 40000; ++f) {
      int b = ledc_pwm_bits(kLedcClockHz, f, width);
      if (width == 14 && f < 5)
        all_ok &= b == 0;
      else
        all_ok &= b >= 1 && b <= width && (b <= 14 || f < 5) && ledc_divider_ok(ledc_divider(kLedcClockHz, f, b));
    }
    CHECK(all_ok);
  }
}

static std::ostream& operator<<(std::ostream& o, const Rgb& c) {
  return o << int(c.r) << "," << int(c.g) << "," << int(c.b);
}

static void test_colour() {
  // Hue wraps into 0 <= h < 360.
  CHECK_EQ(wrap_hue(0), 0.0f);
  CHECK_EQ(wrap_hue(359.5f), 359.5f);
  CHECK_EQ(wrap_hue(360), 0.0f);
  CHECK_EQ(wrap_hue(720), 0.0f);
  CHECK_EQ(wrap_hue(450), 90.0f);
  CHECK_EQ(wrap_hue(-90), 270.0f);
  CHECK_EQ(wrap_hue(-360), 0.0f);
  CHECK_EQ(wrap_hue(-1e-6f), 0.0f);  // 360 - 1e-6 rounds to 360 in float
  CHECK(wrap_hue(-1e-6f) < 360.0f);

  // HSV with V = 1: the corners of the colour wheel, and white at sat 0.
  auto hsv = [](float h, float s) {
    float c[3];
    hsv_to_rgb(h, s, c);
    return Rgb{uint8_t(std::lround(c[0] * 255)), uint8_t(std::lround(c[1] * 255)), uint8_t(std::lround(c[2] * 255))};
  };
  CHECK_EQ(hsv(0, 1), (Rgb{255, 0, 0}));
  CHECK_EQ(hsv(60, 1), (Rgb{255, 255, 0}));
  CHECK_EQ(hsv(120, 1), (Rgb{0, 255, 0}));
  CHECK_EQ(hsv(180, 1), (Rgb{0, 255, 255}));
  CHECK_EQ(hsv(240, 1), (Rgb{0, 0, 255}));
  CHECK_EQ(hsv(300, 1), (Rgb{255, 0, 255}));
  CHECK_EQ(hsv(360, 1), (Rgb{255, 0, 0}));
  CHECK_EQ(hsv(-120, 1), (Rgb{0, 0, 255}));
  CHECK_EQ(hsv(30, 1), (Rgb{255, 128, 0}));
  CHECK_EQ(hsv(359.99f, 1), (Rgb{255, 0, 0}));
  CHECK_EQ(hsv(123, 0), (Rgb{255, 255, 255}));
  CHECK_EQ(hsv(0, 0.5f), (Rgb{255, 128, 128}));
  CHECK_EQ(hsv(0, 2), (Rgb{255, 0, 0}));  // sat clamped

  // Full brightness: the pure colours and white.
  CHECK_EQ(led_colour(0, 0, 100, 100), (Rgb{255, 255, 255}));
  CHECK_EQ(led_colour(0, 100, 100, 100), (Rgb{255, 0, 0}));
  CHECK_EQ(led_colour(120, 100, 100, 100), (Rgb{0, 255, 0}));
  CHECK_EQ(led_colour(240, 100, 100, 100), (Rgb{0, 0, 255}));
  CHECK_EQ(led_colour(600, 100, 100, 100), (Rgb{0, 0, 255}));  // hue wraps
  // Brightness curve 2.2: 50 % is 255 * 0.5^2.2 = 55.49 -> 55, 25 % 12.08 -> 12.
  CHECK_EQ(led_colour(0, 0, 50, 100), (Rgb{55, 55, 55}));
  CHECK_EQ(led_colour(0, 0, 25, 100), (Rgb{12, 12, 12}));
  // The limit scales the brightness before the curve: 100 % at limit 50 = 50 % at limit 100.
  CHECK_EQ(led_colour(0, 0, 100, 50), led_colour(0, 0, 50, 100));
  CHECK_EQ(led_colour(240, 100, 50, 50), (Rgb{0, 0, 12}));
  // Off is off; level is clamped.
  CHECK_EQ(led_colour(0, 0, 0, 100), (Rgb{0, 0, 0}));
  CHECK_EQ(led_colour(0, 0, -5, 100), (Rgb{0, 0, 0}));
  CHECK_EQ(led_colour(0, 0, 150, 100), (Rgb{255, 255, 255}));
  // Half saturation: the paler colours go through the curve too.
  CHECK_EQ(led_colour(0, 50, 100, 100), (Rgb{255, 55, 55}));
  // Minimum 1: a low level still glows, in the brightest colour(s) only.
  CHECK_EQ(led_colour(0, 0, 1, 100), (Rgb{1, 1, 1}));
  CHECK_EQ(led_colour(0, 100, 0.1f, 1), (Rgb{1, 0, 0}));
  CHECK_EQ(led_colour(60, 100, 1, 100), (Rgb{1, 1, 0}));
  CHECK_EQ(led_colour(0, 50, 1, 100), (Rgb{1, 0, 0}));
  CHECK_EQ(led_colour(240, 100, 1, 10), (Rgb{0, 0, 1}));
  // ... but not when another colour already shows.
  CHECK_EQ(led_colour(30, 100, 11, 100), (Rgb{2, 0, 0}));

  // Byte order: every permutation, and nothing else.
  const Rgb c{10, 20, 30};
  const struct {
    const char* name;
    uint8_t bytes[3];
  } kOrders[] = {{"rgb", {10, 20, 30}}, {"rbg", {10, 30, 20}}, {"grb", {20, 10, 30}},
                 {"gbr", {20, 30, 10}}, {"brg", {30, 10, 20}}, {"bgr", {30, 20, 10}}};
  for (const auto& o : kOrders) {
    uint8_t order[3], out[3];
    CHECK(colour_order(o.name, order));
    colour_bytes(c, order, out);
    CHECK(std::memcmp(out, o.bytes, 3) == 0);
  }
  uint8_t order[3];
  for (const char* bad : {"", "rg", "rgbw", "rrg", "grr", "xyz", "RGB"}) CHECK(!colour_order(bad, order));
  // The catalogue offers exactly the orders the driver knows.
  const ParamSpec* p = find_driver("rgb_led")->param("order");
  CHECK_EQ(p->str_values.size(), size_t(6));
  for (const std::string& name : p->str_values) CHECK(colour_order(name, order));
}

static void test_codecs() {
  CHECK_EQ(hx711_to_signed(0x000001), 1);
  CHECK_EQ(hx711_to_signed(0xFFFFFF), -1);
  CHECK_EQ(hx711_to_signed(0x800000), -8388608);
  CHECK_EQ(hx711_to_signed(0x7FFFFF), 8388607);
  CHECK(hx711_saturated(8388607));
  CHECK(hx711_saturated(-8388608));
  CHECK(!hx711_saturated(0));
  CHECK_EQ(hx711_gain_pulses(128), 1);
  CHECK_EQ(hx711_gain_pulses(32), 2);
  CHECK_EQ(hx711_gain_pulses(64), 3);
  const uint8_t beef[2] = {0xBE, 0xEF};
  CHECK_EQ(int(sensirion_crc8(beef, 2)), 0x92);  // datasheet example
  // dp = 600 / 60 = 10 Pa, temp = 4600 / 200 = 23 degC
  uint8_t f[9] = {0x02, 0x58, 0, 0x11, 0xF8, 0, 0x00, 0x3C, 0};
  f[2] = sensirion_crc8(f, 2);
  f[5] = sensirion_crc8(f + 3, 2);
  f[8] = sensirion_crc8(f + 6, 2);
  float dp = 0, t = 0;
  CHECK(sdp_decode(f, &dp, &t) == SdpDecode::Ok);
  CHECK_EQ(dp, 10.0f);
  CHECK_EQ(t, 23.0f);
  f[1] ^= 1;
  CHECK(sdp_decode(f, &dp, &t) == SdpDecode::CrcError);
}

static void test_ads1115() {
  using namespace ads1115;
  CHECK_EQ(mux_bits("a0-a1"), 0);
  CHECK_EQ(mux_bits("a0-a3"), 1);
  CHECK_EQ(mux_bits("a1-a3"), 2);
  CHECK_EQ(mux_bits("a2-a3"), 3);
  CHECK_EQ(mux_bits("a0"), 4);
  CHECK_EQ(mux_bits("a3"), 7);
  CHECK_EQ(mux_bits("a1-a2"), -1);
  CHECK_EQ(pga_bits(6.144), 0);
  CHECK_EQ(pga_bits(4.096), 1);
  CHECK_EQ(pga_bits(0.256), 5);
  CHECK_EQ(pga_bits(5.0), -1);
  // The datasheet's reset value: AIN0-AIN1, +-2.048 V, single shot, 128 SPS, comparator off (with OS = 1)
  CHECK_EQ(config_word(0, 2, 4), uint16_t(0x8583));
  // AIN0 against GND, +-4.096 V, 64 SPS: OS | MUX 100 | PGA 001 | MODE | DR 011 | COMP_QUE 11
  CHECK_EQ(config_word(mux_bits("a0"), pga_bits(4.096), 3), uint16_t(0xC363));
  CHECK_EQ(config_word(mux_bits("a2-a3"), pga_bits(0.256), 7), uint16_t(0xBBE3));
  CHECK(check_readback(0xC363, 0xC363) == Readback::Done);
  CHECK(check_readback(0x4363, 0xC363) == Readback::Converting);
  CHECK(check_readback(0x8583, 0xC363) == Readback::Lost);  // restarted: back at its reset value
  CHECK_EQ(to_mv(8000, 2.048), 500.0f);
  CHECK_EQ(to_mv(32767, 4.096), 4095.875f);
  CHECK_EQ(to_mv(-32768, 0.256), -256.0f);
  CHECK_EQ(to_mv(-1.5, 4.096), -0.1875f);  // a mean of conversions keeps its fraction
  CHECK(saturated(32767) && saturated(-32768) && !saturated(32766) && !saturated(0));
  // Conversion times: nominal, then 10 % for a slow clock, 50 us to wake up and 200 us for the task
  CHECK_EQ(nominal_us(0), int64_t(125000));
  CHECK_EQ(nominal_us(7), int64_t(1163));
  CHECK_EQ(wait_us(0), int64_t(137500 + 50 + 200));
  CHECK_EQ(wait_us(7), int64_t(1279 + 50 + 200));
  CHECK_EQ(transfers_us(400000), int64_t(350 + 150));
  CHECK_EQ(transfers_us(100000), int64_t(1400 + 150));
  // Data rate: the slowest whose conversions take at most an eighth of a sample period
  CHECK_EQ(kRates[data_rate(10, 1, 10)], 128);  // 8.8 ms of 12.5 ms
  CHECK_EQ(kRates[data_rate(1, 1, 1)], 16);    // 8 per second take 137.75 ms, more than 125 ms
  CHECK_EQ(kRates[data_rate(10, 4, 10)], 475);
  CHECK_EQ(kRates[data_rate(1, 64, 1)], 860);
  CHECK_EQ(kRates[data_rate(100, 1, 100)], 860);  // nothing fits an eighth: the fastest
  CHECK_EQ(kRates[data_rate(250, 64, 250)], 860);
  for (int rate = 1; rate <= 250; ++rate)  // never slower at a higher rate
    CHECK(data_rate(rate, 1, rate) >= data_rate(rate > 1 ? rate - 1 : 1, 1, rate > 1 ? rate - 1 : 1));
  // The chip's time an input needs
  CHECK(std::fabs(load(100, 1, 100, 400000) - 100 * 2029e-6) < 1e-12);
  CHECK(4 * load(100, 1, 100, 400000) <= kMaxLoad);
  CHECK(5 * load(100, 1, 100, 400000) > kMaxLoad);
  CHECK(4 * load(100, 1, 100, 100000) > kMaxLoad);
  CHECK(load(10, 1, 10, 400000) < 0.1);
  // A slow input beside a fast one: each of its conversions is short enough
  // for the fast one to wait (the chip's task interleaves them one by one)
  CHECK_EQ(kRates[data_rate(1, 1, 1)], 16);
  CHECK_EQ(kRates[data_rate(1, 1, 10)], 128);   // one conversion within 12.5 ms
  CHECK_EQ(kRates[data_rate(1, 64, 250)], 860); // nothing fits 0.5 ms: the fastest
  CHECK(load(1, 1, 100, 400000) < load(1, 1, 1, 400000));
}

// BMP280 datasheet 3.12 example (the BME280 uses the same temperature and
// pressure formulas), little-endian as the chip sends the calibration.
static void put16(uint8_t* p, int v) {
  p[0] = uint8_t(v & 0xFF);
  p[1] = uint8_t((v >> 8) & 0xFF);
}

// The datasheet's 32-bit integer humidity formula (BME280 4.2.3), as a
// second, independent reference for the double one the driver uses.
static double bme280_humidity_int(const bme280::Calib& c, int32_t adc_h, int32_t t_fine) {
  int64_t v = t_fine - 76800;
  int64_t a = ((int64_t(adc_h) << 14) - (int64_t(c.h4) << 20) - int64_t(c.h5) * v + 16384) >> 15;
  int64_t b = ((((((v * c.h6) >> 10) * (((v * c.h3) >> 11) + 32768)) >> 10) + 2097152) * c.h2 + 8192) >> 14;
  v = a * b;
  v = v - (((((v >> 15) * (v >> 15)) >> 7) * c.h1) >> 4);
  v = v < 0 ? 0 : (v > 419430400 ? 419430400 : v);
  return double(v >> 12) / 1024.0;
}

static void test_bme280() {
  uint8_t a[26] = {};
  const int t[3] = {27504, 26435, -1000};
  const int p[9] = {36477, -10685, 3024, 2855, 140, -7, 15500, -14600, 6000};
  for (int i = 0; i < 3; ++i) put16(a + 2 * i, t[i]);
  for (int i = 0; i < 9; ++i) put16(a + 6 + 2 * i, p[i]);
  a[25] = 75;                                                   // H1
  const uint8_t b[7] = {0x6A, 0x01, 0x00, 0x14, 0x04, 0x00, 30};  // H2 362, H3 0, H4 324, H5 0, H6 30
  bme280::Calib c = bme280::parse_calib(a, b);
  CHECK_EQ(c.t1, uint16_t(27504));
  CHECK_EQ(c.t3, int16_t(-1000));
  CHECK_EQ(c.p1, uint16_t(36477));
  CHECK_EQ(c.p6, int16_t(-7));
  CHECK_EQ(c.p9, int16_t(6000));
  CHECK_EQ(int(c.h1), 75);
  CHECK_EQ(c.h2, int16_t(362));
  CHECK_EQ(c.h4, int16_t(324));
  CHECK_EQ(c.h5, int16_t(0));
  CHECK_EQ(int(c.h6), 30);
  // H4 and H5 are 12-bit signed numbers that share register E5
  const uint8_t neg[7] = {0, 0, 0, 0xFF, 0xA3, 0xFE, 0x80};
  bme280::Calib cn = bme280::parse_calib(a, neg);
  CHECK_EQ(cn.h4, int16_t(-13));  // 0xFF3
  CHECK_EQ(cn.h5, int16_t(-22));  // 0xFEA
  CHECK_EQ(int(cn.h6), -128);
  CHECK_EQ(bme280::parse_calib(a, nullptr).h2, int16_t(0));  // a BMP280 has no humidity calibration

  // Data registers F7..FE: pressure, temperature (20 bit each), humidity (16 bit)
  const uint8_t d[8] = {0x65, 0x5A, 0xC0, 0x7E, 0xED, 0x00, 0x75, 0x30};
  bme280::Raw r = bme280::parse_raw(d);
  CHECK_EQ(r.p, 415148);
  CHECK_EQ(r.t, 519888);
  CHECK_EQ(r.h, 30000);
  const uint8_t skipped[8] = {0x80, 0, 0, 0x80, 0, 0, 0x80, 0};
  CHECK_EQ(bme280::parse_raw(skipped).t, bme280::kSkipped20);
  CHECK_EQ(bme280::parse_raw(skipped).h, bme280::kSkipped16);

  int32_t t_fine = 0;
  double temp = bme280::temperature(c, r.t, &t_fine);
  CHECK(std::fabs(temp - 25.08) < 0.005);  // datasheet: 25.08 degC
  CHECK_EQ(t_fine, 128422);
  double pa = bme280::pressure(c, r.p, t_fine);
  CHECK(std::fabs(pa - 100653.27) < 0.05);  // datasheet: 100653.27 Pa
  bme280::Calib zero_p1 = c;
  zero_p1.p1 = 0;
  CHECK(std::isnan(bme280::pressure(zero_p1, r.p, t_fine)));
  for (int32_t adc_h : {25000, 30000, 35000})
    for (int32_t tf : {t_fine, 90000}) {
      double h = bme280::humidity(c, adc_h, tf);
      CHECK(std::fabs(h - bme280_humidity_int(c, adc_h, tf)) < 0.01);
      CHECK(h > 20 && h < 80);
    }
  CHECK_EQ(bme280::humidity(c, 0, t_fine), 0.0);
  CHECK_EQ(bme280::humidity(c, 65535, t_fine), 100.0);

  // Settings: the most pressure oversampling the rate allows, standby as long as still a new result per reading
  bme280::Settings s10 = bme280::settings_for(10);
  CHECK_EQ(s10.osrs_p, 16);
  CHECK_EQ(s10.osrs_t, 2);
  CHECK_EQ(s10.osrs_h, 1);
  CHECK(std::fabs(s10.max_measure_ms - 46.1) < 1e-9);
  CHECK_EQ(s10.standby_ms, 0.5);
  CHECK_EQ(bme280::settings_for(21).osrs_p, 16);
  CHECK_EQ(bme280::settings_for(22).osrs_p, 8);
  CHECK_EQ(bme280::settings_for(50).osrs_p, 4);
  CHECK_EQ(bme280::settings_for(50).osrs_t, 1);
  CHECK_EQ(bme280::settings_for(1).standby_ms, 500.0);
  CHECK_EQ(bme280::settings_for(5).standby_ms, 125.0);
  for (int rate = 1; rate <= 50; ++rate) {
    bme280::Settings s = bme280::settings_for(rate);
    CHECK(s.max_measure_ms + s.standby_ms <= 1000.0 / rate);
  }
  // Registers: ctrl_meas osrs_t[7:5] osrs_p[4:2] mode[1:0], config t_sb[7:5] filter[4:2]
  CHECK_EQ(int(bme280::ctrl_meas(s10)), (2 << 5) | (5 << 2) | 3);
  CHECK_EQ(int(bme280::config_reg(s10, 4)), (0 << 5) | (2 << 2));
  CHECK_EQ(int(bme280::config_reg(bme280::settings_for(1), 16)), (4 << 5) | (4 << 2));
  CHECK_EQ(int(bme280::config_reg(s10, 0)), 0);
  CHECK_EQ(int(bme280::osrs_code(1)), 1);
  CHECK_EQ(int(bme280::osrs_code(16)), 5);
  CHECK_EQ(int(bme280::filter_code(2)), 1);
  CHECK_EQ(int(bme280::filter_code(8)), 3);
}

static void test_as5600() {
  using namespace as5600;
  CHECK(magnet(0x20) == Magnet::Ok);
  CHECK(magnet(0x00) == Magnet::None);
  CHECK(magnet(0x10) == Magnet::None);  // ML without MD: none found
  CHECK(magnet(0x30) == Magnet::Weak);
  CHECK(magnet(0x28) == Magnet::Strong);
  CHECK_EQ(raw_deg(0x00, 0x00), 0.0f);
  CHECK_EQ(raw_deg(0x04, 0x00), 90.0f);
  CHECK_EQ(raw_deg(0xFF, 0xFF), 4095 * 360.0f / 4096);  // the upper 4 bits are not part of it
  CHECK_EQ(wrap180(180), -180.0);
  CHECK_EQ(wrap180(-180), -180.0);
  CHECK_EQ(wrap180(190), -170.0);
  CHECK_EQ(wrap180(-190), 170.0);
  CHECK_EQ(wrap180(725), 5.0);
  CHECK_EQ(wrap360(-10), 350.0);
  CHECK_EQ(wrap360(360), 0.0);
  // Zero and direction: the model's angle within -180..180
  CHECK_EQ(angle_deg(100, 90, false), 10.0);
  CHECK_EQ(angle_deg(80, 90, false), -10.0);
  CHECK_EQ(angle_deg(80, 90, true), 10.0);
  CHECK_EQ(angle_deg(5, 355, false), 10.0);  // across the wrap
  CHECK_EQ(angle_deg(350, 10, false), -20.0);
  CHECK_EQ(angle_deg(350, 10, true), 20.0);
  CHECK_EQ(angle_deg(10, -350, false), 0.0);  // a zero given below 0 counts the same
  // Averaging across the 0/360 wrap
  const float w[2] = {359, 1};
  CHECK(std::fabs(mean_deg(w, 2)) < 1e-9);
  const float w3[3] = {358, 0, 5};
  CHECK(std::fabs(mean_deg(w3, 3) - 1.0) < 1e-6);
  const float w4[4] = {1, 359, 2, 358};
  CHECK(std::fabs(mean_deg(w4, 4)) < 1e-9 || std::fabs(mean_deg(w4, 4) - 360) < 1e-9);
  const float one[1] = {123.5f};
  CHECK_EQ(mean_deg(one, 1), 123.5);
  const float mid[3] = {170, 180, 190};
  CHECK(std::fabs(mean_deg(mid, 3) - 180) < 1e-9);
  const float neg[2] = {350, 340};
  CHECK(std::fabs(mean_deg(neg, 2) - 345) < 1e-9);
}

static void test_gp8403() {
  using namespace gp8403;
  // % of the range -> 12-bit code, clamped
  CHECK_EQ(code(0), uint16_t(0));
  CHECK_EQ(code(100), uint16_t(4095));
  CHECK_EQ(code(50), uint16_t(2048));  // 2047.5 rounds up
  CHECK_EQ(code(25), uint16_t(1024));
  CHECK_EQ(code(0.01f), uint16_t(0));
  CHECK_EQ(code(0.0123f), uint16_t(1));  // a step is 0.0244 %
  CHECK_EQ(code(101), uint16_t(4095));
  CHECK_EQ(code(-5), uint16_t(0));
  CHECK_EQ(code(NAN), uint16_t(0));  // never a voltage from a broken value
  CHECK_EQ(code(INFINITY), uint16_t(4095));
  CHECK_EQ(code(-INFINITY), uint16_t(0));
  // registers and range
  CHECK_EQ(int(reg_output(0)), 0x02);
  CHECK_EQ(int(reg_output(1)), 0x04);
  CHECK_EQ(int(range_byte(10)), 0x11);
  CHECK_EQ(int(range_byte(5)), 0x00);
  CHECK_EQ(int(kRegRange), 0x01);
  // the bytes of a write: register, code << 4 low byte first
  uint8_t b[3];
  output_bytes(0, 4095, b);
  CHECK_EQ(int(b[0]), 0x02);
  CHECK_EQ(int(b[1]), 0xF0);
  CHECK_EQ(int(b[2]), 0xFF);
  output_bytes(1, 0x123, b);
  CHECK_EQ(int(b[0]), 0x04);
  CHECK_EQ(int(b[1]), 0x30);
  CHECK_EQ(int(b[2]), 0x12);
  output_bytes(0, 0, b);
  CHECK_EQ(int(b[1]), 0);
  CHECK_EQ(int(b[2]), 0);
  output_bytes(1, 5000, b);  // never more than full scale
  CHECK_EQ(int(b[1]), 0xF0);
  CHECK_EQ(int(b[2]), 0xFF);
  // volts
  CHECK_EQ(volts(4095, 10), 10.0f);
  CHECK_EQ(volts(4095, 5), 5.0f);
  CHECK_EQ(volts(0, 10), 0.0f);
  CHECK(std::fabs(volts(code(37.5f), 10) - 3.75f) < 0.0013f);  // within half a step (1.2 mV)
}

// The GP8403 outputs set to 0 V at boot, read from the stored config.
static void test_gp8403_boot() {
  using namespace gp8403;
  auto outs = [](const std::string& comps, const char* chip_name = "esp32") {
    Json j(R"({"schema":1,"components":[)" + comps + "]}");
    return boot_outputs(j.p, chip(chip_name));
  };
  const std::string bus = R"({"id":"b","driver":"i2c_bus","pins":{"sda":21,"scl":22}})";
  // Defaults: address 0x58, output 0; the bus at 400 kHz with pull-ups
  std::vector<BootBus> v = outs(bus + R"(,{"id":"fan","driver":"gp8403","uses":{"bus":"b"}})");
  CHECK_EQ(v.size(), size_t(1));
  if (v.size() == 1) {
    CHECK_EQ(v[0].sda, 21);
    CHECK_EQ(v[0].scl, 22);
    CHECK_EQ(v[0].freq_hz, uint32_t(400000));
    CHECK(v[0].pullup);
    CHECK_EQ(v[0].outputs.size(), size_t(1));
    CHECK_EQ(int(v[0].outputs[0].address), 0x58);
    CHECK_EQ(v[0].outputs[0].output, 0);
  }
  // Both outputs of a chip, another chip, the bus's own clock and pull-ups; the bus may come after
  v = outs(R"({"id":"a","driver":"gp8403","uses":{"bus":"b"},"params":{"address":89,"output":1,"range_v":5}},)"
           R"({"id":"c","driver":"gp8403","uses":{"bus":"b"},"params":{"address":89}},)"
           R"({"id":"d","driver":"gp8403","uses":{"bus":"b"},"params":{"address":95,"output":1}},)"
           R"({"id":"b","driver":"i2c_bus","pins":{"sda":18,"scl":19},"params":{"freq_hz":100000,"pullup":false}})");
  CHECK_EQ(v.size(), size_t(1));
  if (v.size() == 1) {
    CHECK_EQ(v[0].freq_hz, uint32_t(100000));
    CHECK(!v[0].pullup);
    CHECK_EQ(v[0].outputs.size(), size_t(3));
    if (v[0].outputs.size() == 3) {
      CHECK_EQ(int(v[0].outputs[0].address), 89);
      CHECK_EQ(v[0].outputs[0].output, 1);
      CHECK_EQ(v[0].outputs[1].output, 0);
      CHECK_EQ(int(v[0].outputs[2].address), 95);
    }
  }
  // Two buses, in the order of their first output; an output named twice is written once
  v = outs(bus + R"(,{"id":"b2","driver":"i2c_bus","pins":{"sda":25,"scl":26}},)"
                 R"({"id":"x","driver":"gp8403","uses":{"bus":"b2"}},{"id":"y","driver":"gp8403","uses":{"bus":"b"}},)"
                 R"({"id":"z","driver":"gp8403","uses":{"bus":"b2"}})");
  CHECK_EQ(v.size(), size_t(2));
  if (v.size() == 2) {
    CHECK_EQ(v[0].sda, 25);
    CHECK_EQ(v[0].outputs.size(), size_t(1));
    CHECK_EQ(v[1].sda, 21);
  }
  // Also from a config the firmware would refuse (an unknown parameter, a bad sensor elsewhere)
  CHECK_EQ(outs(bus + R"(,{"id":"fan","driver":"gp8403","uses":{"bus":"b"},"params":{"new_thing":1}},)"
                      R"({"id":"s","driver":"nope"})").size(), size_t(1));
  // A bad clock falls back to 400 kHz
  v = outs(R"({"id":"b","driver":"i2c_bus","pins":{"sda":21,"scl":22},"params":{"freq_hz":5}},)"
           R"({"id":"fan","driver":"gp8403","uses":{"bus":"b"}})");
  CHECK(v.size() == 1 && v[0].freq_hz == 400000);
  // Left out: no such bus, not a bus, no bus named, pins that are not I2C pins on this chip, a bad address or output
  CHECK(outs(R"({"id":"fan","driver":"gp8403","uses":{"bus":"b"}})").empty());
  CHECK(outs(R"({"id":"b","driver":"gpio_out","pins":{"pin":21}},{"id":"fan","driver":"gp8403","uses":{"bus":"b"}})").empty());
  CHECK(outs(bus + R"(,{"id":"fan","driver":"gp8403"})").empty());
  CHECK(outs(R"({"id":"b","driver":"i2c_bus","pins":{"sda":34,"scl":22}},{"id":"fan","driver":"gp8403","uses":{"bus":"b"}})").empty());  // input-only
  CHECK(outs(R"({"id":"b","driver":"i2c_bus","pins":{"sda":6,"scl":22}},{"id":"fan","driver":"gp8403","uses":{"bus":"b"}})").empty());  // flash
  CHECK(outs(R"({"id":"b","driver":"i2c_bus","pins":{"sda":21,"scl":21}},{"id":"fan","driver":"gp8403","uses":{"bus":"b"}})").empty());
  CHECK(outs(R"({"id":"b","driver":"i2c_bus","pins":{"sda":21}},{"id":"fan","driver":"gp8403","uses":{"bus":"b"}})").empty());
  CHECK(outs(R"({"id":"b","driver":"i2c_bus","pins":{"sda":21,"scl":22.5}},{"id":"fan","driver":"gp8403","uses":{"bus":"b"}})").empty());
  CHECK(outs(R"({"id":"b","driver":"i2c_bus","pins":{"sda":40,"scl":41}},{"id":"fan","driver":"gp8403","uses":{"bus":"b"}})").empty());  // no such pins on the ESP32
  CHECK_EQ(outs(R"({"id":"b","driver":"i2c_bus","pins":{"sda":40,"scl":41}},{"id":"fan","driver":"gp8403","uses":{"bus":"b"}})",
                "esp32s3").size(), size_t(1));
  CHECK(outs(bus + R"(,{"id":"fan","driver":"gp8403","uses":{"bus":"b"},"params":{"address":87}})").empty());
  CHECK(outs(bus + R"(,{"id":"fan","driver":"gp8403","uses":{"bus":"b"},"params":{"address":"88"}})").empty());
  CHECK(outs(bus + R"(,{"id":"fan","driver":"gp8403","uses":{"bus":"b"},"params":{"output":2}})").empty());
  CHECK(outs(bus + R"(,{"id":"fan","driver":"gp8403","uses":{"bus":"b"},"params":{"output":0.5}})").empty());
  // ... and nothing else: other drivers on the bus, no components, not a config
  CHECK(outs(bus + R"(,{"id":"p","driver":"ads1115","uses":{"bus":"b"}})").empty());
  CHECK(outs("").empty());
  Json not_cfg("[1,2]");
  CHECK(boot_outputs(not_cfg.p, chip("esp32")).empty());
  CHECK(boot_outputs(nullptr, chip("esp32")).empty());

  // Outputs a new config no longer names: set to 0 V before it is stored
  const std::string two = bus + R"(,{"id":"a","driver":"gp8403","uses":{"bus":"b"}},)"
                                R"({"id":"c","driver":"gp8403","uses":{"bus":"b"},"params":{"output":1}})";
  CHECK(removed_outputs(outs(two), outs(two)).empty());
  // the same outputs under other names, with other settings: still named
  CHECK(removed_outputs(outs(two), outs(bus + R"(,{"id":"x","driver":"gp8403","uses":{"bus":"b"},"params":{"range_v":5}},)"
                                               R"({"id":"y","driver":"gp8403","uses":{"bus":"b"},"params":{"output":1}})"))
            .empty());
  // one removed
  std::vector<BootBus> r = removed_outputs(outs(two), outs(bus + R"(,{"id":"a","driver":"gp8403","uses":{"bus":"b"}})"));
  CHECK(r.size() == 1 && r[0].sda == 21 && r[0].outputs.size() == 1 && r[0].outputs[0].output == 1);
  // moved to another address: the old one goes to 0 V
  r = removed_outputs(outs(two), outs(bus + R"(,{"id":"a","driver":"gp8403","uses":{"bus":"b"},"params":{"address":89}},)"
                                           R"({"id":"c","driver":"gp8403","uses":{"bus":"b"},"params":{"output":1}})"));
  CHECK(r.size() == 1 && r[0].outputs.size() == 1 && r[0].outputs[0].address == 88 && r[0].outputs[0].output == 0);
  // the bus on other pins: both, with the old pins and clock
  r = removed_outputs(outs(two), outs(R"({"id":"b","driver":"i2c_bus","pins":{"sda":25,"scl":26}},)"
                                      R"({"id":"a","driver":"gp8403","uses":{"bus":"b"}})"));
  CHECK(r.size() == 1 && r[0].sda == 21 && r[0].scl == 22 && r[0].freq_hz == 400000 && r[0].outputs.size() == 2);
  // all of them: an empty config (and config.clear stops the components first)
  r = removed_outputs(outs(two), outs(""));
  CHECK(r.size() == 1 && r[0].outputs.size() == 2);
  CHECK(removed_outputs({}, outs(two)).empty());

  // The list of outputs still to set to 0 V
  auto one = [](int sda, int scl, int address, int output, uint32_t freq = 400000, bool pullup = true) {
    BootBus b{sda, scl, freq, pullup, {}};
    b.outputs.push_back({uint8_t(address), output});
    return std::vector<BootBus>{b};
  };
  auto count = [](const std::vector<BootBus>& v) {
    size_t n = 0;
    for (const BootBus& b : v) n += b.outputs.size();
    return n;
  };
  // merging: one bus by its pins (its clock the newer one), each output once
  std::vector<BootBus> m = merge_outputs(one(21, 22, 88, 0), one(21, 22, 88, 1, 100000, false));
  CHECK(m.size() == 1 && m[0].outputs.size() == 2 && m[0].freq_hz == 100000 && !m[0].pullup);
  m = merge_outputs(m, one(21, 22, 88, 0));
  CHECK_EQ(count(m), size_t(2));
  m = merge_outputs(m, one(25, 26, 95, 1));
  CHECK(m.size() == 2 && count(m) == 3);
  CHECK_EQ(count(merge_outputs({}, m)), size_t(3));
  CHECK_EQ(count(common_outputs(m, one(21, 22, 88, 1))), size_t(1));
  CHECK(common_outputs(m, one(21, 23, 88, 1)).empty());  // other pins: another bus
  // after a round of writes: the failed ones stay, unless the stored config names them
  std::vector<BootBus> list = m;  // 0x58/0 and 0x58/1 on 21/22, 0x5F/1 on 25/26
  std::vector<BootBus> failed = merge_outputs(one(21, 22, 88, 1), one(25, 26, 95, 1));
  std::vector<BootBus> next = still_to_zero(list, failed, {});
  CHECK(count(next) == 2 && count(common_outputs(next, one(21, 22, 88, 0))) == 0);  // 0x58/0 was set
  next = still_to_zero(list, failed, one(25, 26, 95, 1));  // named again: its component sets it
  CHECK(count(next) == 1 && next[0].sda == 21 && next[0].outputs[0].output == 1);
  CHECK(still_to_zero(list, {}, {}).empty());  // all set
  // failures of outputs that are not on the list (the stored config's own) do not join it
  CHECK(still_to_zero({}, failed, {}).empty());
  CHECK_EQ(count(still_to_zero(one(21, 22, 88, 0), merge_outputs(failed, one(21, 22, 88, 0)), {})), size_t(1));

  // stored in NVS and read back
  CHECK_EQ(list_json({}), std::string(""));
  std::string text = list_json(list);
  std::vector<BootBus> back = list_from_json(text, chip("esp32"));
  CHECK_EQ(list_json(back), text);
  CHECK(back.size() == 2 && back[0].freq_hz == 400000 && back[0].pullup && count(back) == 3);  // the last merge's
  back = list_from_json(list_json(one(21, 22, 88, 0, 100000, false)), chip("esp32"));
  CHECK(back.size() == 1 && back[0].freq_hz == 100000 && !back[0].pullup);
  CHECK(list_from_json("", chip("esp32")).empty());
  CHECK(list_from_json("not json", chip("esp32")).empty());
  CHECK(list_from_json("{}", chip("esp32")).empty());
  // read leniently: what is not usable on this chip is left out, the rest kept
  std::vector<BootBus> lenient = list_from_json(
      R"([{"sda":21,"scl":22,"outputs":[[88,0],[87,0],[88,2],[89.5,1],"x",[90,1,0]]},)"
      R"({"sda":34,"scl":22,"outputs":[[88,0]]},{"sda":6,"scl":7,"outputs":[[88,0]]},{"sda":21,"scl":21,"outputs":[[88,0]]},)"
      R"({"sda":40,"scl":41,"outputs":[[88,0]]},{"sda":25,"scl":26,"freq_hz":3,"outputs":[]}])",
      chip("esp32"));
  CHECK(lenient.size() == 1 && lenient[0].outputs.size() == 1 && lenient[0].outputs[0].address == 88 &&
        lenient[0].freq_hz == 400000 && lenient[0].pullup);
  CHECK_EQ(list_from_json(R"([{"sda":40,"scl":41,"outputs":[[88,0]]}])", chip("esp32s3")).size(), size_t(1));
  // its warning, in plain words
  std::string w = not_zeroed_msg(one(21, 22, 88, 1)[0], {88, 1});
  CHECK(w.find("GP8403 at 0x58, output 1 (SDA 21 / SCL 22), removed from the config, could not be set to 0 V") == 0);
  CHECK(w.find("the node tries again at every start") != std::string::npos);
}

static void test_pulse_counter() {
  using namespace pulse_counter;
  constexpr int64_t ms = 1000, s = 1000000, timeout = 2 * s;
  auto hz = [](const Edges& e, int64_t now) { return reading(e, now, 2 * s).hz; };
  // Steady 100 Hz (6000 rpm at 1 pulse per revolution) in a 100 ms period
  // that does not start on an edge: 10 edges, 9 intervals of 10 ms, standing
  // for the middle of them.
  Edges e;
  for (int i = 0; i < 10; ++i) CHECK(count_edge(e, 1 * s + 3 * ms + i * 10 * ms, 50));
  {
    // 20 kHz with the interrupt's latency varying by 1 µs: the default filter (20 µs) keeps
    // every pulse (one of 50 µs would drop every other one and read half).
    Edges j;
    for (int i = 0; i < 2000; ++i) CHECK(count_edge(j, 5 * s + i * 50 + (i % 2), 20));
    CHECK_EQ(int(j.n), 2000);
    CHECK(std::fabs(hz(j, 5 * s + 2000 * 50) - 20000.0) < 15.0);
  }
  Edges p = take(e);
  CHECK_EQ(p.n, 10u);
  Reading r = reading(p, 1 * s + 100 * ms, timeout);
  CHECK(std::fabs(r.hz - 100) < 1e-9);
  CHECK_EQ(r.at_us, 1 * s + 48 * ms);
  CHECK(std::fabs(rpm(r.hz, 1) - 6000) < 1e-6);
  CHECK(std::fabs(rpm(100, 4) - 1500) < 1e-9);  // 4 magnets on the shaft
  CHECK_EQ(e.n, 0u);                            // the next period starts empty ...
  CHECK_EQ(e.first_us, kNever);
  CHECK_EQ(e.last_us, 1 * s + 93 * ms);  // ... and remembers the last two edges
  CHECK_EQ(e.prev_us, 1 * s + 83 * ms);
  // Not one edge per period length: 2 edges 99 ms apart in a 100 ms period is
  // about 10.1 Hz, where counting edges per period would say 20 Hz.
  Edges two;
  count_edge(two, 0, 50);
  count_edge(two, 99 * ms, 50);
  CHECK(std::fabs(hz(take(two), 100 * ms) - 1e6 / 99e3) < 1e-9);

  // Low speed, 1 pulse every 300 ms, read every 100 ms: a period with one
  // edge gives the interval before it, at its middle; one without gives it
  // still, at the time of reading.
  Edges slow;
  count_edge(slow, 0, 50);
  r = reading(take(slow), 100 * ms, timeout);
  CHECK_EQ(r.hz, 0.0);  // one edge: no interval yet
  CHECK_EQ(r.at_us, 100 * ms);
  count_edge(slow, 300 * ms, 50);
  r = reading(take(slow), 350 * ms, timeout);
  CHECK(std::fabs(r.hz - 1e6 / 300e3) < 1e-9);
  CHECK_EQ(r.at_us, 150 * ms);
  r = reading(take(slow), 450 * ms, timeout);
  CHECK(std::fabs(r.hz - 1e6 / 300e3) < 1e-9);
  CHECK_EQ(r.at_us, 450 * ms);
  CHECK(std::fabs(hz(take(slow), 550 * ms) - 1e6 / 300e3) < 1e-9);
  count_edge(slow, 600 * ms, 50);
  r = reading(take(slow), 650 * ms, timeout);
  CHECK(std::fabs(r.hz - 1e6 / 300e3) < 1e-9);
  CHECK_EQ(r.at_us, 450 * ms);
  // The shaft stops: once no edge comes for longer than the last interval,
  // at most one pulse in the time since the last edge, falling off to 0 at
  // the timeout.
  r = reading(take(slow), 1000 * ms, timeout);
  CHECK(std::fabs(r.hz - 1e6 / 400e3) < 1e-9);
  CHECK_EQ(r.at_us, 1000 * ms);
  CHECK(std::fabs(hz(take(slow), 1600 * ms) - 1.0) < 1e-9);
  CHECK(hz(take(slow), 2599 * ms) > 0);
  r = reading(take(slow), 2600 * ms, timeout);  // no edge for timeout_ms
  CHECK_EQ(r.hz, 0.0);
  CHECK_EQ(r.at_us, 2600 * ms);
  CHECK_EQ(hz(take(slow), 60 * s), 0.0);
  // It turns again: the first edge after the stop gives no speed (its interval
  // spans the stop), the second one does.
  count_edge(slow, 61 * s, 50);
  CHECK_EQ(hz(take(slow), 61 * s + 50 * ms), 0.0);
  count_edge(slow, 61 * s + 500 * ms, 50);
  CHECK(std::fabs(hz(take(slow), 61 * s + 550 * ms) - 2.0) < 1e-9);
  // Slowing down within a period: one edge, then longer without one than the
  // interval before it: the lower bound.
  Edges slower;
  count_edge(slower, 0, 50);
  count_edge(slower, 50 * ms, 50);
  take(slower);
  count_edge(slower, 100 * ms, 50);
  r = reading(take(slower), 190 * ms, timeout);
  CHECK(std::fabs(r.hz - 1e6 / 90e3) < 1e-9);
  CHECK_EQ(r.at_us, 190 * ms);
  // Edges in a period but none for timeout_ms since (a long period): 0.
  Edges stopped;
  count_edge(stopped, 0, 50);
  count_edge(stopped, 10 * ms, 50);
  CHECK_EQ(hz(take(stopped), 10 * ms + timeout), 0.0);
  // Nothing at all yet
  Edges none;
  CHECK_EQ(hz(take(none), 5 * s), 0.0);

  // Timestamps never go back: one at or before the last comes just after it.
  CHECK_EQ(after(450 * ms, kNever), 450 * ms);
  CHECK_EQ(after(450 * ms, 550 * ms), 550 * ms + 1);
  CHECK_EQ(after(450 * ms, 450 * ms), 450 * ms + 1);
  CHECK_EQ(after(650 * ms, 550 * ms), 650 * ms);

  // Glitch filter: an edge sooner than min_gap_us after the last counted one
  // does not count, and does not move the last edge either.
  Edges g;
  CHECK(count_edge(g, 1000, 50));
  CHECK(!count_edge(g, 1020, 50));  // ringing 20 us after the edge
  CHECK(!count_edge(g, 1049, 50));
  CHECK(count_edge(g, 1050, 50));
  CHECK(!count_edge(g, 1050, 0));  // the same microsecond never counts twice
  CHECK(count_edge(g, 1051, 0));
  CHECK_EQ(g.n, 3u);
  CHECK_EQ(g.last_us, int64_t(1051));
  CHECK_EQ(g.prev_us, int64_t(1050));
  // 1 kHz with ringing after each edge: still 1 kHz
  Edges rg;
  for (int i = 0; i < 100; ++i) {
    int64_t t = i * 1000;
    count_edge(rg, t, 50);
    count_edge(rg, t + 5, 50);
    count_edge(rg, t + 30, 50);
  }
  Edges rp = take(rg);
  CHECK_EQ(rp.n, 100u);
  CHECK(std::fabs(hz(rp, 99 * ms + 500) - 1000) < 1e-9);

  // Interrupt budget: twice kMaxHz, per window of the interrupt's own time.
  CHECK_EQ(kWindowBudget, 400u);
  // 20 kHz, the most the node is meant for, for a whole second without a
  // sample taken (another driver holding the acquisition task): every edge
  // counts, well within the budget of every window.
  Edges fast;
  for (int i = 0; i < 20000; ++i) CHECK(on_edge(fast, int64_t(i) * 50, 20) == Edge::Counted);
  CHECK(std::fabs(hz(take(fast), 1 * s) - kMaxHz) < 1e-6);
  // Noise at 1 MHz: ignored by the glitch filter, but every edge is an
  // interrupt; after the window's budget the interrupt must go off.
  Edges noise;
  uint32_t ignored = 0;
  int i = 0;
  Edge last = Edge::Counted;
  for (; i < 100000; ++i) {
    last = on_edge(noise, 1 * s + i, 50);
    if (last == Edge::TooMany) break;
    if (last == Edge::Ignored) ++ignored;
  }
  CHECK(last == Edge::TooMany);
  CHECK_EQ(uint32_t(i), kWindowBudget);  // the budget's interrupts, then off
  CHECK_EQ(noise.n + ignored, kWindowBudget);
  CHECK(on_edge(noise, 1 * s + kWindowUs, 50) == Edge::Counted);  // a new window, a new budget

  // The pause after too many edges: 1 s, doubling up to 30 s, back to 1 s
  // once the input ran without trouble as long as the last pause.
  Pause pz;
  CHECK(!pz.paused());
  CHECK(!pz.resume(0));
  pz.too_many(10 * s);
  CHECK(pz.paused());
  CHECK_EQ(pz.length_us(), 1 * s);
  CHECK(!pz.resume(10 * s + 999 * ms));
  CHECK(pz.resume(11 * s));
  CHECK(!pz.paused());
  pz.too_many(11 * s + 100 * ms);  // at once again
  CHECK_EQ(pz.length_us(), 2 * s);
  CHECK(pz.resume(13 * s + 100 * ms));
  for (int64_t want : {4 * s, 8 * s, 16 * s, 30 * s, 30 * s}) {
    pz.too_many(20 * s);
    CHECK_EQ(pz.length_us(), want);
    CHECK(pz.resume(20 * s + want));
  }
  pz.fine(50 * s + 29 * s);  // fine, but not yet as long as the last pause
  pz.too_many(80 * s);
  CHECK_EQ(pz.length_us(), 30 * s);
  CHECK(pz.resume(110 * s));
  pz.fine(140 * s);  // 30 s without trouble
  pz.too_many(141 * s);
  CHECK_EQ(pz.length_us(), 1 * s);
}

static void test_ws_message() {
  using R = MessageAssembler::Result;
  MessageAssembler a(10);
  // one frame in one event
  CHECK(a.feed(1, "{}", 2, 0, 2, true) == R::Complete);
  CHECK_EQ(a.message(), std::string("{}"));
  // one frame in two events
  CHECK(a.feed(1, "[1,", 3, 0, 5, true) == R::Incomplete);
  CHECK(a.feed(1, "2]", 2, 3, 5, true) == R::Complete);
  CHECK_EQ(a.message(), std::string("[1,2]"));
  // a fragmented message: text frame without FIN, then a continuation frame
  CHECK(a.feed(1, "[3,", 3, 0, 3, false) == R::Incomplete);
  CHECK(a.feed(0, "4]", 2, 0, 2, true) == R::Complete);
  CHECK_EQ(a.message(), std::string("[3,4]"));

  // Too large: dropped once, and the rest of the same frame is not a message.
  CHECK(a.feed(1, "[\"aaaaaaa", 9, 0, 16, true) == R::Incomplete);
  CHECK(a.feed(1, "aaaa", 4, 9, 16, true) == R::TooLarge);
  CHECK(a.feed(1, "a\"]", 3, 13, 16, true) == R::Incomplete);  // tail: discarded, not dispatched
  CHECK(a.feed(1, "{}", 2, 0, 2, true) == R::Complete);         // the next message is fine
  CHECK_EQ(a.message(), std::string("{}"));
  // ... also across the continuation frames of a fragmented message
  CHECK(a.feed(1, "[1,2,3,", 7, 0, 7, false) == R::Incomplete);
  CHECK(a.feed(0, "4,5,6", 5, 0, 5, false) == R::TooLarge);
  CHECK(a.feed(0, "7,8", 3, 0, 3, false) == R::Incomplete);
  CHECK(a.feed(0, "]", 1, 0, 1, true) == R::Incomplete);
  CHECK(a.feed(0, "{}", 2, 0, 2, true) == R::Incomplete);  // stray continuation: ignored
  // a message that overflows in its final chunk leaves nothing to discard
  CHECK(a.feed(1, "[\"aaaaaaaaaaa\"]", 15, 0, 15, true) == R::TooLarge);
  CHECK(a.feed(1, "[]", 2, 0, 2, true) == R::Complete);
  // a new connection forgets a partial message
  CHECK(a.feed(1, "[1,", 3, 0, 5, true) == R::Incomplete);
  a.reset();
  CHECK(a.feed(1, "2]", 2, 3, 5, true) == R::Incomplete);
  // empty messages are not handed on
  CHECK(a.feed(1, "", 0, 0, 0, true) == R::Incomplete);
}

// Depth and number of values of a parsed tree (what cJSON recursed and allocated).
static void tree_shape(const cJSON* o, int depth, int* max_depth, size_t* values) {
  ++*values;
  if (!cJSON_IsObject(o) && !cJSON_IsArray(o)) return;
  if (depth > *max_depth) *max_depth = depth;
  for (const cJSON* c = o->child; c; c = c->next) tree_shape(c, depth + 1, max_depth, values);
}

static void test_json_limits() {
  auto shape = [](const std::string& s) { return json::shape(s.data(), s.size()); };
  json::Shape s = shape("{\"t\":\"set\",\"v\":{\"aoa.angle\":7.5}}");
  CHECK_EQ(s.depth, 2);
  CHECK_EQ(s.values, size_t(4));
  CHECK_EQ(shape("1").depth, 0);
  CHECK_EQ(shape("1").values, size_t(1));
  // brackets, commas and escaped quotes inside strings do not count
  s = shape("[\"a\\\"[{,\",\"]]]\\\\\",{}]");
  CHECK_EQ(s.depth, 2);
  CHECK_EQ(s.values, size_t(5));  // array, 2 strings, {} (+1 for a member it might have)

  // depth: 16 levels pass, 17 do not
  CHECK(json::within_limits(shape(std::string(16, '[') + std::string(16, ']'))));
  CHECK(!json::within_limits(shape(std::string(17, '[') + std::string(17, ']'))));
  CHECK(!json::within_limits(shape(std::string(2000, '{'))));  // unclosed counts as well
  // many small values (heap): 20 KiB of zeros
  std::string zeros = "[0";
  while (zeros.size() < 20 * 1024 - 2) zeros += ",0";
  zeros += "]";
  CHECK(!json::within_limits(shape(zeros)));

  // The bound is never below what cJSON really does.
  for (const char* f : {"fixtures/force_balance.json", "fixtures/pitot.json", "fixtures/large_numbers.json"}) {
    std::string text = read_file(f);
    Json j(text);
    CHECK(j.p != nullptr);
    int depth = 0;
    size_t values = 0;
    tree_shape(j.p, 1, &depth, &values);
    json::Shape sh = shape(text);
    CHECK_EQ(sh.depth, depth);
    CHECK(sh.values >= values);
  }

  // The largest legitimate message fits with room to spare: a config.set with the
  // maximum number of components, each with every pin and parameter and a failsafe.
  std::string comps;
  for (size_t i = 0; i < kMaxComponents; ++i) {
    const DriverSpec& d = catalog()[i % catalog().size()];
    if (!comps.empty()) comps += ",";
    comps += "{\"id\":\"component_" + std::to_string(i) + "\",\"driver\":\"" + d.driver + "\",\"version\":1,\"pins\":{";
    for (size_t k = 0; k < d.pins.size(); ++k) comps += (k ? ",\"" : "\"") + d.pins[k].name + "\":21";
    comps += "},\"params\":{";
    for (size_t k = 0; k < d.params.size(); ++k) comps += (k ? ",\"" : "\"") + d.params[k].name + "\":1";
    comps += "},\"uses\":{\"bus\":\"i2c\"},\"failsafe\":{\"timeout_ms\":1000,\"action\":\"value\",\"value\":0}}";
  }
  std::string cmd = "{\"t\":\"cmd\",\"id\":12345,\"op\":\"config.set\",\"args\":{\"config\":{\"schema\":1,"
                    "\"name\":\"Force balance\",\"batch_ms\":100,\"components\":[" + comps + "]}}}";
  json::Shape big = shape(cmd);
  CHECK(json::within_limits(big));
  CHECK(big.depth <= 6);
  CHECK(big.values * 2 <= json::kMaxValues);
  Json parsed(cmd);
  CHECK(parsed.p != nullptr);
}

static void test_simgen() {
  SimGen s(SimGen::Wave::Sine, 2, 1, 4, 0);
  CHECK(std::fabs(s.value(1.0) - 3.0) < 1e-9);
  CHECK(std::fabs(s.value(3.0) + 1.0) < 1e-9);
  SimGen st(SimGen::Wave::Step, 1, 0, 2, 0);
  CHECK_EQ(st.value(0.5), 1.0);
  CHECK_EQ(st.value(1.5), -1.0);
  SimGen n(SimGen::Wave::Noise, 1, 5, 1, 0);
  double sum = 0, sq = 0;
  for (int i = 0; i < 20000; ++i) {
    double v = n.value(0);
    sum += v;
    sq += (v - 5) * (v - 5);
  }
  CHECK(std::fabs(sum / 20000 - 5) < 0.05);
  CHECK(std::fabs(std::sqrt(sq / 20000) - 1) < 0.05);
  CHECK(SimGen::wave_from_name("step") == SimGen::Wave::Step);
}

static void test_boot_guard() {
  using namespace boot_guard;
  using K = ResetKind;
  // RTC memory after power-on holds garbage: an invalid record counts as 0.
  Record r;
  std::memset(&r, 0xA5, sizeof r);
  CHECK_EQ(crashes(r), 0u);
  CHECK(!boot_loop(r));
  on_boot(&r, K::Panic);  // garbage, then a crash: counts from 0
  CHECK_EQ(crashes(r), 1u);

  // Power-on and deliberate restarts start from 0.
  std::memset(&r, 0, sizeof r);
  on_boot(&r, K::Fresh);
  CHECK_EQ(crashes(r), 0u);
  CHECK_EQ(reason(r), std::string("0 crashes in a row"));

  // Three crashes in a row: safe mode.
  on_boot(&r, K::Panic);
  CHECK_EQ(crashes(r), 1u);
  CHECK(!boot_loop(r));
  on_boot(&r, K::Panic);
  CHECK(!boot_loop(r));
  on_boot(&r, K::Panic);
  CHECK_EQ(crashes(r), 3u);
  CHECK(boot_loop(r));
  CHECK_EQ(reason(r), std::string("3 crashes in a row (panic)"));
  // A crash in safe mode keeps counting; safe mode stays.
  on_boot(&r, K::TaskWdt);
  CHECK_EQ(crashes(r), 4u);
  CHECK(boot_loop(r));
  CHECK_EQ(reason(r), std::string("4 crashes in a row (panic, task watchdog)"));

  // An unknown reset cause neither counts nor clears.
  clear(&r);
  on_boot(&r, K::IntWdt);
  on_boot(&r, K::Neutral);
  on_boot(&r, K::OtherWdt);
  CHECK_EQ(crashes(r), 2u);
  on_boot(&r, K::Neutral);
  CHECK(!boot_loop(r));
  on_boot(&r, K::TaskWdt);
  CHECK(boot_loop(r));
  CHECK_EQ(reason(r), std::string("3 crashes in a row (task watchdog, interrupt watchdog, watchdog)"));

  // node.reboot / OTA / power-on in between: counting starts again.
  on_boot(&r, K::Fresh);
  CHECK_EQ(crashes(r), 0u);
  on_boot(&r, K::Panic);
  on_boot(&r, K::Panic);
  on_boot(&r, K::Fresh);
  on_boot(&r, K::Panic);
  CHECK_EQ(crashes(r), 1u);
  CHECK_EQ(reason(r), std::string("1 crash in a row (panic)"));

  // A stable run (or a new config) clears the count and the kinds.
  on_boot(&r, K::Panic);
  clear(&r);
  CHECK_EQ(crashes(r), 0u);
  on_boot(&r, K::TaskWdt);
  CHECK_EQ(reason(r), std::string("1 crash in a row (task watchdog)"));

  // A corrupted record (one bit flipped in RTC memory) counts as garbage.
  on_boot(&r, K::Panic);
  on_boot(&r, K::Panic);
  r.crashes ^= 4;
  CHECK_EQ(crashes(r), 0u);
  CHECK(!boot_loop(r));

  // The count stops at kMaxCount.
  clear(&r);
  for (uint32_t i = 0; i < kMaxCount + 5; ++i) on_boot(&r, K::Panic);
  CHECK_EQ(crashes(r), kMaxCount);

  // Brownouts have their own count: safe mode after 5 in a row.
  CHECK_EQ(kSafeModeAfterBrownouts, 5u);
  on_boot(&r, K::Fresh);
  on_boot(&r, K::Brownout);
  CHECK_EQ(brownouts(r), 1u);
  CHECK_EQ(crashes(r), 0u);
  CHECK_EQ(reason(r), std::string("the node lost power once soon after starting (brownout)"));
  on_boot(&r, K::Brownout);
  on_boot(&r, K::Brownout);
  on_boot(&r, K::Brownout);
  CHECK_EQ(brownouts(r), 4u);
  CHECK(!boot_loop(r));
  on_boot(&r, K::Brownout);
  CHECK_EQ(brownouts(r), 5u);
  CHECK_EQ(crashes(r), 0u);
  CHECK(boot_loop(r));
  CHECK_EQ(reason(r), std::string("the node lost power 5 times in a row soon after starting (brownout)"));
  // A brownout in safe mode keeps counting; safe mode stays.
  on_boot(&r, K::Brownout);
  CHECK_EQ(brownouts(r), 6u);
  CHECK(boot_loop(r));
  // A power cycle (or reset button, node.reboot, OTA) starts from 0.
  on_boot(&r, K::Fresh);
  CHECK_EQ(brownouts(r), 0u);
  CHECK(!boot_loop(r));
  // So does a clean run or a new config.
  for (int i = 0; i < 4; ++i) on_boot(&r, K::Brownout);
  clear(&r);
  CHECK_EQ(brownouts(r), 0u);
  on_boot(&r, K::Brownout);
  CHECK_EQ(brownouts(r), 1u);
  CHECK(!boot_loop(r));
  // An unknown cause leaves the brownout count as it is.
  on_boot(&r, K::Neutral);
  CHECK_EQ(brownouts(r), 1u);

  // Crashes and brownouts count apart; neither clears the other, and the
  // reason names both.
  on_boot(&r, K::Fresh);
  on_boot(&r, K::Panic);
  on_boot(&r, K::Brownout);
  on_boot(&r, K::Panic);
  on_boot(&r, K::Brownout);
  CHECK_EQ(crashes(r), 2u);
  CHECK_EQ(brownouts(r), 2u);
  CHECK(!boot_loop(r));
  CHECK_EQ(reason(r), std::string("2 crashes in a row (panic); the node lost power 2 times in a row soon after "
                                  "starting (brownout)"));
  on_boot(&r, K::TaskWdt);
  CHECK(boot_loop(r));  // 3 crashes, although only 2 brownouts
  on_boot(&r, K::Fresh);
  for (int i = 0; i < 2; ++i) on_boot(&r, K::Panic);
  for (int i = 0; i < 5; ++i) on_boot(&r, K::Brownout);
  CHECK_EQ(crashes(r), 2u);
  CHECK(boot_loop(r));  // 5 brownouts, although only 2 crashes

  // Garbage, then a brownout: counts from 0. A corrupted brownout count
  // makes the record garbage.
  std::memset(&r, 0x5A, sizeof r);
  CHECK_EQ(brownouts(r), 0u);
  on_boot(&r, K::Brownout);
  CHECK_EQ(brownouts(r), 1u);
  CHECK_EQ(crashes(r), 0u);
  on_boot(&r, K::Brownout);
  r.brownouts ^= 8;
  CHECK_EQ(brownouts(r), 0u);
  CHECK(!boot_loop(r));

  // The brownout count stops at kMaxCount too.
  clear(&r);
  for (uint32_t i = 0; i < kMaxCount + 5; ++i) on_boot(&r, K::Brownout);
  CHECK_EQ(brownouts(r), kMaxCount);
  CHECK_EQ(crashes(r), 0u);

  // Stable: 60 s with a session of 30 s, or 10 min without a server.
  const int64_t s = 1000000;
  CHECK(!stable(59 * s, 59 * s));
  CHECK(!stable(60 * s, 29 * s));
  CHECK(stable(60 * s, 30 * s));
  CHECK(stable(300 * s, 30 * s));
  CHECK(!stable(599 * s, 0));
  CHECK(stable(600 * s, 0));
}

int main(int argc, char** argv) {
  if (argc == 3 && std::strcmp(argv[1], "--hash") == 0) {
    Json j(read_file(argv[2]));
    if (!j.p) return 2;
    std::printf("%s\n", json::canonical_hash(j.p).c_str());
    return 0;
  }
  if (argc == 3 && std::strcmp(argv[1], "--pins") == 0) {
    const board::Chip* c = board::find_chip(argv[2]);
    if (!c) return 2;
    std::printf("%s\n", board::pin_map_json(*c).c_str());
    return 0;
  }
  if (argc == 2 && std::strcmp(argv[1], "--catalog") == 0) {
    std::printf("%s\n%s\n", catalog_json().c_str(), catalog_hash().c_str());
    return 0;
  }
  struct {
    const char* name;
    void (*fn)();
  } tests[] = {
      {"sha256", test_sha256},           {"json_fmt", test_json_fmt},
      {"canonical", test_canonical},     {"board", test_board},     {"pin_map", test_pin_map},
      {"catalog", test_catalog},         {"config_valid", test_config_valid},
      {"config_errors", test_config_errors}, {"config_chips", test_config_chips},
      {"config_i2c", test_config_i2c},   {"config_equal", test_config_equal},
      {"action_args", test_action_args},
      {"ring", test_ring},               {"batch", test_batch},
      {"lease", test_lease},             {"actuator_math", test_actuator_math},
      {"colour", test_colour},
      {"codecs", test_codecs},           {"simgen", test_simgen},
      {"ads1115", test_ads1115},         {"bme280", test_bme280},   {"as5600", test_as5600},
      {"gp8403", test_gp8403},           {"gp8403_boot", test_gp8403_boot},
      {"pulse_counter", test_pulse_counter},
      {"ws_message", test_ws_message},   {"json_limits", test_json_limits},
      {"boot_guard", test_boot_guard},
  };
  for (auto& t : tests) {
    int before = g_failures;
    t.fn();
    std::printf("%s %s\n", g_failures == before ? "ok  " : "FAIL", t.name);
  }
  std::printf("%d checks, %d failures\n", g_checks, g_failures);
  return g_failures ? 1 : 0;
}
