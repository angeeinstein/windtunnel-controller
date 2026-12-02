// Windtunnel node firmware: entry point.
// Start order (node-firmware.md): NVS -> provisioning -> net -> link -> config -> components.
// Here the stored config is applied before the network comes up, so
// sampling and actuator safety do not depend on the link.
#include "actuate.hpp"
#include "components.hpp"
#include "config_service.hpp"
#include "device.hpp"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "link.hpp"
#include "logfwd.hpp"
#include "net.hpp"
#include "node_status.hpp"
#include "ota.hpp"
#include "prov.hpp"
#include "registry.hpp"
#include "safe_mode.hpp"
#include "sampler.hpp"
#include "sdkconfig.h"
#include "store.hpp"

static const char* TAG = "node";

extern "C" void app_main(void) {
  using namespace wt;
  store::init();
  device::init();
  logfwd::init();
  status::init(CONFIG_WT_STATUS_LED_GPIO);
  ESP_LOGI(TAG, "windtunnel node %s, firmware %s (built %s), partition %s, reset: %s", device::id().c_str(),
           device::fw_version(), device::build_time().c_str(), device::running_partition(), device::reset_reason());
  ota::boot_check();
  registry::self_check();
  safe_mode::init();  // counts this reset; after 3 crashes or 5 brownouts in a row the stored config is not applied

  link::init();
  sampler::init();
  components::init();
  actuate::init();
  config_service::boot();

  Provisioning p;
  while (!prov::load(&p)) {
    ESP_LOGE(TAG,
             "not provisioned: NVS partition 'prov' (namespace 'prov') has no WiFi SSID. "
             "Flash a provisioning image (firmware/README.md) or use 'Re-flash / re-provision' on the Pi. "
             "Checking again in 30 s.");
    vTaskDelay(pdMS_TO_TICKS(30000));
  }
  if (p.token.empty()) ESP_LOGW(TAG, "provisioning has no node token; the server will refuse this node");
  net::start(p);
  link::start(p);
}
