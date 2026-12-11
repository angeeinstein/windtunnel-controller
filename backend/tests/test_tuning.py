"""The controller tuning (D62): the analysis on synthetic data, the controller's gain table and
Smith predictor, the whole program against a fast simulated plant, its API, and the typed-in air
temperature."""

import asyncio
import json
import math
import random
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from windtunnel.app import Core, create_app
from windtunnel.clock import now_us
from windtunnel.config import Settings
from windtunnel.control import AirspeedController, ControllerSettings, gains_at
from windtunnel.tuning import (
    Tuning,
    TunnelModel,
    build_model,
    fit_fopdt,
    large_step,
    model_check,
    operating_points,
    periodogram_peak,
    recommend,
    reference_sequence,
    simc,
    simulate,
    steadiness,
    step_metrics,
    summary,
)

# ---------------------------------------------------------------- analysis on synthetic data


def fopdt_series(gain, dead, tau, du=5.0, v0=10.0, noise=0.0, seconds=60.0, dt=0.05, seed=1):
    """A step of the fan by du at t = 100 s, the airspeed answering as first order plus dead time."""
    rng = random.Random(seed)
    t = [100.0 - 2.0 + i * dt for i in range(int((seconds + 2.0) / dt))]
    v = []
    for a in t:
        x = a - 100.0
        s = 0.0 if x < dead else 1 - math.exp(-(x - dead) / tau)
        v.append(v0 + gain * du * s + noise * rng.gauss(0, 1))
    return t, v


@pytest.mark.parametrize(("gain", "dead", "tau"), [(0.27, 1.4, 3.2), (0.2, 0.8, 1.5), (0.3, 2.1, 8.0)])
def test_the_step_fit_recovers_the_parameters(gain, dead, tau):
    t, v = fopdt_series(gain, dead, tau)
    fit = fit_fopdt(t, v, 100.0, 5.0)
    assert fit["gain"] == pytest.approx(gain, rel=0.01)
    assert fit["dead_time_s"] == pytest.approx(dead, abs=0.06)
    assert fit["time_constant_s"] == pytest.approx(tau, rel=0.02)
    assert fit["fit_rmse"] < 0.01 and len(fit["v_fit"]) == len(t)


def test_the_step_fit_with_noise_and_a_step_down():
    for seed in range(5):
        t, v = fopdt_series(0.25, 1.5, 4.0, du=-5.0, noise=0.06, seed=seed)
        fit = fit_fopdt(t, v, 100.0, -5.0)
        assert fit["gain"] == pytest.approx(0.25, rel=0.04)
        assert fit["dead_time_s"] == pytest.approx(1.5, abs=0.25)
        assert fit["time_constant_s"] == pytest.approx(4.0, rel=0.1)
        assert fit["fit_rmse"] == pytest.approx(0.06, rel=0.15)
        assert fit["v_to"] == pytest.approx(10.0 - 1.25, abs=0.05)
    assert fit_fopdt(t, v, 100.0, 0.0) is None  # no step, nothing to fit


def test_the_periodogram_finds_a_fluctuation_and_nothing_in_plain_noise():
    t = [i * 0.05 for i in range(1200)]  # 60 s at 20 Hz
    found, false = [], 0
    for seed in range(10):
        rng = random.Random(seed)
        drift = [12.0 + 0.002 * a for a in t]
        noise = [rng.gauss(0, 0.05) for _ in t]
        peak = periodogram_peak(t, [d + n + 0.06 * math.sin(2 * math.pi * 0.8 * a) for a, d, n in zip(t, drift, noise, strict=True)])
        found.append(peak)
        false += periodogram_peak(t, [d + n for d, n in zip(drift, noise, strict=True)]) is not None
    assert false == 0
    hits = [f for f in found if f is not None]
    assert len(hits) >= 8 and all(abs(f - 0.8) < 0.05 for f in hits)


def test_steadiness_statistics():
    t = [i * 0.05 for i in range(600)]
    rng = random.Random(3)
    v = [8.0 + 0.01 * a + rng.gauss(0, 0.1) for a in t]  # 0.6 m/s per minute of drift
    s = steadiness(t, v)
    assert s["v_mean"] == pytest.approx(8.15, abs=0.02)
    assert s["drift_per_min"] == pytest.approx(0.6, abs=0.05)
    assert s["v_std"] == pytest.approx(math.sqrt(0.1**2 + (0.01 * 30) ** 2 / 12), rel=0.1)  # noise and drift
    assert 0.4 < s["v_p2p"] < 1.0 and s["peak_hz"] is None


