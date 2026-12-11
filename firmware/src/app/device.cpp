#include "device.hpp"

#include <cstdio>
#include <cstring>

#include "esp_app_desc.h"
#include "esp_chip_info.h"
#include "esp_flash.h"
#include "esp_mac.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "node_status.hpp"
#include "sdkconfig.h"

#if !(CONFIG_IDF_TARGET_ESP32 || CONFIG_IDF_TARGET_ESP32S2 || CONFIG_IDF_TARGET_ESP32S3 || CONFIG_IDF_TARGET_ESP32C3 || \
      CONFIG_IDF_TARGET_ESP32C5 || CONFIG_IDF_TARGET_ESP32C6)
#error "no pin table for this chip: add one to src/core/board.cpp (and an env to platformio.ini)"
#endif

namespace wt::device {
namespace {

std::string g_id;
std::string g_build;

std::string iso_build_time(const char* date, const char* time) {
  // __DATE__ "Dec  2 2026", __TIME__ "12:00:00"
  static const char* months = "JanFebMarAprMayJunJulAugSepOctNovDec";
  char mon[4] = {};
  int day = 0, year = 0;
  if (std::sscanf(date, "%3s %d %d", mon, &day, &year) != 3) return "";
  const char* m = std::strstr(months, mon);
  int month = m ? int(m - months) / 3 + 1 : 1;
  char out[32];
  std::snprintf(out, sizeof out, "%04d-%02d-%02dT%.8sZ", year, month, day, time);
  return out;
}

}  // namespace

void init() {
  uint8_t mac[6] = {};
  esp_efuse_mac_get_default(mac);
  char buf[16];
  std::snprintf(buf, sizeof buf, "wt-%02x%02x%02x%02x%02x%02x", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  g_id = buf;
  const esp_app_desc_t* d = esp_app_get_description();
  g_build = iso_build_time(d->date, d->time);
}

const std::string& id() { return g_id; }
const char* fw_version() { return esp_app_get_description()->version; }
const std::string& build_time() { return g_build; }

const board::Chip& chip() {
  static const board::Chip& c = *board::find_chip(CONFIG_IDF_TARGET);  // checked above and by the host tests
  return c;
}

const char* running_partition() {
  const esp_partition_t* p = esp_ota_get_running_partition();
  return p ? p->label : "?";
}

const char* reset_reason() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "poweron";
    case ESP_RST_EXT: return "external";
    case ESP_RST_SW: return "software";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_INT_WDT: return "int_wdt";
    case ESP_RST_TASK_WDT: return "task_wdt";
    case ESP_RST_WDT: return "wdt";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_SDIO: return "sdio";
    case ESP_RST_USB: return "usb";
    case ESP_RST_JTAG: return "jtag";
    case ESP_RST_EFUSE: return "efuse";
    case ESP_RST_PWR_GLITCH: return "power_glitch";
    case ESP_RST_CPU_LOCKUP: return "cpu_lockup";
    default: return "unknown";
  }
}

void add_identity(cJSON* o) {
  cJSON_AddStringToObject(o, "device_id", g_id.c_str());
  cJSON* fw = cJSON_AddObjectToObject(o, "fw");
  cJSON_AddStringToObject(fw, "version", fw_version());
  cJSON_AddStringToObject(fw, "build", g_build.c_str());
  cJSON_AddStringToObject(fw, "idf", esp_get_idf_version());
  cJSON_AddStringToObject(fw, "partition", running_partition());

  esp_chip_info_t info;
  esp_chip_info(&info);
  uint32_t flash = 0;
  esp_flash_get_size(nullptr, &flash);
  cJSON* hw = cJSON_AddObjectToObject(o, "hw");
  cJSON_AddStringToObject(hw, "chip", CONFIG_IDF_TARGET);
  cJSON_AddNumberToObject(hw, "cores", info.cores);
  cJSON_AddNumberToObject(hw, "rev", info.revision / 100);
  cJSON_AddNumberToObject(hw, "flash_mb", flash / (1024 * 1024));
  cJSON_AddStringToObject(hw, "board", CONFIG_WT_BOARD_NAME);
  // The pins this chip allows per role, for the setup screen (the same rules
  // the config check uses: core/board.cpp).
  cJSON* pins = cJSON_Parse(board::pin_map_json(chip()).c_str());
  // The status LED's pin is this build's (Kconfig), not a rule of the chip: a remark of its own.
  cJSON* notes = cJSON_GetObjectItemCaseSensitive(pins, "notes");  // null-safe
  if (int led = status::led_gpio(); led >= 0 && cJSON_IsArray(notes)) {
    cJSON* note = cJSON_CreateObject();
    cJSON* gpios = cJSON_AddArrayToObject(note, "pins");
    cJSON_AddItemToArray(gpios, cJSON_CreateNumber(led));
    cJSON_AddStringToObject(note, "text", "is the status LED; the LED is disabled while this config runs");
    cJSON_AddItemToArray(notes, note);
  }
  cJSON_AddItemToObject(hw, "pins", pins);
  cJSON_AddStringToObject(o, "reset_reason", reset_reason());
}

}  // namespace wt::device
