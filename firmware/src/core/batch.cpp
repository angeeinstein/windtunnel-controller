#include "batch.hpp"

#include <algorithm>
#include <cinttypes>
#include <cstdio>

#include "json_fmt.hpp"

namespace wt {
namespace {

// Upper bound of one sample's text: dt (int64, 20 chars) + v (15 chars or
// null) + st (1 digit) + three commas.
constexpr size_t kSampleMax = 40;
constexpr size_t kHeaderMax = 96;   // {"t":"data","seq":..,"t0":..,"ch":{ ... },"drops":..}
constexpr size_t kChannelOverhead = 40;  // "":{"dt":[],"v":[],"st":[]},

struct Slice {
  const ChannelSamples* ch;
  size_t begin, end;
};

void append_i64(std::string& o, int64_t v) {
  char b[24];
  std::snprintf(b, sizeof b, "%" PRId64, v);
  o += b;
}

std::string encode_one(const std::vector<Slice>& slices, uint32_t seq, uint32_t drops) {
  int64_t t0 = INT64_MAX;
  for (const Slice& s : slices)
    for (size_t i = s.begin; i < s.end; ++i) t0 = std::min(t0, s.ch->samples[i].ts_us);

  std::string o;
  o.reserve(256 + slices.size() * 64);
  o += "{\"t\":\"data\",\"seq\":";
  append_i64(o, seq);
  o += ",\"t0\":";
  append_i64(o, t0);
  o += ",\"ch\":{";
  bool first = true;
  for (const Slice& s : slices) {
    if (!first) o += ',';
    first = false;
    json::append_string(o, s.ch->name);
    o += ":{\"dt\":[";
    for (size_t i = s.begin; i < s.end; ++i) {
      if (i != s.begin) o += ',';
      append_i64(o, s.ch->samples[i].ts_us - t0);
    }
    o += "],\"v\":[";
    bool any_status = false;
    for (size_t i = s.begin; i < s.end; ++i) {
      if (i != s.begin) o += ',';
      json::append_float(o, s.ch->samples[i].v);
      if (s.ch->samples[i].st != kStOk) any_status = true;
    }
    o += ']';
    if (any_status) {
      o += ",\"st\":[";
      for (size_t i = s.begin; i < s.end; ++i) {
        if (i != s.begin) o += ',';
        o += static_cast<char>('0' + (s.ch->samples[i].st % 10));
      }
      o += ']';
    }
    o += '}';
  }
  o += "},\"drops\":";
  append_i64(o, drops);
  o += '}';
  return o;
}

}  // namespace

std::vector<std::string> encode_data(const std::vector<ChannelSamples>& channels, uint32_t* seq,
                                     uint32_t drops, int64_t now_us, size_t max_bytes) {
  std::vector<std::string> out;
  std::vector<Slice> slices;
  size_t used = kHeaderMax;

  auto flush = [&]() {
    if (slices.empty()) return;
    out.push_back(encode_one(slices, (*seq)++, drops));
    drops = 0;
    slices.clear();
    used = kHeaderMax;
  };

  for (const ChannelSamples& ch : channels) {
    size_t pos = 0;
    const size_t n = ch.samples.size();
    while (pos < n) {
      size_t overhead = kChannelOverhead + ch.name.size() * 2 + 8;
      if (used + overhead + kSampleMax > max_bytes) {
        flush();
        continue;
      }
      size_t fit = (max_bytes - used - overhead) / kSampleMax;
      size_t take = std::min(fit, n - pos);
      slices.push_back({&ch, pos, pos + take});
      used += overhead + take * kSampleMax;
      pos += take;
    }
  }
  flush();
  if (out.empty() && drops > 0) {
    std::string o = "{\"t\":\"data\",\"seq\":";
    append_i64(o, (*seq)++);
    o += ",\"t0\":";
    append_i64(o, now_us);
    o += ",\"ch\":{},\"drops\":";
    append_i64(o, drops);
    o += '}';
    out.push_back(o);
  }
  return out;
}

}  // namespace wt