def test_operating_points_combine_the_repeats_per_level_and_direction():
    def step(level, direction, gain, dead, tau, v_from):
        return {"level": level, "direction": direction, "fan_from": 30 + 10 * level, "fan_to": 35 + 10 * level,
                "gain": gain, "dead_time_s": dead, "time_constant_s": tau, "v_from": v_from, "v_to": v_from + 5 * gain}
    steps = [step(1, "up", 0.24, 1.4, 3.0, 10.0), step(1, "up", 0.26, 1.6, 3.4, 10.0), step(1, "down", 0.25, 1.5, 5.0, 10.0),
             step(0, "up", 0.3, 2.0, 4.0, 6.0), step(0, "up", 0.0, 2.0, 4.0, 6.0)]  # no change: left out
    ops = operating_points(steps)
    assert [p["fan"] for p in ops] == [32.5, 42.5]  # sorted by airspeed
    up = ops[1]["up"]
    assert (up["gain"], up["dead_time_s"], up["time_constant_s"], up["n"]) == (0.25, 1.5, 3.2, 2)
    assert up["spread"] == {"gain": 0.01, "dead_time_s": 0.1, "time_constant_s": 0.2}
    assert ops[1]["down"]["n"] == 1 and ops[0]["down"] is None and ops[0]["up"]["n"] == 1


def test_large_steps_give_acceleration_and_rise_time():
    t = [i * 0.05 for i in range(800)]
    v = [5.0 + min(10.0, max(0.0, 2.0 * (a - 10))) for a in t]  # 2 m/s² from t = 10 s to 15 s
    up = large_step(t, v, 10.0, 5.0)
    assert up["max_accel"] == pytest.approx(2.0, rel=0.05) and up["max_decel"] is None
    assert up["rise_s"] == pytest.approx(4.0, abs=0.2)  # 10 → 90 % of 10 m/s at 2 m/s²
    down = large_step(t, [20.0 - x for x in v], 10.0, 15.0)
    assert down["max_decel"] == pytest.approx(2.0, rel=0.05) and down["max_accel"] is None


STATIC = [(5.0, 0.0), (15.0, 2.7), (25.0, 5.4), (35.0, 8.1), (45.0, 10.8), (55.0, 13.5), (65.0, 16.2), (75.0, 18.9)]


def test_the_model_check_of_a_model_on_its_own_response():
    model = TunnelModel(STATIC, [(5, 0.27, 1.5, 3.0), (15, 0.27, 1.2, 2.5)], [(5, 0.27, 1.5, 4.5), (15, 0.27, 1.2, 4.0)])
    rng = random.Random(2)
    t, fan, v = [], [], []
    model.reset(10.8, 45.0)
    u = 45.0
    for i in range(2400):
        if i % 40 == 0 and i >= 200:  # settled at 45 % first, as the run is
            u = 45.0 + rng.choice((-3.0, 3.0))
        t.append(i * 0.05)
        fan.append(u)
        v.append(model.v)
        model.step(u, 0.05)
    check = model_check(model, [{"t": t, "v": v, "fan": fan}])
    assert check["rmse"] < 1e-6 and check["r2"] > 0.999
    assert len(check["t"]) <= 300 and len(check["v_model"]) == len(check["t"])


def test_simc_numbers():
    # Kc = T / (K (τc + L)) = 3 / (0.25 · 3) = 4; Ti = min(T, 4 (τc + L)) = 3; Ki = 4 / 3
    assert simc(0.25, 3.0, 1.5, 1.5) == pytest.approx((4.0, 4 / 3))
    # A slow tunnel: Ti = 4 (τc + L) = 8 < T = 20; Kc = 20 / (0.2 · 2) = 50 (the limit)
    assert simc(0.2, 20.0, 1.0, 1.0) == pytest.approx((50.0, 50.0 / 8))
    # the longer integral time tried besides
    assert simc(0.25, 3.0, 1.5, 1.5, ti_longer=2.0) == pytest.approx((4.0, 2 / 3))


