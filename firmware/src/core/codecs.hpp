// Sensor wire formats (pure functions, unit-tested on the host).
#pragma once

#include <cstddef>
#include <cstdint>

namespace wt {

// HX711: 24-bit two's complement, MSB first.
inline int32_t hx711_to_signed(uint32_t raw24) {
  raw24 &= 0xFFFFFF;
  return (raw24 & 0x800000) ? static_cast<int32_t>(raw24 | 0xFF000000u)
                            : static_cast<int32_t>(raw24);
}
// The HX711 outputs 0x7FFFFF / 0x800000 when the input is out of range.
inline bool hx711_saturated(int32_t v) { return v == 0x7FFFFF || v == -0x800000; }
// Extra SCK pulses after the 24 data bits that select gain/channel for the
// next conversion: 128 -> 1 (A), 32 -> 2 (B), 64 -> 3 (A).
inline int hx711_gain_pulses(int gain) { return gain == 32 ? 2 : (gain == 64 ? 3 : 1); }

// Sensirion CRC-8 (poly 0x31, init 0xFF) over `n` bytes.
inline uint8_t sensirion_crc8(const uint8_t* d, size_t n) {
  uint8_t crc = 0xFF;
  for (size_t i = 0; i < n; ++i) {
    crc ^= d[i];
    for (int b = 0; b < 8; ++b) crc = (crc & 0x80) ? uint8_t((crc << 1) ^ 0x31) : uint8_t(crc << 1);
  }
  return crc;
}

enum class SdpDecode { Ok, CrcError, BadScale };

// SDP8xx/SDP3x read frame: dp(2) crc, temp(2) crc, scale(2) crc.
// dp [Pa] = raw / scale, temp [degC] = raw / 200.
inline SdpDecode sdp_decode(const uint8_t f[9], float* dp_pa, float* temp_c) {
  for (int w = 0; w < 3; ++w)
    if (sensirion_crc8(f + 3 * w, 2) != f[3 * w + 2]) return SdpDecode::CrcError;
  int16_t dp = static_cast<int16_t>((f[0] << 8) | f[1]);
  int16_t t = static_cast<int16_t>((f[3] << 8) | f[4]);
  int16_t scale = static_cast<int16_t>((f[6] << 8) | f[7]);
  if (scale <= 0) return SdpDecode::BadScale;
  *dp_pa = static_cast<float>(dp) / static_cast<float>(scale);
  *temp_c = static_cast<float>(t) / 200.0f;
  return SdpDecode::Ok;
}

}  // namespace wt
