// JSON text helpers with exactly defined output, so other implementations
// (the Python backend) can reproduce it byte for byte.
#pragma once

#include <string>

namespace wt::json {

// A double as a JSON number: integral values with |v| < 2^53 without a
// fraction ("100"), everything else exactly as Python's repr(float): the
// shortest decimal that parses back to the same double, in %g style, except
// that whole numbers below 1e16 are written out with ".0".
void append_number(std::string& out, double v);

// A float32 sample value: the shortest %g form that parses back to the same
// float. NaN/inf become null.
void append_float(std::string& out, float v);

// A string literal with the escapes of Python's json.dumps(ensure_ascii=False):
// \" \\ \b \f \n \r \t, other control characters as \u00xx, all other bytes raw.
void append_string(std::string& out, const char* s);
inline void append_string(std::string& out, const std::string& s) { append_string(out, s.c_str()); }

}  // namespace wt::json
