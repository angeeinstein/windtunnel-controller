// Encodes buffered samples into `data` messages (node-protocol.md "Data").
#pragma once

#include <cstdint>
#include <string>
#include <vector>

#include "sample.hpp"

namespace wt {

constexpr size_t kMaxMessageBytes = 16 * 1024;

struct ChannelSamples {
  std::string name;  // "<component>.<channel>"
  std::vector<Sample> samples;
};

// Builds one or more JSON `data` messages, each at most max_bytes long, from
// all samples in `channels`. Messages get consecutive seq numbers starting at
// *seq (incremented per message). `drops` goes into the first message, later
// ones carry 0. Channels without samples are left out. Returns no message
// when there are no samples and no drops; drops alone give a message with
// t0 = now_us and an empty "ch".
std::vector<std::string> encode_data(const std::vector<ChannelSamples>& channels, uint32_t* seq,
                                     uint32_t drops, int64_t now_us,
                                     size_t max_bytes = kMaxMessageBytes);

}  // namespace wt
