// The pure part of the BME280 / BMP280 driver (drivers/bme280.cpp):
// calibration, Bosch's compensation formulas (the double-precision ones of
// the BME280 datasheet, section 8.1) and the measurement settings for a
// reading rate. Host-tested.
#pragma once

#include <cmath>
#include <cstdint>

namespace wt::bme280 {

constexpr uint8_t kChipIdBme280 = 0x60;
constexpr uint8_t kChipIdBmp280 = 0x58;

// Registers.
constexpr uint8_t kRegCalib1 = 0x88;  // 26 bytes: T1..T3, P1..P9, (A0), H1 (A1)
constexpr uint8_t kRegChipId = 0xD0;
constexpr uint8_t kRegCalib2 = 0xE1;  // 7 bytes: H2..H6 (BME280 only)
constexpr uint8_t kRegCtrlHum = 0xF2;
constexpr uint8_t kRegStatus = 0xF3;  // then ctrl_meas, config, (F6), data from F7
constexpr uint8_t kRegCtrlMeas = 0xF4;
constexpr uint8_t kRegConfig = 0xF5;
constexpr uint8_t kStatusImUpdate = 0x01;  // copying the calibration from NVM (after power-on)

struct Calib {
  uint16_t t1 = 0;
  int16_t t2 = 0, t3 = 0;
  uint16_t p1 = 0;
  int16_t p2 = 0, p3 = 0, p4 = 0, p5 = 0, p6 = 0, p7 = 0, p8 = 0, p9 = 0;
  uint8_t h1 = 0;
  int16_t h2 = 0;
  uint8_t h3 = 0;
  int16_t h4 = 0, h5 = 0;
  int8_t h6 = 0;
};

// Calibration from registers 0x88..0xA1 (`a`, 26 bytes) and, on a BME280,
// 0xE1..0xE7 (`b`, 7 bytes; null on a BMP280).
inline Calib parse_calib(const uint8_t a[26], const uint8_t* b) {
  auto u16 = [](const uint8_t* p) { return uint16_t(p[0] | p[1] << 8); };
  auto s16 = [&](const uint8_t* p) { return int16_t(u16(p)); };
  Calib c;
  c.t1 = u16(a + 0);
  c.t2 = s16(a + 2);
  c.t3 = s16(a + 4);
  c.p1 = u16(a + 6);
  c.p2 = s16(a + 8);
  c.p3 = s16(a + 10);
  c.p4 = s16(a + 12);
  c.p5 = s16(a + 14);
  c.p6 = s16(a + 16);
  c.p7 = s16(a + 18);
  c.p8 = s16(a + 20);
  c.p9 = s16(a + 22);
  c.h1 = a[25];
  if (b) {
    c.h2 = s16(b + 0);
    c.h3 = b[2];
    c.h4 = int16_t(int8_t(b[3]) * 16 | (b[4] & 0x0F));  // E4 [11:4], E5 [3:0]
    c.h5 = int16_t(int8_t(b[5]) * 16 | b[4] >> 4);     // E6 [11:4], E5 [7:4]
    c.h6 = int8_t(b[6]);
  }
  return c;
}

// Raw readings from the data registers 0xF7.. (8 bytes; the last 2,
// humidity, only on a BME280). A skipped or not yet made measurement reads
// 0x80000 (0x8000 for humidity).
struct Raw {
  int32_t p, t, h;
};
inline Raw parse_raw(const uint8_t d[8]) {
  return {int32_t(d[0]) << 12 | int32_t(d[1]) << 4 | d[2] >> 4, int32_t(d[3]) << 12 | int32_t(d[4]) << 4 | d[5] >> 4,
          int32_t(d[6]) << 8 | d[7]};
}
constexpr int32_t kSkipped20 = 0x80000;
constexpr int32_t kSkipped16 = 0x8000;

// Temperature in degC; *t_fine is what the pressure and humidity formulas take.
inline double temperature(const Calib& c, int32_t adc_t, int32_t* t_fine) {
  double var1 = (double(adc_t) / 16384.0 - double(c.t1) / 1024.0) * double(c.t2);
  double d = double(adc_t) / 131072.0 - double(c.t1) / 8192.0;
  double var2 = d * d * double(c.t3);
  *t_fine = int32_t(var1 + var2);
  return (var1 + var2) / 5120.0;
}

// Pressure in Pa (NaN with a calibration that would divide by zero).
inline double pressure(const Calib& c, int32_t adc_p, int32_t t_fine) {
  double var1 = double(t_fine) / 2.0 - 64000.0;
  double var2 = var1 * var1 * double(c.p6) / 32768.0;
  var2 = var2 + var1 * double(c.p5) * 2.0;
  var2 = var2 / 4.0 + double(c.p4) * 65536.0;
  var1 = (double(c.p3) * var1 * var1 / 524288.0 + double(c.p2) * var1) / 524288.0;
  var1 = (1.0 + var1 / 32768.0) * double(c.p1);
  if (var1 == 0.0) return NAN;
  double p = 1048576.0 - double(adc_p);
  p = (p - var2 / 4096.0) * 6250.0 / var1;
  var1 = double(c.p9) * p * p / 2147483648.0;
  var2 = p * double(c.p8) / 32768.0;
  return p + (var1 + var2 + double(c.p7)) / 16.0;
}

// Relative humidity in %, 0..100.
inline double humidity(const Calib& c, int32_t adc_h, int32_t t_fine) {
  double h = double(t_fine) - 76800.0;
  h = (double(adc_h) - (double(c.h4) * 64.0 + double(c.h5) / 16384.0 * h)) *
      (double(c.h2) / 65536.0 * (1.0 + double(c.h6) / 67108864.0 * h * (1.0 + double(c.h3) / 67108864.0 * h)));
  h = h * (1.0 - double(c.h1) * h / 524288.0);
  return h > 100.0 ? 100.0 : (h < 0.0 ? 0.0 : h);
}

// Measurement settings for a reading rate. The chip runs in normal mode: it
// measures on its own, again and again, and a reading takes the latest
// result from its registers, so a read never waits for a measurement (the
// driver is polled on the shared acq_poll task). Pressure is oversampled as
// much as the rate allows (x16 is the least noisy), temperature x2 at x16
// pressure as Bosch recommends, x1 otherwise, humidity x1. The standby time
// between measurements is the longest that still gives a new result for
// every reading, so the IIR filter is fed at least at the reading rate.
struct Settings {
  int osrs_p, osrs_t, osrs_h;  // oversampling factors 1..16
  double standby_ms;           // 0.5, 62.5, 125, 250, 500 or 1000
  double max_measure_ms;       // longest time one measurement takes (datasheet 9.1)
};

// Datasheet 9.1: the longest time one measurement takes.
inline double max_measure_ms(int osrs_t, int osrs_p, int osrs_h) {
  return 1.25 + 2.3 * osrs_t + (2.3 * osrs_p + 0.575) + (2.3 * osrs_h + 0.575);
}

inline Settings settings_for(int rate_hz) {
  double period_ms = 1000.0 / rate_hz;
  static const int kP[] = {16, 8, 4, 2, 1};
  Settings s{1, 1, 1, 0.5, max_measure_ms(1, 1, 1)};
  for (int p : kP) {
    int t = p == 16 ? 2 : 1;
    double m = max_measure_ms(t, p, 1);
    if (m + 0.5 <= period_ms || p == 1) {
      s = {p, t, 1, 0.5, m};
      break;
    }
  }
  // Standby times the BME280 and the BMP280 share (their codes 6 and 7 differ).
  static const double kStandby[] = {1000, 500, 250, 125, 62.5, 0.5};
  for (double sb : kStandby) {
    if (s.max_measure_ms + sb <= period_ms) {
      s.standby_ms = sb;
      break;
    }
  }
  return s;
}

// Register fields.
inline uint8_t osrs_code(int factor) {  // 1, 2, 4, 8, 16 -> 1..5
  uint8_t c = 1;
  while (factor > 1 && c < 5) {
    factor >>= 1;
    ++c;
  }
  return c;
}
inline uint8_t standby_code(double ms) {
  static const double kMs[] = {0.5, 62.5, 125, 250, 500, 1000};
  for (uint8_t i = 0; i < 6; ++i)
    if (ms == kMs[i]) return i;
  return 0;
}
inline uint8_t filter_code(int coefficient) {  // 0 (off), 2, 4, 8, 16 -> 0..4
  return coefficient <= 0 ? 0 : osrs_code(coefficient) - 1;
}
constexpr uint8_t kModeNormal = 3;
inline uint8_t ctrl_meas(const Settings& s) {
  return uint8_t(osrs_code(s.osrs_t) << 5 | osrs_code(s.osrs_p) << 2 | kModeNormal);
}
inline uint8_t config_reg(const Settings& s, int filter) {
  return uint8_t(standby_code(s.standby_ms) << 5 | filter_code(filter) << 2);
}

}  // namespace wt::bme280
