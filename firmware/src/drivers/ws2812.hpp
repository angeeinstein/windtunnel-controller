// Addressable RGB LEDs (WS2812, WS2812B, SK6812 RGB) on one data line, sent
// by an RMT channel: rgb_led and the RGB status LED. Every LED of a strip
// gets the same three bytes. Each Strip takes one RMT channel that can send
// (8 on the ESP32, 4 on the S2 and S3, 2 on the C3, C5 and C6).
#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <vector>

#include "driver/rmt_types.h"
#include "status.hpp"

namespace wt::ws2812 {

struct Encoder;  // the frame encoder (ws2812.cpp)

class Strip {
 public:
  Strip() = default;
  ~Strip() { close(); }
  Strip(const Strip&) = delete;
  Strip& operator=(const Strip&) = delete;

  // Takes an RMT channel for `leds` LEDs on `gpio` and drives the line low
  // (its idle level). On an error nothing is held.
  Status open(int gpio, int leds);
  // Waits briefly for the frame being sent and frees the channel. The pin is
  // then no longer driven; the caller releases it (release_pin).
  void close();
  bool is_open() const { return chan_ != nullptr; }

  // Starts sending the three bytes (in the order the LEDs take them) to every
  // LED. Never waits: returns false, sending nothing, while the previous
  // frame is still going out, or when the RMT refused it (error() says why).
  bool send(const uint8_t bytes[3]);
  // Why the last send() was refused; nullptr when it was not.
  const char* error() const { return err_; }
  // Waits up to timeout_ms for the frame being sent; true when none is.
  bool wait(int timeout_ms);

 private:
  rmt_channel_handle_t chan_ = nullptr;  // set while open (and enabled)
  Encoder* enc_ = nullptr;
  std::vector<uint8_t> frame_;  // read by the RMT interrupt while it is sent
  std::atomic<bool> busy_{false};
  const char* err_ = nullptr;
};

// A WS2812 keeps its colour without data, and on a floating data line it can
// take noise for data. When nothing drives LEDs any more, the line is left
// pulled low (the pin released, its pull-down on).
void leave_low(int gpio);

// Switches off `leds` LEDs on `gpio` that nothing drives now (at boot, for a
// strip the stored config names: it kept the colour it had before the
// restart), then leaves the line low. Takes an RMT channel for a moment.
void switch_off(int gpio, int leds);

}  // namespace wt::ws2812
