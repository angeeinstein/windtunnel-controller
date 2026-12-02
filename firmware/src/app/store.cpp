#include "store.hpp"

#include "esp_log.h"
#include "nvs.h"
#include "nvs_flash.h"

namespace wt::store {
namespace {

const char* TAG = "store";
constexpr const char* kNs = "wt";

}  // namespace

void init() {
  esp_err_t e = nvs_flash_init();
  if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    // Only the config lives here; the server pushes it again.
    ESP_LOGW(TAG, "NVS partition 'nvs' is unusable (%s), erasing it", esp_err_to_name(e));
    nvs_flash_erase();
    e = nvs_flash_init();
  }
  if (e != ESP_OK) ESP_LOGE(TAG, "nvs_flash_init: %s", esp_err_to_name(e));
}

bool load_config(std::string* json) {
  nvs_handle_t h;
  if (nvs_open(kNs, NVS_READONLY, &h) != ESP_OK) return false;
  size_t len = 0;
  bool ok = nvs_get_blob(h, "config", nullptr, &len) == ESP_OK && len > 0;
  if (ok) {
    json->assign(len, '\0');
    ok = nvs_get_blob(h, "config", &(*json)[0], &len) == ESP_OK;
  }
  nvs_close(h);
  return ok;
}

Status save_config(const std::string& json) {
  nvs_handle_t h;
  esp_err_t e = nvs_open(kNs, NVS_READWRITE, &h);
  if (e == ESP_OK) {
    e = nvs_set_blob(h, "config", json.data(), json.size());
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
  }
  if (e != ESP_OK) return Status::Error(err::kHwError, std::string("cannot store the config: ") + esp_err_to_name(e));
  return Status::Ok();
}

void erase_config() {
  nvs_handle_t h;
  if (nvs_open(kNs, NVS_READWRITE, &h) == ESP_OK) {
    nvs_erase_key(h, "config");
    nvs_commit(h);
    nvs_close(h);
  }
}

void erase_all() {
  nvs_handle_t h;
  if (nvs_open(kNs, NVS_READWRITE, &h) == ESP_OK) {
    nvs_erase_all(h);
    nvs_commit(h);
    nvs_close(h);
  }
}

}  // namespace wt::store
