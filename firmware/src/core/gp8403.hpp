// The pure part of the GP8403 driver (drivers/gp8403.cpp): registers, the
// 12-bit code of a level in % and the bytes that set it. Host-tested.
//
// The GP8403 (Guestgood; on the DFRobot DFR0971 board) is a 2-output 12-bit
// DAC with 0-5 V or 0-10 V outputs, written over I2C only (it is never read):
//   * register 0x01, one byte: the output range of both outputs together,
//     0x00 = 0-5 V, 0x11 = 0-10 V;
//   * register 0x02 (output 0) and 0x04 (output 1), two bytes: the code
//     (0-4095) shifted left by 4, low byte first. Output = code / 4095 x range.
// Sources: DFRobot's library (github.com/DFRobot/DFRobot_GP8403) and
// ESPHome's gp8403 component, which agree on all of it. Neither waits
// between writes. The chip also has a non-volatile store (the value it
// starts with after power-up), written with a sequence outside I2C; this
// driver never uses it (unless another program saved a value there, the
// outputs start at 0 V after power-up).
#pragma once

#include <cstdint>
#include <string>
#include <vector>

#include "board.hpp"
#include "cJSON.h"

namespace wt::gp8403 {

constexpr uint8_t kRegRange = 0x01;
constexpr uint8_t kRange5V = 0x00;
constexpr uint8_t kRange10V = 0x11;
constexpr uint16_t kFullScale = 4095;

// Data register of an output (0 or 1).
inline uint8_t reg_output(int output) { return uint8_t(0x02 + 2 * (output ? 1 : 0)); }

// Range register value for range_v (10 or 5).
inline uint8_t range_byte(double range_v) { return range_v == 5 ? kRange5V : kRange10V; }

// 12-bit code of a level in % of the range: 0 % = 0, 100 % = 4095.
// Out-of-range and NaN values are clamped (NaN to 0, so to 0 V).
inline uint16_t code(float pct) {
  float p = pct > 0 ? (pct < 100 ? pct : 100) : 0;
  return uint16_t(p * kFullScale / 100.0f + 0.5f);
}

// The output voltage of a code (for the component's state).
inline float volts(uint16_t c, double range_v) { return float(c) * float(range_v) / kFullScale; }

// The three bytes of one write that sets an output: register, then the code
// shifted left by 4, low byte first.
inline void output_bytes(int output, uint16_t c, uint8_t out[3]) {
  if (c > kFullScale) c = kFullScale;
  uint16_t v = uint16_t(c << 4);
  out[0] = reg_output(output);
  out[1] = uint8_t(v & 0xFF);
  out[2] = uint8_t(v >> 8);
}

// Bus time for config validation: an output is written at most once per
// actuator tick (100 a second, while it fades or its setpoint changes), plus
// its value and the range once a second; each write is the address and 3
// bytes (4 x 9 clock cycles).
constexpr int kWriteClocks = 4 * 9;
constexpr double kBusClocksPerS = (100 + 2) * kWriteClocks;

// ---- 0 V at boot --------------------------------------------------------------
// The chip keeps its last voltage while the node restarts. So at every boot,
// before the stored config is checked or applied (and also when it is not:
// safe mode, a config this firmware refuses), every GP8403 output the stored
// config names is set to 0 V (app/config_service.cpp). These are those
// outputs, grouped by the bus they are on, read from the stored config as
// leniently as is safe: an output is left out when its bus or its pins cannot
// be found or are not I2C pins on this chip, or its address or output is not
// one the driver knows; a missing setting takes the driver's default.
struct BootOutput {
  uint8_t address;
  int output;
};
struct BootBus {
  int sda, scl;
  uint32_t freq_hz;
  bool pullup;
  std::vector<BootOutput> outputs;
};
std::vector<BootBus> boot_outputs(const cJSON* cfg, const board::Chip& chip);

// The outputs of `before` that `after` no longer has (on the same bus pins,
// at the same address and output), grouped by bus as in `before`. A new
// config is about to be stored: these are set to 0 V first, as no boot will
// set them again.
std::vector<BootBus> removed_outputs(const std::vector<BootBus>& before, const std::vector<BootBus>& after);

// ---- Outputs still to be set to 0 V -------------------------------------------
// An output a new config no longer names, whose 0 V write failed (the chip
// unplugged, a stuck bus, its pins in use), would be reached by nothing
// once that config is stored. Such outputs are kept in a list in NVS
// (app/config_service.cpp): tried again at every boot and every config
// change, dropped once set to 0 V or named by the stored config again (its
// component then sets it), and reported as a config warning meanwhile.

// `a` with the outputs of `b` added (a bus is the same by its pins; its clock
// and pull-ups are then b's).
std::vector<BootBus> merge_outputs(std::vector<BootBus> a, const std::vector<BootBus>& b);
// The outputs of `a` that `b` has too.
std::vector<BootBus> common_outputs(const std::vector<BootBus>& a, const std::vector<BootBus>& b);
// The list after a round of 0 V writes: the entries of `list` whose write
// failed (`failed`), less those the stored config names (`named`).
std::vector<BootBus> still_to_zero(const std::vector<BootBus>& list, const std::vector<BootBus>& failed,
                                   const std::vector<BootBus>& named);
// The list as stored in NVS, and read back (leniently, as boot_outputs: an
// entry that is not usable on this chip is left out). "" for none.
std::string list_json(const std::vector<BootBus>& list);
std::vector<BootBus> list_from_json(const std::string& text, const board::Chip& chip);
// The config warning of one entry, in plain words.
std::string not_zeroed_msg(const BootBus& bus, const BootOutput& o);

}  // namespace wt::gp8403
