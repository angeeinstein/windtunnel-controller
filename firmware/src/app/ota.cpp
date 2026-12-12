#include "ota.hpp"

#include <atomic>
#include <cctype>
#include <cstring>
#include <string>

#include "components.hpp"
#include "esp_http_client.h"
#include "esp_https_ota.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "link.hpp"
#include "mbedtls/sha256.h"
#include "node_status.hpp"
#include "status.hpp"
#include "tasks.hpp"

namespace wt::ota {
namespace {

const char* TAG = "ota";
// A new image is confirmed once it has kept a session with the server for
// 45 s without a restart; if that has not happened 150 s after boot, it
// reboots and the bootloader rolls back. (The backend waits 240 s for the
// node to come back after an update.)
constexpr int64_t kStableSessionUs = 45LL * 1000000;
constexpr int64_t kConfirmLimitUs = 150LL * 1000000;
std::atomic<bool> g_busy{false};
esp_timer_handle_t g_confirm_timer = nullptr;  // runs once a second while the image is unconfirmed
int64_t g_session_since = 0;                   // mono time the current session began, 0: none (timer only)

void confirm_tick(void*) {
  int64_t now = esp_timer_get_time();
  if (!link::in_session()) {
    g_session_since = 0;
  } else if (g_session_since == 0) {
    g_session_since = now;
  } else if (now - g_session_since >= kStableSessionUs) {
    esp_timer_stop(g_confirm_timer);
    esp_err_t e = esp_ota_mark_app_valid_cancel_rollback();
    if (e == ESP_OK)
      ESP_LOGI(TAG, "new firmware confirmed after %d s with the server", int(kStableSessionUs / 1000000));
    else
      ESP_LOGE(TAG, "cannot confirm the new firmware: %s", esp_err_to_name(e));
    status::mark_dirty();  // state.ota
    return;
  }
  if (now >= kConfirmLimitUs) {
    ESP_LOGE(TAG, "no stable session with the server within %d s: rebooting to roll back",
             int(kConfirmLimitUs / 1000000));
    esp_timer_stop(g_confirm_timer);
    components::restart("rolling the update back");
  }
}

struct Job {
  link::ReplyTo re;  // the reply comes minutes later, maybe after a reconnect
  std::string url, sha256, version;
  int size;
};

void progress(const char* state, int bytes, int size, const char* msg = nullptr) {
  cJSON* d = cJSON_CreateObject();
  cJSON_AddStringToObject(d, "state", state);
  cJSON_AddNumberToObject(d, "bytes", bytes);
  cJSON_AddNumberToObject(d, "size", size);
  cJSON_AddNumberToObject(d, "pct", size > 0 ? (bytes * 100LL) / size : 0);
  if (msg) cJSON_AddStringToObject(d, "msg", msg);
  link::post_event("ota.progress", d);
}

// SHA-256 of the first `size` bytes written to the partition.
std::string partition_sha256(const esp_partition_t* part, int size) {
  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);
  mbedtls_sha256_starts(&ctx, 0);
  static uint8_t buf[4096];
  for (int off = 0; off < size;) {
    int n = size - off < int(sizeof buf) ? size - off : int(sizeof buf);
    if (esp_partition_read(part, off, buf, n) != ESP_OK) {
      mbedtls_sha256_free(&ctx);
      return "";
    }
    mbedtls_sha256_update(&ctx, buf, n);
    off += n;
  }
  uint8_t d[32];
  mbedtls_sha256_finish(&ctx, d);
  mbedtls_sha256_free(&ctx);
  static const char* hex = "0123456789abcdef";
  std::string out(64, '0');
  for (int i = 0; i < 32; ++i) {
    out[2 * i] = hex[d[i] >> 4];
    out[2 * i + 1] = hex[d[i] & 15];
  }
  return out;
}

Status run(const Job& j, esp_https_ota_handle_t* handle) {
  esp_http_client_config_t http = {};
  http.url = j.url.c_str();
  http.timeout_ms = 10000;
  http.keep_alive_enable = true;
  http.buffer_size = 4096;
  esp_https_ota_config_t cfg = {};
  cfg.http_config = &http;
  esp_err_t e = esp_https_ota_begin(&cfg, handle);
  if (e != ESP_OK) {
    *handle = nullptr;
    return Status::Error(err::kHwError, std::string("cannot download the image: ") + esp_err_to_name(e));
  }
  int total = esp_https_ota_get_image_size(*handle);
  if (total >= 0 && total != j.size)
    return Status::Error(err::kInvalidArgs, "server reports " + std::to_string(total) + " bytes, expected " +
                                                std::to_string(j.size));
  int last_pct = -1;
  int64_t last_event = 0;
  for (;;) {
    e = esp_https_ota_perform(*handle);
    if (e != ESP_ERR_HTTPS_OTA_IN_PROGRESS) break;
    int read = esp_https_ota_get_image_len_read(*handle);
    int pct = int(read * 100LL / j.size);
    int64_t now = esp_timer_get_time();
    if (pct >= last_pct + 5 || now - last_event > 2000000) {
      last_pct = pct;
      last_event = now;
      progress("download", read, j.size);
    }
  }
  if (e != ESP_OK) return Status::Error(err::kHwError, std::string("download failed: ") + esp_err_to_name(e));
  if (!esp_https_ota_is_complete_data_received(*handle))
    return Status::Error(err::kHwError, "download incomplete");
  int read = esp_https_ota_get_image_len_read(*handle);
  if (read != j.size)
    return Status::Error(err::kInvalidArgs, "image has " + std::to_string(read) + " bytes, expected " + std::to_string(j.size));

  progress("verify", read, j.size);
  std::string got = partition_sha256(esp_ota_get_next_update_partition(nullptr), j.size);
  if (got != j.sha256) return Status::Error(err::kInvalidArgs, "sha256 mismatch: image has " + got);
  e = esp_https_ota_finish(*handle);
  *handle = nullptr;
  if (e != ESP_OK) return Status::Error(err::kHwError, std::string("image rejected: ") + esp_err_to_name(e));
  return Status::Ok();
}

void task(void* arg) {
  Job* j = static_cast<Job*>(arg);
  ESP_LOGW(TAG, "updating to %s from %s (%d bytes)", j->version.c_str(), j->url.c_str(), j->size);
  progress("start", 0, j->size);
  esp_https_ota_handle_t h = nullptr;
  Status s = run(*j, &h);
  if (h) esp_https_ota_abort(h);
  if (!s.ok()) {
    ESP_LOGE(TAG, "update failed: %s", s.msg.c_str());
    progress("error", 0, j->size, s.msg.c_str());
    link::reply_error(j->re, s);
    g_busy = false;
  } else {
    progress("done", j->size, j->size);
    cJSON* r = cJSON_CreateObject();
    cJSON_AddStringToObject(r, "version", j->version.c_str());
    cJSON_AddNumberToObject(r, "bytes", j->size);
    cJSON_AddBoolToObject(r, "rebooting", true);
    link::reply_ok(j->re, r);
    ESP_LOGW(TAG, "update written and verified, rebooting");
    vTaskDelay(pdMS_TO_TICKS(1000));  // let the reply and event go out
    components::restart("firmware update");
  }
  delete j;
  vTaskDelete(nullptr);
}

bool is_hex64(const std::string& s) {
  if (s.size() != 64) return false;
  for (char c : s)
    if (!std::isxdigit(static_cast<unsigned char>(c))) return false;
  return true;
}

}  // namespace

