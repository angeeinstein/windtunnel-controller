// Limits for JSON received from the server, checked before cJSON parses it.
// cJSON parses recursively (about 64 bytes of stack per nesting level) and
// allocates every value on the heap (about 50 bytes each on the ESP32), so a
// message of 20 KiB could overflow the WebSocket task's stack or use up the
// heap. Real messages stay far below the limits: a config.set with 16
// components, every parameter given, nests 6 levels and has fewer than 300
// values (cJSON then holds about 15 KiB; at the limit it is about 50 KiB plus
// the strings).
#pragma once

#include <cstddef>

namespace wt::json {

constexpr int kMaxDepth = 16;        // nested objects/arrays
constexpr size_t kMaxValues = 1024;  // objects, arrays, strings, numbers, literals

struct Shape {
  int depth = 0;      // deepest nesting of objects and arrays
  size_t values = 0;  // upper bound of the number of values
};

// One pass over the text, without allocation or recursion: it only follows
// strings, brackets and commas. Malformed text gets numbers too; the parser
// rejects it afterwards.
Shape shape(const char* text, size_t len);

inline bool within_limits(const Shape& s) { return s.depth <= kMaxDepth && s.values <= kMaxValues; }

}  // namespace wt::json
