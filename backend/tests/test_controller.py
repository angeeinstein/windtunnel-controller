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
    ctl.reset(0.0, 0.0, settled=True)
    trace = simulate(12.0, 60, ctl, plant)
    assert abs(trace[-1] - 12.0) < 0.2
    assert max(trace) < 12.0 + 1.0  # limited overshoot
    assert ctl.state in ("steady", "settling")


def _restart(cfg: ControllerSettings, target: float, stopped_s: float) -> tuple[float, float, float, float]:
    """Holds `target` from still air, stops the fan, starts again after `stopped_s` while the air
    still coasts. (time to stay within 0.3 m/s, highest airspeed) from still air and on the restart."""

    def within(trace: list[float]) -> float:
        out = [k for k, v in enumerate(trace) if abs(v - target) >= 0.3]
        return (out[-1] + 1 if out else 0) * 0.05

    plant, ctl = Plant(), AirspeedController(cfg)
    ctl.reset(0.0, 0.0, settled=True)
    cold = simulate(target, 60, ctl, plant)
    plant.u = 0.0  # STOP: the output is 0, the air coasts down
    for _ in range(int(stopped_s / 0.05)):
        plant.step(0.05)
    assert plant.v > 1.0  # the air still moves
    ctl.reset(plant.v, 0.0, settled=False)
    warm = simulate(target, 60, ctl, plant)
    return within(cold), max(cold), within(warm), max(warm)


@pytest.mark.parametrize("structure", ["pi", "smith"])
@pytest.mark.parametrize("target", [6.0, 10.0, 15.0])
def test_a_restart_while_the_air_still_moves_is_as_quick_as_from_still_air(structure, target):
    """Stopped at the target and started again while the air still coasts (the output 0 after the
    stop): the integrator preloaded to 0 − feedforward held the fan about 35 % low, and the integral
    separation let it recover only slowly: over 50 s to come back to 10 m/s, 10 s from still air."""
    cfg = ControllerSettings()
    if structure == "smith":
        cfg.structure, cfg.model = "smith", {"points": [[5.0, 0.27, 1.6, 3.0], [15.0, 0.27, 1.3, 2.5]]}
    for stopped_s in (2.0, 6.0, 12.0):
        t_cold, top_cold, t_warm, top_warm = _restart(cfg, target, stopped_s)
        assert t_warm <= t_cold + 2.0, (stopped_s, t_cold, t_warm)
        assert top_warm < target + 1.0 and top_warm <= top_cold + 0.2, (stopped_s, top_cold, top_warm)


def test_saturation_is_reported_and_does_not_wind_up():
    plant, ctl = Plant(), AirspeedController(ControllerSettings())
    ctl.reset(0.0, 0.0, settled=True)
    simulate(30.0, 40, ctl, plant)  # tunnel saturates near 20 m/s
    assert ctl.state == "at_fan_limit"
    integ_at_limit = ctl.integ
    simulate(10.0, 40, ctl, plant)
    assert abs(plant.v - 10.0) < 0.5
    assert integ_at_limit <= 60


def test_setpoint_ramp_rate():
    cfg = ControllerSettings(ramp=2.0)
    ctl = AirspeedController(cfg)
    ctl.reset(0.0, 0.0, settled=True)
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
    # Near-zero noise, as from the sensor's zero offset before zeroing, is fine (judged on the 2 s
    # mean: here the readings once the swapped tubes are fixed).
    core.store.reset_live()
    core.store.add("airspeed", [(now_us() - k * 100_000, -2.0 if k % 2 else -0.4, 0) for k in range(20, -1, -1)])
    c.start("airspeed")
    c.tick(0.05)
    assert c.mode == "airspeed"


def test_reaches_setpoint_without_feedforward():
    """With feedforward off the integral must work outside the band (Codex P2: settled at 3.3 of 10 m/s)."""
    plant, ctl = Plant(), AirspeedController(ControllerSettings(feedforward=False))
    ctl.reset(0.0, 0.0, settled=True)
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
        ctl.reset(0.0, 0.0, settled=True)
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

        def problem(self) -> str | None:
            return None if self.ok else "Its node is offline."

        def reset(self) -> None:
            pass

        def start_problem(self) -> str | None:
            return self.problem()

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
    assert c.mode == "stopped" and c.alarm["code"] == "fan_output" and "offline" in c.alarm["message"]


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



