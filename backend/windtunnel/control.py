"""Fan output, airspeed controller, modes and watchdogs (spec backend §8)."""

from __future__ import annotations

import asyncio
import logging
import math
import os
import socket
import time
from collections import deque
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Protocol

from .channels import Channel, ChannelStore, St
from .clock import monotonic, now_us
from .db import Database
from .sim.plant import FAN_MAP, Plant, interp
from .units import factor, same_quantity

log = logging.getLogger("windtunnel.control")


# ---------------------------------------------------------------- fan output

def _finite(value: Any) -> float:
    """A setpoint as a float. NaN and infinity are refused: min(limit, nan) is the limit, so a
    NaN would become full power."""
    v = float(value)
    if not math.isfinite(v):
        raise ValueError("The value must be a finite number")
    return v


def _number(value: Any) -> float:
    """A number from stored data; NaN when it is none."""
    try:
        return float(value)
    except (TypeError, ValueError):
        return math.nan

class FanOutput(Protocol):
    simulated: bool
    ok: bool  # the output can be written (a PWM channel was found and the last write worked)

    def set(self, percent: float) -> None: ...
    def safe_off(self) -> None: ...
    def holding(self) -> bool: ...  # a write failed after a duty other than 0: the pin may keep it


class SimulatedFan:
    simulated = True
    ok = True

    def holding(self) -> bool:
        return False

    def __init__(self, plant: Plant) -> None:
        self.plant = plant

    def set(self, percent: float) -> None:
        self.plant.u = max(0.0, min(100.0, percent))

    def safe_off(self) -> None:
        self.plant.u = 0.0


class PwmSysfs:
    """Hardware PWM through /sys/class/pwm (GPIO12 = PWM0 ch0 with dtoverlay=pwm,pin=12,func=4).

    `chip` may be "auto": the Raspberry Pi 5 RP1 PWM is found by its device name. Until the chip and
    its permissions are there (first boot after the overlay, udev rule), init is retried: every
    0.5 s while the channel is being set up, every 5 s while the chip is missing. Nothing here
    waits: it runs on the event loop, which must keep serving STOP and the control loop.
    """

    simulated = False
    RP1_PWM = "1f00098000.pwm"

    def __init__(self, chip: int | str, channel: int, frequency_hz: int,
                 linearisation: list[tuple[float, float]] | None = None):
        self.chip = chip
        self.channel = channel
        self.period_ns = int(1e9 / frequency_hz)
        self.lin = linearisation  # [(percent_of_10V, duty_percent)]
        self.ok = False
        self.ch: Path | None = None
        self._next_try = 0.0
        self.last_duty = 0  # ns, the last duty written successfully
        self._denied_since = 0.0  # since when writing the PWM files is refused (0: not refused)
        self._denied_logged = False
        self._init()

    def _find_chip(self) -> Path | None:
        if self.chip != "auto":
            return Path(f"/sys/class/pwm/pwmchip{int(self.chip)}")
        for p in sorted(Path("/sys/class/pwm").glob("pwmchip*")):
            if self.RP1_PWM in str(p.resolve()):
                return p
        return None

    @staticmethod
    def _w(path: Path, value: str) -> None:
        path.write_text(value)

    def _init(self) -> None:
        self._next_try = time.monotonic() + 5
        base = self._find_chip()
        if base is None or not base.exists():
            log.error("Fan PWM chip not found (chip=%s); retrying every 5 s", self.chip)
            return
        ch = base / f"pwm{self.channel}"
        try:
            if not ch.exists():
                self._w(base / "export", str(self.channel))
                if not ch.exists():
                    self._next_try = time.monotonic() + 0.5  # the channel appears in a moment
                    return
            self._w(ch / "duty_cycle", "0")
            self._w(ch / "period", str(self.period_ns))
            self._w(ch / "duty_cycle", "0")
            self._w(ch / "enable", "1")
            self.ch, self.ok, self.last_duty = ch, True, 0
            log.info("Fan PWM on %s (%s), %d Hz", ch, base.resolve().parent.name, int(1e9 / self.period_ns))
        except PermissionError:
            # The udev rule fixes the permissions right after the export: try again shortly. Said
            # once if it lasts (the rule missing or broken), so "see the log" finds something.
            now = time.monotonic()
            self._denied_since = self._denied_since or now
            if now - self._denied_since > 5 and not self._denied_logged:
                log.error("No permission to use the fan PWM %s after 5 s: is the udev rule installed? Retrying.", ch)
                self._denied_logged = True
            self._next_try = now + 0.5
        except OSError as e:
            log.error("PWM init failed (%s); retrying every 5 s", e)

    def set(self, percent: float) -> None:
        if not self.ok:
            if time.monotonic() >= self._next_try:
                self._init()
            if not self.ok:
                return
        p = max(0.0, min(100.0, percent))
        # 0 % is always duty 0, whatever the linearisation table says.
        duty = 0.0 if p <= 0 else (interp(self.lin, p) if self.lin else p)
        ns = int(self.period_ns * duty / 100.0)
        try:
            self._w(self.ch / "duty_cycle", str(ns))  # type: ignore[operator]
            self.last_duty = ns
        except OSError as e:
            log.error("PWM write failed: %s", e)
            self.ok = False

    def safe_off(self) -> None:
        self.set(0.0)

    def holding(self) -> bool:
        return not self.ok and self.last_duty > 0


# ---------------------------------------------------------------- controller
FF_TABLE = [(v, u) for u, v in FAN_MAP[1:18]]