def test_the_recommendation_stays_within_what_the_settings_accept():
    """A tunnel that seems to react hardly at all to the fan (tiny gain) and a very unsteady flow:
    Kp and the tolerance would come out beyond the settings' limits. They are limited, with a note,
    and the comparison marks exactly the recommended candidate."""
    ops = [{"v": v, "fan": u, "up": {"gain": 0.005, "dead_time_s": 1.5, "time_constant_s": 3.0},
            "down": {"gain": 0.005, "dead_time_s": 1.5, "time_constant_s": 4.0}} for u, v in ((25.0, 5.4), (55.0, 13.5))]
    model = build_model({"up": [list(p) for p in STATIC], "down": []}, ops, [])
    rec, comparison, _ = recommend(ops, model, ControllerSettings(ff_table=[(v, u) for u, v in STATIC[1:]]), 3.0, None,
                                   (4.0, 15.0), 1)
    assert 0 < rec["kp"] <= 50 and 0 <= rec["ki"] <= 20 and rec["tolerance"] == 5.0
    assert all(0 < kp <= 50 and 0 <= ki <= 20 for _, kp, ki in rec["gain_table"])
    assert any("limited to it" in n for n in rec["notes"]) and any("limited to 5 m/s" in n for n in rec["notes"])
    marked = [e for e in comparison if e["chosen"]]
    assert len(marked) == 1 and marked[0]["structure"] == rec["structure"]
    assert (marked[0]["settings"]["kp"], marked[0]["settings"]["ki"]) == (rec["kp"], rec["ki"])


# ---------------------------------------------------------------- controller
def test_the_gain_table_is_interpolated_at_the_setpoint_and_flat_beyond():
    cfg = ControllerSettings(kp=3.0, ki=1.2)
    assert gains_at(cfg, 12.0) == (3.0, 1.2)  # empty: kp and ki everywhere
    cfg.gain_table = [[5.0, 4.0, 1.0], [15.0, 2.0, 0.5]]
    assert gains_at(cfg, 10.0) == pytest.approx((3.0, 0.75))
    assert gains_at(cfg, 0.0) == (4.0, 1.0) and gains_at(cfg, 30.0) == (2.0, 0.5)
    # the controller uses them: the P part at a held setpoint of 10 m/s with 1 m/s of error
    ctl = AirspeedController(ControllerSettings(feedforward=False, gain_table=[[5.0, 4.0, 0.0], [15.0, 2.0, 0.0]]))
    ctl.reset(10.0, 0.0, settled=True)
    assert ctl.step(10.0, 9.0, 0.05, 50.0) == pytest.approx(3.0)


def test_the_smith_predictor_overshoots_less_than_pi_on_a_long_dead_time():
    """Same gains, a tunnel with a 3 s dead time whose model the predictor knows."""
    points = [(5.0, 0.27, 3.0, 3.0), (15.0, 0.27, 3.0, 3.0)]
    model = TunnelModel(STATIC, points, points)
    seq, end = reference_sequence(5.0, 18.0, 40.0, 1)
    ff = [(v, u) for u, v in STATIC[1:]]
    results = {}
    for structure in ("pi", "smith"):
        cfg = ControllerSettings(kp=3.0, ki=1.2, ramp=2.0, ff_table=ff, structure=structure,
                                 model={"points": [list(p) for p in points]})
        results[structure] = step_metrics(simulate(cfg, model, seq, end), seq, 0.2)
    assert results["smith"]["stable"] and results["smith"]["settle_s"] is not None
    assert results["smith"]["overshoot_pct"] < 10 < results["pi"]["overshoot_pct"]
    assert results["smith"]["settle_s"] < results["pi"]["settle_s"]


def test_tuning_settings_are_checked_saved_and_loaded(tmp_path):
    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    c = core.control
    for bad in ({"gain_table": [[10, 3, 1], [5, 2, 1]]}, {"gain_table": [[5, -1, 1]]}, {"gain_table": [[5, 1]]},
                {"structure": "smith"}, {"model": {"points": [[5, 0.0, 1.0, 3.0]]}}, {"structure": "pid"}):
        with pytest.raises(ValueError):
            c.update_settings(bad)
    c.cfg.tuned = 123
    c.update_settings({"kp": c.cfg.kp, "ramp": 1.5})  # the same Kp: still the tuned settings
    assert c.cfg.tuned == 123
    c.update_settings({"structure": "smith", "gain_table": [[5, 4, 1], [15, 2, 0.5]],
                       "model": {"points": [[5, 0.3, 1.6, 4.0], [15, 0.25, 1.2, 3.0]]}})
    assert c.cfg.tuned is None  # changed by hand
    again = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False).control
    d = again.settings_dict()
    assert d["structure"] == "smith" and d["gain_table"] == [[5, 4, 1], [15, 2, 0.5]]
    assert d["model"] == {"points": [[5, 0.3, 1.6, 4.0], [15, 0.25, 1.2, 3.0]]} and d["tuned"] is None
    # settings tried by the tuning are not shown or saved, and nothing can change them meanwhile
    c.try_settings(ControllerSettings(kp=9.0))
    assert c.cfg.kp == 9.0 and c.settings_dict()["kp"] == 3.0
    with pytest.raises(ValueError):
        c.update_settings({"kp": 4.0})
    c.try_settings(None)
    assert c.cfg.kp == 3.0 and c.ctl.cfg is c.cfg


