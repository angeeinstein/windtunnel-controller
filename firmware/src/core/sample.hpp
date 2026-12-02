// One acquired sample and the per-channel single-producer/single-consumer
// ring buffer between an acquisition task and the batcher.
#pragma once

#include <atomic>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <memory>

namespace wt {

// Sample status codes (node-protocol.md "Data").
enum SampleStatus : uint8_t {
  kStOk = 0,
  kStSimulated = 1,
  kStTimeout = 2,
  kStSensorError = 3,
  kStOutOfRange = 4,
  kStSaturated = 5,
};

struct Sample {
  int64_t ts_us;  // Unix time in microseconds, taken at acquisition
  float v;        // NaN = no valid value (sent as null)
  uint8_t st;     // SampleStatus

  static Sample invalid(int64_t ts, uint8_t status) { return {ts, NAN, status}; }
};

// Lock-free SPSC ring. One task pushes, one task pops. When full, the new
// sample is discarded and counted as a drop.
class SampleRing {
 public:
  explicit SampleRing(size_t capacity_pow2)
      : buf_(new Sample[capacity_pow2]), mask_(capacity_pow2 - 1) {}

  size_t capacity() const { return mask_ + 1; }

  bool push(const Sample& s) {
    uint32_t h = head_.load(std::memory_order_relaxed);
    uint32_t t = tail_.load(std::memory_order_acquire);
    if (h - t > mask_) {
      drops_.fetch_add(1, std::memory_order_relaxed);
      return false;
    }
    buf_[h & mask_] = s;
    head_.store(h + 1, std::memory_order_release);
    return true;
  }

  size_t size() const {
    return head_.load(std::memory_order_acquire) - tail_.load(std::memory_order_acquire);
  }

  size_t pop(Sample* out, size_t max) {
    uint32_t t = tail_.load(std::memory_order_relaxed);
    uint32_t h = head_.load(std::memory_order_acquire);
    size_t n = 0;
    while (t != h && n < max) out[n++] = buf_[t++ & mask_];
    tail_.store(t, std::memory_order_release);
    return n;
  }

  uint32_t take_drops() { return drops_.exchange(0, std::memory_order_relaxed); }

 private:
  std::unique_ptr<Sample[]> buf_;
  size_t mask_;
  std::atomic<uint32_t> head_{0};
  std::atomic<uint32_t> tail_{0};
  std::atomic<uint32_t> drops_{0};
};

// Ring capacity for a channel: room for ~4 batches at the nominal rate,
// rounded up to a power of two, within [16, 1024].
inline size_t ring_capacity(double rate_hz, uint32_t batch_ms) {
  double want = rate_hz * batch_ms / 1000.0 * 4 + 8;
  size_t c = 16;
  while (c < want && c < 1024) c <<= 1;
  return c;
}

}  // namespace wt
