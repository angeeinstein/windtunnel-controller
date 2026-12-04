#include "board.hpp"

#include "json_fmt.hpp"

#include <cstring>
#include <initializer_list>

namespace wt::board {
namespace {

constexpr PinSet pins(std::initializer_list<int> list) {
  PinSet s = 0;
  for (int g : list) s |= PinSet(1) << g;
  return s;
}

constexpr PinSet range(int first, int last) {
  PinSet s = 0;
  for (int g = first; g <= last; ++g) s |= PinSet(1) << g;
  return s;
}

constexpr uint8_t role_bit(PinRole r) { return uint8_t(1u << int(r)); }

const char* const kStrapping = "is a strapping pin; external pull-ups/downs can stop the node from booting";
const char* const kConsole = "is the serial console (UART0)";
const char* const kUsbJtag =
    "is a pin (D- or D+) of the chip's own USB port, which the node is flashed and logs through; "
    "a device on it would cut that connection (use another pin)";

// Sources: ESP-IDF 5.5 soc/<chip>/include/soc (soc_caps.h, adc_channel.h,
// io_mux_reg.h, gpio_pins.h) and the chip and module datasheets.
std::vector<Chip> build() {
  std::vector<Chip> v;

  // ESP32 (ESP32-D0WD in the ESP-WROOM-32 module, DevKitC). GPIO 20 exists
  // only on the ESP32-PICO-V3; 37 and 38 have no pin on the module.
  v.push_back(Chip{
      "esp32", "ESP32",
      range(0, 19) | range(21, 23) | range(25, 27) | range(32, 39),
      range(34, 39), range(34, 39),
      {36, 37, 38, 39, 32, 33, 34, 35}, true,
      2, 8, 4, 20, 8,
      {
          {range(6, 11), kAnyRole, "is reserved for the SPI flash (GPIO 6-11)"},
          {pins({37, 38}), kAnyRole,
           "is not brought out on the ESP32-WROOM-32 module (DevKitC has no pin for it)"},
          {pins({0}), kIn,
           "cannot be an input: a device holding it low while the node starts puts the ESP32 into "
           "download mode, so it does not start (use another pin)"},
          {pins({12}), kIn | kIo,
           "cannot be an input: a device or pull-up holding it high while the node starts selects "
           "1.8 V for the flash, so the node does not start (use another pin)"},
      },
      {
          {pins({0, 2, 5, 12, 15}), kAnyRole, kStrapping},
          {pins({1, 3}), kAnyRole, "is the USB serial console (UART0)"},
          // Allowed (the tunnel's nodes use them on the WROOM-32), but not on every module.
          {pins({16, 17}), kAnyRole,
           "is wired inside WROVER and PICO modules (to their PSRAM or flash); it is fine on an "
           "ESP32-WROOM-32"},
      }});

  // ESP32-S2 (WROOM / Saola-1). GPIO 46 is input-only, with a fixed weak
  // pull-down and no pull-up (datasheet).
  v.push_back(Chip{
      "esp32s2", "ESP32-S2",
      range(0, 21) | range(26, 46),
      pins({46}), pins({46}),
      {1, 2, 3, 4, 5, 6, 7, 8, 9, 10}, true,
      2, 8, 4, 14, 4,
      {
          {range(27, 32), kAnyRole, "is wired to the SPI flash inside the module (GPIO 27-32)"},
          {pins({26}), kAnyRole,
           "is the PSRAM chip select on ESP32-S2 modules with PSRAM (e.g. WROVER); it is refused on "
           "every module so that a config works on all of them"},
          {pins({0}), kIn,
           "cannot be an input: a device holding it low while the node starts puts the ESP32-S2 into "
           "download mode, so it does not start (use another pin)"},
          {pins({45}), kIn | kIo,
           "cannot be an input: a device or pull-up holding it high while the node starts selects "
           "1.8 V for the flash, so the node does not start (use another pin)"},
      },
      {
          {pins({0, 45, 46}), kAnyRole, kStrapping},
          {pins({43, 44}), kAnyRole, kConsole},
          {pins({19, 20}), kAnyRole,
           "is a pin (D- or D+) of the chip's own USB port; a device on it can disturb flashing "
           "through that port"},
      }});

  // ESP32-S3 (WROOM-1 / MINI-1, DevKitC-1). Modules with octal PSRAM or
  // octal flash use GPIO 33-37 inside the module; 19/20 are the USB port.
  v.push_back(Chip{
      "esp32s3", "ESP32-S3",
      range(0, 21) | range(26, 48),
      0, 0,
      {1, 2, 3, 4, 5, 6, 7, 8, 9, 10}, true,
      2, 8, 4, 14, 4,
      {
          {range(26, 32), kAnyRole, "is wired to the flash and PSRAM inside the module (GPIO 26-32)"},
          {range(33, 37), kAnyRole,
           "is wired to the octal PSRAM or octal flash on ESP32-S3 modules that have it (e.g. N8R8, "
           "N16R8; GPIO 33-37); it is refused on every module so that a config works on all of them"},
          {pins({19, 20}), kAnyRole, kUsbJtag},
          {pins({0}), kIn,
           "cannot be an input: a device holding it low while the node starts puts the ESP32-S3 into "
           "download mode, so it does not start (use another pin)"},
          {pins({45}), kIn | kIo,
           "cannot be an input: a device or pull-up holding it high while the node starts selects "
           "1.8 V for the flash, so the node does not start (use another pin)"},
      },
      {
          {pins({0, 3, 45, 46}), kAnyRole, kStrapping},
          {pins({43, 44}), kAnyRole, kConsole},
          {pins({47, 48}), kAnyRole,
           "runs at 1.8 V on modules with 1.8 V octal flash or PSRAM (the \"V\" parts, e.g. R16V): "
           "a 3.3 V device there can damage it"},
      }});

  // ESP32-C3 (MINI-1 / WROOM-02, DevKitM-1). GPIO 11 is the flash supply
  // (VDD_SPI) unless an eFuse makes it a GPIO.
  v.push_back(Chip{
      "esp32c3", "ESP32-C3",
      range(0, 21),
      0, 0,
      {0, 1, 2, 3, 4}, true,
      1, 6, 4, 14, 2,
      {
          {range(12, 17), kAnyRole, "is wired to the SPI flash (GPIO 12-17)"},
          {pins({11}), kAnyRole,
           "is the supply of the SPI flash (VDD_SPI); it works as a GPIO only after an eFuse has "
           "been burnt"},
          {pins({18, 19}), kAnyRole, kUsbJtag},
          {pins({9}), kIn,
           "cannot be an input: a device holding it low while the node starts puts the ESP32-C3 into "
           "download mode, so it does not start (use another pin)"},
      },
      {
          {pins({2, 8, 9}), kAnyRole, kStrapping},
          {pins({20, 21}), kAnyRole, kConsole},
      }});

  // ESP32-C5 (WROOM-1, DevKitC-1). GPIO 15 is the PSRAM chip select on
  // modules with PSRAM, 19 the flash supply (VDD_SPI). Boot mode: GPIO 28.
  v.push_back(Chip{
      "esp32c5", "ESP32-C5",
      range(0, 28),
      0, 0,
      {1, 2, 3, 4, 5, 6}, false,
      1, 6, 4, 20, 2,
      {
          {range(15, 22), kAnyRole, "is wired to the flash and PSRAM inside the module (GPIO 15-22)"},
          {pins({13, 14}), kAnyRole, kUsbJtag},
          {pins({28}), kIn,
           "cannot be an input: a device holding it low while the node starts puts the ESP32-C5 into "
           "download mode, so it does not start (use another pin)"},
      },
      {
          {pins({2, 3, 7, 25, 26, 27, 28}), kAnyRole, kStrapping},
          {pins({11, 12}), kAnyRole, kConsole},
      }});

  // ESP32-C6 (WROOM-1 / MINI-1, DevKitC-1). GPIO 27 is the flash supply (VDD_SPI).
  v.push_back(Chip{
      "esp32c6", "ESP32-C6",
      range(0, 30),
      0, 0,
      {0, 1, 2, 3, 4, 5, 6}, false,
      1, 6, 4, 20, 2,
      {
          {range(24, 30), kAnyRole, "is wired to the SPI flash (GPIO 24-30)"},
          {pins({12, 13}), kAnyRole, kUsbJtag},
          {pins({9}), kIn,
           "cannot be an input: a device holding it low while the node starts puts the ESP32-C6 into "
           "download mode, so it does not start (use another pin)"},
      },
      {
          {pins({4, 5, 8, 9, 15}), kAnyRole, kStrapping},
          {pins({16, 17}), kAnyRole, kConsole},
      }});

  return v;
}

const PinRule* first_match(const std::vector<PinRule>& rules, int g, PinRole role) {
  for (const PinRule& r : rules)
    if (has(r.pins, g) && (r.roles & role_bit(role))) return &r;
  return nullptr;
}

}  // namespace

const char* role_name(PinRole r) {
  switch (r) {
    case PinRole::Input: return "input";
    case PinRole::Output: return "output";
    case PinRole::Io: return "io";
    case PinRole::Analog: return "analog";
  }
  return "?";
}

bool role_from_name(const char* s, PinRole* out) {
  for (PinRole r : {PinRole::Input, PinRole::Output, PinRole::Io, PinRole::Analog}) {
    if (std::strcmp(s, role_name(r)) == 0) {
      *out = r;
      return true;
    }
  }
  return false;
}

const std::vector<Chip>& chips() {
  static const std::vector<Chip> v = build();
  return v;
}

const Chip* find_chip(const std::string& name) {
  for (const Chip& c : chips())
    if (name == c.name) return &c;
  return nullptr;
}

bool gpio_exists(const Chip& c, int g) { return has(c.gpios, g); }
bool gpio_input_only(const Chip& c, int g) { return has(c.input_only, g); }
bool gpio_no_pulls(const Chip& c, int g) { return has(c.no_pulls, g); }

int adc1_channel(const Chip& c, int g) {
  for (size_t ch = 0; ch < c.adc1.size(); ++ch)
    if (c.adc1[ch] == g) return int(ch);
  return -1;
}

std::string pin_list(PinSet s) {
  std::vector<std::string> parts;
  for (int g = 0; g < 64; ++g) {
    if (!has(s, g)) continue;
    int last = g;
    while (last + 1 < 64 && has(s, last + 1)) ++last;
    parts.push_back(last > g ? std::to_string(g) + "-" + std::to_string(last) : std::to_string(g));
    g = last;
  }
  std::string out;
  for (size_t i = 0; i < parts.size(); ++i) {
    if (i > 0) out += i + 1 == parts.size() ? " or " : ", ";
    out += parts[i];
  }
  return out;
}

std::string check_pin(const Chip& c, int g, PinRole role, std::string* warning) {
  std::string gpio = "GPIO " + std::to_string(g);
  if (!gpio_exists(c, g)) return gpio + " does not exist on the " + c.title;
  if (const PinRule* r = first_match(c.errors, g, role)) return gpio + " " + r->why;
  if ((role == PinRole::Output || role == PinRole::Io) && gpio_input_only(c, g))
    return gpio + " is input-only (GPIO " + pin_list(c.input_only) + ") and cannot be an output";
  if (role == PinRole::Analog && adc1_channel(c, g) < 0) {
    PinSet usable = 0;
    for (int a : c.adc1)
      if (!first_match(c.errors, a, PinRole::Analog)) usable |= PinSet(1) << a;
    return gpio + " has no ADC1 channel (use GPIO " + pin_list(usable) +
           (c.has_adc2 ? "; ADC2 does not work while WiFi is on)" : ")");
  }
  if (warning)
    if (const PinRule* r = first_match(c.warnings, g, role)) *warning = gpio + " " + r->why;
  return "";
}

PinMap pin_map(const Chip& c) {
  PinMap m;
  for (const PinRule& r : c.warnings) m.notes.push_back({{}, r.why});
  for (int g = 0; g < 64; ++g) {
    if (!gpio_exists(c, g)) continue;
    const PinRule* note = nullptr;
    for (int i = 0; i < 4; ++i) {
      PinRole role = PinRole(i);
      if (!check_pin(c, g, role, nullptr).empty()) continue;
      m.allowed[i].push_back(g);
      if (!note) note = first_match(c.warnings, g, role);
    }
    if (note) m.notes[size_t(note - c.warnings.data())].pins.push_back(g);
  }
  std::vector<PinNote> used;
  for (PinNote& n : m.notes)
    if (!n.pins.empty()) used.push_back(std::move(n));
  m.notes = std::move(used);
  return m;
}

std::string pin_map_json(const Chip& c) {
  PinMap m = pin_map(c);
  auto list = [](std::string& o, const std::vector<int>& v) {
    o += '[';
    for (size_t i = 0; i < v.size(); ++i) o += (i ? "," : "") + std::to_string(v[i]);
    o += ']';
  };
  std::string o = "{";
  for (int i = 0; i < 4; ++i) {
    o += i ? ",\"" : "\"";
    o += role_name(PinRole(i));
    o += "\":";
    list(o, m.allowed[i]);
  }
  o += ",\"notes\":[";
  for (size_t i = 0; i < m.notes.size(); ++i) {
    o += i ? ",{\"pins\":" : "{\"pins\":";
    list(o, m.notes[i].pins);
    o += ",\"text\":";
    json::append_string(o, m.notes[i].text);
    o += '}';
  }
  return o + "]}";
}

}  // namespace wt::board