def test_a_warning_from_elsewhere_never_hides_no_airflow(tmp_path):
    """The air temperature's warning (derive.py) takes the alarm slot only while nothing else needs
    it: no airflow replaces it, so the operator and the tuning still see it."""
    from windtunnel.clock import now_us

    core = _core(tmp_path)
    c = core.control
    c.warn("air_temp_typed_in", "The air temperature sensor gives no fresh, plausible value.")
    assert c.alarm["code"] == "air_temp_typed_in"
    c.manual = 60.0
    c.start("manual")
    for _ in range(int(15 / 0.05)):
        core.store.add("airspeed", [(now_us(), 0.05, 0)])
        c.tick(0.05)
        c.warn("air_temp_typed_in", "The air temperature sensor gives no fresh, plausible value.")  # each sample
    assert c.alarm["code"] == "no_airflow"


REC = {"structure": "pi", "kp": 3.0, "ki": 1.2, "gain_table": [], "model": {"points": []}, "tolerance": 0.2, "ramp": 2.0}


def _use_curve(c, points) -> None:
    """A fan curve measured on the tunnel, as applying a tuning report sets it (D62)."""
    c.apply_tuning(REC, points, 1_796_000_000_000_000)


def test_fan_curve_and_linearisation(tmp_path):
    core = _core(tmp_path)
    c = core.control
    assert c.fan_info()["measured"] is None
    # the tunnel saturates near 20 m/s: the flat end is left out of the feedforward table
    _use_curve(c, [(10, 0.5), (30, 5.0), (50, 11.0), (70, 16.5), (80, 19.8), (90, 19.85)])
    info = c.fan_info()
    assert info["measured"] == 1_796_000_000_000_000 and [p[0] for p in info["curve"]] == [10, 30, 50, 70, 80]
    with pytest.raises(ValueError):
        _use_curve(c, [(10, 0.0), (20, 0.1), (30, 0.1)])
    assert [p[0] for p in c.fan_info()["curve"]] == [10, 30, 50, 70, 80]  # a refused curve changes nothing
    c.fan.lin = None  # as on the tunnel: NodeFan keeps the table in .lin
    c.set_linearisation([(50, 4.0), (90, 8.0)])  # 50 % gives 4 V: the output is too low
    lin = c.fan_info()["linearisation"]
    assert lin[0] == [0.0, 0.0] and lin[1] == [40.0, 50.0] and lin[2] == [80.0, 90.0] and lin[-1][0] == 100.0
    assert c.fan.lin == [tuple(p) for p in lin] or c.fan.lin == lin
    with pytest.raises(ValueError):
        c.set_linearisation([(50, 5.0), (90, 4.0)])
    # removing the correction is a change too: a fan curve measured before it is out of date
    changed = c.fan_info()["linearisation_changed"]
    c.set_linearisation(None)
    info = c.fan_info()
    assert info["linearisation"] == [] and info["linearisation_measured"] is None
    assert info["linearisation_changed"] >= changed


def test_overspeed_stops_and_a_low_airspeed_only_warns(tmp_path):
    from windtunnel.clock import now_us

    core = _core(tmp_path)
    c = core.control
    c.manual = 60.0
    c.start("manual")
    for _ in range(int(5 / 0.05)):
        core.store.add("airspeed", [(now_us(), c.cfg.max_airspeed + 5, 0)])
        c.tick(0.05)
    assert c.mode == "stopped" and c.alarm["code"] == "overspeed"
    # too low: only with a measured curve, and only a warning
    _use_curve(c, [(10, 0.5), (30, 5.0), (50, 11.0), (70, 16.5)])
    c.alarm = None
    c.manual = 50.0
    c.start("manual")
    for _ in range(int(40 / 0.05)):
        core.store.add("airspeed", [(now_us(), 3.0, 0)])  # far below the ~11 m/s the curve gives
        c.tick(0.05)
    assert c.mode == "manual" and c.alarm["code"] == "airspeed_low"
    for _ in range(5):
        core.store.add("airspeed", [(now_us(), 10.5, 0)])
        c.tick(0.05)
    assert c.alarm is None


def test_two_warnings_do_not_replace_each_other(tmp_path):
    """No airflow and "too low" both hold with a tube off: one warning, not 40 alarms a second."""
    from windtunnel.clock import now_us

    core = _core(tmp_path)
    c = core.control
    _use_curve(c, [(10, 0.5), (30, 5.0), (50, 11.0), (70, 16.5)])
    raised = []
    c.events = lambda kind, data: raised.append(kind)
    c.manual = 60.0
    c.start("manual")
    for _ in range(int(40 / 0.05)):
        core.store.add("airspeed", [(now_us(), 0.05, 0)])
        c.tick(0.05)
    assert raised.count("alarm.raised") == 1


