#include "net.hpp"

#include <cstring>

#include "device.hpp"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/event_groups.h"
#include "mdns.h"
#include "node_status.hpp"

namespace wt::net {
namespace {

const char* TAG = "net";
constexpr EventBits_t kUp = BIT0;
EventGroupHandle_t g_events = nullptr;
esp_netif_t* g_netif = nullptr;
esp_timer_handle_t g_retry = nullptr;
int g_attempt = 0;
uint32_t g_gw = 0;  // network byte order

void set_credentials(const std::string& ssid, const std::string& psk) {
  wifi_config_t wc = {};
  std::strncpy(reinterpret_cast<char*>(wc.sta.ssid), ssid.c_str(), sizeof wc.sta.ssid);
  std::strncpy(reinterpret_cast<char*>(wc.sta.password), psk.c_str(), sizeof wc.sta.password);
  wc.sta.threshold.authmode = psk.empty() ? WIFI_AUTH_OPEN : WIFI_AUTH_WPA2_PSK;
  wc.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
  wc.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
  esp_wifi_set_config(WIFI_IF_STA, &wc);
}

void on_event(void*, esp_event_base_t base, int32_t id, void* data) {
  if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
    esp_wifi_connect();
  } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
    xEventGroupClearBits(g_events, kUp);
    g_gw = 0;
    auto* d = static_cast<wifi_event_sta_disconnected_t*>(data);
    static const int kDelayMs[] = {1000, 2000, 5000};
    int delay = kDelayMs[g_attempt < 2 ? g_attempt : 2];
    ++g_attempt;
    ESP_LOGW(TAG, "WiFi disconnected (reason %d), retrying in %d ms", d ? d->reason : -1, delay);
    esp_timer_stop(g_retry);
    esp_timer_start_once(g_retry, int64_t(delay) * 1000);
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
  esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, nullptr);
  esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, nullptr);

  esp_timer_create_args_t ta = {};
  ta.callback = [](void*) { esp_wifi_connect(); };
  ta.name = "wifi_retry";
  esp_timer_create(&ta, &g_retry);

  esp_wifi_set_mode(WIFI_MODE_STA);
  set_credentials(p.ssid, p.psk);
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
  g_attempt = 0;
  esp_wifi_disconnect();  // the disconnect event schedules the next connect
  set_credentials(ssid, psk);
  if (!up()) {
    esp_timer_stop(g_retry);
    esp_timer_start_once(g_retry, 100000);
  }
}

bool resolve_mdns(const char* host, std::string* ip, uint32_t timeout_ms) {
  esp_ip4_addr_t addr = {};
  if (mdns_query_a(host, timeout_ms, &addr) != ESP_OK || addr.addr == 0) return false;
  *ip = ip4_str(addr.addr);
  return true;
}

}  // namespace wt::net