SETTLED_MS = 0.1  # m/s: a step has settled when its 1 s means 2 s apart differ by less than this
SETTLE_TAU_S = 1.0  # filter time constant of the airspeed's rate of change
SETTLED_DV = 0.1  # m/s²: below this the airspeed counts as no longer moving


def feedforward(v: float, table: list[tuple[float, float]]) -> float:
    if v <= 0:
        return 0.0
    if v >= table[-1][0]:
        return table[-1][1]
    return interp(table, v)


STRUCTURES = ("pi", "smith")
# The highest values the settings accept (the settings endpoint, and a tuning report applied).
KP_MAX, KI_MAX, RAMP_MAX, TOLERANCE_MAX = 50.0, 20.0, 20.0, 5.0


@dataclass
class ControllerSettings:
    kp: float = 3.0           # % per m/s
    ki: float = 1.2           # % per (m/s · s)
    feedforward: bool = True
    ramp: float = 2.0         # m/s per s
    max_airspeed: float = 30.0
    tolerance: float = 0.2    # m/s for "steady"
    integ_band: float = 1.0   # m/s: beyond this error the integral waits until the airspeed settles
    slew_up: float = 20.0     # %/s output slew limit
    operator_timeout_s: float = 60.0
    ff_table: list[tuple[float, float]] = field(default_factory=lambda: list(FF_TABLE))  # (m/s, %)
    ff_measured: int | None = None  # µs when the table was measured on the tunnel; None: the model's
    # The controller tuning (D62): "pi", or "smith" (a Smith predictor with `model`). gain_table
    # [[m/s, kp, ki], …], sorted: Kp and Ki at the setpoint, linear between the rows and flat beyond
    # them; empty: kp and ki at all speeds. model {"points": [[m/s, gain m/s per %, dead time s,
    # time constant s], …]}. tuned: `created` (µs) of the tuning report the settings came from.
    structure: str = "pi"
    gain_table: list[list[float]] = field(default_factory=list)
    model: dict = field(default_factory=lambda: {"points": []})
    tuned: int | None = None


def _table_at(rows: list, v: float, col: int) -> float:
    """Column `col` of a table sorted by its first column, linear in between, flat beyond the ends."""
    if v <= rows[0][0]:
        return float(rows[0][col])
    for a, b in zip(rows, rows[1:], strict=False):
        if v <= b[0]:
            return float(a[col] + (b[col] - a[col]) * (v - a[0]) / (b[0] - a[0]))
    return float(rows[-1][col])


def gains_at(cfg: ControllerSettings, v: float) -> tuple[float, float]:
    """Kp and Ki at the setpoint v: from the gain table, or kp and ki when it is empty."""
    if not cfg.gain_table:
        return cfg.kp, cfg.ki
    return _table_at(cfg.gain_table, v, 1), _table_at(cfg.gain_table, v, 2)


def check_tuning(structure: str, gain_table: list, model: dict) -> tuple[str, list[list[float]], dict]:
    """The tuning settings as stored, or ValueError with what is wrong in plain words."""
    if structure not in STRUCTURES:
        raise ValueError("The controller structure is pi or smith.")
    table = []
    for row in gain_table:
        if len(row) != 3:
            raise ValueError("Each row of the gain table has an airspeed, Kp and Ki.")
        v, kp, ki = (float(x) for x in row)
        if not all(math.isfinite(x) for x in (v, kp, ki)):
            raise ValueError("The gain table must hold numbers.")
        if not (0 <= v <= 60 and 0 < kp <= KP_MAX and 0 <= ki <= KI_MAX):
            raise ValueError(f"In the gain table the airspeed must be 0–60 m/s, Kp more than 0 and at most {KP_MAX:g}, "
                             f"Ki 0–{KI_MAX:g}.")
        if table and v <= table[-1][0]:
            raise ValueError("The gain table must be sorted by airspeed, each airspeed once.")
        table.append([v, kp, ki])
    if not isinstance(model, dict) or set(model) - {"points"}:
        raise ValueError("The model has only points.")
    points = []
    for row in model.get("points") or []:
        if len(row) != 4:
            raise ValueError("Each point of the model has an airspeed, a gain, a dead time and a time constant.")
        v, gain, dead, tau = (float(x) for x in row)
        if not all(math.isfinite(x) for x in (v, gain, dead, tau)):
            raise ValueError("The model must hold numbers.")
        if not (0 <= v <= 60 and 0 < gain <= 10 and 0 <= dead <= 10 and 0 < tau <= 120):
            raise ValueError("In the model the airspeed must be 0–60 m/s, the gain more than 0, the dead time "
                             "0–10 s and the time constant more than 0 and at most 120 s.")
        if points and v <= points[-1][0]:
            raise ValueError("The model's points must be sorted by airspeed, each airspeed once.")
        points.append([v, gain, dead, tau])
    if structure == "smith" and not points:
        raise ValueError("The Smith predictor needs a model of the tunnel. Run the controller tuning first.")
    return structure, table, {"points": points}


SMITH_MAX_DELAY_S = 10.0  # the longest dead time the predictor keeps outputs for