def test_lowering_the_maximum_while_running_is_not_an_overspeed(tmp_path):
    from windtunnel.clock import now_us

    core = _core(tmp_path)
    c = core.control
    c.manual = 60.0
    c.start("manual")
    c.cfg.max_airspeed = 8.0
    v = 18.0
    for _ in range(int(8 / 0.05)):  # the airspeed falls towards the new maximum
        v = max(8.0, v - 1.5 * 0.05)
        core.store.add("airspeed", [(now_us(), v, 0)])
        c.tick(0.05)
    assert c.mode == "manual"


def test_impossible_fan_curves_are_refused(tmp_path):
    c = _core(tmp_path).control
    for pts in ([(-500, 1), (400, 6), (900, 9)], [(100, 1), (100, 2), (100, 3)], [(10, 1), (20, 2), (30, 500)]):
        with pytest.raises(ValueError):
            _use_curve(c, pts)
    c.manual = 30.0
    c.start("manual")
    with pytest.raises(ValueError, match="Stop the fan"):
        c.set_linearisation([(50, 4.0), (90, 8.0)])


def test_airspeed_signal_lost_holds_the_fan_then_stops(tmp_path):
    """A short Wi-Fi gap must not stop a run; a lasting one stops the fan for good."""
    from windtunnel.clock import now_us

    core = _core(tmp_path)
    c = core.control
    core.store.add("airspeed", [(now_us(), 0.0, 0)])
    c.target = 10.0
    c.start("airspeed")
    c.output = 50.0
    reading: list[float | None] = [None]
    c.airspeed_now = lambda: reading[0]  # type: ignore[method-assign]
    # 3 s without a reading: the power is held, the fan keeps running
    held = []
    for _ in range(60):
        c.tick(0.05)
        held.append(c.output)
    assert c.mode == "airspeed" and set(held) == {50.0} and c.alarm["code"] == "airspeed_lost"
    # the signal comes back: control continues, the warning goes
    reading[0] = 9.0
    c.tick(0.05)
    assert c.mode == "airspeed" and c.alarm is None
    # a lasting gap: stopped after 5 s, and it stays stopped when the signal returns
    reading[0] = None
    for _ in range(int(5.2 / 0.05)):
        c.tick(0.05)
    assert c.mode == "stopped" and "stopped" in c.alarm["message"]
    reading[0] = 9.0
    c.tick(0.05)
    assert c.mode == "stopped"


def test_fan_power_mode_runs_without_an_airspeed_sensor(tmp_path):
    """The pitot node is optional in fan power mode: no reading at all, or one that goes away,
    must not stop the fan or raise an alarm there."""
    core = _core(tmp_path)
    c = core.control
    c.airspeed_now = lambda: None  # type: ignore[method-assign]
    c.manual = 60.0
    c.start("manual")  # no airspeed reading at all
    for _ in range(int(60 / 0.05)):
        c.tick(0.05)
    assert c.mode == "manual" and c.output == 60.0 and c.alarm is None


def test_changing_the_settings_while_holding_an_airspeed_is_bumpless(tmp_path):
    """Mid-ramp, a change of structure (Smith predictor ↔ PI), gain table, Kp or feedforward must
    not make the output jump: the integrator takes up the difference."""
    from windtunnel.clock import now_us

    core = _core(tmp_path)
    c, plant = core.control, core.plant
    c.ui_clients = 1
    model = {"points": [[5.0, 0.27, 1.6, 3.0], [15.0, 0.27, 1.3, 2.5]]}
    # no slew limit, which would hide a jump up
    c.update_settings({"structure": "smith", "model": model, "gain_table": [[5, 4.0, 1.0], [15, 2.5, 0.8]], "slew_up": 1000})

    def tick() -> float:
        plant.step(0.05)
        core.store.add("airspeed", [(now_us(), plant.airspeed(), 0)])
        c.tick(0.05)
        return c.output

    core.store.add("airspeed", [(now_us(), 0.0, 0)])
    c.target = 6.0
    c.start("airspeed")
    for _ in range(600):
        tick()
    c.set_target(14.0)  # ramps at 2 m/s per s
    for _ in range(30):
        tick()
    for change in ({"structure": "pi"}, {"gain_table": [[5, 6.0, 1.5], [15, 5.0, 1.2]]}, {"gain_table": [], "kp": 8.0},
                   {"structure": "smith"}, {"feedforward": False}):
        u0 = c.output
        c.update_settings(change)
        u1 = tick()
        # while ramping one tick changes the output by about 0.5 %; without the bumpless change
        # these jumped by 4 to 60 %
        assert abs(u1 - u0) < 1.0, (change, u1 - u0)
        for _ in range(10):
            tick()
    assert c.mode == "airspeed"
    # without an airspeed reading for a moment the fan holds its power, and the Smith predictor's
    # model goes on with it, so nothing jumps when the reading is back
    c.update_settings({"feedforward": True})
    for _ in range(20):
        tick()
    vm = c.ctl.vm
    for _ in range(10):
        core.store.add("airspeed", [(now_us(), None, 0)])
        c.tick(0.05)
    assert c.mode == "airspeed" and c.ctl.state == "signal_lost" and c.ctl.vm != vm


