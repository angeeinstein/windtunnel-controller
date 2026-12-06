// Rotation speed from pulses on one GPIO: a hall or optical sensor on a shaft,
// a vane anemometer, a flow meter. A GPIO interrupt on the chosen edge
// stamps each pulse (esp_timer) and counts it unless it comes sooner than
// min_gap_us after the last one (core/pulse_counter.hpp). Polled on
// acq_poll at rate_hz: each sample takes the pulses since the last one and
// turns the time from their first to their last into rpm.
//
// Every pulse is an interrupt (a few microseconds), so this is meant for up
// to about 20000 pulses per second. The GPIO interrupts wait while the flash
// is written (a config being saved, a firmware update): pulses in that time
// are missed, and that sample reads a little low.
#include "clock.hpp"
#include "driver/gpio.h"
#include "drivers.hpp"
#include "freertos/FreeRTOS.h"
#include "pulse_counter.hpp"

namespace wt {
namespace {

class PulseCounter : public Driver {
 public:
  ~PulseCounter() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    pin_ = static_cast<gpio_num_t>(cfg.pins.at("pin"));
    pulses_per_rev_ = cfg.params.integer("pulses_per_rev");
    min_gap_us_ = cfg.params.integer("min_gap_us");
    timeout_us_ = int64_t(cfg.params.integer("timeout_ms")) * 1000;
    int rate = cfg.params.integer("rate_hz");
    period_us_ = 1000000 / rate;
    const std::string& pull = cfg.params.str("pull");
    gpio_config_t c = {};
    c.pin_bit_mask = 1ULL << pin_;
    c.mode = GPIO_MODE_INPUT;
    c.pull_up_en = pull == "up" ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE;
    c.pull_down_en = pull == "down" ? GPIO_PULLDOWN_ENABLE : GPIO_PULLDOWN_DISABLE;
    c.intr_type = cfg.params.str("edge") == "falling" ? GPIO_INTR_NEGEDGE : GPIO_INTR_POSEDGE;
    if (gpio_config(&c) != ESP_OK) return Status::Error(err::kHwError, "cannot configure the pin");
    gpio_intr_disable(pin_);  // until start()
    pin_claimed_ = true;
    esp_err_t e = gpio_install_isr_service(0);  // shared with hx711: already there is fine
    if (e != ESP_OK && e != ESP_ERR_INVALID_STATE)
      return Status::Error(err::kHwError, "cannot install the GPIO interrupt service");
    if (gpio_isr_handler_add(pin_, isr, this) != ESP_OK)
      return Status::Error(err::kHwError, "cannot attach the pulse interrupt");
    isr_added_ = true;
    rpm_ = ctx.add_input("rpm", rate);
    return Status::Ok();
  }

  Status start() override {
    portENTER_CRITICAL(&mux_);
    edges_ = pulse_counter::Edges();
    counted_ = ignored_ = 0;
    portEXIT_CRITICAL(&mux_);
    if (gpio_intr_enable(pin_) != ESP_OK) {
      report_error("cannot switch on the pulse interrupt on GPIO %d", int(pin_));
      return Status::Error(err::kHwError, "cannot switch on the pulse interrupt");
    }
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (isr_added_) {
      gpio_intr_disable(pin_);
      gpio_isr_handler_remove(pin_);
      isr_added_ = false;
    }
    if (pin_claimed_) {
      release_pin(pin_);
      pin_claimed_ = false;
    }
    report_stopped();
  }

  int64_t poll_period_us() const override { return period_us_; }

  void poll(int64_t now_us) override {
    portENTER_CRITICAL(&mux_);
    pulse_counter::Edges e = pulse_counter::take(edges_);
    portEXIT_CRITICAL(&mux_);
    // Read after taking the edges, so no edge is later than this.
    double hz = pulse_counter::frequency_hz(e, clock::mono_us(), timeout_us_);
    push(rpm_, {now_us, float(pulse_counter::rpm(hz, pulses_per_rev_)), kStOk});
  }

  // Pulses counted and glitches ignored since start: whether the sensor is
  // seen at all, and whether min_gap_us throws real pulses away.
  void add_status(cJSON* o) const override {
    portENTER_CRITICAL(&mux_);
    uint32_t counted = counted_, ignored = ignored_;
    portEXIT_CRITICAL(&mux_);
    cJSON_AddNumberToObject(o, "pulses", counted);
    cJSON_AddNumberToObject(o, "ignored", ignored);
  }

 private:
  static void IRAM_ATTR isr(void* arg) {
    auto* self = static_cast<PulseCounter*>(arg);
    int64_t t = esp_timer_get_time();
    portENTER_CRITICAL_ISR(&self->mux_);
    if (pulse_counter::count_edge(self->edges_, t, self->min_gap_us_))
      ++self->counted_;
    else
      ++self->ignored_;
    portEXIT_CRITICAL_ISR(&self->mux_);
  }

  gpio_num_t pin_ = GPIO_NUM_NC;
  bool pin_claimed_ = false, isr_added_ = false;
  int pulses_per_rev_ = 1;
  int64_t min_gap_us_ = 50, timeout_us_ = 2000000, period_us_ = 100000;
  SampleRing* rpm_ = nullptr;
  // Shared with the interrupt, under mux_.
  mutable portMUX_TYPE mux_ = portMUX_INITIALIZER_UNLOCKED;
  pulse_counter::Edges edges_;
  uint32_t counted_ = 0, ignored_ = 0;
};

}  // namespace

std::unique_ptr<Driver> make_pulse_counter() { return std::unique_ptr<Driver>(new PulseCounter); }

}  // namespace wt