# ---------------------------------------------------------------- the whole program
class FastTunnel:
    """A dev core whose simulated plant, airspeed and control loop run on a virtual clock."""

    def __init__(self, data_dir: Path, stop_at: float | None = None) -> None:
        self.core = Core(Settings(mode="dev", data_dir=data_dir), start_sim=False)
        self.control, self.plant = self.core.control, self.core.plant
        self.control.ui_clients = 1
        self.clock = 0.0
        self.stop_at = stop_at
        self.lines: list[str] = []
        self.fractions: list[float] = []
        self.reading()

    def reading(self) -> None:
        p = self.plant
        v = max(0.0, p.airspeed() * (1 + 0.004 * p.gauss()) + 0.02 * p.gauss())
        self.core.store.add("airspeed", [(now_us(), v, 0)])

    async def sleep(self, dt: float) -> None:
        for _ in range(max(1, round(dt / 0.05))):
            self.plant.step(0.05)
            self.clock += 0.05
            self.reading()
            self.control.tick(0.05)
            if self.stop_at is not None and self.clock >= self.stop_at and self.control.mode != "stopped":
                self.control.stop("user")  # STOP on the screen

    @staticmethod
    async def offload(fn, *args):
        return fn(*args)

    def report(self, fraction: float, line: str | None) -> None:
        self.fractions.append(fraction)
        if line:
            self.lines.append(line)

    def run(self, length: str = "quick", max_fan: float = 100.0) -> dict:
        tuning = Tuning(self.control, self.report, length, max_fan, sleep=self.sleep, now=lambda: self.clock,
                        offload=self.offload)
        return asyncio.run(tuning.run())


@pytest.fixture(scope="module")
def quick_report(tmp_path_factory) -> tuple[dict, FastTunnel]:
    tunnel = FastTunnel(tmp_path_factory.mktemp("tuning"))
    t0 = time.monotonic()
    report = tunnel.run()
    assert time.monotonic() - t0 < 60
    return report, tunnel


def test_the_quick_program_measures_the_tunnel_and_recommends_settings(quick_report):
    report, tunnel = quick_report
    c = tunnel.control
    assert report["completed"] and report["stopped_reason"] is None
    assert 15 * 60 < report["duration_s"] < 25 * 60  # quick: about 20 min
    assert c.mode == "stopped" and c.output == 0.0
    assert c.saved_cfg is None and c.cfg.kp == 3.0 and c.cfg.tuned is None  # nothing applied
    # the fan curve, up to where the tunnel saturates (20 m/s), and down
    up = dict(report["fan_curve"]["up"])
    assert up[55.0] == pytest.approx(12.9, abs=0.4) and max(up.values()) < 21
    assert report["fan_curve"]["down"][-1][0] == 5.0
    assert len(report["steady"]) == 3 and len(report["steps"]) == 6 and len(report["large_steps"]) == 2
    # the plant: dead time 0.9 + 8 / (v + 6) s (plus the drive's ramp), time constant longer down
    for p in report["operating_points"]:
        assert 1.2 < p["up"]["dead_time_s"] < 2.4
        assert p["down"]["time_constant_s"] > p["up"]["time_constant_s"]
        assert p["up"]["gain"] == pytest.approx(0.26, abs=0.07)
    assert report["large_steps"][0]["max_accel"] > report["large_steps"][1]["max_decel"] > 0
    rec = report["recommendation"]
    assert rec["structure"] in ("pi", "pi_scheduled", "smith") and rec["kp"] > 0 and rec["ki"] > 0
    assert 0.1 <= rec["tolerance"] <= 0.5 and 0.5 <= rec["ramp"] <= 5
    assert rec["notes"] and rec["model"]["points"]
    names = [e["name"] for e in report["comparison"]]
    assert names[0] == "Current settings" and len(names) == 4
    marked = [e for e in report["comparison"] if e["chosen"]]
    assert len(marked) == 1 and marked[0] is not report["comparison"][0]
    chosen = marked[0]
    assert chosen["structure"] == rec["structure"]
    assert (chosen["settings"]["kp"], chosen["settings"]["ki"]) == (rec["kp"], rec["ki"])  # the very candidate
    assert chosen["robust"] and chosen["overshoot_pct"] <= 5
    assert all(len(e["t"]) <= 300 for e in report["comparison"])
    ver = report["verification"]
    assert set(ver) == {"current", "proposed"} and ver["proposed"]["iae"] > 0
    assert all(trial["stopped"] is None and trial["v_peak"] < report["conditions"]["v_limit"] for trial in ver.values())
    assert report["model_check"] is None  # quick has no PRBS
    lo, hi = report["conditions"]["v_range"]
    assert 0 < lo < hi < 21
    s = summary(report)
    assert s["structure"] == rec["structure"] and s["dead_time_s"][0] <= s["dead_time_s"][1]
    assert s["v_range"] == [lo, hi]  # the list shows the report's usable range
    # progress: phase, step and the time left
    assert any(line.startswith("Fan curve: ") and "min left" in line for line in tunnel.lines)
    assert all(0 <= f < 1 for f in tunnel.fractions) and tunnel.fractions[-1] > 0.9
    json.dumps(report)


