// Colour arithmetic of rgb_led (addressable RGB LEDs): hue, saturation and
// brightness to the three bytes each LED takes. Pure, so the host tests
// cover it.
#pragma once

#include <cmath>
#include <cstdint>
#include <cstring>
#include <string>

#include "actuator.hpp"

namespace wt {

// Brightness curve: the LEDs' light grows linearly with the byte, the eye
// sees it roughly as its 1/2.2 power, so 50 % looks about half as bright.
constexpr float kLedGamma = 2.2f;

// A hue in degrees wrapped into 0 <= h < 360: 360 is 0, -90 is 270.
inline float wrap_hue(float deg) {
  float h = std::fmod(deg, 360.0f);
  if (h < 0) h += 360.0f;
  return h >= 360.0f ? 0.0f : h;  // a tiny negative value rounds up to 360
}

// Red, green and blue (each 0..1) of a hue in degrees and a saturation
// (0..1) at full value (HSV with V = 1): sat 0 is white, sat 1 the pure hue.
inline void hsv_to_rgb(float hue_deg, float sat, float rgb[3]) {
  float s = clampf(sat, 0, 1);
  float h = wrap_hue(hue_deg) / 60.0f;
  int i = int(h);
  if (i > 5) i = 5;
  float f = h - float(i);
  float p = 1 - s, q = 1 - s * f, t = 1 - s * (1 - f);
  const float table[6][3] = {{1, t, p}, {q, 1, p}, {p, 1, t}, {p, q, 1}, {t, p, 1}, {1, p, q}};
  for (int k = 0; k < 3; ++k) rgb[k] = table[i][k];
}

struct Rgb {
  uint8_t r = 0, g = 0, b = 0;
  bool operator==(const Rgb& o) const { return r == o.r && g == o.g && b == o.b; }
};

// The colour an rgb_led shows: hue in degrees, sat and level in % (0..100),
// level scaled by limit_pct (the brightness at 100 %), then the brightness
// curve. While level is above 0 but every byte would round to 0, the
// brightest colour(s) get 1, so a low setting still glows.
inline Rgb led_colour(float hue_deg, float sat_pct, float level_pct, float limit_pct) {
  float rgb[3];
  hsv_to_rgb(hue_deg, sat_pct / 100.0f, rgb);
  float scale = clampf(level_pct, 0, 100) / 100.0f * clampf(limit_pct, 0, 100) / 100.0f;
  uint8_t out[3];
  float top = 0;
  for (int k = 0; k < 3; ++k) {
    rgb[k] *= scale;
    if (rgb[k] > top) top = rgb[k];
    out[k] = uint8_t(std::lround(std::pow(rgb[k], kLedGamma) * 255.0f));
  }
  if (scale > 0 && out[0] == 0 && out[1] == 0 && out[2] == 0)
    for (int k = 0; k < 3; ++k)
      if (rgb[k] == top) out[k] = 1;
  return Rgb{out[0], out[1], out[2]};
}

// The order the LEDs take the three bytes in, by its name in the catalogue
// ("grb": green, red, blue): for each byte on the wire, which colour it
// carries (0 red, 1 green, 2 blue). False for an unknown name.
inline bool colour_order(const std::string& name, uint8_t order[3]) {
  static const char kColours[] = "rgb";
  if (name.size() != 3) return false;
  bool seen[3] = {false, false, false};
  for (int i = 0; i < 3; ++i) {
    const char* p = std::strchr(kColours, name[size_t(i)]);
    if (!p || !*p || seen[p - kColours]) return false;
    order[i] = uint8_t(p - kColours);
    seen[order[i]] = true;
  }
  return true;
}

// The three bytes of one LED in the order colour_order() gave.
inline void colour_bytes(const Rgb& c, const uint8_t order[3], uint8_t out[3]) {
  const uint8_t rgb[3] = {c.r, c.g, c.b};
  for (int i = 0; i < 3; ++i) out[i] = rgb[order[i]];
}

}  // namespace wt
