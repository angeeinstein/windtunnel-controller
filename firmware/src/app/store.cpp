#include "store.hpp"

#include <cmath>
#include <mutex>

#include "cJSON.h"
#include "esp_log.h"
#include "nvs.h"
#include "nvs_flash.h"

namespace wt::store {
namespace {

const char* TAG = "store";
constexpr const char* kNs = "wt";
std::mutex g_mu;
cJSON* g_offsets = nullptr;  // cached, guarded by g_mu

void load_offsets_locked() {
  if (g_offsets) return;
  nvs_handle_t h;
  if (nvs_open(kNs, NVS_READONLY, &h) == ESP_OK) {
    size_t len = 0;
    if (nvs_get_str(h, "offsets", nullptr, &len) == ESP_OK && len > 0) {
      std::string s(len, '\0');
      if (nvs_get_str(h, "offsets", &s[0], &len) == ESP_OK) g_offsets = cJSON_Parse(s.c_str());
    }
    nvs_close(h);
  }
  if (!cJSON_IsObject(g_offsets)) {
    cJSON_Delete(g_offsets);
    g_offsets = cJSON_CreateObject();
  }
}

Status save_offsets_locked() {
  char* s = cJSON_PrintUnformatted(g_offsets);
  if (!s) return Status::Error(err::kHwError, "out of memory");
  nvs_handle_t h;
  esp_err_t e = nvs_open(kNs, NVS_READWRITE, &h);
  if (e == ESP_OK) {
    e = nvs_set_str(h, "offsets", s);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
  }
  cJSON_free(s);
  if (e != ESP_OK) return Status::Error(err::kHwError, std::string("NVS: ") + esp_err_to_name(e));
  return Status::Ok();
}

}  // namespace

void init() {
  esp_err_t e = nvs_flash_init();
  if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    // Only config and offsets live here; the server pushes the config again.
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

float offset(const std::string& component, const char* key, float def) {
  std::lock_guard<std::mutex> l(g_mu);
  load_offsets_locked();
  const cJSON* c = cJSON_GetObjectItemCaseSensitive(g_offsets, component.c_str());
  const cJSON* v = cJSON_GetObjectItemCaseSensitive(c, key);
  return cJSON_IsNumber(v) ? static_cast<float>(v->valuedouble) : def;
}

Status set_offset(const std::string& component, const char* key, float value) {
  std::lock_guard<std::mutex> l(g_mu);
  load_offsets_locked();
  cJSON* c = cJSON_GetObjectItemCaseSensitive(g_offsets, component.c_str());
  if (!c) c = cJSON_AddObjectToObject(g_offsets, component.c_str());
  cJSON_DeleteItemFromObjectCaseSensitive(c, key);
  if (std::isfinite(value)) cJSON_AddNumberToObject(c, key, value);
  if (!c->child) cJSON_DeleteItemFromObjectCaseSensitive(g_offsets, component.c_str());
  return save_offsets_locked();
}

void keep_offsets_of(const std::vector<std::string>& ids) {
  std::lock_guard<std::mutex> l(g_mu);
  load_offsets_locked();
  bool changed = false;
  for (cJSON* c = g_offsets->child; c;) {
    cJSON* next = c->next;
    bool keep = false;
    for (const auto& id : ids)
      if (id == c->string) keep = true;
    if (!keep) {
      cJSON_Delete(cJSON_DetachItemViaPointer(g_offsets, c));
      changed = true;
    }
    c = next;
  }
  if (changed) save_offsets_locked();
}

void erase_all() {
  std::lock_guard<std::mutex> l(g_mu);
  nvs_handle_t h;
  if (nvs_open(kNs, NVS_READWRITE, &h) == ESP_OK) {
    nvs_erase_all(h);
    nvs_commit(h);
    nvs_close(h);
  }
  cJSON_Delete(g_offsets);
  g_offsets = nullptr;
}

}  // namespace wt::store
