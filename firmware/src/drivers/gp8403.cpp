// GP8403 2-output 12-bit DAC with 0-5 V or 0-10 V outputs (DFRobot DFR0971):
// a clean analogue voltage, e.g. the setpoint input of the fan's drive. One
// component per output; both outputs of a chip share its range (config
// validation checks that two components on one chip agree on it). The
// register protocol is in core/gp8403.hpp.
//
// Setpoints in % of the range are clamped to 0..100 and faded at
// max_rate_pct_s on the actuator tick, like pwm_out. The I2C writes run in
// poll() on acq_poll (every 10 ms), not on the actuator task, so a stuck bus
// never holds up the failsafe checks of the other outputs. A write goes out
// when the 12-bit code changes, and the range and the value once a second
// anyway: a chip that lost power for a moment comes back at 0 V with its
// default range, and is set again within a second.
//
// When the chip's state is not known (at start, and after failed writes) it
// is set in three steps: 0 V, the range, the value. A chip still at its
// other range (10 V where the config says 5) so never shows twice the level,
// whatever code it held. The once-a-second refresh writes the range before
// the value: the same range again changes nothing, and a chip that restarted
// is at 0 V until the value comes.
//
// A failed write is retried at the next poll; after 3 in a row the
// component reports the error in plain words, level_cmd is null and the chip
// is tried every 200 ms (all three steps) until a write goes through.
// level_cmd reports what the chip took: on change (at most every 100 ms
// while fading, the end value at once) and once a second.
//
// Failsafe: hold keeps the level, value goes there (faded like a setpoint),
// disable drives 0 V at once. Stopping the component (removed or changed in
// a new config, the node stopping its components) sets the output to 0 V
// first: the chip would otherwise keep its last voltage with nothing
// watching it.
#include <atomic>
#include <cmath>
#include <cstdio>

#include "actuator.hpp"
#include "clock.hpp"
#include "drivers.hpp"
#include "esp_log.h"
#include "gp8403.hpp"
#include "i2c_bus.hpp"

namespace wt {
namespace {

constexpr int64_t kPollUs = 10000;          // the writes: every actuator tick
constexpr int64_t kRefreshUs = 1000000;     // value and range again once a second
constexpr int kErrorsBeforeReport = 3;      // failed writes in a row before the error
constexpr int64_t kRetryUs = 200000;        // then the chip is tried this often
constexpr int64_t kReportUs = 1000000;      // level_cmd at least once a second
constexpr int64_t kFadeReportUs = 100000;   // and at most 10 times a second while it fades
constexpr int kStopTries = 3;               // the 0 V write when the component stops

const char* TAG = "gp8403";

// What a write sets (Gp8403::write).
enum class Write { Value, Refresh, Reset };  // the value; the range, then the value; 0 V, the range, the value

class Gp8403 : public Driver {
 public:
  ~Gp8403() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    I2cBus* bus = i2c_bus_of(cfg, ctx);
    if (!bus) return Status::Error(err::kHwError, "I2C bus is not available");
    bus_ = bus->handle();
    bus_hz_ = bus->freq_hz();
    address_ = uint16_t(cfg.params.integer("address"));
    output_ = cfg.params.integer("output");
    range_v_ = cfg.params.num("range_v");
    rate_ = float(cfg.params.num("max_rate_pct_s"));
    pos_ = target_ = clampf(float(cfg.params.num("initial")), 0, 100);
    want_ = pos_;
    Status s = i2c_add_device(*bus, address_, &dev_);
    if (!s.ok()) return s;
    // Reported once a second, and up to 10 times a second while fading.
    cmd_ = ctx.add_input("level_cmd", 1, 1e6 / kFadeReportUs);
    return Status::Ok();
  }

  // The initial level, before the first setpoint (0 V, the range, the value).
  Status start() override {
    int64_t mono = clock::mono_us();
    float want = want_.load();
    uint16_t c = gp8403::code(want);
    if (!write(c, Write::Reset)) {  // polls go on: the next try is in 200 ms
      I2cFailure f = failure();
      errors_ = kErrorsBeforeReport;
      next_try_ = mono + kRetryUs;
      st_ = f.st;
      failing_ = true;
      report_error("%s", f.msg);
      return Status::Error(err::kHwError, f.msg);
    }
    took(c, want, mono, true);
    report_ok();
    return Status::Ok();
  }

  // 0 V first: nothing drives the output any more. Tried kStopTries times,
  // each bounded by the transfer timeout.
  void stop() override {
    if (dev_) {
      if (!zero()) ESP_LOGE(TAG, "%s: could not set the GP8403 at 0x%02x, output %d to 0 V while stopping",
                            id_.c_str(), unsigned(address_), output_);
      i2c_master_bus_rm_device(dev_);
      dev_ = nullptr;
    }
    report_stopped();
  }

  // A config without this output is about to be stored: 0 V now. Setpoints
  // that still come before the new config is applied may raise it again for
  // those few milliseconds; stop() then sets 0 V once more.
  bool off_before_removal() override {
    pos_ = target_ = 0;
    want_ = 0;
    settled_ = true;
    if (!dev_ || !zero()) return false;
    written_ = 0;  // the poll lock is held: poll() is not running
    level_ = 0;
    return true;
  }

  int64_t poll_period_us() const override { return kPollUs; }