class AirspeedController:
    """PI + feedforward with conditional-integration anti-windup and setpoint ramp, optionally with
    gains scheduled by the setpoint and a Smith predictor (D62). Pure logic."""

    def __init__(self, cfg: ControllerSettings) -> None:
        self.cfg = cfg
        self.sp = 0.0
        self.integ = 0.0
        self.steady_for = 0.0
        self.limit_for = 0.0
        self.u_max = 100.0  # the highest output; lower only while the tuning tries settings (D62)
        self.state = "stopped"
        self.v_prev: float | None = None
        self.dv = 0.0  # filtered rate of change of the airspeed, m/s²
        # Smith predictor: the model's airspeed without (vm) and with (vmd) its dead time, and the
        # recent vm, as (time, vm), to read vmd from.
        self.vm: float | None = None
        self.vmd = 0.0
        self.t = 0.0
        self.vm_past: deque[tuple[float, float]] = deque()

    def reset(self, v_now: float, u_now: float, settled: bool) -> None:
        """Start holding the airspeed: the setpoint starts at the measured airspeed and ramps from
        there to the target. The integrator holds what the feedforward gets wrong. When the fan
        runs at u_now and the air has settled at that power (`settled`), u_now is what holds this
        airspeed: the integrator is preloaded so that the output goes on from u_now (bumpless).
        Otherwise u_now says nothing about it: the fan was stopped while the air still coasts, or
        the air still follows a change of the fan power. A preload would then hold the output far
        off (after a stop at 10 m/s: 35 % too low), and the integral separation lets it recover
        only slowly (a minute and more). So it starts at 0, as from still air: the output starts
        from the feedforward. Without feedforward the integrator is the whole output: a running
        fan goes on from u_now, settled or not (it starts from nothing else)."""
        self.sp = max(0.0, v_now)
        ff = feedforward(self.sp, self.cfg.ff_table) if self.cfg.feedforward else 0.0
        keep = u_now > 0 and (settled or not self.cfg.feedforward)
        self.integ = max(-60.0, min(60.0, u_now - ff)) if keep else 0.0
        self.steady_for = self.limit_for = 0.0
        self.v_prev, self.dv = None, 0.0
        self._model_start(v_now)

    def _model_start(self, v: float) -> None:
        self.vm, self.vmd, self.t = v, v, 0.0
        self.vm_past = deque([(0.0, v)])

    def _model_step(self, u: float, dt: float) -> None:
        """The model airspeed follows the fan curve's airspeed for the output `u` applied over the
        last dt, with the model's time constant; vmd is it delayed by the model's dead time."""
        pts = self.cfg.model["points"]
        assert self.vm is not None
        target = interp([(uu, vv) for vv, uu in self.cfg.ff_table], u)
        tau = max(1e-3, _table_at(pts, self.vm, 3))
        self.vm += (target - self.vm) * min(1.0, dt / tau)
        self.t += dt
        past = self.vm_past
        past.append((self.t, self.vm))
        while len(past) > 2 and past[1][0] < self.t - SMITH_MAX_DELAY_S:
            past.popleft()
        due = self.t - _table_at(pts, self.vm, 2)
        vmd = past[0][1]
        for t, vm in reversed(past):
            if t <= due:
                vmd = vm
                break
        self.vmd = vmd

    def _smith(self) -> bool:
        return self.cfg.structure == "smith" and bool(self.cfg.model["points"])

    def _seen(self, v: float) -> float:
        """The airspeed the PI works on: with the Smith predictor, as it will be once the output has
        come round (the model started at v when it just was switched on)."""
        if not self._smith():
            self.vm = None
            return v
        if self.vm is None:
            self._model_start(v)
        return v - self.vmd + self.vm  # type: ignore[operator]

    def retune(self, v: float, u: float) -> None:
        """After the settings changed while running: the integrator preloaded so that the output
        stays u (a bumpless change of the parameters, the structure or the feedforward)."""
        y = self._seen(v)
        kp, _ = gains_at(self.cfg, self.sp)
        ff = feedforward(self.sp, self.cfg.ff_table) if self.cfg.feedforward else 0.0
        self.integ = max(-60.0, min(60.0, u - ff - kp * (self.sp - y)))
        self.v_prev = y  # the rate of change goes on from the airspeed the PI now sees

    def coast(self, u: float, dt: float) -> None:
        """No airspeed reading while the output holds u: the Smith predictor's model goes on, so
        there is no jump when the reading is back."""
        if self._smith() and self.vm is not None:
            self._model_step(u, dt)

    def step(self, target: float, v: float, dt: float, u_prev: float) -> float:
        c = self.cfg
        if self._smith():
            if self.vm is None:
                self._model_start(v)  # switched to the Smith predictor while running
            self._model_step(u_prev, dt)
        y = self._seen(v)
        target = max(0.0, min(c.max_airspeed, target))
        d = target - self.sp
        stp = c.ramp * dt
        self.sp += d if abs(d) <= stp else (stp if d > 0 else -stp)
        kp, ki = gains_at(c, self.sp)
        e = self.sp - y
        if self.v_prev is not None and dt > 0:
            self.dv += ((y - self.v_prev) / dt - self.dv) * min(1.0, dt / SETTLE_TAU_S)
        self.v_prev = y
        ff = feedforward(self.sp, c.ff_table) if c.feedforward else 0.0
        u_raw = ff + kp * e + self.integ
        at_limit = self.limit_for > 2.0
        # Integral separation: far from the target the feedforward and the P term do the work, and
        # integrating while the airspeed still catches up with a setpoint step would only wind up
        # and overshoot. But the feedforward table comes from a model and will not match the real
        # fan, which can leave the airspeed stuck outside the band: once the setpoint has stopped
        # ramping and the airspeed has stopped moving, the integral works there too, with the error
        # it adds up limited to the band. Without feedforward the integral works everywhere.
        settled = abs(d) <= 1e-9 and abs(self.dv) < SETTLED_DV
        if abs(e) < c.integ_band or not c.feedforward:
            e_i = e
        elif settled:
            e_i = max(-c.integ_band, min(c.integ_band, e))
        else:
            e_i = 0.0
        if e_i and not ((u_raw >= self.u_max and e > 0) or (u_raw <= 0 and e < 0) or (at_limit and e > 0)):
            self.integ = max(-60.0, min(60.0, self.integ + ki * e_i * dt))
        u = max(0.0, min(self.u_max, ff + kp * e + self.integ))
        u = min(u, u_prev + c.slew_up * dt)
        self.limit_for = self.limit_for + dt if (u >= self.u_max - 5 and target - v > 0.3) else 0.0
        if self.limit_for > 2.0:
            self.state, self.steady_for = "at_fan_limit", 0.0
        elif abs(d) > 1e-6:
            self.state, self.steady_for = "ramping", 0.0
        elif abs(target - v) < c.tolerance:
            self.steady_for += dt
            self.state = "steady" if self.steady_for >= 3.0 else "settling"
        else:
            self.steady_for, self.state = 0.0, "settling"
        return u


