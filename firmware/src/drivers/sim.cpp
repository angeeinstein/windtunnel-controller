// Simulated signal for tests. Every sample has status 1 (simulated).
#include "clock.hpp"
#include "drivers.hpp"
#include "simgen.hpp"

namespace wt {
namespace {

class Sim : public Driver {
 public:
  Status configure(const ComponentConfig& cfg, Context& ctx) override {
    gen_.reset(new SimGen(SimGen::wave_from_name(cfg.params.str("waveform")), cfg.params.num("amplitude"),
                          cfg.params.num("offset"), cfg.params.num("period_s"), cfg.params.num("noise"),
                          static_cast<uint32_t>(clock::mono_us()) | 1u));
    double rate = cfg.params.integer("rate_hz");
    period_us_ = static_cast<int64_t>(1e6 / rate);
    ring_ = ctx.add_input("value", rate);
    return Status::Ok();
  }

  Status start() override {
    t0_ = clock::mono_us();
    report_ok();
    return Status::Ok();
  }

  void stop() override { report_stopped(); }

  int64_t poll_period_us() const override { return period_us_; }

  void poll(int64_t now_us) override {
    double t = double(clock::mono_us() - t0_) / 1e6;
    push(ring_, {now_us, static_cast<float>(gen_->value(t)), kStSimulated});
  }

 private:
  std::unique_ptr<SimGen> gen_;
  int64_t period_us_ = 100000, t0_ = 0;
  SampleRing* ring_ = nullptr;
};

}  // namespace

std::unique_ptr<Driver> make_sim() { return std::unique_ptr<Driver>(new Sim); }

}  // namespace wt
