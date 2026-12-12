#include "config_service.hpp"

#include <cstring>
#include <mutex>
#include <vector>

#include "canonical_json.hpp"
#include "components.hpp"
#include "config.hpp"
#include "device.hpp"
#include "driver.hpp"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "gp8403.hpp"
#include "i2c_bus.hpp"
#include "link.hpp"
#include "node_status.hpp"
#include "safe_mode.hpp"
#include "sha256.hpp"
#include "store.hpp"
#include "ws2812.hpp"

namespace wt::config_service {
namespace {

// After a crash the CPU restarts, but the LED PWM (servo pulses) and the GPIO
// outputs keep running: esp_restart resets only a few peripherals. Every pin
// the stored config names is released at boot, before anything else, so a
// servo stops pulsing and an output goes off until a component takes the pin
// again (and stays off in safe mode, or when the stored config is invalid).
// RGB LEDs (rgb_led) keep their colour without data instead: they are sent
// black, and their data line is left low.
// The status LED took its pin over already (status::init): when the stored
// config names that pin too, the LED lets go of it first (a colour LED is
// darkened), so the LED's blinking never drives what a component wired there.
void release_config_pins(const cJSON* cfg) {
  const cJSON* comps = cJSON_GetObjectItemCaseSensitive(cfg, "components");
  const cJSON* c;
  cJSON_ArrayForEach(c, comps) {
    const cJSON* drv = cJSON_GetObjectItemCaseSensitive(c, "driver");
    bool leds = cJSON_IsString(drv) && std::strcmp(drv->valuestring, "rgb_led") == 0;
    const cJSON* count = cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(c, "params"), "count");
    int n = cJSON_IsNumber(count) ? int(count->valuedouble) : 1;
    const cJSON* pin;
    cJSON_ArrayForEach(pin, cJSON_GetObjectItemCaseSensitive(c, "pins")) {
      if (!cJSON_IsNumber(pin)) continue;
      int gpio = int(pin->valuedouble);
      if (!GPIO_IS_VALID_GPIO(gpio)) continue;
      if (gpio == status::led_gpio()) status::led_claimed_by_config(true);
      if (leds)
        ws2812::switch_off(gpio, n < 1 ? 1 : n > 300 ? 300 : n);
      else
        release_pin(gpio);
    }
  }
}

const char* TAG = "config";

// A GP8403 (0-10 V output, e.g. the fan drive's setpoint) keeps its last
// voltage while the node restarts: the I2C chip is not reset with the CPU.
// So every GP8403 output the stored config names is set to 0 V at every
// boot, before the config is checked (and also when it is then not applied:
// safe mode, a config this firmware refuses); the component, once running,
// sets its own `initial`. Outputs that a new config no longer names are set
// to 0 V before it is stored (apply), as no boot would reach them then.
// Only the output's value is written, never the range or the chip's
// non-volatile store. Each bus gets kDacBusBudgetUs: every output is tried
// once, and once more if the first try failed and there is time left; an
// output reached only after the time is used up (a stuck bus times out
// every write) is skipped, so a bus never holds up the boot for long.
constexpr int64_t kDacBusBudgetUs = 100000;

// Returns the outputs it could not set (failed, skipped, no bus).
std::vector<gp8403::BootBus> zero_dac_outputs(const std::vector<gp8403::BootBus>& buses, const char* when) {
  int64_t start = esp_timer_get_time();
  std::vector<gp8403::BootBus> failed;
  for (const gp8403::BootBus& b : buses) {
    int64_t bus_start = esp_timer_get_time();
    gp8403::BootBus bad = b;
    bad.outputs.clear();
    // A bus on the status LED's pin: the LED lets go of it first. The next
    // config applied gives it back unless the config uses that pin.
    if (b.sda == status::led_gpio() || b.scl == status::led_gpio()) status::led_claimed_by_config(true);
    i2c_master_bus_config_t bc = {};
    bc.i2c_port = -1;
    bc.sda_io_num = static_cast<gpio_num_t>(b.sda);
    bc.scl_io_num = static_cast<gpio_num_t>(b.scl);
    bc.clk_source = I2C_CLK_SRC_DEFAULT;
    bc.glitch_ignore_cnt = 7;
    bc.flags.enable_internal_pullup = b.pullup;
    i2c_master_bus_handle_t bus = nullptr;
    esp_err_t e = i2c_new_master_bus(&bc, &bus);
    if (e != ESP_OK) {
      ESP_LOGE(TAG, "%s: GP8403 outputs on SDA %d / SCL %d not set to 0 V: no I2C bus (%s)", when, b.sda, b.scl,
               esp_err_to_name(e));
      failed.push_back(b);
      continue;
    }
    for (const gp8403::BootOutput& o : b.outputs) {
      if (esp_timer_get_time() - bus_start > kDacBusBudgetUs) {
        ESP_LOGE(TAG, "%s: GP8403 at 0x%02x, output %d (SDA %d / SCL %d) skipped: the bus used up its %d ms "
                 "(stuck?); it keeps its voltage",
                 when, unsigned(o.address), o.output, b.sda, b.scl, int(kDacBusBudgetUs / 1000));
        bad.outputs.push_back(o);
        continue;
      }
      i2c_device_config_t dc = {};
      dc.dev_addr_length = I2C_ADDR_BIT_LEN_7;
      dc.device_address = o.address;
      dc.scl_speed_hz = b.freq_hz;
      i2c_master_dev_handle_t dev = nullptr;
      e = i2c_master_bus_add_device(bus, &dc, &dev);
      if (e == ESP_OK) {
        uint8_t w[3];
        gp8403::output_bytes(o.output, 0, w);
        int timeout = i2c_timeout_ms(b.freq_hz, sizeof w + 1);
        e = i2c_master_transmit(dev, w, sizeof w, timeout);
        if (e != ESP_OK && esp_timer_get_time() - bus_start <= kDacBusBudgetUs)
          e = i2c_master_transmit(dev, w, sizeof w, timeout);
        i2c_master_bus_rm_device(dev);
      }
      if (e == ESP_OK)
        ESP_LOGI(TAG, "%s: GP8403 at 0x%02x, output %d: 0 V", when, unsigned(o.address), o.output);
      else {
        ESP_LOGE(TAG, "%s: GP8403 at 0x%02x, output %d (SDA %d / SCL %d): could not set 0 V (%s); it keeps its "
                 "voltage",
                 when, unsigned(o.address), o.output, b.sda, b.scl, esp_err_to_name(e));
        bad.outputs.push_back(o);
      }
    }
    i2c_del_master_bus(bus);
    release_pin(b.sda);
    release_pin(b.scl);
    if (!bad.outputs.empty()) failed.push_back(bad);
  }
  if (!buses.empty())
    ESP_LOGI(TAG, "%s: GP8403 outputs done %lld ms after start (took %lld ms)", when,
             static_cast<long long>(esp_timer_get_time() / 1000),
             static_cast<long long>((esp_timer_get_time() - start) / 1000));
  return failed;
}

std::mutex g_mu;
std::string g_canonical;  // "" = no config
std::string g_hash;
std::string g_name;
uint32_t g_batch_ms = 100;
std::vector<Issue> g_warnings;  // the remarks of the config it runs, reported in hello
// GP8403 outputs that no config names any more and whose 0 V write failed
// (store "dac_zero", gp8403::still_to_zero): tried again at every boot and
// config change, and reported as config warnings meanwhile.
std::vector<gp8403::BootBus> g_dac_list;

std::vector<gp8403::BootBus> dac_list() {
  std::lock_guard<std::mutex> l(g_mu);
  return g_dac_list;
}

// Stores the list (only when it changed).
void set_dac_list(const std::vector<gp8403::BootBus>& next) {
  std::string text = gp8403::list_json(next);
  {
    std::lock_guard<std::mutex> l(g_mu);
    if (text == gp8403::list_json(g_dac_list)) return;
    g_dac_list = next;
  }
  Status s = store::save_dac_list(text);
  if (!s.ok()) ESP_LOGE(TAG, "%s", s.msg.c_str());
  if (next.empty())
    ESP_LOGI(TAG, "no GP8403 output is left to set to 0 V");
  else
    ESP_LOGW(TAG, "GP8403 outputs still to set to 0 V: %s", text.c_str());
  status::mark_dirty();
}

// The config's remarks, and one for each output still to set to 0 V.
std::vector<Issue> with_dac_warnings(std::vector<Issue> w) {
  for (const gp8403::BootBus& b : dac_list())
    for (const gp8403::BootOutput& o : b.outputs) w.push_back({"", "components", gp8403::not_zeroed_msg(b, o)});
  return w;
}

// 0 V for outputs no config will name any more: through their running
// component, or a bus of our own. Returns those it could not set.
std::vector<gp8403::BootBus> zero_unnamed(const std::vector<gp8403::BootBus>& outs, const char* when) {
  if (outs.empty()) return {};
  std::vector<gp8403::BootBus> failed;
  std::vector<gp8403::BootBus> own = components::off_removed_dacs(outs, &failed);
  return gp8403::merge_outputs(failed, zero_dac_outputs(own, when));
}

std::vector<gp8403::BootBus> outputs_of(const std::string& canonical) {
  cJSON* c = canonical.empty() ? nullptr : cJSON_ParseWithLength(canonical.data(), canonical.size());
  std::vector<gp8403::BootBus> v = gp8403::boot_outputs(c, device::chip());
  cJSON_Delete(c);
  return v;
}

struct Outcome {
  Status status;
  std::vector<Issue> errors, warnings;
  std::string hash;
  bool changed = false;
};

ValidateOptions options() { return ValidateOptions{device::chip(), status::led_gpio(), status::led_uses_rmt()}; }

// `retry`: config.set, where the operator may send the stored config again
// to try it once more in safe mode.
Outcome apply(const cJSON* cfg, bool retry) {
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
  // Unchanged: keep running as is. In safe mode nothing runs, and a
  // config.set with the same config is the operator retrying it, so it is
  // applied. The same config in welcome is not (the server should not send
  // it there; if it does, it must not restart the crash loop).
  if (out.hash == hash() && !(retry && safe_mode::active())) return out;

  // Store first, then apply: a config that crashes the node, even while it
  // is being applied, is then the one the node boots with, so the boot-loop
  // guard counts its crashes and stops them in safe mode, and the node
  // reports its hash, so the server does not send it again and again.
  // GP8403 outputs the stored config names but this one does not, and those
  // still listed from before: 0 V before it is stored. Those that fail are
  // listed before the config is stored, so no output is ever left that
  // nothing reaches; the listed ones this config names stay listed until it
  // is stored.
  std::string before;
  {
    std::lock_guard<std::mutex> l(g_mu);
    before = g_canonical;
  }
  std::vector<gp8403::BootBus> named = gp8403::boot_outputs(cfg, device::chip());
  std::vector<gp8403::BootBus> list = dac_list();
  std::vector<gp8403::BootBus> failed =
      zero_unnamed(gp8403::merge_outputs(gp8403::removed_outputs(outputs_of(before), named),
                                         gp8403::removed_outputs(list, named)),
                   "new config");
  set_dac_list(gp8403::merge_outputs(gp8403::common_outputs(list, named), failed));

  Status s = store::save_config(canon);
  if (!s.ok()) {
    // Not stored, not applied: a config the node would not boot with could
    // crash it in a loop the boot-loop guard never sees (the node would boot
    // the old config, report the old hash and get this one sent again).
    ESP_LOGE(TAG, "%s", s.msg.c_str());
    out.status = Status::Error(s.code, "the config could not be stored: " + s.msg);
    return out;
  }
  set_dac_list(failed);  // stored: the listed outputs it names are its components' now
  safe_mode::config_applied();
  components::apply(v.config);
  {
    std::lock_guard<std::mutex> l(g_mu);
    g_canonical = canon;
    g_hash = out.hash;
    g_name = v.config.name;
    g_batch_ms = v.config.batch_ms;
    g_warnings = v.warnings;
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
  cJSON_AddItemToObject(r, "warnings", issues_to_json(with_dac_warnings(o.warnings)));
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
  std::string stored, listed;
  bool have = store::load_config(&stored);
  cJSON* cfg = have ? cJSON_ParseWithLength(stored.data(), stored.size()) : nullptr;
  if (cfg) release_config_pins(cfg);
  // 0 V for every GP8403 output the stored config names and every one still
  // listed (g_dac_list); a listed one set now, or named by the stored config
  // (its component sets it), leaves the list.
  std::vector<gp8403::BootBus> list;
  if (store::load_dac_list(&listed)) list = gp8403::list_from_json(listed, device::chip());
  {
    std::lock_guard<std::mutex> l(g_mu);
    g_dac_list = list;
  }
  std::vector<gp8403::BootBus> named = gp8403::boot_outputs(cfg, device::chip());
  std::vector<gp8403::BootBus> failed = zero_dac_outputs(gp8403::merge_outputs(named, list), "boot");
  set_dac_list(gp8403::still_to_zero(list, failed, named));
  if (!have) {
    ESP_LOGI(TAG, "no stored config; waiting for one from the server");
    return;
  }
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
  // In safe mode the stored config is reported (hash, config.get) as the
  // node's config but not applied: the server then does not push the same
  // config straight back, and the operator can fix it (README "Safe mode").
  bool safe = safe_mode::boot_loop();
  if (safe)
    safe_mode::enter();
  else
    components::apply(v.config);
  std::lock_guard<std::mutex> l(g_mu);
  g_canonical = stored;
  g_hash = "sha256:" + sha256_hex(stored);
  g_name = v.config.name;
  g_batch_ms = v.config.batch_ms;
  g_warnings = v.warnings;
  if (safe)
    ESP_LOGE(TAG, "stored config kept but not applied (safe mode): %s", g_hash.c_str());
  else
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
  Outcome o = apply(config, true);
  if (!o.status.ok()) {
    link::reply_error(re, o.status, issues_to_json(o.errors));
  } else {
    link::reply_ok(re, result_json(o));
  }
  if (o.changed || !o.status.ok()) emit_applied(o);
}

void set_from_welcome(const cJSON* config) { emit_applied(apply(config, false)); }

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
  // No config names its GP8403 outputs any more: 0 V first, and those that
  // fail are listed before the config is erased.
  std::string before;
  {
    std::lock_guard<std::mutex> l(g_mu);
    before = g_canonical;
  }
  set_dac_list(zero_unnamed(gp8403::merge_outputs(outputs_of(before), dac_list()), "clear"));
  components::stop_all();
  store::erase_config();
  std::lock_guard<std::mutex> l(g_mu);
  g_canonical.clear();
  g_hash.clear();
  g_name.clear();
  g_warnings.clear();
}

cJSON* warnings_json() {
  std::vector<Issue> w;
  {
    std::lock_guard<std::mutex> l(g_mu);
    w = g_warnings;
  }
  return issues_to_json(with_dac_warnings(w));
}

}  // namespace wt::config_service