def test_the_fan_power_allowed_holds_in_every_phase(tmp_path):
    """With 45 % allowed, the airspeed held in the trial must not take the fan above it either."""
    tunnel = FastTunnel(tmp_path)
    fans: list[float] = []
    reading = tunnel.reading

    def watched() -> None:
        reading()
        fans.append(tunnel.plant.u)  # what the fan got
    tunnel.reading = watched
    report = tunnel.run(max_fan=45.0)
    assert report["completed"] and report["verification"]
    assert max(fans) <= 45.0 + 1e-9
    for trial in report["verification"].values():
        assert max(trial["fan"]) <= 45.0 + 1e-9
    assert tunnel.control.ctl.u_max == 100.0  # the full output is back afterwards


def test_a_trial_past_the_limit_ends_only_that_trial(tmp_path):
    """Badly tuned current settings overshoot past the run's limit (max − 1.5 m/s): that trial is
    stopped, the fan turned down, and the proposed settings are still tried."""
    tunnel = FastTunnel(tmp_path)
    peak: list[float] = []
    reading = tunnel.reading

    def watched() -> None:
        reading()
        peak.append(tunnel.plant.v)
    tunnel.reading = watched
    cfg = tunnel.control.cfg
    cfg.max_airspeed, cfg.kp, cfg.ki, cfg.ramp = 16.0, 20.0, 4.0, 10.0
    report = tunnel.run()
    assert report["completed"] and report["stopped_reason"] is None
    current, proposed = report["verification"]["current"], report["verification"]["proposed"]
    assert current["stopped"] == "overshoot" and current["v_peak"] > report["conditions"]["v_limit"] == 14.5
    assert current["iae"] is None and current["settle_s"] is None and current["overshoot_pct"] > 0
    assert proposed["stopped"] is None and proposed["iae"] > 0
    assert max(peak) < 16.0 + 0.5  # the run's hard limit never came into play
    assert any("trial was stopped early" in line for line in tunnel.lines)


def test_a_low_fan_power_allowed_gives_a_finer_fan_curve(tmp_path):
    """Quick steps the fan curve by 10 %: with 40 % allowed that leaves too few points where the air
    moves, so the steps are finer. Below 30 % allowed the tuning refuses to start."""
    tunnel = FastTunnel(tmp_path)
    report = tunnel.run(max_fan=40.0)
    assert report["completed"], report["stopped_reason"]
    fans = [u for u, _ in report["fan_curve"]["up"]]
    assert fans[:3] == [5.0, 10.0, 15.0] and max(fans) <= 40.0
    with pytest.raises(ValueError, match="too low"):
        Tuning(tunnel.control, tunnel.report, "quick", 25.0)


