// Rotation speed from pulses on one GPIO: a hall or optical sensor on a shaft,
// a vane anemometer, a flow meter. A GPIO interrupt on the chosen edge
// stamps each pulse (esp_timer) and counts it unless it comes sooner than
// min_gap_us after the last one (core/pulse_counter.hpp). Polled on
// acq_poll at rate_hz: each sample takes the pulses since the last one and
// turns the time from their first to their last into rpm.
//
// Every edge is an interrupt (a few microseconds), so this is meant for up to
// about 20000 pulses per second. More interrupts than twice that in a sample
// period (noise on the line, or a much faster source) switch the interrupt
// off from the ISR itself, so they cannot keep a core busy; the input then
// pauses (1 s, doubling up to 30 s), sends null samples and reports why.
//
// The GPIO interrupt service is in IRAM (install_gpio_isr_service), so pulses
// are counted also while the flash is written; the ISR and everything it
// calls must stay in IRAM.
#include "clock.hpp"
#include "driver/gpio.h"
#include "drivers.hpp"
#include "freertos/FreeRTOS.h"
#include "hal/gpio_ll.h"
#include "pulse_counter.hpp"

namespace wt {
namespace {

namespace pc = pulse_counter;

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
    budget_ = pc::irq_budget(rate);
    // Before gpio_config() below: the first GPIO interrupt call decides the core.
    if (install_gpio_isr_service() != ESP_OK)
      return Status::Error(err::kHwError, "cannot install the GPIO interrupt service");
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
    if (gpio_isr_handler_add(pin_, isr, this) != ESP_OK)
      return Status::Error(err::kHwError, "cannot attach the pulse interrupt");
    isr_added_ = true;
    rpm_ = ctx.add_input("rpm", rate);
    return Status::Ok();
  }

  Status start() override {
    reset();
    pause_ = pc::Pause();
    last_at_ = pc::kNever;
    counted_ = ignored_ = 0;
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

  void poll(int64_t) override {
    portENTER_CRITICAL(&mux_);
    pc::Edges e = pc::take(edges_);
    bool too_many = too_many_;
    portEXIT_CRITICAL(&mux_);
    // Both clocks after taking the edges, so no edge is later than these.
    int64_t mono = clock::mono_us(), unix = clock::unix_us();
    counted_ += e.n;
    if (pause_.paused()) {
      if (pause_.resume(mono)) {  // the next sample counts again
        reset();
        gpio_intr_enable(pin_);
      }
      push(rpm_, Sample::invalid(stamp(mono, mono, unix), kStSensorError));
      return;
    }
    if (too_many) {  // the ISR has switched the interrupt off
      pause_.too_many(mono);
      report_error("too many edges on GPIO %d: electrical noise or more than %d pulses per second; paused %d s",
                   int(pin_), pc::kMaxHz, int(pause_.length_us() / 1000000));
      push(rpm_, Sample::invalid(stamp(mono, mono, unix), kStSensorError));
      return;
    }
    pause_.fine(mono);
    report_ok();
    pc::Reading r = pc::reading(e, mono, timeout_us_);
    push(rpm_, {stamp(r.at_us, mono, unix), float(pc::rpm(r.hz, pulses_per_rev_)), kStOk});
  }

  // Pulses counted and glitches ignored since start: whether the sensor is
  // seen at all, and whether min_gap_us throws real pulses away.
  void add_status(cJSON* o) const override {
    cJSON_AddNumberToObject(o, "pulses", counted_.load());
    portENTER_CRITICAL(&mux_);
    uint32_t ignored = ignored_;
    portEXIT_CRITICAL(&mux_);
    cJSON_AddNumberToObject(o, "ignored", ignored);
  }

 private:
  static void IRAM_ATTR isr(void* arg) {
    auto* self = static_cast<PulseCounter*>(arg);
    int64_t t = esp_timer_get_time();
    portENTER_CRITICAL_ISR(&self->mux_);
    switch (pc::on_edge(self->edges_, t, self->min_gap_us_, self->budget_)) {
      case pc::Edge::Counted: break;
      case pc::Edge::Ignored: ++self->ignored_; break;
      case pc::Edge::TooMany:
        // Off at once, from here: gpio_intr_disable() is not in IRAM.
        gpio_ll_intr_disable(&GPIO, self->pin_);
        self->too_many_ = true;
        break;
    }
    portEXIT_CRITICAL_ISR(&self->mux_);
  }

  // A fresh start for the interrupt: no edges, no overload.
  void reset() {
    portENTER_CRITICAL(&mux_);
    edges_ = pc::Edges();
    too_many_ = false;
    portEXIT_CRITICAL(&mux_);
  }

  // The Unix time of `at` (monotonic), never before the sample before.
  int64_t stamp(int64_t at, int64_t mono, int64_t unix) {
    last_at_ = pc::after(at, last_at_);
    return unix - (mono - last_at_);
  }

  gpio_num_t pin_ = GPIO_NUM_NC;
  bool pin_claimed_ = false, isr_added_ = false;
  int pulses_per_rev_ = 1;
  int64_t min_gap_us_ = 50, timeout_us_ = 2000000, period_us_ = 100000;
  uint32_t budget_ = 4000;
  SampleRing* rpm_ = nullptr;
  pc::Pause pause_;           // poll() only
  int64_t last_at_ = pc::kNever;  // monotonic time of the last sample, poll() only
  std::atomic<uint32_t> counted_{0};  // add_status() reads it while poll() runs
  // Shared with the interrupt, under mux_.
  mutable portMUX_TYPE mux_ = portMUX_INITIALIZER_UNLOCKED;
  pc::Edges edges_;
  bool too_many_ = false;
  uint32_t ignored_ = 0;
};

}  // namespace

std::unique_ptr<Driver> make_pulse_counter() { return std::unique_ptr<Driver>(new PulseCounter); }

}  // namespace wt
