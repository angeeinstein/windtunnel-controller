// The pure part of the ADS1115 driver (drivers/ads1115.cpp): config word,
// scaling, the data rate a component runs at and how much of the chip's time
// the components on one chip need (config validation refuses more than it
// has). Host-tested.
//
// Every conversion is a single shot: write the config word (input, range,
// data rate, start), wait for the conversion, check that it is done, read it.
#pragma once

#include <cstdint>
#include <string>

namespace wt::ads1115 {

// Data rates in conversions per second; the index is the config word's DR field.
constexpr int kRates[8] = {8, 16, 32, 64, 128, 250, 475, 860};
constexpr int kRateCount = 8;

// Share of the chip's time the components on one chip may use together
// (the rest is room for scheduling and retries).
constexpr double kMaxLoad = 0.9;

// MUX field for an `input` ("a0".."a3" against GND, "a0-a1", "a0-a3",
// "a1-a3", "a2-a3"), -1 for an unknown one.
inline int mux_bits(const std::string& input) {
  static const char* const kNames[8] = {"a0-a1", "a0-a3", "a1-a3", "a2-a3", "a0", "a1", "a2", "a3"};
  for (int i = 0; i < 8; ++i)
    if (input == kNames[i]) return i;
  return -1;
}

// PGA field for a full scale in volts (6.144 ... 0.256), -1 for another value.
inline int pga_bits(double range_v) {
  static const double kRanges[6] = {6.144, 4.096, 2.048, 1.024, 0.512, 0.256};
  for (int i = 0; i < 6; ++i)
    if (range_v == kRanges[i]) return i;
  return -1;
}

// Config word that starts one single-shot conversion: OS = 1 (start),
// MUX, PGA, MODE = 1 (single shot), DR, comparator off (COMP_QUE = 11).
inline uint16_t config_word(int mux, int pga, int dr) {
  return uint16_t(0x8000 | (mux & 7) << 12 | (pga & 7) << 9 | 0x0100 | (dr & 7) << 5 | 0x0003);
}

// What the config register read back after a start says. It reads as written
// once the conversion is done (OS reads 1: not converting), with OS = 0 while
// it converts; anything else means the chip lost the word (it restarted, or
// it is not an ADS1115).
enum class Readback { Done, Converting, Lost };
inline Readback check_readback(uint16_t readback, uint16_t written) {
  if (readback == written) return Readback::Done;
  if (readback == (written & 0x7FFF)) return Readback::Converting;
  return Readback::Lost;
}

// A conversion result (or the mean of several) in mV: full scale is 32768 counts.
inline float to_mv(double raw, double range_v) { return float(raw * range_v * 1000.0 / 32768.0); }
// The ends of the scale: the input is at or beyond the full scale.
inline bool saturated(int16_t raw) { return raw == 32767 || raw == -32768; }

// Nominal conversion time of data rate `dr` (index into kRates).
inline int64_t nominal_us(int dr) { return (1000000 + kRates[dr] - 1) / kRates[dr]; }
// How long the driver waits before it reads: the chip's clock may be 10 %
// slow (datasheet), plus 50 us to wake up.
inline int64_t ready_after_us(int dr) { return nominal_us(dr) * 11 / 10 + 50; }
// The wait is timed with an esp_timer; the driver's task runs again within
// this much after it.
constexpr int64_t kWakeUs = 200;
// Longest time a conversion holds the chip, without the transfers.
inline int64_t wait_us(int dr) { return ready_after_us(dr) + kWakeUs; }
// Time of the three transfers of a conversion (write the config word, read it
// back, read the result: 14 bytes, about 140 clock cycles) at the bus clock,
// plus 50 us of driver work each.
constexpr int kTransferClocks = 140;
inline int64_t transfers_us(uint32_t bus_hz) { return int64_t(kTransferClocks) * 1000000 / int64_t(bus_hz) + 150; }
// One conversion in all.
inline int64_t conversion_us(int dr, uint32_t bus_hz) { return wait_us(dr) + transfers_us(bus_hz); }

// The data rate (index into kRates) an input runs at: the slowest, so the
// least noisy, at which its `avg` conversions take at most an eighth of its
// own sample period (so that inputs at all eight `input` settings fit on one
// chip side by side), and one conversion at most an eighth of the shortest
// sample period on the chip (`fastest_hz`: the highest rate_hz of its
// inputs). The chip's task interleaves the conversions of its inputs one by
// one (drivers/ads1115.cpp), so a fast input never waits longer than one
// conversion of a slow one. When even the fastest rate takes longer, the
// fastest (the chip's load tells whether it still fits).
inline int data_rate(int rate_hz, int avg, int fastest_hz) {
  int64_t own = 1000000 / 8 / rate_hz;
  int64_t others = 1000000 / 8 / fastest_hz;
  for (int dr = 0; dr < kRateCount; ++dr)
    if (avg * wait_us(dr) <= own && wait_us(dr) <= others) return dr;
  return kRateCount - 1;
}

// Share of a chip's time one input needs (1.0 = all of it).
inline double load(int rate_hz, int avg, int fastest_hz, uint32_t bus_hz) {
  return double(rate_hz) * avg * double(conversion_us(data_rate(rate_hz, avg, fastest_hz), bus_hz)) / 1e6;
}

}  // namespace wt::ads1115
