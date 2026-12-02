// HX711 load-cell ADC. One acquisition task per component on core 1, woken
// by the DOUT falling edge (data ready). Every wait has a timeout: a missing
// data-ready gives a sample with status "timeout", never a hang.
#include <algorithm>
#include <cmath>

#include "clock.hpp"
#include "codecs.hpp"
#include "driver/gpio.h"
#include "drivers.hpp"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_task_wdt.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "store.hpp"
#include "tasks.hpp"

namespace wt {
namespace {

const char* TAG = "hx711";
constexpr int64_t kStartGraceUs = 1000000;  // HX711 settles ~400 ms after power-up

class Hx711 : public Driver {
 public:
  ~Hx711() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    dout_ = static_cast<gpio_num_t>(cfg.pins.at("dout"));
    sck_ = static_cast<gpio_num_t>(cfg.pins.at("sck"));
    gain_pulses_ = hx711_gain_pulses(cfg.params.integer("gain"));
    avg_ = cfg.params.integer("avg");
    rate_hz_ = cfg.params.integer("rate_hz");
    timeout_ms_ = std::max(100, 3000 / rate_hz_);
    offset_ = store::offset(id_, "tare", 0.0f);

    gpio_config_t out = {};
    out.pin_bit_mask = 1ULL << sck_;
    out.mode = GPIO_MODE_OUTPUT;
    gpio_config(&out);
    gpio_set_level(sck_, 0);  // SCK high > 60 us would power the HX711 down

    gpio_config_t in = {};
    in.pin_bit_mask = 1ULL << dout_;
    in.mode = GPIO_MODE_INPUT;
    in.pull_up_en = GPIO_PULLUP_ENABLE;  // an unconnected DOUT reads high -> timeout, not 0
    in.intr_type = GPIO_INTR_NEGEDGE;
    gpio_config(&in);
    gpio_intr_disable(dout_);
    esp_err_t e = gpio_install_isr_service(0);
    if (e != ESP_OK && e != ESP_ERR_INVALID_STATE)
      return Status::Error(err::kHwError, "cannot install the GPIO interrupt service");
    if (gpio_isr_handler_add(dout_, isr, this) != ESP_OK)
      return Status::Error(err::kHwError, "cannot attach the DOUT interrupt");
    isr_added_ = true;

    raw_ = ctx.add_input("raw", double(rate_hz_) / avg_);
    exited_ = xSemaphoreCreateBinary();
    return Status::Ok();
  }

  Status start() override {
    stop_ = false;
    std::string name = "acq_" + id_;
    if (name.size() > 15) name.resize(15);
    if (xTaskCreatePinnedToCore(task_entry, name.c_str(), 3072, this, tasks::kPrioAcq, &task_,
                                tasks::kCoreAcq) != pdPASS) {
      task_ = nullptr;
      return Status::Error(err::kHwError, "cannot create the acquisition task");
    }
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (task_) {
      stop_ = true;
      xTaskNotifyGive(task_);
      if (xSemaphoreTake(exited_, pdMS_TO_TICKS(1500)) != pdTRUE) {
        ESP_LOGE(TAG, "%s: acquisition task did not stop, deleting it", id_.c_str());
        vTaskDelete(task_);
      }
      task_ = nullptr;
    }
    if (isr_added_) {
      gpio_isr_handler_remove(dout_);
      isr_added_ = false;
      gpio_reset_pin(dout_);
      gpio_reset_pin(sck_);
    }
    if (exited_) {
      vSemaphoreDelete(exited_);
      exited_ = nullptr;
    }
    report_stopped();
  }

  Status action(const std::string& name, const Params& args, cJSON* result) override {
    if (name == "tare_clear") {
      offset_ = 0;
      store::set_offset(id_, "tare", NAN);
      cJSON_AddNumberToObject(result, "offset", 0);
      return Status::Ok();
    }
    if (name != "tare") return Driver::action(name, args, result);
    int n = args.integer("samples");
    double mean = 0;
    if (!tare_.collect(n, static_cast<uint32_t>(n * 2000 / rate_hz_ + 1000), &mean))
      return Status::Error(err::kHwError, "not enough conversions from the HX711 for a tare");
    offset_ = static_cast<float>(std::round(mean));
    Status s = store::set_offset(id_, "tare", offset_);
    if (!s.ok()) return s;
    cJSON_AddNumberToObject(result, "offset", offset_);
    cJSON_AddStringToObject(result, "unit", "counts");
    return Status::Ok();
  }

