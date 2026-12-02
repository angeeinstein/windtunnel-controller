#include "json_limits.hpp"

namespace wt::json {

Shape shape(const char* text, size_t len) {
  Shape s;
  s.values = 1;  // the top-level value
  int depth = 0;
  bool in_string = false, escaped = false;
  for (size_t i = 0; i < len; ++i) {
    char c = text[i];
    if (in_string) {
      if (escaped)
        escaped = false;
      else if (c == '\\')
        escaped = true;
      else if (c == '"')
        in_string = false;
      continue;
    }
    switch (c) {
      case '"':
        in_string = true;
        break;
      case '{':
      case '[':
        if (++depth > s.depth) s.depth = depth;
        ++s.values;  // its first member (an empty one counts too: an upper bound)
        break;
      case '}':
      case ']':
        if (depth > 0) --depth;
        break;
      case ',':
        ++s.values;  // the next member
        break;
      default:
        break;
    }
  }
  return s;
}

}  // namespace wt::json