# ---------------------------------------------------------------- service
class SdNotify:
    def __init__(self) -> None:
        addr = os.environ.get("NOTIFY_SOCKET")
        self.sock = None
        if addr:
            self.addr = "\0" + addr[1:] if addr.startswith("@") else addr
            self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)

    def notify(self, msg: str) -> None:
        if self.sock:
            try:
                self.sock.sendto(msg.encode(), self.addr)
            except OSError:
                pass


REVERSED_MS = -3.0  # a 2 s mean below this is not the sensor's zero offset or noise around zero
REVERSED_S = 1.0  # ... for this long while in airspeed mode: stop
SIGNAL_GRACE_S = 5.0  # airspeed signal lost in airspeed mode: the fan holds its power this long, then stops
NO_AIR_OUTPUT = 40.0  # % fan output ...
NO_AIR_MS = 1.0  # ... with the airspeed below this ...
NO_AIR_S = 10.0  # ... for this long: no air moves although the fan should be running
OVERSPEED_MS = 3.0  # above max_airspeed by this much ...
OVERSPEED_S = 3.0  # ... for this long: stop
LOW_RATIO = 0.6  # with a measured fan curve: the airspeed below this share of what the fan gives ...
LOW_S = 20.0  # ... for this long (settled): a warning, never a stop
OUTPUT_HELD_S = 3.0  # the output within OUTPUT_HELD_BAND for this long (longer than the dead time) ...
OUTPUT_HELD_BAND = 1.0  # % ... and the airspeed no longer moving: the air has settled at that power