  void add_status(cJSON* o) const override { cJSON_AddNumberToObject(o, "tare_offset", offset_); }

 private:
  static void IRAM_ATTR isr(void* arg) {
    auto* self = static_cast<Hx711*>(arg);
    BaseType_t woken = pdFALSE;
    if (self->task_) vTaskNotifyGiveFromISR(self->task_, &woken);
    if (woken) portYIELD_FROM_ISR();
  }

  static void task_entry(void* arg) {
    static_cast<Hx711*>(arg)->run();
    vTaskDelete(nullptr);
  }

  void clock_pulse() {
    portENTER_CRITICAL(&mux_);  // keep the high phase short and bounded
    gpio_set_level(sck_, 1);
    esp_rom_delay_us(1);
    gpio_set_level(sck_, 0);
    portEXIT_CRITICAL(&mux_);
  }

  int32_t read_conversion() {
    uint32_t v = 0;
    for (int i = 0; i < 24; ++i) {
      portENTER_CRITICAL(&mux_);
      gpio_set_level(sck_, 1);
      esp_rom_delay_us(1);
      v = (v << 1) | uint32_t(gpio_get_level(dout_));
      gpio_set_level(sck_, 0);
      portEXIT_CRITICAL(&mux_);
      esp_rom_delay_us(1);
    }
    for (int i = 0; i < gain_pulses_; ++i) {
      clock_pulse();
      esp_rom_delay_us(1);
    }
    return hx711_to_signed(v);
  }

  void on_ready() {
    int64_t ts = clock::unix_us();
    int32_t raw = read_conversion();
    if (discard_) {  // the first conversion used the power-on gain
      discard_ = false;
      return;
    }
    report_ok();
    tare_.feed(raw);
    sum_ += raw;
    ts_sum_ += double(ts);
    saturated_ = saturated_ || hx711_saturated(raw);
    if (++count_ < avg_) return;
    float v = static_cast<float>(sum_ / count_ - offset_);
    push(raw_, {static_cast<int64_t>(ts_sum_ / count_), v, saturated_ ? uint8_t(kStSaturated) : uint8_t(kStOk)});
    reset_avg();
  }

  void reset_avg() {
    count_ = 0;
    sum_ = 0;
    ts_sum_ = 0;
    saturated_ = false;
  }

  void run() {
    esp_task_wdt_add(nullptr);
    discard_ = true;
    reset_avg();
    int64_t grace_until = clock::mono_us() + kStartGraceUs;
    while (!stop_) {
      esp_task_wdt_reset();
      if (gpio_get_level(dout_) == 0) {
        on_ready();
        continue;
      }
      ulTaskNotifyTake(pdTRUE, 0);  // drop stale edges
      gpio_intr_enable(dout_);
      if (gpio_get_level(dout_) == 0) {  // became ready before the interrupt was armed
        gpio_intr_disable(dout_);
        continue;
      }
      ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(timeout_ms_));
      gpio_intr_disable(dout_);
      if (stop_ || gpio_get_level(dout_) == 0) continue;
      if (clock::mono_us() < grace_until) continue;
      reset_avg();
      push(raw_, Sample::invalid(clock::unix_us(), kStTimeout));
      report_error("no data-ready from the HX711 within %d ms (check wiring and power)", timeout_ms_);
    }
    esp_task_wdt_delete(nullptr);
    xSemaphoreGive(exited_);
  }

  gpio_num_t dout_ = GPIO_NUM_NC, sck_ = GPIO_NUM_NC;
  int gain_pulses_ = 1, avg_ = 1, rate_hz_ = 10, timeout_ms_ = 300;
  float offset_ = 0;
  SampleRing* raw_ = nullptr;
  bool isr_added_ = false;
  volatile bool stop_ = false;
  TaskHandle_t task_ = nullptr;
  SemaphoreHandle_t exited_ = nullptr;
  portMUX_TYPE mux_ = portMUX_INITIALIZER_UNLOCKED;
  SampleCollector tare_;
  // acquisition-task state
  bool discard_ = true, saturated_ = false;
  int count_ = 0;
  double sum_ = 0, ts_sum_ = 0;
};

}  // namespace

std::unique_ptr<Driver> make_hx711() { return std::unique_ptr<Driver>(new Hx711); }

}  // namespace wt
