// TI ADS1115 16-bit ADC on I2C. One component per input: the components at
// one address on one bus are inputs of the same chip and share it.
//
// A conversion is a sequence of transfers that must stay together: write the
// config word (input, range, data rate, start), wait for the conversion, read
// the config back (done?), read the result. A second input writing its config
// word in between would make the first read the second's input. So the
// inputs of a chip share one Chip, and one task per chip (acq_ads_<address>)
// runs all their conversions, one after the other; a conversion of one input
// never interleaves with another's. The task holds the chip, not the bus:
// during the wait other devices on the bus (an SDP8xx polled at 100 Hz on
// acq_poll) use it as usual, and ESP-IDF's bus lock keeps each single
// transfer whole. The waits are in this task, not in acq_poll, so a slow
// data rate (125 ms a conversion at 8 per second) holds up no other sensor;
// an esp_timer ends each wait to the microsecond (the 1 ms scheduler tick
// would add up to 1 ms to every conversion, more than one takes at 860 per
// second).
//
// The task takes the input whose next sample is due first and makes its
// `avg` conversions back to back. Each input runs at its own data rate
// (core/ads1115.hpp says which); config validation refuses inputs that
// together need more of the chip's time than it has.
//
// A failing chip is retried as I2cRetry describes; all inputs of the chip
// report its error.
#include <algorithm>
#include <cstdio>
#include <vector>

#include "ads1115.hpp"
#include "clock.hpp"
#include "drivers.hpp"
#include "esp_log.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "i2c_bus.hpp"
#include "tasks.hpp"

namespace wt {
namespace {

const char* TAG = "ads1115";
constexpr uint8_t kRegConversion = 0x00;
constexpr uint8_t kRegConfig = 0x01;
constexpr int kExtraWaits = 2;          // further waits for a conversion that is not done in time
constexpr int64_t kExtraWaitUs = 500;

class Ads1115;

// One ADS1115 and the inputs on it. Created by the first component at its
// address and deleted with the last; configure() and stop() run on one task,
// so the list of chips needs no lock. `mu_` guards the inputs and the chip
// state between those calls and the chip's task.
class Chip {
 public:
  static Chip* acquire(const I2cBus& bus, uint16_t address, Status* s);
  void release();

  void add(Ads1115* in);
  void remove(Ads1115* in);
  void rerate();
  // Starts sampling `in`. Reports a chip that does not answer at once.
  Status start(Ads1115* in);

 private:
  Chip(i2c_master_bus_handle_t bus, uint16_t address) : bus_(bus), address_(address) {}
  static void task_entry(void* arg);
  static void timer_cb(void* arg);
  void run();
  void wait_until(int64_t mono_us);
  void step(Ads1115& in);
  bool convert(const Ads1115& in, int16_t* raw, int64_t* started, I2cFailure* f);
  bool read_reg(uint8_t reg, uint16_t* v);
  I2cFailure failure(uint8_t st, const char* fmt);
  void note_failure(Ads1115& in, const I2cFailure& f);

  i2c_master_bus_handle_t bus_;
  uint16_t address_;
  i2c_master_dev_handle_t dev_ = nullptr;
  int users_ = 0;
  SemaphoreHandle_t mu_ = nullptr;
  SemaphoreHandle_t exited_ = nullptr;
  TaskHandle_t task_ = nullptr;
  esp_timer_handle_t timer_ = nullptr;  // wakes the task at the end of a conversion
  volatile bool stop_ = false;
  std::vector<Ads1115*> inputs_;  // guarded by mu_, like everything below
  I2cRetry retry_;
  char err_[96] = "";  // the chip's last error, for every input on it
};

std::vector<Chip*> g_chips;

class Ads1115 : public Driver {
 public:
  ~Ads1115() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    I2cBus* bus = i2c_bus_of(cfg, ctx);
    if (!bus) return Status::Error(err::kHwError, "I2C bus is not available");
    int rate = cfg.params.integer("rate_hz");
    avg_ = cfg.params.integer("avg");
    range_v_ = cfg.params.num("range_v");
    rate_hz_ = rate;
    mux_ = ads1115::mux_bits(cfg.params.str("input"));
    pga_ = ads1115::pga_bits(range_v_);
    period_us_ = 1000000 / rate;  // its data rate and config word: Chip::add
    Status s;
    chip_ = Chip::acquire(*bus, uint16_t(cfg.params.integer("address")), &s);
    if (!chip_) return s;
    mv_ = ctx.add_input("mv", rate);
    chip_->add(this);
    return Status::Ok();
  }

