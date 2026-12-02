from windtunnel.control import AirspeedController, ControllerSettings
from windtunnel.sim.plant import Plant


def simulate(target: float, seconds: float, ctl: AirspeedController, plant: Plant) -> list[float]:
    dt, u, trace = 0.05, 0.0, []
    for _ in range(int(seconds / dt)):
        plant.step(dt)
        u = ctl.step(target, plant.v, dt, u)
        plant.u = u
        trace.append(plant.v)
    return trace


def test_reaches_and_holds_setpoint():
    plant, ctl = Plant(), AirspeedController(ControllerSettings())
    ctl.reset(0.0, 0.0)
    trace = simulate(12.0, 60, ctl, plant)
    assert abs(trace[-1] - 12.0) < 0.2
    assert max(trace) < 12.0 + 1.0  # limited overshoot
    assert ctl.state in ("steady", "settling")


def test_saturation_is_reported_and_does_not_wind_up():
    plant, ctl = Plant(), AirspeedController(ControllerSettings())
    ctl.reset(0.0, 0.0)
    simulate(30.0, 40, ctl, plant)  # tunnel saturates near 20 m/s
    assert ctl.state == "at_fan_limit"
    integ_at_limit = ctl.integ
    simulate(10.0, 40, ctl, plant)
    assert abs(plant.v - 10.0) < 0.5
    assert integ_at_limit <= 60


def test_setpoint_ramp_rate():
    cfg = ControllerSettings(ramp=2.0)
    ctl = AirspeedController(cfg)
    ctl.reset(0.0, 0.0)
    for _ in range(20):
        ctl.step(20.0, 0.0, 0.05, 0.0)
    assert abs(ctl.sp - 2.0) < 1e-6


def test_reversed_airspeed_stops_the_fan(tmp_path):
    """Swapped pitot tubes read negative; the controller must not drive the fan up (Codex P1)."""
    from windtunnel.app import Core
    from windtunnel.clock import now_us
    from windtunnel.config import Settings

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    c = core.control
    core.store.add("airspeed", [(now_us(), 0.0, 0)])
    c.target = 10.0
    c.start("airspeed")
    peak = 0.0
    for _ in range(60):  # 3 s at 20 Hz with -10 m/s readings
        core.store.add("airspeed", [(now_us(), -10.0, 0)])
        c.tick(0.05)
        peak = max(peak, c.output)
    assert c.mode == "stopped" and c.alarm["code"] == "airspeed_reversed" and peak < 5
    import pytest

    with pytest.raises(ValueError, match="swapped"):
        c.start("airspeed")
    # near-zero noise is fine
    core.store.add("airspeed", [(now_us(), -0.4, 0)])
    c.start("airspeed")
    c.tick(0.05)
    assert c.mode == "airspeed"


def test_reaches_setpoint_without_feedforward():
    """With feedforward off the integral must work outside the band (Codex P2: settled at 3.3 of 10 m/s)."""
    plant, ctl = Plant(), AirspeedController(ControllerSettings(feedforward=False))
    ctl.reset(0.0, 0.0)
    trace = simulate(10.0, 180, ctl, plant)
    assert abs(trace[-1] - 10.0) < 0.3, trace[-1]
