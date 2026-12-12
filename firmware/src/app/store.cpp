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

namespace {

bool load_blob(const char* key, std::string* out) {
  nvs_handle_t h;
  if (nvs_open(kNs, NVS_READONLY, &h) != ESP_OK) return false;
  size_t len = 0;
  bool ok = nvs_get_blob(h, key, nullptr, &len) == ESP_OK && len > 0;
  if (ok) {
    out->assign(len, '\0');
    ok = nvs_get_blob(h, key, &(*out)[0], &len) == ESP_OK;
  }
  nvs_close(h);
  return ok;
}

// "" erases the key.
esp_err_t save_blob(const char* key, const std::string& data) {
  nvs_handle_t h;
  esp_err_t e = nvs_open(kNs, NVS_READWRITE, &h);
  if (e == ESP_OK) {
    if (data.empty()) {
      e = nvs_erase_key(h, key);
      if (e == ESP_ERR_NVS_NOT_FOUND) e = ESP_OK;
    } else {
      e = nvs_set_blob(h, key, data.data(), data.size());
    }
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
  }
  return e;
}

}  // namespace

bool load_config(std::string* json) { return load_blob("config", json); }

Status save_config(const std::string& json) {
  esp_err_t e = save_blob("config", json);
  if (e != ESP_OK) return Status::Error(err::kHwError, std::string("cannot store the config: ") + esp_err_to_name(e));
  return Status::Ok();
}

bool load_dac_list(std::string* json) { return load_blob("dac_zero", json); }

Status save_dac_list(const std::string& json) {
  esp_err_t e = save_blob("dac_zero", json);
  if (e != ESP_OK)
    return Status::Error(err::kHwError, std::string("cannot store the GP8403 outputs still to set to 0 V: ") +
                                            esp_err_to_name(e));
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
  std::string dacs;
  bool keep = load_dac_list(&dacs);  // outputs that may still give a voltage stay listed
  nvs_handle_t h;
  if (nvs_open(kNs, NVS_READWRITE, &h) == ESP_OK) {
    nvs_erase_all(h);
    nvs_commit(h);
    nvs_close(h);
  }
  if (keep) save_dac_list(dacs);
}

}  // namespace wt::store