def test_the_fan_is_watched_during_the_analysis(tmp_path):
    """The analysis runs while the fan still turns: a lost airspeed then ends the run too."""
    tunnel = FastTunnel(tmp_path)
    lost = False
    reading = tunnel.reading

    def maybe() -> None:
        if lost:
            tunnel.core.store.add("airspeed", [(now_us(), None, 0)])
        else:
            reading()
    tunnel.reading = maybe

    async def slow(fn, *args):
        nonlocal lost
        if fn.__name__ == "analyse" and args[2]:  # the analysis of the whole run, the fan turning
            lost = True
            for _ in range(20):
                await asyncio.sleep(0)
        return fn(*args)
    tunnel.offload = slow
    report = tunnel.run()
    assert report["completed"] is False and "airspeed reading was lost" in report["stopped_reason"]
    assert report["recommendation"] is not None and report["verification"] is None  # analysed after the stop
    assert not any(line.startswith("Trying the settings") for line in tunnel.lines)  # it ended in the analysis
    assert tunnel.control.mode == "stopped"


def test_a_failing_analysis_keeps_what_was_measured(tmp_path, monkeypatch):
    import windtunnel.tuning as tuning

    def broken(*args):
        raise ZeroDivisionError("division by zero")
    monkeypatch.setattr(tuning, "analyse", broken)
    tunnel = FastTunnel(tmp_path)
    report = tunnel.run()
    assert report["completed"] is False and report["stopped_reason"] == "The analysis failed: division by zero."
    assert tunnel.control.mode == "stopped" and report["recommendation"] is None and report["verification"] is None
    assert report["fan_curve"]["up"] and len(report["steps"]) == 6 and report["steps"][0]["gain"] is None
    assert report["steps"][0]["t"] and report["steady"][0]["v"] and report["large_steps"]
    json.dumps(report)


def test_a_stop_part_way_keeps_what_was_measured(tmp_path):
    tunnel = FastTunnel(tmp_path, stop_at=600.0)  # during the steadiness, before any small step
    report = tunnel.run()
    c = tunnel.control
    assert report["completed"] is False and "stopped" in report["stopped_reason"]
    assert report["duration_s"] == pytest.approx(600, abs=2)
    assert c.mode == "stopped" and c.saved_cfg is None and c.cfg.kp == 3.0
    assert report["fan_curve"]["up"] and report["steady"] and not report["steps"]
    assert report["recommendation"] is None and report["verification"] is None
    # a stop during the trial with other settings brings the saved ones back
    tunnel = FastTunnel(tmp_path / "b", stop_at=1050.0)
    report = tunnel.run()
    assert report["completed"] is False and report["recommendation"] is not None
    assert tunnel.control.saved_cfg is None and tunnel.control.cfg.kp == 3.0 and tunnel.control.mode == "stopped"


