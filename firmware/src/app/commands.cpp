#include "commands.hpp"

#include <cmath>
#include <cstring>
#include <string>

#include "catalog.hpp"
#include "clock.hpp"
#include "components.hpp"
#include "config_service.hpp"
#include "device.hpp"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "link.hpp"
#include "logfwd.hpp"
#include "net.hpp"
#include "node_status.hpp"
#include "ota.hpp"
#include "prov.hpp"
#include "sampler.hpp"
#include "store.hpp"
#include "timesync.hpp"

namespace wt::commands {
namespace {

const char* TAG = "cmd";
std::string g_server_name;  // name from welcome

// ---- argument helpers -------------------------------------------------------

// Reads an optional number in [lo, hi]; false (with *err) when present but invalid.
bool arg_num(const cJSON* args, const char* key, double def, double lo, double hi, double* out, std::string* err) {
  const cJSON* v = cJSON_GetObjectItemCaseSensitive(args, key);
  if (!v || cJSON_IsNull(v)) {
    *out = def;
    return true;
  }
  if (!cJSON_IsNumber(v) || v->valuedouble < lo || v->valuedouble > hi) {
    char b[96];
    std::snprintf(b, sizeof b, "%s must be a number between %g and %g", key, lo, hi);
    *err = b;
    return false;
  }
  *out = v->valuedouble;
  return true;
}

const char* arg_str(const cJSON* args, const char* key) {
  const cJSON* v = cJSON_GetObjectItemCaseSensitive(args, key);
  return cJSON_IsString(v) ? v->valuestring : nullptr;
}

Status invalid(const std::string& m) { return Status::Error(err::kInvalidArgs, m); }

void reboot_after(uint32_t ms) {
  static esp_timer_handle_t t = nullptr;
  if (!t) {
    esp_timer_create_args_t a = {};
    a.callback = [](void*) { components::restart("requested by the server"); };
    a.name = "reboot";
    esp_timer_create(&a, &t);
  }
  esp_timer_stop(t);
  esp_timer_start_once(t, int64_t(ms < 100 ? 100 : ms) * 1000);
}

bool reject_if_busy(const link::ReplyTo& re) {
  if (!ota::busy()) return false;
  link::reply_error(re, Status::Error(err::kBusy, "a firmware update is running"));
  return true;
}

// ---- operations -------------------------------------------------------------

cJSON* node_info() {
  cJSON* r = cJSON_CreateObject();
  cJSON_AddNumberToObject(r, "proto", 1);
  device::add_identity(r);
  cJSON* enc = cJSON_AddArrayToObject(r, "encodings");
  cJSON_AddItemToArray(enc, cJSON_CreateString("json"));
  cJSON_AddStringToObject(r, "catalog_hash", catalog_hash().c_str());
  std::string h = config_service::hash();
  if (h.empty())
    cJSON_AddNullToObject(r, "config_hash");
  else
    cJSON_AddStringToObject(r, "config_hash", h.c_str());
  cJSON_AddBoolToObject(r, "time_synced", timesync::synced());

  cJSON_AddNumberToObject(r, "uptime_s", double(clock::mono_us() / 1000000));
  cJSON_AddNumberToObject(r, "heap_free", heap_caps_get_free_size(MALLOC_CAP_DEFAULT));
  cJSON_AddNumberToObject(r, "heap_min", heap_caps_get_minimum_free_size(MALLOC_CAP_DEFAULT));
  cJSON_AddNumberToObject(r, "rssi", net::rssi());
  cJSON_AddStringToObject(r, "ip", net::ip().c_str());
  Provisioning p = link::provisioning();
  cJSON_AddStringToObject(r, "ssid", p.ssid.c_str());
  cJSON_AddStringToObject(r, "server", link::server().c_str());
  cJSON_AddBoolToObject(r, "adopted", link::adopted());
  cJSON_AddStringToObject(r, "name", g_server_name.c_str());
  cJSON_AddStringToObject(r, "log_level", logfwd::level());

  cJSON* t = cJSON_AddObjectToObject(r, "time");
  cJSON_AddStringToObject(t, "source", timesync::source());
  cJSON_AddNumberToObject(t, "last_offset_us", double(timesync::last_offset_us()));
  cJSON_AddNumberToObject(t, "last_sync_us", double(timesync::last_sync_unix_us()));
  cJSON_AddNumberToObject(t, "now_us", double(clock::unix_us()));

  cJSON* parts = cJSON_AddObjectToObject(r, "partitions");
  const esp_partition_t* boot = esp_ota_get_boot_partition();
  const esp_partition_t* next = esp_ota_get_next_update_partition(nullptr);
  cJSON_AddStringToObject(parts, "running", device::running_partition());
  cJSON_AddStringToObject(parts, "boot", boot ? boot->label : "");
  cJSON_AddStringToObject(parts, "next_update", next ? next->label : "");
  cJSON_AddStringToObject(parts, "ota_state", ota::image_state());
  if (next) cJSON_AddNumberToObject(parts, "slot_size", next->size);
  return r;
}

void op_reboot(const link::ReplyTo& re, const cJSON* args) {
  double delay;
  std::string e;
  if (!arg_num(args, "delay_ms", 500, 0, 60000, &delay, &e)) return link::reply_error(re, invalid(e));
  if (reject_if_busy(re)) return;
  link::reply_ok(re, nullptr);
  ESP_LOGW(TAG, "reboot requested by the server");
  reboot_after(uint32_t(delay));
}

void op_identify(const link::ReplyTo& re, const cJSON* args) {
  double s;
  std::string e;
  if (!arg_num(args, "seconds", 10, 0, 600, &s, &e)) return link::reply_error(re, invalid(e));
  status::identify(int(s));
  link::reply_ok(re, nullptr);
}

void op_factory_reset(const link::ReplyTo& re, const cJSON* args) {
  const cJSON* keep = cJSON_GetObjectItemCaseSensitive(args, "keep_provisioning");
  if (keep && !cJSON_IsBool(keep)) return link::reply_error(re, invalid("keep_provisioning must be true or false"));
  if (reject_if_busy(re)) return;
  bool keep_prov = !keep || cJSON_IsTrue(keep);
  config_service::clear();
  store::erase_all();
  if (!keep_prov) {
    Status s = prov::erase();
    if (!s.ok()) return link::reply_error(re, s);
  }
  cJSON* r = cJSON_CreateObject();
  cJSON_AddBoolToObject(r, "kept_provisioning", keep_prov);
  cJSON_AddBoolToObject(r, "rebooting", true);
  link::reply_ok(re, r);
  ESP_LOGW(TAG, "factory reset (%s provisioning), rebooting", keep_prov ? "keeping" : "erasing");
  reboot_after(500);
}

void op_catalog_get(const link::ReplyTo& re) {
  std::string r = "{\"catalog_hash\":\"" + catalog_hash() + "\",\"drivers\":" + catalog_json() + "}";
  link::reply_ok_raw(re, r);
}

void op_component_action(const link::ReplyTo& re, const cJSON* args) {
  const char* comp = arg_str(args, "component");
  const char* action = arg_str(args, "action");
  if (!comp || !action) return link::reply_error(re, invalid("component and action are required"));
  if (reject_if_busy(re)) return;
  const cJSON* a = cJSON_GetObjectItemCaseSensitive(args, "args");
  cJSON* result = cJSON_CreateObject();
  Status s = components::action(comp, action, a, result);
  if (!s.ok()) {
    cJSON_Delete(result);
    return link::reply_error(re, s);
  }
  ESP_LOGI(TAG, "action %s.%s done", comp, action);
  status::mark_dirty();
  link::reply_ok(re, result);
}

void op_wifi_set(const link::ReplyTo& re, const cJSON* args) {
  const char* ssid = arg_str(args, "ssid");
  const char* psk = arg_str(args, "psk");
  const char* server = arg_str(args, "server");
  if (!ssid || !*ssid || std::strlen(ssid) > 32) return link::reply_error(re, invalid("ssid must be 1-32 characters"));
  if (!psk) psk = "";
  if (*psk && (std::strlen(psk) < 8 || std::strlen(psk) > 63))
    return link::reply_error(re, invalid("psk must be empty (open network) or 8-63 characters"));
  if (server && std::strlen(server) > 64) return link::reply_error(re, invalid("server is too long"));
  if (reject_if_busy(re)) return;
  Provisioning cur = link::provisioning();
  Status s = prov::stage(ssid, psk, server && *server ? server : cur.server);
  if (!s.ok()) return link::reply_error(re, s);
  cJSON* r = cJSON_CreateObject();
  cJSON_AddNumberToObject(r, "revert_after_s", 60);
  link::reply_ok(re, r);
  ESP_LOGW(TAG, "switching to WiFi '%s'; reverting if the server is not reached within 60 s", ssid);
  link::use_staged_provisioning();
}

void op_log_level(const link::ReplyTo& re, const cJSON* args) {
  const char* level = arg_str(args, "level");
  if (!level || !logfwd::set_level(level))
    return link::reply_error(re, invalid("level must be one of: none, error, warn, info, debug"));
  cJSON* r = cJSON_CreateObject();
  cJSON_AddStringToObject(r, "level", logfwd::level());
  link::reply_ok(re, r);
}

void handle_cmd(const cJSON* msg, uint32_t conn) {
  const cJSON* idj = cJSON_GetObjectItemCaseSensitive(msg, "id");
  const cJSON* opj = cJSON_GetObjectItemCaseSensitive(msg, "op");
  const cJSON* args = cJSON_GetObjectItemCaseSensitive(msg, "args");
  if (!cJSON_IsNumber(idj)) return link::reply_error({NAN, conn}, invalid("cmd needs a numeric id"));
  const link::ReplyTo re{idj->valuedouble, conn};
  if (!cJSON_IsString(opj)) return link::reply_error(re, invalid("cmd needs an op"));
  if (args && !cJSON_IsObject(args) && !cJSON_IsNull(args)) return link::reply_error(re, invalid("args must be an object"));
  const std::string op = opj->valuestring;
  ESP_LOGD(TAG, "cmd %g %s", re.id, op.c_str());

  if (op == "node.info") return link::reply_ok(re, node_info());
  if (op == "node.reboot") return op_reboot(re, args);
  if (op == "node.identify") return op_identify(re, args);
  if (op == "node.factory_reset") return op_factory_reset(re, args);
  if (op == "config.get") return link::reply_ok(re, config_service::get_json());
  if (op == "config.set") {
    if (reject_if_busy(re)) return;
    link::set_adopted(true);  // only adopted nodes get configs
    return config_service::set_from_command(re, cJSON_GetObjectItemCaseSensitive(args, "config"));
  }
  if (op == "catalog.get") return op_catalog_get(re);
  if (op == "component.action") return op_component_action(re, args);
  if (op == "ota.start") return ota::start(re, args);
  if (op == "wifi.set") return op_wifi_set(re, args);
  if (op == "log.level") return op_log_level(re, args);
  link::reply_error(re, Status::Error(err::kUnsupported, "unknown op '" + op + "'"));
}

void handle_welcome(const cJSON* msg, uint32_t conn) {
  const cJSON* proto = cJSON_GetObjectItemCaseSensitive(msg, "proto");
  if (cJSON_IsNumber(proto) && proto->valueint != 1)
    ESP_LOGW(TAG, "server speaks protocol %d, this node 1", proto->valueint);
  bool adopted = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(msg, "adopted"));
  const char* name = arg_str(msg, "name");
  g_server_name = name ? name : "";
  const char* enc = arg_str(msg, "encoding");
  if (enc && std::strcmp(enc, "json") != 0) ESP_LOGW(TAG, "server asked for encoding '%s'; using json", enc);
  const cJSON* st = cJSON_GetObjectItemCaseSensitive(msg, "server_time_us");
  if (cJSON_IsNumber(st)) timesync::coarse_set(int64_t(st->valuedouble));