  void poll(int64_t now_us) override {
    int64_t mono = clock::mono_us();
    float want = want_.load();
    uint16_t c = gp8403::code(want);
    bool due = errors_ == 0 ? int(c) != written_ || mono >= next_refresh_
                            : errors_ < kErrorsBeforeReport || mono >= next_try_;
    if (due) {
      Write w = errors_ > 0 ? Write::Reset : mono >= next_refresh_ ? Write::Refresh : Write::Value;
      if (write(c, w)) {
        took(c, want, mono, w != Write::Value);
        report_ok();
      } else if (++errors_ >= kErrorsBeforeReport) {
        errors_ = kErrorsBeforeReport;
        next_try_ = mono + kRetryUs;
        I2cFailure f = failure();
        st_ = f.st;
        failing_ = true;
        report_error("%s", f.msg);
      }
    } else if (errors_ == 0) {
      level_ = want;  // a change within one code step: the chip has it already
    }

    // level_cmd: a change at once (while fading at most every 100 ms; its
    // end value at once), the current level once a second anyway.
    bool failing = failing_.load();
    float level = failing ? NAN : level_.load();
    bool changed = failing ? !std::isnan(reported_) : level != reported_;
    bool settled = failing || settled_.load();
    int64_t since = mono - last_report_;
    if (since >= kReportUs || (changed && (settled || since >= kFadeReportUs))) {
      last_report_ = mono;
      reported_ = level;
      push(cmd_, failing ? Sample::invalid(now_us, st_) : Sample{now_us, level, kStOk});
    }
  }

  bool set_output(const std::string& channel, float v) override {
    if (channel != "level" || !std::isfinite(v)) return false;
    target_ = clampf(v, 0, 100);
    return true;
  }

  void actuate(int64_t mono_us, int64_t unix_us, float dt_s) override {
    (void)mono_us;
    (void)unix_us;
    pos_ = rate_limit(pos_, target_, rate_, dt_s);
    want_ = pos_;
    settled_ = pos_ == target_;
  }

  void failsafe(FailsafeAction a, float value) override {
    switch (a) {
      case FailsafeAction::Hold:
        target_ = pos_;
        break;
      case FailsafeAction::Value:
        set_output("level", value);  // faded like a setpoint
        break;
      case FailsafeAction::Disable:
        pos_ = target_ = 0;  // 0 V at once, without a fade
        want_ = 0;
        settled_ = true;
        break;
    }
  }

  void add_status(cJSON* o) const override {
    if (failing_) {
      cJSON_AddNullToObject(o, "level");
    } else {
      float level = level_;
      cJSON_AddNumberToObject(o, "level", level);
      cJSON_AddNumberToObject(o, "volts", gp8403::volts(gp8403::code(level), range_v_));
    }
    cJSON_AddNumberToObject(o, "target", target_);
  }

 private:
  // Sets the output to code `c` (Write says in which steps).
  bool write(uint16_t c, Write w) {
    if (w == Write::Reset && !write_code(0)) return false;
    if (w != Write::Value) {
      const uint8_t r[2] = {gp8403::kRegRange, gp8403::range_byte(range_v_)};
      if (i2c_master_transmit(dev_, r, sizeof r, i2c_timeout_ms(bus_hz_, sizeof r + 1)) != ESP_OK) return false;
    }
    return write_code(c);
  }

  bool write_code(uint16_t c) {
    uint8_t b[3];
    gp8403::output_bytes(output_, c, b);
    return i2c_master_transmit(dev_, b, sizeof b, i2c_timeout_ms(bus_hz_, sizeof b + 1)) == ESP_OK;
  }

  bool zero() {
    for (int i = 0; i < kStopTries; ++i)
      if (write_code(0)) return true;
    return false;
  }

  // The chip took code `c` (level `want`).
  void took(uint16_t c, float want, int64_t mono, bool full) {
    written_ = c;
    errors_ = 0;
    if (full) next_refresh_ = mono + kRefreshUs;
    level_ = want;
    failing_ = false;
  }

  I2cFailure failure() {
    I2cFailure f = i2c_failure(bus_, address_, "GP8403");
    if (f.answers)
      std::snprintf(f.msg, sizeof f.msg, "the GP8403 at 0x%02x answers but did not take the value",
                    unsigned(address_));
    return f;
  }

  i2c_master_bus_handle_t bus_ = nullptr;
  uint32_t bus_hz_ = 400000;  // its clock: transfer timeouts (i2c_timeout_ms)
  i2c_master_dev_handle_t dev_ = nullptr;
  uint16_t address_ = 0x58;
  int output_ = 0;
  double range_v_ = 10;
  float rate_ = 0;

  // Setpoints and the fade: set_output(), actuate() and failsafe(), all with
  // the layer lock held.
  float pos_ = 0, target_ = 0;  // level in %
  // Read by poll() (acq_poll, without the layer lock) and add_status().
  std::atomic<float> want_{0};     // the level to output now (the fade's position)
  std::atomic<bool> settled_{true};
  std::atomic<float> level_{0};    // the level the chip took
  std::atomic<bool> failing_{false};

  // poll() only (and start(), before the polls begin).
  int written_ = -1;  // code the chip took last, -1: none yet
  int errors_ = 0;    // failed writes in a row
  int64_t next_try_ = 0, next_refresh_ = 0;
  uint8_t st_ = kStOk;  // status of the last failure
  float reported_ = NAN;
  int64_t last_report_ = 0;
  SampleRing* cmd_ = nullptr;
};

}  // namespace

std::unique_ptr<Driver> make_gp8403() { return std::unique_ptr<Driver>(new Gp8403); }

}  // namespace wt
