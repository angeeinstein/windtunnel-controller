#include "net.hpp"

#include <atomic>
#include <cstring>

#include "device.hpp"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/event_groups.h"
#include "freertos/semphr.h"
#include "mdns.h"
#include "node_status.hpp"
#include "soc/soc_caps.h"

namespace wt::net {
namespace {

const char* TAG = "net";
constexpr EventBits_t kUp = BIT0;
constexpr int64_t kSoonUs = 100 * 1000;  // connect after a change of network
EventGroupHandle_t g_events = nullptr;
esp_netif_t* g_netif = nullptr;
esp_timer_handle_t g_retry = nullptr;  // every connect goes through it (connect_later)
std::atomic<int> g_attempt{0};
uint32_t g_gw = 0;  // network byte order

// The network to use. The WiFi driver refuses new settings while it is
// connecting (ESP_ERR_WIFI_STATE), so they are kept here until it takes them;
// no connect starts before it has.
SemaphoreHandle_t g_cred_mu;
wifi_config_t g_cred = {};
bool g_cred_applied = false;

// Hands g_cred to the WiFi driver unless it has it already. ESP_OK once it
// has; ESP_ERR_WIFI_STATE while it is busy with an attempt.
esp_err_t apply_credentials() {
  esp_err_t e = ESP_OK;
  xSemaphoreTake(g_cred_mu, portMAX_DELAY);
  if (!g_cred_applied) {
    e = esp_wifi_set_config(WIFI_IF_STA, &g_cred);
    g_cred_applied = e == ESP_OK;
    if (e != ESP_OK && e != ESP_ERR_WIFI_STATE)
      ESP_LOGE(TAG, "the WiFi driver refuses the settings for '%s': %s", reinterpret_cast<const char*>(g_cred.sta.ssid),
               esp_err_to_name(e));
  }
  xSemaphoreGive(g_cred_mu);
  return e;
}

bool credentials_pending() {
  xSemaphoreTake(g_cred_mu, portMAX_DELAY);
  bool pending = !g_cred_applied;
  xSemaphoreGive(g_cred_mu);
  return pending;
}

void set_credentials(const std::string& ssid, const std::string& psk) {
  xSemaphoreTake(g_cred_mu, portMAX_DELAY);
  g_cred = {};
  std::strncpy(reinterpret_cast<char*>(g_cred.sta.ssid), ssid.c_str(), sizeof g_cred.sta.ssid);
  std::strncpy(reinterpret_cast<char*>(g_cred.sta.password), psk.c_str(), sizeof g_cred.sta.password);
  g_cred.sta.threshold.authmode = psk.empty() ? WIFI_AUTH_OPEN : WIFI_AUTH_WPA2_PSK;
  g_cred.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
  g_cred.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
  g_cred_applied = false;
  xSemaphoreGive(g_cred_mu);
}

void connect_later(int64_t delay_us) {
  esp_timer_stop(g_retry);
  esp_timer_start_once(g_retry, delay_us);
}

// Retry timer: connects with the current settings. While the driver does not
// take them yet, it tries again: shortly while the driver is busy with an
// attempt, after 5 s when it refused them.
void on_retry(void*) {
  esp_err_t e = apply_credentials();
  if (e == ESP_OK)
    esp_wifi_connect();
  else
    connect_later(e == ESP_ERR_WIFI_STATE ? kSoonUs : 5000 * 1000);
}

void on_event(void*, esp_event_base_t base, int32_t id, void* data) {
  if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
#if SOC_WIFI_SUPPORT_5G
    // The tunnel's access point is 2.4 GHz only (network-and-time.md): the
    // ESP32-C5 then does not scan the 5 GHz channels too, which would make
    // every connect attempt seconds longer. It can be set only once WiFi has started.
    esp_err_t e = esp_wifi_set_band_mode(WIFI_BAND_MODE_2G_ONLY);
    if (e != ESP_OK) ESP_LOGW(TAG, "cannot limit WiFi to 2.4 GHz: %s", esp_err_to_name(e));
#endif
    on_retry(nullptr);
  } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_CONNECTED) {
    // An attempt that began before the network was changed reached the old
    // one: leave it (the disconnect event connects with the new settings).
    if (credentials_pending()) esp_wifi_disconnect();
  } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
    xEventGroupClearBits(g_events, kUp);
    g_gw = 0;
    auto* d = static_cast<wifi_event_sta_disconnected_t*>(data);
    static const int kDelayMs[] = {1000, 2000, 5000};
    int n = g_attempt++;
    int delay = credentials_pending() ? int(kSoonUs / 1000) : kDelayMs[n < 2 ? n : 2];
    ESP_LOGW(TAG, "WiFi disconnected (reason %d), retrying in %d ms", d ? d->reason : -1, delay);
    connect_later(int64_t(delay) * 1000);
    status::mark_dirty();
  } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
    auto* d = static_cast<ip_event_got_ip_t*>(data);
    g_gw = d->ip_info.gw.addr;
    g_attempt = 0;
    ESP_LOGI(TAG, "got IP " IPSTR ", gateway " IPSTR, IP2STR(&d->ip_info.ip), IP2STR(&d->ip_info.gw));
    xEventGroupSetBits(g_events, kUp);
    status::mark_dirty();
  }
}