class ControlService:
    """Owns the fan output. Modes: stopped | manual | airspeed. 20 Hz loop."""

    PERIOD = 0.05

    def __init__(self, store: ChannelStore, db: Database, fan: FanOutput, events: Any,
                 airspeed_key: Callable[[], str] = lambda: "airspeed") -> None:
        self.store = store
        self.db = db
        self.fan = fan
        self.events = events
        self.airspeed_key = airspeed_key  # the channel chosen as the airspeed it holds (D60)
        saved = db.get_setting("controller", {})
        cfg = ControllerSettings()
        for k, v in saved.items():
            if hasattr(cfg, k):
                setattr(cfg, k, [tuple(x) for x in v] if k == "ff_table" else v)
        self.cfg = cfg
        self.ctl = AirspeedController(cfg)
        self.saved_cfg: ControllerSettings | None = None  # while trying other settings: the saved ones
        self.mode = "stopped"
        self.target = float(db.get_setting("last_target", 10.0))
        self.manual = float(db.get_setting("last_manual", 30.0))
        self.output = 0.0
        self.alarm: dict | None = None
        self._outside_warnings: set[str] = set()  # codes raised through warn(), which give way
        self.started_at: int | None = None
        self.ui_clients = 0
        self.last_client_seen = monotonic()
        self.sequence_owner: str | None = None
        self.reversed_for = 0.0  # how long the airspeed has read clearly negative in airspeed mode
        self.lost_for = 0.0  # how long the airspeed signal has been missing in airspeed mode
        self.no_air_for = 0.0  # how long the fan has run well above idle with no airflow measured
        self.over_for = 0.0  # how long the airspeed has been clearly above the maximum
        self.low_for = 0.0  # how long the airspeed has been far below what the measured fan curve gives
        self.v_prev: float | None = None
        self.dv = 0.0  # filtered rate of change of the airspeed, m/s²
        self.held_output = 0.0  # the output, while it stays within OUTPUT_HELD_BAND of this ...
        self.output_held_for = 0.0  # ... for this long, s
        self.hold: str | None = None  # e.g. "Zeroing": the fan must not start while still air is measured
        self.on_stop: list[Any] = []
        self.motors_running: Callable[[], bool] = lambda: False  # a motor above 0 % (Outputs sets it, D64)
        self.on_start: list[Any] = []  # called before the fan starts (the recorder leaves idle compaction)
        self.sd = SdNotify()
        self.fan.safe_off()
        store.define(Channel("fan.output", "Fan output", "%", 1, "system", "Control", color="--fan", max_age_ms=500,
                             description="PWM → 0–10 V → drive setpoint input"))
        store.define(Channel("control.setpoint", "Airspeed setpoint", "m/s", 2, "system", "Control", color="--set",
                             max_age_ms=500, description="Ramped setpoint of the airspeed controller"))

    # --- commands ---------------------------------------------------------------------
    def settings_dict(self) -> dict:
        d = asdict(self.saved_cfg or self.cfg)
        d.pop("ff_table")
        d.pop("ff_measured")
        return d

    def try_settings(self, cfg: ControllerSettings | None, max_fan: float = 100.0) -> None:
        """Control with `cfg`, and the output at most `max_fan` %, for a while without saving it
        (the tuning's verification, D62); None: back to the saved settings and the full output.
        Only while the airspeed is not held: the controller starts afresh with them."""
        if self.mode == "airspeed":
            raise ValueError("Switch to fan power first: the controller starts afresh with other settings.")
        if cfg is None:
            if self.saved_cfg is not None:
                self.cfg, self.saved_cfg = self.saved_cfg, None
        else:
            self.saved_cfg = self.saved_cfg or self.cfg
            self.cfg = cfg
        self.ctl.cfg = self.cfg
        self.ctl.u_max = 100.0 if cfg is None else max(0.0, min(100.0, max_fan))

    # --- the fan curve and the output linearisation (Calibration, "Fan") -------------------
    def fan_info(self) -> dict:
        """The fan curve the feedforward uses (fan % → settled airspeed), when it was measured on
        the tunnel (by the controller tuning, D62; None: the model's), and the output linearisation
        (0–10 V setpoint % → PWM duty %). `linearisation_changed`: the last change of the
        correction, a removal included (a fan curve measured before it is out of date)."""
        lin = self.db.get_setting("pwm_linearisation") or []
        return {"curve": [[u, v] for v, u in self.cfg.ff_table], "measured": self.cfg.ff_measured,
                "linearisation": [list(p) for p in lin], "linearisation_measured": self.db.get_setting("pwm_linearisation_measured"),
                "linearisation_changed": self.db.get_setting("pwm_linearisation_changed")}

    @staticmethod
    def _fan_table(points: list[tuple[float, float]]) -> list[tuple[float, float]]:
        """The feedforward table [(m/s, fan %)] from a fan curve [(fan %, m/s)]. Points where the
        airspeed no longer rises (the tunnel saturates) are left out: the table must be rising."""
        us = [u for u, _ in points]
        if any(not (0.0 <= u <= 100.0) for u in us) or len(set(us)) != len(us):
            raise ValueError("Each fan power must be between 0 and 100 % and appear once")
        if any(not (0.0 <= v <= 60.0) for _, v in points):
            raise ValueError("The airspeeds must be between 0 and 60 m/s")
        table: list[tuple[float, float]] = []
        for u, v in sorted(points):
            if v > 0.2 and (not table or v > table[-1][0] + 0.1):
                table.append((float(v), float(u)))
        if len(table) < 3:
            raise ValueError("The fan curve needs at least 3 points with rising airspeed")
        return table

    def set_linearisation(self, points: list[tuple[float, float]] | None) -> None:
        """From measured pairs (fan power %, volts at the drive's setpoint input): the table that
        makes "x %" give x % of 10 V. None: straight duty = power again. Only while the fan is
        stopped: a new table would make the running fan's duty jump."""
        if self.mode != "stopped":
            raise ValueError("Stop the fan first: the correction changes the output at once")
        if points is None:
            table = None
        else:
            lin = getattr(self.fan, "lin", None)
            pairs = sorted((v * 10.0, interp(lin, u) if lin else u) for u, v in points)  # (% of 10 V, duty %)
            if len(pairs) < 2 or any(b[0] <= a[0] or b[1] <= a[1] for a, b in zip(pairs, pairs[1:], strict=False)):
                raise ValueError("The voltage must rise with the fan power (at least 2 points)")
            table = [(0.0, 0.0), *pairs] if pairs[0][0] > 0 else pairs
            if table[-1][0] < 100.0:  # beyond the last point: continue the last slope up to 100 %
                (x0, y0), (x1, y1) = table[-2], table[-1]
                table.append((100.0, min(100.0, y1 + (y1 - y0) / (x1 - x0) * (100.0 - x1))))
        self.db.set_setting("pwm_linearisation", table)
        self.db.set_setting("pwm_linearisation_measured", now_us() if table else None)
        self.db.set_setting("pwm_linearisation_changed", now_us())
        if hasattr(self.fan, "lin"):
            self.fan.lin = table  # type: ignore[attr-defined]
        self._event("control.linearisation", {"table": table})

    def _not_trying(self) -> None:
        if self.saved_cfg is not None:
            raise ValueError("The controller tuning is trying settings. Change them when it is done.")

    def _save_cfg(self, kind: str, data: dict) -> None:
        self.db.set_setting("controller", asdict(self.cfg))
        self._event(kind, data)

    TUNED = ("kp", "ki", "structure", "gain_table", "model")  # what a tuning report sets

    def update_settings(self, values: dict) -> None:
        """Changes the settings given; ValueError (nothing changed) when one is not possible. A
        change by hand to what the tuning set ends `tuned`. While the airspeed is held the change
        is bumpless: the output goes on from where it was."""
        self._not_trying()
        c = self.cfg
        structure, table, model = check_tuning(values.get("structure", c.structure), values.get("gain_table", c.gain_table),
                                               values.get("model", c.model))
        before = {k: getattr(c, k) for k in self.TUNED}
        for k, v in values.items():
            if k in ("kp", "ki", "ramp", "max_airspeed", "tolerance", "slew_up", "operator_timeout_s", "integ_band"):
                setattr(c, k, float(v))
            elif k == "feedforward":
                c.feedforward = bool(v)
        c.structure, c.gain_table, c.model = structure, table, model
        if any(getattr(c, k) != before[k] for k in self.TUNED):
            c.tuned = None
        if self.mode == "airspeed":
            v = self.airspeed_now()
            self.ctl.retune(self.ctl.sp if v is None else v, self.output)
        self.db.set_setting("controller", asdict(c))
        self.db.event("control.settings", values)

    def apply_tuning(self, rec: dict, fan_curve: list[tuple[float, float]] | None, created: int) -> None:
        """The recommendation of a tuning report (D62): structure, gains, model, tolerance, ramp,
        and the fan curve it measured as the feedforward table. Not while the airspeed is held: the
        output would jump."""
        if self.mode == "airspeed":
            raise ValueError("Stop the fan or switch to fan power first: the new settings change the output at once.")
        self._not_trying()
        structure = "smith" if rec["structure"] == "smith" else "pi"
        table = (rec.get("gain_table") or []) if rec["structure"] != "pi" else []
        structure, table, model = check_tuning(structure, table, rec.get("model") or {"points": []})
        values = {k: _number(rec.get(k)) for k in ("kp", "ki", "tolerance", "ramp")}  # as the settings endpoint checks
        if not (all(math.isfinite(x) for x in values.values()) and 0 <= values["kp"] <= KP_MAX
                and 0 <= values["ki"] <= KI_MAX and 0 < values["tolerance"] <= TOLERANCE_MAX
                and 0 < values["ramp"] <= RAMP_MAX):
            raise ValueError(f"The report's settings are outside what the controller accepts (Kp 0–{KP_MAX:g}, Ki "
                             f"0–{KI_MAX:g}, tolerance up to {TOLERANCE_MAX:g} m/s, ramp up to {RAMP_MAX:g} m/s per s). "
                             "Run the tuning again.")
        ff = None
        if fan_curve:
            ff = self._fan_table(fan_curve)
        c = self.cfg
        c.kp, c.ki = values["kp"], values["ki"]
        c.structure, c.gain_table, c.model, c.tuned = structure, table, model, created
        c.tolerance, c.ramp = values["tolerance"], values["ramp"]
        if ff:
            c.ff_table, c.ff_measured = ff, created
        self._save_cfg("control.tuning_applied", {"report": created, "structure": rec["structure"]})

    def _to_ms(self) -> float | None:
        """The factor from the chosen airspeed channel's unit to m/s (it may be in km/h, D60);
        None when it is no speed at all: then there is no airspeed to control on."""
        ch = self.store.channels.get(self.airspeed_key())
        if ch is None or not same_quantity(ch.unit, "m/s"):
            return None
        return factor(ch.unit, "m/s")

    def airspeed_now(self) -> float | None:
        """The airspeed the controller holds, in m/s."""
        v = self.store.value(self.airspeed_key())
        k = self._to_ms()
        return v * k if v is not None and k is not None and math.isfinite(v) else None  # never control on NaN/inf

    def start(self, mode: str) -> None:
        if mode not in ("manual", "airspeed"):
            raise ValueError("mode must be manual or airspeed")
        if self.hold:
            raise ValueError(f"{self.hold} is in progress. The fan can start when it is done.")
        if mode == "airspeed" and self.airspeed_now() is None:
            raise ValueError("No current airspeed reading. Check that the Pitot node is online.")
        if mode == "airspeed" and (self.store.stats(self.airspeed_key(), 2.0).mean or 0.0) * (self._to_ms() or 1.0) < REVERSED_MS:
            raise ValueError("The airspeed reads negative: the pitot tubes are probably swapped. Check the tubing.")
        if not self.fan.ok:
            self.fan.set(0.0)  # try to set the output up again now
            if not self.fan.ok:
                raise ValueError("The fan output is not ready: the PWM channel was not found or cannot be written. "
                                 "After the first install, restart the Pi once; otherwise see the log.")
        self.reversed_for = 0.0
        for fn in self.on_start:
            fn()
        prev = self.mode
        self.mode = mode
        self.alarm = None
        if mode == "airspeed":
            settled = self.output_held_for >= OUTPUT_HELD_S and abs(self.dv) < SETTLED_DV
            self.ctl.reset(self.airspeed_now() or 0.0, self.output, settled)
        if prev == "stopped":
            self.started_at = now_us()
        self.db.event("control.mode", {"mode": mode, "from": prev})

    def set_mode(self, mode: str) -> None:
        """Switch while running (bumpless) or just preselect while stopped."""
        if self.mode == "stopped" or mode == self.mode:
            return
        if mode == "manual":
            self.manual = round(self.output)
        elif mode == "airspeed":
            v = self.airspeed_now()
            if v is None:
                raise ValueError("No current airspeed reading")
            self.target = round(v, 1)
        self.start(mode)

    def stop(self, reason: str = "user") -> None:
        was = self.mode
        self.mode = "stopped"
        self.output = 0.0
        self.fan.set(0.0)
        self.sequence_owner = None
        self.ctl.state = "stopped"
        self.no_air_for = self.lost_for = 0.0
        self._event("control.stop", {"reason": reason, "from": was})
        for fn in self.on_stop:
            try:
                fn(reason)
            except Exception:  # noqa: BLE001 - one listener must not keep the others from running
                log.exception("stop listener failed")

    def set_target(self, value: float) -> None:
        self.target = max(0.0, min(self.cfg.max_airspeed, _finite(value)))

    def set_manual(self, value: float) -> None:
        self.manual = max(0.0, min(100.0, _finite(value)))

    def raise_alarm(self, code: str, message: str) -> None:
        self.alarm = {"code": code, "message": message, "t": now_us()}
        self._event("alarm", self.alarm)
        try:
            self.events("alarm.raised", self.alarm)
        except Exception:  # noqa: BLE001
            log.exception("alarm broadcast failed")

    def warn(self, code: str, message: str | None) -> None:
        """A warning from elsewhere (e.g. the air temperature, derive.py), shown like the alarms; it
        never replaces another alarm, while the controller's own warnings replace it (`_slot_free`).
        None: its cause has ended, the warning goes."""
        if message is None:
            if self.alarm and self.alarm.get("code") == code:
                self.alarm = None
        elif self.alarm is None:
            self._outside_warnings.add(code)
            self.raise_alarm(code, message)

    def _slot_free(self) -> bool:
        """Whether the controller's own warnings (airspeed low, no airflow) may be shown: no alarm,
        or only a warning from elsewhere, which must never hide them (the tuning watches no_airflow)."""
        return self.alarm is None or self.alarm.get("code") in self._outside_warnings

    def _event(self, kind: str, data: dict) -> None:
        """Log an event; never fails, so the safety paths (stop, alarms) always run to the end
        (e.g. with a full disk)."""
        try:
            self.db.event(kind, data)
        except Exception:  # noqa: BLE001
            log.exception("could not log event %s", kind)

    # --- loop ------------------------------------------------------------------------
    def state_dict(self) -> dict:
        return {
            "mode": self.mode, "target": self.target, "manual": self.manual, "output": round(self.output, 2),
            "setpoint": round(self.ctl.sp, 3) if self.mode == "airspeed" else None,
            "state": self.ctl.state if self.mode == "airspeed" else ("manual" if self.mode == "manual" else "stopped"),
            "steady_for": round(self.ctl.steady_for, 1), "alarm": self.alarm, "max_airspeed": self.cfg.max_airspeed,
            "ramp": self.cfg.ramp, "sequence": self.sequence_owner, "started_at": self.started_at,
            "preferred_mode": self.db.get_setting("preferred_mode", "airspeed"), "hold": self.hold,
        }

    def tick(self, dt: float) -> None:
        if self.mode == "stopped":
            self.output = 0.0
        elif self.mode == "manual":
            self.output = min(self.manual, self.output + self.cfg.slew_up * dt)
        else:
            v = self.airspeed_now()
            if v is None:
                # A short gap (Wi-Fi) must not stop a run: the fan holds its power. Only when the
                # signal stays away does it stop, and then it stays stopped.
                self.lost_for += dt
                self.ctl.state = "signal_lost"
                self.ctl.coast(self.output, dt)
                if self.alarm is None or self.alarm.get("code") != "airspeed_lost":
                    self.raise_alarm("airspeed_lost", f"Airspeed signal lost: the fan holds its power for up to "
                                     f"{SIGNAL_GRACE_S:.0f} s. Check the Pitot node.")
                if self.lost_for >= SIGNAL_GRACE_S:
                    self.raise_alarm("airspeed_lost", f"The airspeed signal stayed away for {SIGNAL_GRACE_S:.0f} s: "
                                     "the fan was stopped. Check the Pitot node.")
                    self.stop("airspeed_lost")
            elif v < REVERSED_MS:
                # Clearly negative: the pitot tubes are swapped (or the sensor is wrong). Closed-loop
                # control would push the fan up without limit; ramp down and stop with a diagnosis.
                self.reversed_for += dt
                self.output = max(0.0, self.output - 10.0 * dt)
                self.ctl.state = "signal_lost"
                if self.reversed_for >= REVERSED_S:
                    self.raise_alarm("airspeed_reversed", "The airspeed reads negative while the fan runs: the pitot "
                                     "tubes are probably swapped. The fan was stopped. Check the tubing, or use fan "
                                     "power mode.")
                    self.stop("airspeed_reversed")
            else:
                self.reversed_for = 0.0
                self.lost_for = 0.0
                if self.alarm and self.alarm.get("code") == "airspeed_lost":
                    self.alarm = None
                self.output = self.ctl.step(self.target, v, dt, self.output)
        self._check_airflow(dt)
        self._check_plausible(dt)
        # operator watchdog
        if self.ui_clients > 0:
            self.last_client_seen = monotonic()
        elif (self.cfg.operator_timeout_s > 0 and monotonic() - self.last_client_seen > self.cfg.operator_timeout_s
              and (self.mode != "stopped" or self.motors_running())):
            # the fan, and a motor run by hand with the fan off (D64): stop() sets the motors to 0 %
            self.raise_alarm("operator_lost", "No screen connected: the fan was stopped." if self.mode != "stopped"
                             else "No screen connected: the motors were stopped.")
            self.stop("operator_lost")
        if abs(self.output - self.held_output) > OUTPUT_HELD_BAND:
            self.held_output, self.output_held_for = self.output, 0.0
        else:
            self.output_held_for += dt
        self.fan.set(self.output)
        if not self.fan.ok and self.mode != "stopped":
            self.raise_alarm("fan_output", "The fan output could not be written: the fan was stopped. See the log.")
            self.stop("fan_output")
        if self.fan.holding():
            # The PWM pin may keep the last duty, and it cannot be written: only the service's
            # stop hook (pwm-off) can switch it off. Exit, so systemd runs it and restarts us.
            log.critical("fan PWM cannot be written and may still be on: exiting so pwm-off switches it off")
            os._exit(70)

    def _check_plausible(self, dt: float) -> None:
        """Two mild checks, so they do not get in the way:
        * overspeed: clearly above the maximum airspeed for a few seconds stops the fan;
        * too low: with a fan curve measured on the tunnel, a settled airspeed far below what the
          fan gives at this power (a leaking or kinked pitot tube makes the controller push the
          fan up) raises a warning, never a stop."""
        v = self.airspeed_now()
        if v is not None and self.v_prev is not None and dt > 0:
            self.dv += ((v - self.v_prev) / dt - self.dv) * min(1.0, dt / 2.0)
        self.v_prev = v
        if self.mode == "stopped" or v is None:
            self.over_for = self.low_for = 0.0
            return
        # Not while the airspeed is falling: lowering the maximum while running ramps the setpoint
        # down, and the airspeed follows with a lag.
        self.over_for = self.over_for + dt if v > self.cfg.max_airspeed + OVERSPEED_MS and self.dv > -0.3 else 0.0
        if self.over_for >= OVERSPEED_S:
            self.raise_alarm("overspeed", f"The airspeed was above {self.cfg.max_airspeed + OVERSPEED_MS:.0f} m/s "
                             f"(the maximum is {self.cfg.max_airspeed:.0f} m/s): the fan was stopped.")
            self.stop("overspeed")
            return
        if not self.cfg.ff_measured:
            return
        expected = interp([(u, w) for w, u in self.cfg.ff_table], self.output)
        low = expected >= 3.0 and abs(self.dv) < 0.1 and v < LOW_RATIO * expected
        self.low_for = self.low_for + dt if low else 0.0
        warned = self.alarm is not None and self.alarm.get("code") == "airspeed_low"
        if warned and expected >= 3.0 and v < (LOW_RATIO + 0.1) * expected:
            return  # hysteresis: the warning stays until the airspeed is clearly back
        if self.low_for >= LOW_S and self._slot_free():  # a warning never replaces another alarm
            self.raise_alarm("airspeed_low", f"At {self.output:.0f} % fan power the measured fan curve gives about "
                             f"{expected:.1f} m/s, but the airspeed reads {v:.1f} m/s. Check the pitot tubes for a "
                             "leak or a kink.")
        elif not low and self.alarm and self.alarm.get("code") == "airspeed_low":
            self.alarm = None

    def _check_airflow(self, dt: float) -> None:
        """The fan runs well above idle but no air moves: a pitot tube came off, or the drive cabinet
        is not on external setpoint. In airspeed mode the controller would push to 100 % and hold it
        (and jump when the cabinet is switched over), so it stops; in fan power mode it warns."""
        v = self.airspeed_now()
        if self.mode == "stopped" or v is None or self.output < NO_AIR_OUTPUT or v >= NO_AIR_MS:
            self.no_air_for = 0.0
            if self.alarm and self.alarm.get("code") == "no_airflow" and self.mode == "manual":
                self.alarm = None  # the warning (fan power mode) ends with its cause
            return
        self.no_air_for += dt
        if self.no_air_for < NO_AIR_S:
            return
        if self.mode == "airspeed":
            self.raise_alarm("no_airflow", f"The fan output was above {NO_AIR_OUTPUT:.0f} % for {NO_AIR_S:.0f} s but "
                             "the airspeed stayed near 0: the fan was stopped. Check that the drive cabinet is on "
                             "external setpoint and that the pitot tubes are connected.")
            self.stop("no_airflow")
        elif self._slot_free():  # a warning never replaces another alarm
            self.raise_alarm("no_airflow", f"The fan output is above {NO_AIR_OUTPUT:.0f} % but the airspeed stays "
                             "near 0. Check that the drive cabinet is on external setpoint and that the pitot tubes "
                             "are connected.")

    def tick_failed(self, error: Exception) -> None:
        """A control tick raised: the fan stops, with an alarm that says so (raised first, so a
        sequence that ends with the stop gives its message) and the traceback in the log. The stop
        runs even if the alarm cannot be raised."""
        log.exception("control tick failed; stopping the fan", exc_info=error)
        if self.mode != "stopped":
            try:
                self.raise_alarm("controller_error", "The controller stopped the fan after an internal error: "
                                 f"{str(error) or type(error).__name__}. See the log.")
            except Exception:  # noqa: BLE001 - the fan stops in any case
                log.exception("could not raise the controller_error alarm")
        self.stop("error")

    async def run(self) -> None:
        self.sd.notify("READY=1")
        last = monotonic()
        n = 0
        while True:
            await asyncio.sleep(self.PERIOD)
            now = monotonic()
            dt, last = min(0.5, now - last), now
            try:
                self.tick(dt)
            except Exception as e:  # noqa: BLE001 - never leave the fan uncontrolled
                self.tick_failed(e)
            n += 1
            if n % 2 == 0:
                t = now_us()
                st = int(St.SIMULATED if self.fan.simulated else St.OK)
                self.store.add("fan.output", [(t, self.output, st)])
                self.store.add("control.setpoint", [(t, self.ctl.sp if self.mode == "airspeed" else None, st)])
            self.sd.notify("WATCHDOG=1")


# ---------------------------------------------------------------- measuring (the controller tuning)
class MeasurementStopped(RuntimeError):
    pass


def is_settled(values: list[float], n: int) -> bool:
    """The airspeed has settled: the means of the last n readings (1 s) and of the n readings 2 s
    before them differ by less than SETTLED_MS."""
    return len(values) >= 3 * n and abs(sum(values[-n:]) / n - sum(values[-3 * n:-2 * n]) / n) < SETTLED_MS
