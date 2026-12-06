// HX711 load-cell ADC. One acquisition task per component on the acquisition
// core (tasks::kCoreAcq), woken by the DOUT falling edge (data ready). Every
// wait has a timeout: a missing data-ready gives a sample with status
// "timeout", never a hang. Reads come at most at 1.5 x rate_hz, whatever DOUT does.
#include <algorithm>
#include <cmath>

#include "board.hpp"
#include "clock.hpp"
#include "codecs.hpp"
#include "device.hpp"
#include "driver/gpio.h"
#include "drivers.hpp"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_task_wdt.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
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
    period_us_ = 1000000 / rate_hz_;
    // Before gpio_config() below: the first GPIO interrupt call decides the core.
    if (install_gpio_isr_service() != ESP_OK)
      return Status::Error(err::kHwError, "cannot install the GPIO interrupt service");

    gpio_config_t out = {};
    out.pin_bit_mask = 1ULL << sck_;
    out.mode = GPIO_MODE_OUTPUT;
    gpio_config(&out);
    gpio_set_level(sck_, 0);  // SCK high > 60 us would power the HX711 down

    gpio_config_t in = {};
    in.pin_bit_mask = 1ULL << dout_;
    in.mode = GPIO_MODE_INPUT;
    // Pull-up: an unconnected DOUT reads high -> timeout, not 0. Some pins
    // have none (ESP32 GPIO 34-39; config validation warns to fit one).
    in.pull_up_en = board::gpio_no_pulls(device::chip(), dout_) ? GPIO_PULLUP_DISABLE : GPIO_PULLUP_ENABLE;
    in.intr_type = GPIO_INTR_NEGEDGE;
    gpio_config(&in);
    gpio_intr_disable(dout_);
    pins_claimed_ = true;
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
    }
    if (pins_claimed_) {
      release_pin(dout_);
      release_pin(sck_);
      pins_claimed_ = false;
    }
    if (exited_) {
      vSemaphoreDelete(exited_);
      exited_ = nullptr;
    }
    report_stopped();
  }

 private:
  // Runs also while the flash is written (the GPIO interrupt service is in
  // IRAM): it and what it calls (FreeRTOS) must stay in IRAM.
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

  // Clocks out one conversion: 24 data bits, then 1-3 pulses that select the
  // gain of the next one. All in one critical section (about 70 us; nothing
  // else runs on this core meanwhile): an interrupt, a task switch or a flash
  // write from the other core between two bits would make a pause, and at
  // 80 SPS the HX711 may start its next conversion in it, so the bits after
  // the pause would come from another conversion. SCK stays high about 1 us
  // per pulse (above 60 us the HX711 powers down).
  //
  // On a single-core chip (ESP32-S2, C3, C5, C6) the WiFi and lwIP
  // interrupts and tasks share this core, so they wait up to these 70 us,
  // at most 80 times a second per HX711 (under 0.6 % of the time). That is
  // acceptable: the WiFi hardware buffers frames in DMA for far longer than
  // that, the 1 ms tick is late but not lost, and the interrupt watchdog
  // allows 300 ms.
  int32_t read_conversion() {
    uint32_t v = 0;
    portENTER_CRITICAL(&mux_);
    for (int i = 0; i < 24; ++i) {
      gpio_set_level(sck_, 1);
      esp_rom_delay_us(1);
      v = (v << 1) | uint32_t(gpio_get_level(dout_));
      gpio_set_level(sck_, 0);
      esp_rom_delay_us(1);
    }
    for (int i = 0; i < gain_pulses_; ++i) {
      gpio_set_level(sck_, 1);
      esp_rom_delay_us(1);
      gpio_set_level(sck_, 0);
      esp_rom_delay_us(1);
    }
    portEXIT_CRITICAL(&mux_);
    return hx711_to_signed(v);
  }

  // Reads one conversion. Returns false when DOUT stayed low after it: the
  // HX711 pulls DOUT high on the 25th clock pulse, so a low DOUT here is a
  // wiring fault (DOUT shorted to ground, no power), not data.
  bool on_ready() {
    int64_t mono = clock::mono_us();
    int64_t ts = clock::unix_us();
    int32_t raw = read_conversion();
    if (gpio_get_level(dout_) == 0) {
      reset_avg();
      emit(Sample::invalid(ts, kStSensorError));
      report_error("the HX711 data line stays low (check wiring and power)");
      return false;
    }
    if (discard_) {  // the first conversion used the power-on gain
      discard_ = false;
      return true;
    }
    report_ok();
    if (count_ == 0) first_mono_ = mono;
    sum_ += raw;
    saturated_ = saturated_ || hx711_saturated(raw);
    if (++count_ < avg_) return true;
    // The HX711's digital filter settles in 4 conversion periods (datasheet:
    // 400 ms at 10 SPS, 50 ms at 80 SPS), so a conversion weighs the input
    // around 2 periods before its data-ready (the group delay of a symmetric
    // filter is half its length). A sample (the mean of avg conversions) is
    // stamped there: the middle of its data-ready times, 2 periods earlier.
    // That point is found on the monotonic clock and only then turned into
    // Unix time: the clock may have been set between the first and the last
    // conversion (at `welcome` it jumps from 1970 to now).
    int64_t mid = ts - (mono - ((first_mono_ + mono) / 2 - 2 * period_us_));
    // Times keep increasing, except when the clock was stepped back (then the
    // previous sample is on the old timeline and is not a limit).
    if (last_ts_ <= ts && mid <= last_ts_) mid = last_ts_ + 1;
    // Raw counts: tare and scale are calibration data on the server (one place, versioned).
    float v = static_cast<float>(sum_ / count_);
    emit({mid, v, saturated_ ? uint8_t(kStSaturated) : uint8_t(kStOk)});
    reset_avg();
    return true;
  }

  void reset_avg() {
    count_ = 0;
    sum_ = 0;
    saturated_ = false;
  }

  void emit(const Sample& s) {
    last_ts_ = s.ts_us;
    push(raw_, s);
  }

  void run() {
    esp_task_wdt_add(nullptr);
    discard_ = true;
    reset_avg();
    int64_t grace_until = clock::mono_us() + kStartGraceUs;
    int64_t next_read = 0;  // earliest time of the next read (mono)
    while (!stop_) {
      esp_task_wdt_reset();
      if (gpio_get_level(dout_) == 0) {
        int64_t wait_us = next_read - clock::mono_us();
        if (wait_us > 0) {  // interrupt off; stop() still wakes this wait
          ulTaskNotifyTake(pdTRUE, std::max<TickType_t>(1, pdMS_TO_TICKS((wait_us + 999) / 1000)));
          continue;
        }
        // At most 1.5 x rate_hz reads per second (a real HX711 is never that
        // much faster); after a wiring fault the next try is one period later.
        next_read = clock::mono_us() + (on_ready() ? period_us_ * 2 / 3 : period_us_);
        continue;
      }
      ulTaskNotifyTake(pdTRUE, 0);  // drop stale edges
      gpio_intr_enable(dout_);
      if (gpio_get_level(dout_) == 0) {  // became ready before the interrupt was armed
        gpio_intr_disable(dout_);
        continue;
      }
      // Wait for data-ready until the deadline. A wake-up with DOUT still
      // high (a glitch, or an edge latched before the interrupt was armed)
      // is not a timeout: the rest of the time is waited.
      int64_t deadline = clock::mono_us() + int64_t(timeout_ms_) * 1000;
      for (int64_t left = deadline - clock::mono_us(); left > 0 && !stop_; left = deadline - clock::mono_us()) {
        ulTaskNotifyTake(pdTRUE, std::max<TickType_t>(1, pdMS_TO_TICKS((left + 999) / 1000)));
        if (gpio_get_level(dout_) == 0) break;
      }
      gpio_intr_disable(dout_);
      if (stop_ || gpio_get_level(dout_) == 0) continue;
      if (clock::mono_us() < grace_until) continue;
      reset_avg();
      emit(Sample::invalid(clock::unix_us(), kStTimeout));
      report_error("no data-ready from the HX711 within %d ms (check wiring and power)", timeout_ms_);
    }
    esp_task_wdt_delete(nullptr);
    xSemaphoreGive(exited_);
  }

  gpio_num_t dout_ = GPIO_NUM_NC, sck_ = GPIO_NUM_NC;
  int gain_pulses_ = 1, avg_ = 1, rate_hz_ = 10, timeout_ms_ = 300;
  int64_t period_us_ = 100000;
  SampleRing* raw_ = nullptr;
  bool pins_claimed_ = false, isr_added_ = false;
  volatile bool stop_ = false;
  TaskHandle_t task_ = nullptr;
  SemaphoreHandle_t exited_ = nullptr;
  portMUX_TYPE mux_ = portMUX_INITIALIZER_UNLOCKED;
  // acquisition-task state
  bool discard_ = true, saturated_ = false;
  int count_ = 0;
  double sum_ = 0;
  int64_t first_mono_ = 0;  // data-ready time (monotonic) of the first conversion of the current average
  int64_t last_ts_ = 0;   // time of the last sample pushed
};

}  // namespace

std::unique_ptr<Driver> make_hx711() { return std::unique_ptr<Driver>(new Hx711); }

}  // namespace wt
