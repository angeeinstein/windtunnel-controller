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
