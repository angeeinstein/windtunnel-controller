#include "ws2812.hpp"

#include <cstdlib>
#include <cstring>
#include <string>

#include "driver.hpp"
#include "driver/gpio.h"
#include "driver/rmt_encoder.h"
#include "driver/rmt_tx.h"
#include "esp_attr.h"
#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "soc/soc_caps.h"

namespace wt::ws2812 {

// The frame encoder, as in ESP-IDF's led_strip example: the bytes (most
// significant bit first) through a bytes encoder, then the reset through a
// copy encoder. The RMT driver calls encode() again from its interrupt
// whenever the channel's memory has room, until both parts are out.
struct Encoder {
  rmt_encoder_t base;  // first: the RMT driver hands back &base
  rmt_encoder_handle_t bytes;
  rmt_encoder_handle_t copy;
  int part;  // 0: the bytes, 1: the reset
  rmt_symbol_word_t reset;
};

namespace {

// RMT ticks of 0.1 us.
constexpr uint32_t kResolutionHz = 10000000;
// A bit is a high and a low pulse: a 0 is 0.3 us high and 0.9 us low, a 1 is
// 0.9 us high and 0.3 us low (within the WS2812, WS2812B and SK6812 tolerances).
constexpr uint16_t kShortTicks = 3, kLongTicks = 9;
// After the frame the line stays low for 280 us, so the LEDs show it (the
// WS2812 needs 50 us, the WS2812B V5 and SK6812 280 us): two halves of 140 us.
constexpr uint16_t kResetHalfTicks = 1400;
// How long close() waits for a frame being sent (300 LEDs take about 9 ms).
constexpr int kCloseWaitMs = 30;

rmt_symbol_word_t symbol(int level0, uint16_t ticks0, int level1, uint16_t ticks1) {
  rmt_symbol_word_t s = {};
  s.level0 = level0;
  s.duration0 = ticks0;
  s.level1 = level1;
  s.duration1 = ticks1;
  return s;
}

RMT_ENCODER_FUNC_ATTR size_t encode(rmt_encoder_t* base, rmt_channel_handle_t chan, const void* data, size_t size,
                                    rmt_encode_state_t* ret) {
  Encoder* e = __containerof(base, Encoder, base);
  int state = RMT_ENCODING_RESET;
  rmt_encode_state_t s = RMT_ENCODING_RESET;
  size_t n = 0;
  if (e->part == 0) {
    n += e->bytes->encode(e->bytes, chan, data, size, &s);
    if (s & RMT_ENCODING_COMPLETE) e->part = 1;
    if (s & RMT_ENCODING_MEM_FULL) {
      *ret = rmt_encode_state_t(state | RMT_ENCODING_MEM_FULL);
      return n;  // called again when there is room
    }
  }
  if (e->part == 1) {
    n += e->copy->encode(e->copy, chan, &e->reset, sizeof e->reset, &s);
    if (s & RMT_ENCODING_COMPLETE) {
      e->part = 0;
      state |= RMT_ENCODING_COMPLETE;
    }
    if (s & RMT_ENCODING_MEM_FULL) state |= RMT_ENCODING_MEM_FULL;
  }
  *ret = rmt_encode_state_t(state);
  return n;
}

esp_err_t reset_encoder(rmt_encoder_t* base) {
  Encoder* e = __containerof(base, Encoder, base);
  rmt_encoder_reset(e->bytes);
  rmt_encoder_reset(e->copy);
  e->part = 0;
  return ESP_OK;
}

esp_err_t delete_encoder(rmt_encoder_t* base) {
  Encoder* e = __containerof(base, Encoder, base);
  if (e->bytes) rmt_del_encoder(e->bytes);
  if (e->copy) rmt_del_encoder(e->copy);
  free(e);
  return ESP_OK;
}

esp_err_t new_encoder(Encoder** out) {
  Encoder* e = static_cast<Encoder*>(rmt_alloc_encoder_mem(sizeof(Encoder)));  // zeroed
  if (!e) return ESP_ERR_NO_MEM;
  e->base.encode = encode;
  e->base.reset = reset_encoder;
  e->base.del = delete_encoder;
  e->reset = symbol(0, kResetHalfTicks, 0, kResetHalfTicks);
  rmt_bytes_encoder_config_t bc = {};
  bc.bit0 = symbol(1, kShortTicks, 0, kLongTicks);
  bc.bit1 = symbol(1, kLongTicks, 0, kShortTicks);
  bc.flags.msb_first = 1;
  esp_err_t err = rmt_new_bytes_encoder(&bc, &e->bytes);
  if (err == ESP_OK) {
    rmt_copy_encoder_config_t cc = {};
    err = rmt_new_copy_encoder(&cc, &e->copy);
  }
  if (err != ESP_OK) {
    delete_encoder(&e->base);
    return err;
  }
  *out = e;
  return ESP_OK;
}

// Runs in the RMT interrupt once a frame and its reset are out.
bool IRAM_ATTR on_sent(rmt_channel_handle_t, const rmt_tx_done_event_data_t*, void* busy) {
  static_cast<std::atomic<bool>*>(busy)->store(false);
  return false;  // woke no task
}

}  // namespace

Status Strip::open(int gpio, int leds) {
  close();
  rmt_tx_channel_config_t c = {};
  c.gpio_num = static_cast<gpio_num_t>(gpio);
  c.clk_src = RMT_CLK_SRC_DEFAULT;
  c.resolution_hz = kResolutionHz;
  // One memory block, so every channel stays usable; the interrupt refills it
  // while a longer frame goes out.
  c.mem_block_symbols = SOC_RMT_MEM_WORDS_PER_CHANNEL;
  // One frame at a time (send() refuses while one is going out); the second
  // descriptor lets the next frame start before the driver has recycled the
  // first.
  c.trans_queue_depth = 2;
  c.flags.init_level = 0;  // the line idles low
  rmt_channel_handle_t chan = nullptr;
  esp_err_t e = rmt_new_tx_channel(&c, &chan);
  if (e == ESP_ERR_NOT_FOUND)
    return Status::Error(err::kHwError, "no free RMT channel for the LEDs on GPIO " + std::to_string(gpio));
  if (e != ESP_OK) return Status::Error(err::kHwError, std::string("RMT channel: ") + esp_err_to_name(e));
  rmt_tx_event_callbacks_t cbs = {};
  cbs.on_trans_done = on_sent;
  Encoder* enc = nullptr;
  e = rmt_tx_register_event_callbacks(chan, &cbs, &busy_);
  if (e == ESP_OK) e = new_encoder(&enc);
  if (e == ESP_OK) e = rmt_enable(chan);
  if (e != ESP_OK) {
    if (enc) rmt_del_encoder(&enc->base);
    rmt_del_channel(chan);
    return Status::Error(err::kHwError, std::string("RMT: ") + esp_err_to_name(e));
  }
  chan_ = chan;
  enc_ = enc;
  frame_.assign(size_t(leds) * 3, 0);
  busy_ = false;
  err_ = nullptr;
  return Status::Ok();
}

void Strip::close() {
  if (!chan_) return;
  wait(kCloseWaitMs);
  rmt_disable(chan_);
  rmt_del_channel(chan_);
  rmt_del_encoder(&enc_->base);
  chan_ = nullptr;
  enc_ = nullptr;
  std::vector<uint8_t>().swap(frame_);
  busy_ = false;
}

bool Strip::send(const uint8_t bytes[3]) {
  err_ = nullptr;
  if (!chan_ || busy_) return false;
  for (size_t i = 0; i < frame_.size(); i += 3) std::memcpy(&frame_[i], bytes, 3);
  rmt_transmit_config_t t = {};
  t.flags.eot_level = 0;          // low after the frame
  t.flags.queue_nonblocking = 1;  // never wait for a free descriptor
  busy_ = true;
  esp_err_t e = rmt_transmit(chan_, &enc_->base, frame_.data(), frame_.size(), &t);
  if (e != ESP_OK) {
    busy_ = false;
    err_ = esp_err_to_name(e);
    return false;
  }
  return true;
}

bool Strip::wait(int timeout_ms) {
  for (int i = 0; busy_ && i < timeout_ms; ++i) vTaskDelay(1);  // a tick is 1 ms (CONFIG_FREERTOS_HZ)
  return !busy_;
}

void leave_low(int gpio) {
  release_pin(gpio);
  gpio_pulldown_en(gpio_num_t(gpio));
}

void switch_off(int gpio, int leds) {
  Strip s;
  if (s.open(gpio, leds).ok()) {
    const uint8_t black[3] = {0, 0, 0};
    if (s.send(black)) s.wait(30);  // 300 LEDs take 9 ms
    s.close();
  }
  leave_low(gpio);
}

}  // namespace wt::ws2812
