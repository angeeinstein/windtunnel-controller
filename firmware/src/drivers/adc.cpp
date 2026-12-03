// Analog input on ADC1 (oneshot) with adc_cali calibration: line fitting on
// the ESP32 and ESP32-S2, curve fitting on the others (what each chip has).
#include <cmath>

#include "clock.hpp"
#include "drivers.hpp"
#include "esp_adc/adc_cali.h"
#include "esp_adc/adc_cali_scheme.h"
#include "esp_adc/adc_oneshot.h"
#include "soc/soc_caps.h"

namespace wt {
namespace {

// ADC1 unit handle shared by all adc components (configure/stop run on one task).
adc_oneshot_unit_handle_t g_unit = nullptr;
int g_users = 0;

// The chip's full ADC resolution: 12 bit, 13 bit on the ESP32-S2.
constexpr int kMaxRaw = (1 << SOC_ADC_RTC_MAX_BITWIDTH) - 1;

adc_cali_handle_t create_calibration(adc_channel_t channel, adc_atten_t atten) {
  adc_cali_handle_t h = nullptr;
#if ADC_CALI_SCHEME_CURVE_FITTING_SUPPORTED
  adc_cali_curve_fitting_config_t c = {};
  c.unit_id = ADC_UNIT_1;
  c.chan = channel;
  c.atten = atten;
  c.bitwidth = ADC_BITWIDTH_DEFAULT;
  if (adc_cali_create_scheme_curve_fitting(&c, &h) != ESP_OK) h = nullptr;
#elif ADC_CALI_SCHEME_LINE_FITTING_SUPPORTED
  (void)channel;
  adc_cali_line_fitting_config_t c = {};
  c.unit_id = ADC_UNIT_1;
  c.atten = atten;
  c.bitwidth = ADC_BITWIDTH_DEFAULT;
#if CONFIG_IDF_TARGET_ESP32
  c.default_vref = 1100;  // used when the eFuse holds no Vref
#endif
  if (adc_cali_create_scheme_line_fitting(&c, &h) != ESP_OK) h = nullptr;
#endif
  return h;
}

void delete_calibration(adc_cali_handle_t h) {
#if ADC_CALI_SCHEME_CURVE_FITTING_SUPPORTED
  adc_cali_delete_scheme_curve_fitting(h);
#elif ADC_CALI_SCHEME_LINE_FITTING_SUPPORTED
  adc_cali_delete_scheme_line_fitting(h);
#endif
}

adc_atten_t atten_from_db(double db) {
  if (db == 0) return ADC_ATTEN_DB_0;
  if (db == 2.5) return ADC_ATTEN_DB_2_5;
  if (db == 6) return ADC_ATTEN_DB_6;
  return ADC_ATTEN_DB_12;
}

class Adc : public Driver {
 public:
  ~Adc() override { stop(); }

  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    adc_unit_t unit;
    if (adc_oneshot_io_to_channel(cfg.pins.at("pin"), &unit, &channel_) != ESP_OK || unit != ADC_UNIT_1)
      return Status::Error(err::kHwError, "pin has no ADC1 channel");
    if (!g_unit) {
      adc_oneshot_unit_init_cfg_t uc = {};
      uc.unit_id = ADC_UNIT_1;
      esp_err_t e = adc_oneshot_new_unit(&uc, &g_unit);
      if (e != ESP_OK) {
        g_unit = nullptr;
        return Status::Error(err::kHwError, std::string("ADC1: ") + esp_err_to_name(e));
      }
    }
    ++g_users;
    claimed_ = true;
    adc_atten_t atten = atten_from_db(cfg.params.num("atten"));
    adc_oneshot_chan_cfg_t cc = {};
    cc.atten = atten;
    cc.bitwidth = ADC_BITWIDTH_DEFAULT;
    esp_err_t e = adc_oneshot_config_channel(g_unit, channel_, &cc);
    if (e != ESP_OK) return Status::Error(err::kHwError, std::string("ADC channel: ") + esp_err_to_name(e));
    cali_ = create_calibration(channel_, atten);

    avg_ = cfg.params.integer("avg");
    double rate = cfg.params.integer("rate_hz");
    period_us_ = static_cast<int64_t>(1e6 / rate);
    raw_ = ctx.add_input("raw", rate);
    mv_ = ctx.add_input("mv", rate);
    return Status::Ok();
  }

  Status start() override {
    report_ok();
    return Status::Ok();
  }

  void stop() override {
    if (cali_) {
      delete_calibration(cali_);
      cali_ = nullptr;
    }
    if (claimed_) {
      claimed_ = false;
      if (--g_users == 0) {
        adc_oneshot_del_unit(g_unit);
        g_unit = nullptr;
      }
    }
    report_stopped();
  }

  int64_t poll_period_us() const override { return period_us_; }

  void poll(int64_t now_us) override {
    int64_t start = clock::mono_us();
    int sum = 0;
    for (int i = 0; i < avg_; ++i) {
      int v = 0;
      if (adc_oneshot_read(g_unit, channel_, &v) != ESP_OK) {
        push(raw_, Sample::invalid(now_us, kStSensorError));
        push(mv_, Sample::invalid(now_us, kStSensorError));
        report_error("ADC read failed");
        return;
      }
      sum += v;
    }
    report_ok();
    // The avg conversions run back to back: stamp their mean at the middle of them.
    int64_t ts = now_us + (clock::mono_us() - start) / 2;
    float raw = float(sum) / float(avg_);
    uint8_t st = raw >= kMaxRaw ? uint8_t(kStSaturated) : uint8_t(kStOk);
    push(raw_, {ts, raw, st});
    int mv = 0;
    if (cali_ && adc_cali_raw_to_voltage(cali_, int(std::lround(raw)), &mv) == ESP_OK)
      push(mv_, {ts, float(mv), st});
    else
      push(mv_, Sample::invalid(ts, kStSensorError));
  }

  void add_status(cJSON* o) const override { cJSON_AddBoolToObject(o, "calibrated", cali_ != nullptr); }

 private:
  adc_channel_t channel_ = ADC_CHANNEL_0;
  adc_cali_handle_t cali_ = nullptr;
  bool claimed_ = false;
  int avg_ = 1;
  int64_t period_us_ = 100000;
  SampleRing* raw_ = nullptr;
  SampleRing* mv_ = nullptr;
};

}  // namespace

std::unique_ptr<Driver> make_adc() { return std::unique_ptr<Driver>(new Adc); }

}  // namespace wt
