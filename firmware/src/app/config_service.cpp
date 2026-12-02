#include "config_service.hpp"

#include <mutex>

#include "canonical_json.hpp"
#include "components.hpp"
#include "config.hpp"
#include "esp_log.h"
#include "link.hpp"
#include "node_status.hpp"
#include "sha256.hpp"
#include "store.hpp"

namespace wt::config_service {
namespace {

const char* TAG = "config";
std::mutex g_mu;
std::string g_canonical;  // "" = no config
std::string g_hash;
std::string g_name;
uint32_t g_batch_ms = 100;

struct Outcome {
  Status status;
  std::vector<Issue> errors, warnings;
  std::string hash;
  bool changed = false;
};

ValidateOptions options() {
  ValidateOptions o;
  o.status_led_gpio = status::led_gpio();
  return o;
}

Outcome apply(const cJSON* cfg) {
  Outcome out;
  ValidationResult v = validate_config(cfg, options());
  out.errors = v.errors;
  out.warnings = v.warnings;
  if (!v.ok()) {
    out.status = Status::Error(err::kInvalidConfig, issues_summary(v.errors));
    return out;
  }
  std::string canon = json::canonical(cfg);
  if (canon.size() > kMaxConfigBytes) {
    out.status = Status::Error(err::kInvalidConfig, "config is larger than " + std::to_string(kMaxConfigBytes) + " bytes");
    return out;
  }
  out.hash = "sha256:" + sha256_hex(canon);
  if (out.hash == hash()) return out;  // unchanged: keep running as is

  // Apply first, then store: a config that crashes the node is not kept.
  components::apply(v.config);
  Status s = store::save_config(canon);
  if (!s.ok()) ESP_LOGE(TAG, "%s", s.msg.c_str());
  {
    std::lock_guard<std::mutex> l(g_mu);
    g_canonical = canon;
    g_hash = out.hash;
    g_name = v.config.name;
    g_batch_ms = v.config.batch_ms;
  }
  out.changed = true;
  ESP_LOGI(TAG, "config applied: %s", out.hash.c_str());
  for (const auto& w : out.warnings)
    ESP_LOGW(TAG, "%s %s: %s", w.component.c_str(), w.field.c_str(), w.msg.c_str());
  status::mark_dirty();
  return out;
}

// {"config_hash", "changed", "warnings", "components"}
cJSON* result_json(const Outcome& o) {
  cJSON* r = cJSON_CreateObject();
  cJSON_AddStringToObject(r, "config_hash", o.hash.c_str());
  cJSON_AddBoolToObject(r, "changed", o.changed);
  cJSON_AddItemToObject(r, "warnings", issues_to_json(o.warnings));
  cJSON_AddItemToObject(r, "components", components::status_json());
  return r;
}

void emit_applied(const Outcome& o) {
  cJSON* d;
  if (o.status.ok()) {
    d = result_json(o);
    cJSON_AddBoolToObject(d, "ok", true);
  } else {
    d = cJSON_CreateObject();
    cJSON_AddBoolToObject(d, "ok", false);
    cJSON* e = cJSON_AddObjectToObject(d, "error");
    cJSON_AddStringToObject(e, "code", o.status.code);
    cJSON_AddStringToObject(e, "msg", o.status.msg.c_str());
    cJSON_AddItemToObject(e, "details", issues_to_json(o.errors));
  }
  link::post_event("config.applied", d);
}

}  // namespace

void boot() {
  std::string stored;
  if (!store::load_config(&stored)) {
    ESP_LOGI(TAG, "no stored config; waiting for one from the server");
    return;
  }
  cJSON* cfg = cJSON_ParseWithLength(stored.data(), stored.size());
  ValidationResult v = validate_config(cfg, options());
  if (!cfg || !v.ok()) {
    // E.g. after a firmware update changed a driver. Report no config so
    // the server sends it again and sees the validation errors.
    ESP_LOGE(TAG, "stored config is no longer valid (%s); not applied",
             cfg ? issues_summary(v.errors).c_str() : "not JSON");
    cJSON_Delete(cfg);
    return;
  }
  cJSON_Delete(cfg);
  components::apply(v.config);
  std::lock_guard<std::mutex> l(g_mu);
  g_canonical = stored;
  g_hash = "sha256:" + sha256_hex(stored);
  g_name = v.config.name;
  g_batch_ms = v.config.batch_ms;
  ESP_LOGI(TAG, "stored config applied: %s", g_hash.c_str());
}

std::string hash() {
  std::lock_guard<std::mutex> l(g_mu);
  return g_hash;
}

uint32_t batch_ms() {
  std::lock_guard<std::mutex> l(g_mu);
  return g_batch_ms;
}

std::string name() {
  std::lock_guard<std::mutex> l(g_mu);
  return g_name;
}

void set_from_command(const link::ReplyTo& re, const cJSON* config) {
  if (!cJSON_IsObject(config)) {
    link::reply_error(re, Status::Error(err::kInvalidArgs, "args.config must be an object"));
    return;
  }
  Outcome o = apply(config);
  if (!o.status.ok()) {
    link::reply_error(re, o.status, issues_to_json(o.errors));
  } else {
    link::reply_ok(re, result_json(o));
  }
  if (o.changed || !o.status.ok()) emit_applied(o);
}

void set_from_welcome(const cJSON* config) { emit_applied(apply(config)); }

cJSON* get_json() {
  cJSON* r = cJSON_CreateObject();
  std::lock_guard<std::mutex> l(g_mu);
  if (g_canonical.empty()) {
    cJSON_AddNullToObject(r, "config");
    cJSON_AddNullToObject(r, "config_hash");
  } else {
    cJSON_AddItemToObject(r, "config", cJSON_Parse(g_canonical.c_str()));
    cJSON_AddStringToObject(r, "config_hash", g_hash.c_str());
  }
  return r;
}

void clear() {
  components::stop_all();
  store::erase_config();
  std::lock_guard<std::mutex> l(g_mu);
  g_canonical.clear();
  g_hash.clear();
  g_name.clear();
}

}  // namespace wt::config_service