std::string ip4_str(uint32_t a) {
  if (!a) return "";
  esp_ip4_addr_t ip;
  ip.addr = a;
  char buf[16];
  esp_ip4addr_ntoa(&ip, buf, sizeof buf);
  return buf;
}

}  // namespace

void start(const Provisioning& p) {
  g_events = xEventGroupCreate();
  ESP_ERROR_CHECK(esp_netif_init());
  ESP_ERROR_CHECK(esp_event_loop_create_default());
  g_netif = esp_netif_create_default_wifi_sta();
  esp_netif_set_hostname(g_netif, device::id().c_str());

  wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
  ESP_ERROR_CHECK(esp_wifi_init(&cfg));
  esp_wifi_set_storage(WIFI_STORAGE_RAM);  // credentials live in the prov partition only
  g_cred_mu = xSemaphoreCreateMutex();
  esp_timer_create_args_t ta = {};
  ta.callback = on_retry;
  ta.name = "wifi_retry";
  esp_timer_create(&ta, &g_retry);
  esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, nullptr);
  esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, nullptr);

  esp_wifi_set_mode(WIFI_MODE_STA);
  set_credentials(p.ssid, p.psk);
  apply_credentials();  // or at the first connect
  ESP_ERROR_CHECK(esp_wifi_start());
  esp_wifi_set_ps(WIFI_PS_NONE);  // low latency for setpoints

  if (mdns_init() == ESP_OK) {
    mdns_hostname_set(device::id().c_str());
  } else {
    ESP_LOGW(TAG, "mDNS init failed");
  }
  ESP_LOGI(TAG, "connecting to WiFi '%s'", p.ssid.c_str());
}

bool up() { return g_events && (xEventGroupGetBits(g_events) & kUp); }

bool wait_up(TickType_t timeout) {
  return g_events && (xEventGroupWaitBits(g_events, kUp, pdFALSE, pdTRUE, timeout) & kUp);
}

std::string ip() {
  esp_netif_ip_info_t info;
  if (!up() || esp_netif_get_ip_info(g_netif, &info) != ESP_OK) return "";
  return ip4_str(info.ip.addr);
}

std::string gateway() { return ip4_str(g_gw); }

int rssi() {
  wifi_ap_record_t ap;
  if (esp_wifi_sta_get_ap_info(&ap) != ESP_OK) return 0;
  return ap.rssi;
}

void reconnect(const std::string& ssid, const std::string& psk) {
  ESP_LOGI(TAG, "switching to WiFi '%s'", ssid.c_str());
  esp_timer_stop(g_retry);  // no new attempt with the old settings
  set_credentials(ssid, psk);
  g_attempt = 0;
  bool was_up = up();
  esp_wifi_disconnect();
  // If the driver is still busy with an attempt, it takes the settings once
  // that ends: on_retry tries again until it does, and an attempt that
  // reaches the old network is left (WIFI_EVENT_STA_CONNECTED).
  apply_credentials();
  if (!was_up) connect_later(kSoonUs);  // when connected, the disconnect event schedules the connect
}

bool resolve_mdns(const char* host, std::string* ip, uint32_t timeout_ms) {
  esp_ip4_addr_t addr = {};
  if (mdns_query_a(host, timeout_ms, &addr) != ESP_OK || addr.addr == 0) return false;
  *ip = ip4_str(addr.addr);
  return true;
}

}  // namespace wt::net
