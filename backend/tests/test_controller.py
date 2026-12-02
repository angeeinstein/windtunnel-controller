import pytest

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


def test_reaches_the_target_when_the_fan_differs_from_the_feedforward_table():
    """The feedforward table comes from a model: with a fan 20 % weaker or stronger than the
    table the airspeed must still end at the target (it stayed outside the integration band)."""
    from windtunnel.sim.plant import FAN_MAP, interp

    class Fan(Plant):
        factor = 1.0

        def step(self, dt: float) -> None:
            self.drive += max(-10 * dt, min(6 * dt, self.u - self.drive))
            vss = interp(FAN_MAP, self.drive * self.factor)
            self.v += (vss - self.v) * dt / (2.2 if vss > self.v else 3.6)

    for factor in (0.8, 1.2):
        plant, ctl = Fan(), AirspeedController(ControllerSettings())
        plant.factor = factor
        ctl.reset(0.0, 0.0)
        trace = simulate(12.0, 90, ctl, plant)
        assert abs(trace[-1] - 12.0) < 0.2, (factor, trace[-1])
        assert ctl.state == "steady"


def _core(tmp_path):
    from windtunnel.app import Core
    from windtunnel.config import Settings

    return Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)


def test_no_airflow_stops_airspeed_mode(tmp_path):
    """A pitot tube came off or the cabinet is not on external setpoint: the controller would hold
    100 % and jump when the cabinet is switched over. It must stop with an alarm."""
    from windtunnel.clock import now_us

    core = _core(tmp_path)
    c = core.control
    core.store.add("airspeed", [(now_us(), 0.0, 0)])
    c.target = 15.0
    c.start("airspeed")
    for _ in range(int(30 / 0.05)):
        core.store.add("airspeed", [(now_us(), 0.05, 0)])
        c.tick(0.05)
        if c.mode == "stopped":
            break
    assert c.mode == "stopped" and c.alarm["code"] == "no_airflow"


def test_fan_output_not_ready_or_failing(tmp_path):
    class BrokenFan:
        simulated = False

        def __init__(self) -> None:
            self.ok, self.duty = True, 0.0

        def set(self, percent: float) -> None:
            if self.ok:
                self.duty = percent

        def safe_off(self) -> None:
            self.set(0.0)

        def holding(self) -> bool:
            return False

    core = _core(tmp_path)
    c = core.control
    c.fan = fan = BrokenFan()
    fan.ok = False
    with pytest.raises(ValueError, match="not ready"):
        c.start("manual")
    fan.ok = True
    c.manual = 50.0
    c.start("manual")
    c.tick(0.5)
    fan.ok = False  # a write fails while running
    c.tick(0.05)
    assert c.mode == "stopped" and c.alarm["code"] == "fan_output"


def test_stop_completes_when_the_event_log_fails(tmp_path):
    core = _core(tmp_path)
    c = core.control
    ended = []
    c.on_stop.append(ended.append)
    c.manual = 30.0
    c.start("manual")

    def broken(*a, **k):
        raise OSError("disk full")

    c.db.event = broken  # type: ignore[method-assign]
    c.stop("user")
    assert c.mode == "stopped" and ended == ["user"]


def test_no_airflow_warning_in_fan_power_mode_ends_with_its_cause(tmp_path):
    from windtunnel.clock import now_us

    core = _core(tmp_path)
    c = core.control
    c.manual = 60.0
    c.start("manual")
    for _ in range(int(15 / 0.05)):
        core.store.add("airspeed", [(now_us(), 0.05, 0)])
        c.tick(0.05)
    assert c.mode == "manual" and c.alarm["code"] == "no_airflow"
    core.store.add("airspeed", [(now_us(), 8.0, 0)])
    c.tick(0.05)
    assert c.alarm is None
