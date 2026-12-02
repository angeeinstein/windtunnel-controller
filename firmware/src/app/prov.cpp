#include "prov.hpp"

#include "esp_log.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "sdkconfig.h"

namespace wt::prov {
namespace {

const char* TAG = "prov";
constexpr const char* kPart = "prov";
constexpr const char* kNs = "prov";
bool g_init = false;

bool init_partition() {
  if (g_init) return true;
  // Never erase this partition automatically: it holds data that only a
  // re-flash can restore.
  esp_err_t e = nvs_flash_init_partition(kPart);
  if (e != ESP_OK) {
    ESP_LOGE(TAG, "cannot open NVS partition 'prov': %s", esp_err_to_name(e));
    return false;
  }
  g_init = true;
  return true;
}

std::string get(nvs_handle_t h, const char* key) {
  size_t len = 0;
  if (nvs_get_str(h, key, nullptr, &len) != ESP_OK || len == 0) return "";
  std::string s(len, '\0');
  if (nvs_get_str(h, key, &s[0], &len) != ESP_OK) return "";
  s.resize(len - 1);  // drop the terminator
  return s;
}

Status with_rw(esp_err_t (*fn)(nvs_handle_t, void*), void* arg) {
  if (!init_partition()) return Status::Error(err::kHwError, "provisioning partition is not available");
  nvs_handle_t h;
  esp_err_t e = nvs_open_from_partition(kPart, kNs, NVS_READWRITE, &h);
  if (e == ESP_OK) {
    e = fn(h, arg);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
  }
  if (e != ESP_OK) return Status::Error(err::kHwError, std::string("provisioning NVS: ") + esp_err_to_name(e));
  return Status::Ok();
}

}  // namespace

bool load(Provisioning* p) {
  *p = Provisioning();
  nvs_handle_t h;
  if (init_partition() && nvs_open_from_partition(kPart, kNs, NVS_READONLY, &h) == ESP_OK) {
    p->ssid = get(h, "ssid");
    p->psk = get(h, "psk");
    p->server = get(h, "server");
    p->token = get(h, "token");
    p->name = get(h, "name");
    uint8_t pending = 0;
    if (nvs_get_u8(h, "n_pending", &pending) == ESP_OK && pending) {
      p->ssid = get(h, "n_ssid");
      p->psk = get(h, "n_psk");
      std::string server = get(h, "n_server");
      if (!server.empty()) p->server = server;
      p->staged = true;
    }
    nvs_close(h);
  }
  if (p->ssid.empty() && CONFIG_WT_DEV_SSID[0]) {
    ESP_LOGW(TAG, "no provisioning data; using the development defaults from Kconfig");
    p->ssid = CONFIG_WT_DEV_SSID;
    p->psk = CONFIG_WT_DEV_PSK;
    p->server = CONFIG_WT_DEV_SERVER;
    p->token = CONFIG_WT_DEV_TOKEN;
    p->from_kconfig = true;
  }
  if (p->server.empty()) p->server = kDefaultServer;
  return !p->ssid.empty();
}

Status stage(const std::string& ssid, const std::string& psk, const std::string& server) {
  struct Args {
    const std::string *ssid, *psk, *server;
  } a{&ssid, &psk, &server};
  return with_rw(
      [](nvs_handle_t h, void* arg) -> esp_err_t {
        auto* a = static_cast<Args*>(arg);
        esp_err_t e = nvs_set_str(h, "n_ssid", a->ssid->c_str());
        if (e == ESP_OK) e = nvs_set_str(h, "n_psk", a->psk->c_str());
        if (e == ESP_OK) e = nvs_set_str(h, "n_server", a->server->c_str());
        if (e == ESP_OK) e = nvs_set_u8(h, "n_pending", 1);
        return e;
      },
      &a);
}

void commit_staged() {
  Status s = with_rw(
      [](nvs_handle_t h, void*) -> esp_err_t {
        uint8_t pending = 0;
        if (nvs_get_u8(h, "n_pending", &pending) != ESP_OK || !pending) return ESP_OK;
        std::string server = get(h, "n_server");
        esp_err_t e = nvs_set_str(h, "ssid", get(h, "n_ssid").c_str());
        if (e == ESP_OK) e = nvs_set_str(h, "psk", get(h, "n_psk").c_str());
        if (e == ESP_OK && !server.empty()) e = nvs_set_str(h, "server", server.c_str());
        if (e != ESP_OK) return e;
        nvs_erase_key(h, "n_ssid");
        nvs_erase_key(h, "n_psk");
        nvs_erase_key(h, "n_server");
        return nvs_erase_key(h, "n_pending");
      },
      nullptr);
  if (s.ok())
    ESP_LOGI(TAG, "new WiFi settings confirmed and saved");
  else
    ESP_LOGE(TAG, "%s", s.msg.c_str());
}

void discard_staged() {
  with_rw(
      [](nvs_handle_t h, void*) -> esp_err_t {
        nvs_erase_key(h, "n_ssid");
        nvs_erase_key(h, "n_psk");
        nvs_erase_key(h, "n_server");
        nvs_erase_key(h, "n_pending");
        return ESP_OK;
      },
      nullptr);
}

Status erase() {
  if (g_init) nvs_flash_deinit_partition(kPart);
  g_init = false;
  esp_err_t e = nvs_flash_erase_partition(kPart);
  if (e != ESP_OK) return Status::Error(err::kHwError, esp_err_to_name(e));
  return Status::Ok();
}

}  // namespace wt::prov
