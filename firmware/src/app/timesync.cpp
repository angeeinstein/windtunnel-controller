#include "timesync.hpp"

#include <sys/time.h>

#include <atomic>

#include "clock.hpp"
#include "esp_log.h"
#include "esp_netif_sntp.h"
#include "esp_sntp.h"
#include "node_status.hpp"

namespace wt::timesync {
namespace {

const char* TAG = "time";
std::string g_server;
bool g_started = false;
std::atomic<bool> g_synced{false};
std::atomic<bool> g_coarse{false};
std::atomic<int64_t> g_offset{0};
std::atomic<int64_t> g_last{0};

}  // namespace

void set_server(const std::string& host) {
  if (g_started && host == g_server) return;
  if (g_started) esp_netif_sntp_deinit();
  g_server = host;
  esp_sntp_config_t cfg = ESP_NETIF_SNTP_DEFAULT_CONFIG(g_server.c_str());
  cfg.start = true;
  if (esp_netif_sntp_init(&cfg) == ESP_OK) {
    g_started = true;
    ESP_LOGI(TAG, "SNTP server %s", g_server.c_str());
  } else {
    ESP_LOGW(TAG, "cannot start SNTP");
  }
}

void coarse_set(int64_t t) {
  if (g_synced || t <= 0) return;
  struct timeval tv = {static_cast<time_t>(t / 1000000), static_cast<suseconds_t>(t % 1000000)};
  settimeofday(&tv, nullptr);
  g_coarse = true;
  ESP_LOGI(TAG, "clock set from welcome (until SNTP syncs)");
}

bool synced() { return g_synced; }
const char* source() { return g_synced ? "sntp" : (g_coarse ? "welcome" : "none"); }
int64_t last_offset_us() { return g_offset; }
int64_t last_sync_unix_us() { return g_last; }

}  // namespace wt::timesync

// Replaces the weak ESP-IDF default so the correction can be measured.
// The first SNTP result steps the clock (it was set only roughly from
// `welcome`, if at all, and `time_synced` turns true now). After that, small
// corrections (the usual few ms every 10 min) are slewed: adjtime() makes the
// clock run up to 1/64 faster or slower until it is right (100 ms take 6.4 s),
// so sample timestamps never jump or go backwards. Larger ones (a changed
// server time) step the clock at once.
extern "C" void sntp_sync_time(struct timeval* tv) {
  constexpr int64_t kSlewMaxUs = 100000;
  int64_t before = wt::clock::unix_us();
  int64_t after = int64_t(tv->tv_sec) * 1000000 + tv->tv_usec;
  int64_t offset = after - before;
  if (wt::timesync::g_synced && offset > -kSlewMaxUs && offset < kSlewMaxUs) {
    struct timeval delta = {0, static_cast<suseconds_t>(offset)};
    adjtime(&delta, nullptr);  // replaces a slew still running
  } else {
    settimeofday(tv, nullptr);
  }
  wt::timesync::g_offset = offset;
  wt::timesync::g_last = after;
  bool first = !wt::timesync::g_synced.exchange(true);
  sntp_set_sync_status(SNTP_SYNC_STATUS_COMPLETED);
  if (first) {
    ESP_LOGI(wt::timesync::TAG, "SNTP synced (offset %lld us)", static_cast<long long>(after - before));
    wt::status::mark_dirty();
  }
}