def test_switching_from_fan_power_is_bumpless_only_once_the_air_has_settled(tmp_path):
    """From fan power, settled: the output goes on from where it was. Right after a change of the
    fan power (the air still follows it) or after a STOP (the air still coasts) the output does
    not hold the airspeed: the controller starts from the feedforward and gets to the target
    about as quickly as from still air."""
    from windtunnel.clock import now_us

    core = _core(tmp_path)
    c, plant = core.control, core.plant
    c.ui_clients = 1

    def tick() -> None:
        plant.step(0.05)
        core.store.add("airspeed", [(now_us(), plant.airspeed(), 0)])
        c.tick(0.05)

    def seconds_to_target(limit: float = 60.0) -> float:
        out = 0.0
        for k in range(int(limit / 0.05)):
            tick()
            if abs(plant.v - c.target) >= 0.3:
                out = (k + 1) * 0.05
        return out

    c.manual = 45.0
    c.start("manual")
    for _ in range(int(40 / 0.05)):
        tick()
    u0 = c.output
    c.target = 10.0
    c.start("airspeed")
    tick()
    assert abs(c.output - u0) < 1.0  # settled: bumpless
    seconds_to_target()
    # fan power lowered, and airspeed mode 5 s later while the air still slows down
    c.manual = 20.0
    c.start("manual")
    for _ in range(int(5 / 0.05)):
        tick()
    c.start("airspeed")
    assert c.ctl.integ == 0.0
    assert seconds_to_target() < 20.0  # 10 s; with the preload as before: 31 s
    # STOP at 10 m/s, start again after 6 s while the air still coasts
    c.stop()
    for _ in range(int(6 / 0.05)):
        tick()
    assert plant.v > 5.0
    c.start("airspeed")
    assert c.ctl.integ == 0.0
    assert seconds_to_target() < 20.0  # 11 s; with the preload as before: 58 s
    # Without feedforward the integrator is the whole output: from fan power it goes on from
    # the running output, also right after a change (else the fan would drop to about 0 %).
    c.ctl.cfg.feedforward = False
    c.manual = 45.0
    c.start("manual")
    for _ in range(int(40 / 0.05)):
        tick()
    c.manual = 50.0
    c.start("manual")
    for _ in range(int(1 / 0.05)):
        tick()
    u0, v0 = c.output, plant.v
    c.target = v0
    c.start("airspeed")
    tick()
    assert abs(c.output - u0) < 1.0
    for _ in range(int(10 / 0.05)):
        tick()
        assert plant.v > v0 - 0.5


async def test_an_error_in_the_control_loop_stops_the_fan_with_an_alarm(tmp_path, caplog):
    import asyncio

    core = _core(tmp_path)
    c = core.control
    raised = []
    c.events = lambda kind, data: raised.append((kind, data))
    c.manual = 30.0
    c.start("manual")

    def broken(dt: float) -> None:
        raise ZeroDivisionError("float division by zero")

    c._check_airflow = broken  # type: ignore[method-assign]
    task = asyncio.create_task(c.run())
    await asyncio.sleep(0.3)
    task.cancel()
    assert c.mode == "stopped" and c.output == 0.0
    assert c.alarm["code"] == "controller_error"
    assert c.alarm["message"] == ("The controller stopped the fan after an internal error: float division by zero. "
                                  "See the log.")
    assert [k for k, _ in raised] == ["alarm.raised"]  # once, not each failing tick while stopped
    assert any(r.exc_info and "ZeroDivisionError" in r.exc_text for r in caplog.records
               if r.getMessage().startswith("control tick failed"))
