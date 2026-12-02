// Boot-loop guard, the pure part: counts crashes and brownouts in a row and
// decides when the node boots in safe mode (README "Safe mode").
//
// The node applies its stored config at boot, before the network. A config
// that crashes the node later (in a driver poll, an interrupt, a stack
// overflow, a watchdog) would make it reboot for ever, and the server would
// never send another config, because the config hash still matches. So the
// node counts the crashes in a row in memory that survives a reset, and after
// kSafeModeAfter of them it boots without applying its config.
//
// A config whose servo or ESC draws so much current at start-up that the
// supply voltage drops too low (a brownout) loops the same way. A single
// brownout may just be a weak supply, so brownouts have their own count and
// a higher limit (kSafeModeAfterBrownouts).
//
// "In a row" means: without a power-on, a deliberate restart or a clean run
// in between. A crash does not clear the brownout count, nor a brownout the
// crash count.
//
// The record lives in RTC memory (app/safe_mode.cpp), which holds garbage
// after power-on; magic and check tell a real record from that.
#pragma once

#include <cstdint>
#include <string>

namespace wt::boot_guard {

// What a reset says about the config that ran before it.
enum class ResetKind {
  Fresh,     // power-on, reset button, esp_restart (OTA, node.reboot, factory reset): count from 0
  Neutral,   // a cause that does not point at the config: counts unchanged
  Panic,     // a crash: exception, abort, stack overflow
  IntWdt,    // interrupt watchdog
  TaskWdt,   // task watchdog (a task hung: 10 s, or the longer limit of link / link_rx)
  OtherWdt,  // another watchdog (RTC / main watchdog)
  Brownout,  // the supply voltage dropped too low
};

constexpr uint32_t kSafeModeAfter = 3;            // crashes in a row
constexpr uint32_t kSafeModeAfterBrownouts = 5;   // brownouts in a row
constexpr uint32_t kMaxCount = 9999;              // each count stops there

// The config counts as stable once it has run this long ...
constexpr int64_t kStableUs = 60LL * 1000000;
// ... with a session to the server that has lasted at least this long (so a
// crash that only shows once data flows is caught too),
constexpr int64_t kStableSessionUs = 30LL * 1000000;
// or, without a server, once it has run this long.
constexpr int64_t kStableAloneUs = 600LL * 1000000;

struct Record {
  uint32_t magic;
  uint32_t crashes;    // abnormal resets in a row
  uint32_t brownouts;  // brownout resets in a row
  uint32_t kinds;      // one bit per ResetKind seen among the crashes
  uint32_t check;
};

// Makes `r` valid (zero counts when it holds garbage) and counts the reset.
void on_boot(Record* r, ResetKind reset);
// Both counts 0: after a stable run or when a new config is applied.
void clear(Record* r);
uint32_t crashes(const Record& r);    // 0 for an invalid record
uint32_t brownouts(const Record& r);  // 0 for an invalid record

// True when the stored config should not be applied: kSafeModeAfter
// crashes or kSafeModeAfterBrownouts brownouts in a row.
bool boot_loop(const Record& r);

// Whether the config has run long enough to clear the counts. `running_us`:
// since boot or since the config was applied; `session_us`: how long the
// current session to the server has lasted (0 = none).
bool stable(int64_t running_us, int64_t session_us);

// Plain words for state.safe_mode.reason, naming each count that is not 0,
// e.g. "3 crashes in a row (panic)", "4 crashes in a row (panic, task
// watchdog)" or "the node lost power 5 times in a row soon after starting
// (brownout)".
std::string reason(const Record& r);

}  // namespace wt::boot_guard
