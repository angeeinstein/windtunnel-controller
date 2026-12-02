#include "actuator.hpp"

namespace wt {

const char* failsafe_reason_name(FailsafeReason r) {
  switch (r) {
    case FailsafeReason::None: return "none";
    case FailsafeReason::Timeout: return "timeout";
    case FailsafeReason::LinkDown: return "link_down";
  }
  return "?";
}

}  // namespace wt
