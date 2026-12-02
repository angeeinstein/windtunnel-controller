// Small, dependency-free SHA-256 (FIPS 180-4). Used for config and catalogue
// hashes so the same code runs on the node and in the host tests.
#pragma once

#include <cstddef>
#include <cstdint>
#include <string>

namespace wt {

class Sha256 {
 public:
  Sha256();
  void update(const void* data, size_t len);
  void finish(uint8_t out[32]);

 private:
  void block(const uint8_t* p);
  uint32_t h_[8];
  uint8_t buf_[64];
  size_t buf_len_ = 0;
  uint64_t total_ = 0;
};

// Lowercase hex digest of `len` bytes.
std::string sha256_hex(const void* data, size_t len);
inline std::string sha256_hex(const std::string& s) { return sha256_hex(s.data(), s.size()); }

}  // namespace wt
