// Result type shared by all modules. A Status is either ok or carries one of
// the protocol error codes from node-protocol.md ("Errors") and a message.
#pragma once

#include <string>
#include <utility>

namespace wt {

namespace err {
constexpr const char* kUnsupported = "unsupported";
constexpr const char* kInvalidArgs = "invalid_args";
constexpr const char* kInvalidConfig = "invalid_config";
constexpr const char* kBusy = "busy";
constexpr const char* kHwError = "hw_error";
constexpr const char* kNotAdopted = "not_adopted";
}  // namespace err

struct Status {
  const char* code = nullptr;  // nullptr means ok
  std::string msg;

  bool ok() const { return code == nullptr; }
  static Status Ok() { return {}; }
  static Status Error(const char* c, std::string m) {
    Status s;
    s.code = c;
    s.msg = std::move(m);
    return s;
  }
};

}  // namespace wt
