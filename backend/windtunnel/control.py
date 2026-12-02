"""Fan output, airspeed controller, modes and watchdogs (spec backend §8)."""

from __future__ import annotations

import asyncio
import logging
import math
import os
import socket
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Protocol

from .channels import Channel, ChannelStore, St
from .clock import monotonic, now_us
from .db import Database
from .sim.plant import FAN_MAP, Plant, interp

log = logging.getLogger("windtunnel.control")


# ---------------------------------------------------------------- fan output

def _finite(value: Any) -> float:
    """A setpoint as a float. NaN and infinity are refused: min(limit, nan) is the limit, so a
    NaN would become full power."""
    v = float(value)
    if not math.isfinite(v):
        raise ValueError("The value must be a finite number")
    return v

class FanOutput(Protocol):
    simulated: bool

    def set(self, percent: float) -> None: ...
    def safe_off(self) -> None: ...


class SimulatedFan:
    simulated = True

    def __init__(self, plant: Plant) -> None:
        self.plant = plant

    def set(self, percent: float) -> None:
        self.plant.u = max(0.0, min(100.0, percent))

    def safe_off(self) -> None:
        self.plant.u = 0.0


class PwmSysfs:
    """Hardware PWM through /sys/class/pwm (GPIO12 = PWM0 ch0 with dtoverlay=pwm,pin=12,func=4).

    `chip` may be "auto": the Raspberry Pi 5 RP1 PWM is found by its device name. Until the chip and
    its permissions are there (first boot after the overlay, udev rule), init is retried every 5 s.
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
        self._init()

    def _find_chip(self) -> Path | None:
        if self.chip != "auto":
            return Path(f"/sys/class/pwm/pwmchip{int(self.chip)}")
        for p in sorted(Path("/sys/class/pwm").glob("pwmchip*")):
            if self.RP1_PWM in str(p.resolve()):
                return p
        return None

    @staticmethod
    def _w(path: Path, value: str, retries: int = 20) -> None:
        for i in range(retries):
            try:
                path.write_text(value)
                return
            except PermissionError:
                if i == retries - 1:
                    raise
                time.sleep(0.1)  # the udev rule fixes permissions right after export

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
                for _ in range(20):
                    if ch.exists():
                        break
                    time.sleep(0.05)
            self._w(ch / "duty_cycle", "0")
            self._w(ch / "period", str(self.period_ns))
            self._w(ch / "duty_cycle", "0")
            self._w(ch / "enable", "1")
            self.ch, self.ok = ch, True
            log.info("Fan PWM on %s, %d Hz", ch, int(1e9 / self.period_ns))
        except OSError as e:
            log.error("PWM init failed (%s); retrying every 5 s", e)

    def set(self, percent: float) -> None:
        if not self.ok:
            if time.monotonic() >= self._next_try:
                self._init()
            if not self.ok:
                return
        p = max(0.0, min(100.0, percent))
        duty = interp(self.lin, p) if self.lin else p
        try:
            self._w(self.ch / "duty_cycle", str(int(self.period_ns * duty / 100.0)), retries=1)  # type: ignore[operator]
        except OSError as e:
            log.error("PWM write failed: %s", e)
            self.ok = False

    def safe_off(self) -> None:
        self.set(0.0)


# ---------------------------------------------------------------- controller
FF_TABLE = [(v, u) for u, v in FAN_MAP[1:18]]


def feedforward(v: float, table: list[tuple[float, float]]) -> float:
    if v <= 0:
        return 0.0
    if v >= table[-1][0]:
        return table[-1][1]
    return interp(table, v)


@dataclass
class ControllerSettings:
    kp: float = 3.0           # % per m/s
    ki: float = 1.2           # % per (m/s · s)
    feedforward: bool = True
    ramp: float = 2.0         # m/s per s
    max_airspeed: float = 30.0
    tolerance: float = 0.2    # m/s for "steady"
    integ_band: float = 1.0   # integrate only while |error| < band (integral separation)
    slew_up: float = 20.0     # %/s output slew limit
    operator_timeout_s: float = 60.0
    ff_table: list[tuple[float, float]] = field(default_factory=lambda: list(FF_TABLE))


class AirspeedController:
    """PI + feedforward with conditional-integration anti-windup and setpoint ramp. Pure logic."""

    def __init__(self, cfg: ControllerSettings) -> None:
        self.cfg = cfg
        self.sp = 0.0
        self.integ = 0.0
        self.steady_for = 0.0
        self.limit_for = 0.0
        self.state = "stopped"

    def reset(self, v_now: float, u_now: float) -> None:
        """Bumpless start: setpoint from the measured airspeed, integrator preloaded to the current output."""
        self.sp = max(0.0, v_now)
        ff = feedforward(self.sp, self.cfg.ff_table) if self.cfg.feedforward else 0.0
        self.integ = max(-60.0, min(60.0, u_now - ff))
        self.steady_for = self.limit_for = 0.0

    def step(self, target: float, v: float, dt: float, u_prev: float) -> float:
        c = self.cfg
        target = max(0.0, min(c.max_airspeed, target))
        d = target - self.sp
        stp = c.ramp * dt
        self.sp += d if abs(d) <= stp else (stp if d > 0 else -stp)
        e = self.sp - v
        ff = feedforward(self.sp, c.ff_table) if c.feedforward else 0.0
        u_raw = ff + c.kp * e + self.integ
        at_limit = self.limit_for > 2.0
        # Integral separation (only near the target) relies on the feedforward to get there; without
        # feedforward the integral must work over the whole range or the error never shrinks.
        in_band = abs(e) < c.integ_band or not c.feedforward
        if in_band and not ((u_raw >= 100 and e > 0) or (u_raw <= 0 and e < 0) or (at_limit and e > 0)):
            self.integ = max(-60.0, min(60.0, self.integ + c.ki * e * dt))
        u = max(0.0, min(100.0, ff + c.kp * e + self.integ))
        u = min(u, u_prev + c.slew_up * dt)
        self.limit_for = self.limit_for + dt if (u >= 95 and target - v > 0.3) else 0.0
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


REVERSED_MS = -1.5  # an airspeed below this is not sensor noise around zero
REVERSED_S = 1.0  # ... for this long while in airspeed mode: stop


class ControlService:
    """Owns the fan output. Modes: stopped | manual | airspeed. 20 Hz loop."""

    PERIOD = 0.05

    def __init__(self, store: ChannelStore, db: Database, fan: FanOutput, events: Any) -> None:
        self.store = store
        self.db = db
        self.fan = fan
        self.events = events
        saved = db.get_setting("controller", {})
        cfg = ControllerSettings()
        for k, v in saved.items():
            if hasattr(cfg, k):
                setattr(cfg, k, [tuple(x) for x in v] if k == "ff_table" else v)
        self.cfg = cfg
        self.ctl = AirspeedController(cfg)
        self.mode = "stopped"
        self.target = float(db.get_setting("last_target", 10.0))
        self.manual = float(db.get_setting("last_manual", 30.0))
        self.output = 0.0
        self.alarm: dict | None = None
        self.started_at: int | None = None
        self.ui_clients = 0
        self.last_client_seen = monotonic()
        self.sequence_owner: str | None = None
        self.reversed_for = 0.0  # how long the airspeed has read clearly negative in airspeed mode
        self.hold: str | None = None  # e.g. "Zeroing": the fan must not start while still air is measured
        self.on_stop: list[Any] = []
        self.on_start: list[Any] = []  # called before the fan starts (the recorder leaves idle compaction)
        self.sd = SdNotify()
        self.fan.safe_off()
        store.define(Channel("fan.output", "Fan output", "%", 1, "system", "Control", color="--fan", max_age_ms=500,
                             description="PWM → 0–10 V → drive setpoint input"))
        store.define(Channel("control.setpoint", "Airspeed setpoint", "m/s", 2, "system", "Control", color="--set",
                             max_age_ms=500, description="Ramped setpoint of the airspeed controller"))

    # --- commands ---------------------------------------------------------------------
    def settings_dict(self) -> dict:
        d = asdict(self.cfg)
        d.pop("ff_table")
        return d

    def update_settings(self, values: dict) -> None:
        for k, v in values.items():
            if k in ("kp", "ki", "ramp", "max_airspeed", "tolerance", "slew_up", "operator_timeout_s", "integ_band"):
                setattr(self.cfg, k, float(v))
            elif k == "feedforward":
                self.cfg.feedforward = bool(v)
        self.db.set_setting("controller", asdict(self.cfg))
        self.db.event("control.settings", values)

    def airspeed_now(self) -> float | None:
        v = self.store.value("airspeed")
        return v if v is not None and math.isfinite(v) else None  # never control on NaN/inf

    def start(self, mode: str) -> None:
        if mode not in ("manual", "airspeed"):
            raise ValueError("mode must be manual or airspeed")
        if self.hold:
            raise ValueError(f"{self.hold} is in progress. The fan can start when it is done.")
        if mode == "airspeed" and self.airspeed_now() is None:
            raise ValueError("No current airspeed reading. Check that the Pitot node is online.")
        if mode == "airspeed" and (self.airspeed_now() or 0.0) < REVERSED_MS:
            raise ValueError("The airspeed reads negative: the pitot tubes are probably swapped. Check the tubing.")
        self.reversed_for = 0.0
        for fn in self.on_start:
            fn()
        prev = self.mode
        self.mode = mode
        self.alarm = None
        if mode == "airspeed":
            self.ctl.reset(self.airspeed_now() or 0.0, self.output)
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
        self.db.event("control.stop", {"reason": reason, "from": was})
        for fn in self.on_stop:
            fn(reason)

    def set_target(self, value: float) -> None:
        self.target = max(0.0, min(self.cfg.max_airspeed, _finite(value)))

    def set_manual(self, value: float) -> None:
        self.manual = max(0.0, min(100.0, _finite(value)))

    def raise_alarm(self, code: str, message: str) -> None:
        self.alarm = {"code": code, "message": message, "t": now_us()}
        self.db.event("alarm", self.alarm)
        self.events("alarm.raised", self.alarm)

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
                self.output = max(0.0, self.output - 10.0 * dt)
                if self.alarm is None or self.alarm.get("code") != "airspeed_lost":
                    self.raise_alarm("airspeed_lost", "Airspeed signal lost: the fan is ramping down. Check the Pitot node.")
                self.ctl.state = "signal_lost"
                if self.output <= 0:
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
                if self.alarm and self.alarm.get("code") == "airspeed_lost":
                    self.alarm = None
                self.output = self.ctl.step(self.target, v, dt, self.output)
        # operator watchdog
        if self.ui_clients > 0:
            self.last_client_seen = monotonic()
        elif (self.mode != "stopped" and self.cfg.operator_timeout_s > 0
              and monotonic() - self.last_client_seen > self.cfg.operator_timeout_s):
            self.raise_alarm("operator_lost", "No screen connected: the fan was stopped.")
            self.stop("operator_lost")
        self.fan.set(self.output)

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
            except Exception:  # noqa: BLE001 - never leave the fan uncontrolled
                log.exception("control tick failed; stopping fan")
                self.stop("error")
            n += 1
            if n % 2 == 0:
                t = now_us()
                st = int(St.SIMULATED if self.fan.simulated else St.OK)
                self.store.add("fan.output", [(t, self.output, st)])
                self.store.add("control.setpoint", [(t, self.ctl.sp if self.mode == "airspeed" else None, st)])
            self.sd.notify("WATCHDOG=1")
