// The pure part of the AS5600 driver (drivers/as5600.cpp): raw angle,
// magnet status, zero and direction, and averaging angles across the 0/360
// wrap. Host-tested.
#pragma once

#include <cmath>
#include <cstdint>

namespace wt::as5600 {

constexpr uint8_t kRegStatus = 0x0B;
constexpr uint8_t kRegRawAngle = 0x0C;  // 2 bytes, 12 bit

// The readings of one sample (the status, then `avg` angles) are taken back
// to back on the task that polls every I2C sensor, so they must leave it time
// for the others (an SDP8xx at 100 Hz measures the airspeed there).
// One read: the address and register written, the address and two bytes read
// (about 40 clock cycles), plus 60 us of driver work.
constexpr int kReadClocks = 40;
inline int64_t read_us(uint32_t bus_hz) { return int64_t(kReadClocks) * 1000000 / int64_t(bus_hz) + 60; }
// One sample in all.
inline int64_t sample_us(int avg, uint32_t bus_hz) { return (avg + 1) * read_us(bus_hz); }
// The longest one sample may take: a 100 Hz sensor on the same task waits at
// most this long for its turn.
constexpr int64_t kMaxSampleUs = 2000;
// The share of the polling task all AS5600s of a node may take together.
constexpr double kMaxShare = 0.1;

// STATUS: MD magnet detected, ML too weak (AGC at its highest gain), MH too
// strong (AGC at its lowest).
enum class Magnet { Ok, None, Weak, Strong };
inline Magnet magnet(uint8_t status) {
  if (!(status & 0x20)) return Magnet::None;
  if (status & 0x10) return Magnet::Weak;
  if (status & 0x08) return Magnet::Strong;
  return Magnet::Ok;
}

// RAW ANGLE (high byte first) in degrees, 0 <= deg < 360.
inline float raw_deg(uint8_t hi, uint8_t lo) { return float((hi & 0x0F) << 8 | lo) * 360.0f / 4096.0f; }

// Into -180 <= deg < 180.
inline double wrap180(double deg) {
  double w = std::fmod(deg + 180.0, 360.0);
  if (w < 0) w += 360.0;
  return w - 180.0;
}
// Into 0 <= deg < 360.
inline double wrap360(double deg) {
  double w = std::fmod(deg, 360.0);
  if (w < 0) w += 360.0;
  return w >= 360.0 ? 0.0 : w;
}

// Mean of `n` angles in degrees, 0 <= deg < 360. Each angle counts by its
// difference to the first one, taken the short way round, so readings of
// 359 and 1 average to 0, not 180.
inline double mean_deg(const float* a, int n) {
  double sum = 0;
  for (int i = 1; i < n; ++i) sum += wrap180(double(a[i]) - a[0]);
  return wrap360(a[0] + sum / n);
}

// The model's angle from a raw reading: 0 at `zero_deg`, counted the other way
// round with `invert`, -180 <= deg < 180.
inline double angle_deg(double raw, double zero_deg, bool invert) {
  return wrap180((raw - zero_deg) * (invert ? -1.0 : 1.0));
}

}  // namespace wt::as5600