  Status start() override { return chip_->start(this); }

  void stop() override {
    if (chip_) {
      chip_->remove(this);
      chip_->release();
      chip_ = nullptr;
    }
    report_stopped();
  }

  // The data rate it converts at (conversions per second).
  void add_status(cJSON* o) const override { cJSON_AddNumberToObject(o, "data_rate", ads1115::kRates[dr_]); }

 private:
  friend class Chip;  // its task samples this input, with the chip's lock held

  void on_ok() { report_ok(); }
  void on_error(const char* msg) { report_error("%s", msg); }
  void on_sample(const Sample& s) { push(mv_, s); }

  Chip* chip_ = nullptr;
  SampleRing* mv_ = nullptr;
  uint16_t word_ = 0;  // config word that starts one conversion of this input (chip's lock)
  int dr_ = 0;         // data rate, index into ads1115::kRates (chip's lock)
  int rate_hz_ = 10;
  uint16_t mux_ = 0, pga_ = 0;
  int avg_ = 1;
  double range_v_ = 4.096;
  int64_t period_us_ = 100000;
  int64_t next_due_ = 0;  // mono time of the next sample (chip's lock)
  // The sample under way (chip's lock): conversions so far, their sum, the
  // sum of their middles (mono time), and whether one hit the end of the scale.
  int acc_n_ = 0;
  int64_t acc_sum_ = 0, acc_mid_ = 0;
  bool acc_sat_ = false;
  bool active_ = false;   // started (chip's lock)
};

Chip* Chip::acquire(const I2cBus& bus, uint16_t address, Status* s) {
  for (Chip* c : g_chips) {
    if (c->bus_ == bus.handle() && c->address_ == address) {
      ++c->users_;
      return c;
    }
  }
  Chip* c = new Chip(bus.handle(), address);
  *s = i2c_add_device(bus, address, &c->dev_);
  if (!s->ok()) {
    delete c;
    return nullptr;
  }
  esp_timer_create_args_t ta = {};
  ta.callback = timer_cb;
  ta.arg = c;
  ta.name = "ads1115";
  esp_err_t e = esp_timer_create(&ta, &c->timer_);
  if (e != ESP_OK) {
    i2c_master_bus_rm_device(c->dev_);
    delete c;
    *s = Status::Error(err::kHwError, std::string("cannot create a timer: ") + esp_err_to_name(e));
    return nullptr;
  }
  c->mu_ = xSemaphoreCreateMutex();
  c->exited_ = xSemaphoreCreateBinary();
  c->users_ = 1;
  g_chips.push_back(c);
  return c;
}

void Chip::release() {
  if (--users_ > 0) return;
  if (task_) {
    stop_ = true;
    xTaskNotifyGive(task_);
    if (xSemaphoreTake(exited_, pdMS_TO_TICKS(1500)) != pdTRUE) {
      ESP_LOGE(TAG, "0x%02x: task did not stop, deleting it", unsigned(address_));
      vTaskDelete(task_);
    }
  }
  esp_timer_stop(timer_);  // not running unless the task was deleted in a wait
  esp_timer_delete(timer_);
  i2c_master_bus_rm_device(dev_);
  vSemaphoreDelete(mu_);
  vSemaphoreDelete(exited_);
  g_chips.erase(std::find(g_chips.begin(), g_chips.end(), this));
  delete this;
}

void Chip::add(Ads1115* in) {
  xSemaphoreTake(mu_, portMAX_DELAY);
  inputs_.push_back(in);
  rerate();
  xSemaphoreGive(mu_);
}

void Chip::remove(Ads1115* in) {
  xSemaphoreTake(mu_, portMAX_DELAY);  // waits for a sample in progress (well under a second)
  inputs_.erase(std::find(inputs_.begin(), inputs_.end(), in));
  rerate();
  xSemaphoreGive(mu_);
}

// Every input's data rate also depends on the chip's fastest input
// (ads1115.hpp data_rate): one conversion of a slow input must be short
// enough for a fast one to wait. With the chip's lock held.
void Chip::rerate() {
  int fastest = 1;
  for (Ads1115* in : inputs_) fastest = std::max(fastest, in->rate_hz_);
  for (Ads1115* in : inputs_) {
    in->dr_ = ads1115::data_rate(in->rate_hz_, in->avg_, fastest);
    in->word_ = ads1115::config_word(in->mux_, in->pga_, in->dr_);
  }
}

Status Chip::start(Ads1115* in) {
  xSemaphoreTake(mu_, portMAX_DELAY);
  in->next_due_ = clock::mono_us();
  in->acc_n_ = 0;
  in->acc_sum_ = in->acc_mid_ = 0;
  in->acc_sat_ = false;
  in->active_ = true;
  Status s;
  if (retry_.waiting(clock::mono_us())) {  // already failing
    in->on_error(err_);
    s = Status::Error(err::kHwError, err_);
  } else if (i2c_master_probe(bus_, address_, kI2cXferTimeoutMs) != ESP_OK) {  // samples go on: retried in a second
    I2cFailure f = i2c_failure(bus_, address_, "ADS1115");
    retry_.failed_at_start(clock::mono_us(), f.st);
    std::snprintf(err_, sizeof err_, "%s", f.msg);
    in->on_error(err_);
    s = Status::Error(err::kHwError, err_);
  } else {
    in->on_ok();
  }
  xSemaphoreGive(mu_);
  if (task_) {
    xTaskNotifyGive(task_);  // its first sample is due now
  } else {
    char name[16];
    std::snprintf(name, sizeof name, "acq_ads_%02x", unsigned(address_));
    stop_ = false;
    if (xTaskCreatePinnedToCore(task_entry, name, 3584, this, tasks::kPrioAcq, &task_, tasks::kCoreAcq) != pdPASS) {
      task_ = nullptr;
      return Status::Error(err::kHwError, "cannot create the acquisition task");
    }
  }
  return s;
}

void Chip::task_entry(void* arg) {
  static_cast<Chip*>(arg)->run();
  vTaskDelete(nullptr);
}

void Chip::timer_cb(void* arg) {
  TaskHandle_t t = static_cast<Chip*>(arg)->task_;
  if (t) xTaskNotifyGive(t);
}

// Waits until the monotonic time `t`. Another wake-up (an input starts, the
// chip is released) does not end it early.
void Chip::wait_until(int64_t t) {
  int64_t left = t - clock::mono_us();
  if (left <= 0) return;
  esp_timer_start_once(timer_, uint64_t(left));
  while ((left = t - clock::mono_us()) > 0)
    ulTaskNotifyTake(pdTRUE, std::max<TickType_t>(1, pdMS_TO_TICKS(left / 1000 + 2)));
  esp_timer_stop(timer_);  // already fired, unless another wake-up came at the same time
}

void Chip::run() {
  esp_task_wdt_add(nullptr);
  while (!stop_) {
    esp_task_wdt_reset();
    int64_t wait_us = 100000;
    xSemaphoreTake(mu_, portMAX_DELAY);
    // One conversion at a time, interleaved: of the inputs whose sample is
    // due (or under way), the one whose sample must be done soonest (due +
    // its period) converts next, so a fast input never waits for all the
    // `avg` conversions of a slow one.
    int64_t now = clock::mono_us();
    Ads1115* next = nullptr;
    for (Ads1115* in : inputs_) {
      if (!in->active_) continue;
      if (in->next_due_ <= now) {
        if (!next || in->next_due_ + in->period_us_ < next->next_due_ + next->period_us_) next = in;
      } else {
        wait_us = std::min(wait_us, in->next_due_ - now);
      }
    }
    if (next) {
      step(*next);
      wait_us = 0;
    }
    xSemaphoreGive(mu_);
    // The wait ends early when an input starts or the chip is released.
    if (wait_us > 0) ulTaskNotifyTake(pdTRUE, std::max<TickType_t>(1, pdMS_TO_TICKS((wait_us + 999) / 1000)));
  }
  esp_task_wdt_delete(nullptr);
  xSemaphoreGive(exited_);
}

// One conversion of `in`'s sample. After its `avg` conversions the sample is
// their mean, stamped at the middle of their measuring times, and the next
// one is due a period later. With the chip's lock held.
void Chip::step(Ads1115& in) {
  auto done = [&in](const Sample& s) {
    in.on_sample(s);
    in.acc_n_ = 0;
    in.acc_sum_ = in.acc_mid_ = 0;
    in.acc_sat_ = false;
    in.next_due_ += in.period_us_;
    int64_t after = clock::mono_us();
    if (in.next_due_ <= after) in.next_due_ = after + in.period_us_;  // fell behind: skip
  };
  if (retry_.waiting(clock::mono_us())) {  // failing: the chip is tried once a second
    in.on_error(err_);
    done(Sample::invalid(clock::unix_us(), retry_.st()));
    return;
  }
  int16_t raw = 0;
  int64_t started = 0;
  I2cFailure f;
  if (!convert(in, &raw, &started, &f)) {
    note_failure(in, f);
    done(Sample::invalid(clock::unix_us(), f.st));
    return;
  }
  retry_.succeeded();
  in.acc_sum_ += raw;
  in.acc_mid_ += started + ads1115::nominal_us(in.dr_) / 2;
  in.acc_sat_ = in.acc_sat_ || ads1115::saturated(raw);
  if (++in.acc_n_ < in.avg_) return;
  in.on_ok();
  // The middle is found on the monotonic clock and only then turned into
  // Unix time (the clock may be set meanwhile).
  int64_t ts = clock::unix_us() - (clock::mono_us() - in.acc_mid_ / in.avg_);
  float mv = ads1115::to_mv(double(in.acc_sum_) / in.avg_, in.range_v_);
  done({ts, mv, in.acc_sat_ ? uint8_t(kStSaturated) : uint8_t(kStOk)});
}

void Chip::note_failure(Ads1115& in, const I2cFailure& f) {
  if (!retry_.failed(clock::mono_us(), f.st)) return;
  std::snprintf(err_, sizeof err_, "%s", f.msg);
  in.on_error(err_);
}

bool Chip::read_reg(uint8_t reg, uint16_t* v) {
  uint8_t b[2];
  if (i2c_master_transmit_receive(dev_, &reg, 1, b, 2, kI2cXferTimeoutMs) != ESP_OK) return false;
  *v = uint16_t(b[0] << 8 | b[1]);
  return true;
}

I2cFailure Chip::failure(uint8_t st, const char* fmt) {
  I2cFailure f;
  f.st = st;
  std::snprintf(f.msg, sizeof f.msg, fmt, unsigned(address_));
  return f;
}

// One single-shot conversion of `in`'s input; *started is when it began.
bool Chip::convert(const Ads1115& in, int16_t* raw, int64_t* started, I2cFailure* f) {
  const uint8_t w[3] = {kRegConfig, uint8_t(in.word_ >> 8), uint8_t(in.word_ & 0xFF)};
  if (i2c_master_transmit(dev_, w, sizeof w, kI2cXferTimeoutMs) != ESP_OK) {
    *f = i2c_failure(bus_, address_, "ADS1115");
    return false;
  }
  *started = clock::mono_us();
  int64_t ready = *started + ads1115::ready_after_us(in.dr_);
  for (int extra = 0;; ++extra) {
    wait_until(ready);
    uint16_t rb = 0;
    if (!read_reg(kRegConfig, &rb)) {
      *f = i2c_failure(bus_, address_, "ADS1115");
      return false;
    }
    ads1115::Readback r = ads1115::check_readback(rb, in.word_);
    if (r == ads1115::Readback::Done) break;
    if (r == ads1115::Readback::Lost) {
      *f = failure(kStSensorError, "the ADS1115 at 0x%02x lost its settings (a power dip?) or is not an ADS1115");
      return false;
    }
    if (extra == kExtraWaits) {
      *f = failure(kStTimeout, "the ADS1115 at 0x%02x does not finish its conversions");
      return false;
    }
    ready = clock::mono_us() + kExtraWaitUs;
  }
  uint16_t v = 0;
  if (!read_reg(kRegConversion, &v)) {
    *f = i2c_failure(bus_, address_, "ADS1115");
    return false;
  }
  *raw = int16_t(v);
  return true;
}

}  // namespace

std::unique_ptr<Driver> make_ads1115() { return std::unique_ptr<Driver>(new Ads1115); }

}  // namespace wt
