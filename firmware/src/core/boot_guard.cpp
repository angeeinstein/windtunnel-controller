#include "boot_guard.hpp"

namespace wt::boot_guard {
namespace {

constexpr uint32_t kMagic = 0x57544247;  // "WTBG"

uint32_t checksum(const Record& r) { return ~(r.magic ^ r.crashes ^ (r.kinds << 16 | r.kinds >> 16)); }

bool valid(const Record& r) { return r.magic == kMagic && r.check == checksum(r) && r.crashes <= kMaxCount; }

void seal(Record* r) {
  r->magic = kMagic;
  r->check = checksum(*r);
}

uint32_t bit(ResetKind k) { return 1u << unsigned(k); }

}  // namespace

void on_boot(Record* r, ResetKind reset) {
  if (!valid(*r) || reset == ResetKind::Fresh) {
    r->crashes = 0;
    r->kinds = 0;
  }
  if (reset != ResetKind::Fresh && reset != ResetKind::Neutral) {
    if (r->crashes < kMaxCount) ++r->crashes;
    r->kinds |= bit(reset);
  }
  seal(r);
}

void clear(Record* r) {
  r->crashes = 0;
  r->kinds = 0;
  seal(r);
}

uint32_t crashes(const Record& r) { return valid(r) ? r.crashes : 0; }

bool crash_loop(const Record& r) { return crashes(r) >= kSafeModeAfter; }

bool stable(int64_t running_us, int64_t session_us) {
  return (running_us >= kStableUs && session_us >= kStableSessionUs) || running_us >= kStableAloneUs;
}

std::string reason(const Record& r) {
  uint32_t n = crashes(r);
  std::string s = std::to_string(n) + (n == 1 ? " crash" : " crashes") + " in a row";
  static const struct {
    ResetKind kind;
    const char* words;
  } kNames[] = {
      {ResetKind::Panic, "panic"},
      {ResetKind::TaskWdt, "task watchdog"},
      {ResetKind::IntWdt, "interrupt watchdog"},
      {ResetKind::OtherWdt, "watchdog"},
  };
  std::string list;
  for (const auto& k : kNames) {
    if (!(r.kinds & bit(k.kind))) continue;
    if (!list.empty()) list += ", ";
    list += k.words;
  }
  if (n > 0 && !list.empty()) s += " (" + list + ")";
  return s;
}

}  // namespace wt::boot_guard