# ---------------------------------------------------------------- API
@pytest.fixture()
def client(tmp_path: Path):
    app = create_app(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
    with TestClient(app) as c:
        yield c


def test_starting_the_tuning_needs_the_pin_an_empty_test_section_and_a_stopped_fan(client):
    c = client.app.state.core
    body = {"length": "quick", "max_fan": 80, "confirm_empty": True}
    assert client.post("/api/control/tuning", json=body).status_code == 403
    client.post("/api/auth/unlock", json={"pin": "1234"})
    r = client.post("/api/control/tuning", json={**body, "confirm_empty": False})
    assert r.status_code == 400 and "empty" in r.json()["error"]["message"]
    assert client.post("/api/control/tuning", json={**body, "length": "long"}).status_code == 422
    assert client.post("/api/control/tuning", json={**body, "max_fan": 0}).status_code == 422
    r = client.post("/api/control/tuning", json={**body, "max_fan": 25})
    assert r.status_code == 400 and r.json()["error"]["code"] == "max_fan_too_low" and "30 %" in r.json()["error"]["message"]
    c.store.add("airspeed", [(now_us(), 0.1, 0)])
    client.post("/api/control/start", json={"mode": "manual"})
    assert client.post("/api/control/tuning", json=body).json()["error"]["code"] == "tunnel_running"
    client.post("/api/control/stop")
    c.control.hold = "Install update (the control software restarts)"
    assert client.post("/api/control/tuning", json=body).json()["error"]["code"] == "busy"
    c.control.hold = None
    # Started with an airspeed reading that then goes away: the job ends at once with a report
    # that keeps what it has (nothing) and says why.
    c.store.add("airspeed", [(now_us(), 0.1, 0)])
    job = client.post("/api/control/tuning", json=body).json()
    assert job["kind"] == "tuning" and job["title"] == "Controller tuning"
    assert job["meta"]["length"] == "quick" and "phase" in job["meta"]  # a reloaded screen knows both
    for _ in range(100):
        job = client.get(f"/api/jobs/{job['id']}").json()
        if job["state"] != "running":
            break
        time.sleep(0.1)
    assert job["state"] == "done", job
    rep = client.get(f"/api/control/tuning/{job['result']['report']}").json()
    assert rep["completed"] is False and "airspeed" in rep["stopped_reason"] and rep["recommendation"] is None
    assert c.control.mode == "stopped"
    run = c.runs.get(rep["run_id"])
    assert run["name"].startswith("Controller tuning ") and run["t1"] is not None
    r = client.post(f"/api/control/tuning/{rep['id']}/apply")
    assert r.status_code == 409 and r.json()["error"]["code"] == "no_recommendation"


def test_reports_are_listed_shown_and_applied(client, quick_report):
    report, _ = quick_report
    c = client.app.state.core
    for _ in range(2):
        c.db.execute("INSERT INTO calibrations(kind,created,active,data) VALUES('tuning',?,0,?)",
                     (now_us(), json.dumps({**report, "run_id": 7})))
    listed = client.get("/api/control/tuning").json()["reports"]
    assert len(listed) == 2 and listed[0]["id"] > listed[1]["id"]  # newest first
    first = listed[0]
    assert first["length"] == "quick" and first["completed"] and not first["applied"]
    assert first["summary"]["structure"] == report["recommendation"]["structure"]
    assert set(first["summary"]) == {"duration_s", "structure", "kp", "ki", "dead_time_s", "time_constant_s", "v_range"}
    full = client.get(f"/api/control/tuning/{first['id']}").json()
    assert full["id"] == first["id"] and full["created"] == first["created"] and full["run_id"] == 7
    assert client.get("/api/control/tuning/99999").status_code == 404
    url = f"/api/control/tuning/{first['id']}/apply"
    assert client.post(url).status_code == 403
    client.post("/api/auth/unlock", json={"pin": "1234"})
    c.store.add("airspeed", [(now_us(), 0.1, 0)])
    client.post("/api/control/start", json={"mode": "airspeed"})
    assert client.post(url).status_code == 409  # not while the airspeed is held
    client.post("/api/control/stop")
    new = client.post(url).json()
    rec = report["recommendation"]
    assert new["kp"] == rec["kp"] and new["ki"] == rec["ki"] and new["tuned"] == first["created"]
    assert new["structure"] == ("smith" if rec["structure"] == "smith" else "pi")
    assert new["gain_table"] == (rec["gain_table"] if rec["structure"] != "pi" else [])
    assert new["model"] == rec["model"] and new["tolerance"] == rec["tolerance"] and new["ramp"] == rec["ramp"]
    assert client.get("/api/control/settings").json() == new
    fan = client.get("/api/control/fan").json()
    assert fan["measured"] == first["created"] and fan["curve"][0][0] >= 5
    listed = client.get("/api/control/tuning").json()["reports"]
    assert [r["applied"] for r in listed] == [True, False]
    # a report whose numbers the settings would not accept is refused, as is one measured before the
    # output correction changed (its fan curve in % no longer fits)
    bad = {**report, "recommendation": {**report["recommendation"], "tolerance": 7.5}}
    cur = c.db.execute("INSERT INTO calibrations(kind,created,active,data) VALUES('tuning',?,0,?)",
                       (now_us(), json.dumps(bad)))
    r = client.post(f"/api/control/tuning/{cur.lastrowid}/apply")
    assert r.status_code == 409 and r.json()["error"]["code"] == "cannot_apply" and "tolerance" in r.json()["error"]["message"]
    # while a tuning runs (also while it works out a stopped run's report), the correction stays
    c.tuning_job = SimpleNamespace(state="running")
    r = client.put("/api/control/linearisation", json={"points": [[20, 2.1], [80, 8.0]]})
    assert r.status_code == 409 and r.json()["error"]["code"] == "busy"
    c.tuning_job = None
    assert client.put("/api/control/linearisation", json={"points": [[20, 2.1], [80, 8.0]]}).status_code == 200
    r = client.post(url)
    assert r.status_code == 409 and r.json()["error"]["code"] == "fan_curve_outdated"
    assert "Run the tuning again" in r.json()["error"]["message"]
    assert client.get("/api/control/settings").json() == new  # nothing changed
    # settings by hand: the gain table and model are checked; a change ends "tuned"
    r = client.put("/api/control/settings", json={"gain_table": [[10, 3, 1], [5, 2, 1]]})
    assert r.status_code == 400 and "sorted" in r.json()["error"]["message"]
    r = client.put("/api/control/settings", json={"kp": new["kp"] + 1, "structure": "pi", "gain_table": []})
    assert r.status_code == 200 and r.json()["gain_table"] == [] and r.json()["tuned"] is None


# ---------------------------------------------------------------- air temperature
def test_the_air_temperature_is_typed_in_unless_a_sensor_gives_a_plausible_fresh_one(client):
    from windtunnel.channels import Channel
    from windtunnel.physics import air_density

    c = client.app.state.core
    d = c.deriver
    assert d.sources["temp"] is None and d.constants["t_air"] == 20.0 and d.air_temp() == 20.0
    client.post("/api/auth/unlock", json={"pin": "1234"})
    assert client.patch("/api/constants", json={"t_air": 24.5}).json()["t_air"] == 24.5
    assert client.patch("/api/constants", json={"t_air": 90}).status_code == 422
    assert d.air_temp() == 24.5 and d.run_constants()["air"]["t_air"] == 24.5
    # the density and the tair channel use it (computed with each pitot sample)
    c.store.define(Channel("pitot.sdp.dp", "dp", "Pa", kind="node", max_age_ms=5000))
    c.store.add("pitot.sdp.dp", [(now_us(), 60.0, 0)])
    assert c.store.value("tair") == 24.5
    p, rh = d.ambient()
    assert c.store.value("rho") == pytest.approx(air_density(p, 24.5, rh))
    # a sensor: used while it is fresh and plausible
    c.store.define(Channel("room.env.temp", "Room", "°C", kind="node", max_age_ms=5000))
    assert client.put("/api/setup/sources/temp", json={"key": "room.env.temp"}).status_code == 200
    t = now_us()
    c.store.add("room.env.temp", [(t, 22.0, 0)])
    assert d.air_temp() == 22.0
    c.store.add("pitot.sdp.dp", [(now_us(), 60.0, 0)])
    assert c.store.value("tair") == 22.0
    assert c.control.alarm is None
    c.store.add("room.env.temp", [(t + 1, 150.0, 0)])  # not plausible: the typed-in value stands in, with a warning
    assert d.air_temp() == 24.5
    assert c.control.alarm["code"] == "air_temp_typed_in" and "typed-in 24.5 °C" in c.control.alarm["message"]
    c.store.add("room.env.temp", [(t + 2, 22.0, 0)])  # back: the warning goes
    assert d.air_temp() == 22.0 and c.control.alarm is None
    c.store.latest["room.env.temp"] = (t - 60_000_000, 22.0, 0)  # not fresh
    assert d.air_temp() == 24.5 and c.control.alarm["code"] == "air_temp_typed_in"
    # back to typed in: no sensor stands out any more, so no warning
    assert client.put("/api/setup/sources/temp", json={"key": None}).status_code == 200
    assert d.air_temp() == 24.5 and c.control.alarm is None
    # holding an airspeed made from the density: the typed-in temperature and pressure stay
    p_amb = d.constants["p_amb"]
    c.control.mode = "airspeed"
    try:
        for key, value in (("t_air", 18.0), ("p_amb", 990.0)):
            r = client.patch("/api/constants", json={key: value})
            assert r.status_code == 409 and r.json()["error"]["code"] == "holding_airspeed"
            assert "holds an airspeed" in r.json()["error"]["message"]
        assert client.patch("/api/constants", json={"t_air": 24.5, "p_amb": p_amb}).status_code == 200  # unchanged
        assert client.patch("/api/constants", json={"chord": 0.12}).status_code == 200  # not a density input
    finally:
        c.control.mode = "stopped"
    assert d.constants["t_air"] == 24.5 and d.constants["p_amb"] == p_amb
    # holding an airspeed not made from the density (a channel of its own): both may change
    c.store.define(Channel("vane.anemo.v", "Vane", "m/s", kind="node", max_age_ms=5000))
    assert client.put("/api/setup/roles/airspeed", json={"key": "vane.anemo.v"}).status_code == 200
    c.control.mode = "airspeed"
    try:
        assert client.patch("/api/constants", json={"t_air": 19.0, "p_amb": 990.0}).status_code == 200
    finally:
        c.control.mode = "stopped"
