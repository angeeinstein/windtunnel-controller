// Node clock: SNTP against the server (re-sync every 10 min), and a rough
// setting from `welcome.server_time_us` until SNTP has synced once.
#pragma once

#include <cstdint>
#include <string>

namespace wt::timesync {

void set_server(const std::string& host);    // (re)starts SNTP against host
void coarse_set(int64_t server_time_us);      // from welcome; ignored once SNTP synced
bool synced();                                 // SNTP has synced at least once
const char* source();                          // "sntp" | "welcome" | "none"
int64_t last_offset_us();                      // correction applied by the last SNTP sync
int64_t last_sync_unix_us();                   // 0 = never

}  // namespace wt::timesync