void boot_check() {
  esp_ota_img_states_t st;
  if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &st) != ESP_OK || st != ESP_OTA_IMG_PENDING_VERIFY)
    return;
  ESP_LOGW(TAG, "new firmware: it is confirmed after %d s with the server, or rolled back if that has not "
           "happened %d s after start",
           int(kStableSessionUs / 1000000), int(kConfirmLimitUs / 1000000));
  esp_timer_create_args_t a = {};
  a.callback = confirm_tick;
  a.name = "ota_confirm";
  esp_timer_create(&a, &g_confirm_timer);
  esp_timer_start_periodic(g_confirm_timer, 1000000);
}

bool busy() { return g_busy; }

const char* image_state() {
  esp_ota_img_states_t st;
  if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &st) != ESP_OK) return "unknown";
  switch (st) {
    case ESP_OTA_IMG_NEW: return "new";
    case ESP_OTA_IMG_PENDING_VERIFY: return "pending_verify";
    case ESP_OTA_IMG_VALID: return "valid";
    case ESP_OTA_IMG_INVALID: return "invalid";
    case ESP_OTA_IMG_ABORTED: return "aborted";
    default: return "undefined";
  }
}

void start(const link::ReplyTo& re, const cJSON* args) {
  const cJSON* url = cJSON_GetObjectItemCaseSensitive(args, "url");
  const cJSON* sha = cJSON_GetObjectItemCaseSensitive(args, "sha256");
  const cJSON* size = cJSON_GetObjectItemCaseSensitive(args, "size");
  const cJSON* ver = cJSON_GetObjectItemCaseSensitive(args, "version");
  if (!cJSON_IsString(url) || !cJSON_IsString(sha) || !cJSON_IsNumber(size))
    return link::reply_error(re, Status::Error(err::kInvalidArgs, "url, sha256 and size are required"));
  Job* j = new Job;
  j->re = re;
  j->url = url->valuestring;
  j->sha256 = sha->valuestring;
  if (j->sha256.rfind("sha256:", 0) == 0) j->sha256.erase(0, 7);
  for (char& c : j->sha256) c = char(std::tolower(static_cast<unsigned char>(c)));
  j->size = size->valueint;
  j->version = cJSON_IsString(ver) ? ver->valuestring : "";
  if (j->url.rfind("/", 0) == 0) {  // path on the current server
    std::string srv = link::server();
    j->url = "http://" + (srv.size() > 3 && srv.compare(srv.size() - 3, 3, ":80") == 0 ? srv.substr(0, srv.size() - 3) : srv) + j->url;
  }
  const esp_partition_t* slot = esp_ota_get_next_update_partition(nullptr);
  Status bad;
  if (j->url.rfind("http://", 0) != 0 && j->url.rfind("https://", 0) != 0)
    bad = Status::Error(err::kInvalidArgs, "url must be http://… or a path on the server");
  else if (!is_hex64(j->sha256))
    bad = Status::Error(err::kInvalidArgs, "sha256 must be 64 hex digits");
  else if (!slot)
    bad = Status::Error(err::kHwError, "no OTA slot");
  else if (std::strcmp(image_state(), "pending_verify") == 0)
    bad = Status::Error(err::kBusy, "the last update is not confirmed yet (after 45 s with the server): try again then");
  else if (size->valuedouble <= 0 || size->valuedouble > slot->size)
    bad = Status::Error(err::kInvalidArgs, "size must be 1.." + std::to_string(slot->size) + " bytes");
  else if (g_busy.exchange(true))
    bad = Status::Error(err::kBusy, "an update is already running");
  if (!bad.ok()) {
    delete j;
    return link::reply_error(re, bad);
  }
  if (xTaskCreatePinnedToCore(task, "ota", 8192, j, tasks::kPrioOta, nullptr, tasks::kCoreNet) != pdPASS) {
    g_busy = false;
    delete j;
    link::reply_error(re, Status::Error(err::kHwError, "cannot start the update task"));
  }
}

}  // namespace wt::ota