  ESP_LOGI(TAG, "welcome: %s%s%s", adopted ? "adopted" : "not adopted (new node)", g_server_name.empty() ? "" : ", name ",
           g_server_name.c_str());
  // Reset seq and drop older samples before the session is marked active, so
  // link_tx cannot send them meanwhile (begin_session may write to flash).
  sampler::session_start();
  if (!link::begin_session(adopted, conn)) return;  // that connection has closed meanwhile
  if (cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(msg, "need_catalog")))
    link::post_event_raw("catalog", "{\"catalog_hash\":\"" + catalog_hash() + "\",\"drivers\":" + catalog_json() + "}");
  const cJSON* cfg = cJSON_GetObjectItemCaseSensitive(msg, "config");
  if (cfg && !cJSON_IsNull(cfg)) config_service::set_from_welcome(cfg);
  status::mark_dirty();
}

}  // namespace

void handle(const cJSON* msg, uint32_t conn) {
  const cJSON* t = cJSON_GetObjectItemCaseSensitive(msg, "t");
  const char* type = cJSON_IsString(t) ? t->valuestring : "";
  if (!std::strcmp(type, "cmd")) return handle_cmd(msg, conn);
  if (!std::strcmp(type, "welcome")) return handle_welcome(msg, conn);
  const cJSON* id = cJSON_GetObjectItemCaseSensitive(msg, "id");
  link::reply_error({cJSON_IsNumber(id) ? id->valuedouble : NAN, conn},
                    Status::Error(err::kUnsupported, std::string("unknown message type '") + type + "'"));
}

}  // namespace wt::commands
