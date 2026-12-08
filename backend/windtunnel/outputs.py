"""Outputs on the nodes (docs/spec/node-protocol.md, "Actuators and safety"; D57, D58): a switch
(`gpio_out`), a dimmable output (`pwm_out`, 0-100 %), a servo angle (`servo_pwm`) or the
brightness, hue and saturation of RGB LEDs (`rgb_led`), set from the screens. The backend remembers each value (setting "outputs"), sends it at once and then every half
second, so the node's lease (failsafe after 1 s without a setpoint) never runs out while the
server is there, and sends it again when the node reconnects. Which output moves the model's angle
of attack is chosen explicitly (setting "output_roles"), never guessed from a name; which ones
have a control on the Tunnel screen too is chosen in Configure (setting "output_dashboard").

A servo output can drive a motor through its ESC (D64, setting "output_motors"): it stays the
same servo signal on the node, shown and set as 0-100 % throttle, mapped linearly onto the
servo's angle range (and so onto its pulse range, min_us to max_us, which ESCs read as 0 to full
throttle), up to a maximum throttle. Above 0 % only while the node's failsafe brings it to 0 %
within 1 s; every fan stop (STOP, an alarm) and every end of a sequence sets it to 0 %."""

from __future__ import annotations

import asyncio
import logging
import math
from collections.abc import Callable
from typing import Any

from .nodes import NodeError, NodeHub, config_hash

log = logging.getLogger(__name__)

REPEAT_S = 0.5  # well inside the nodes' default lease of 1 s
MIN_REPEAT_S = 0.05  # the shortest lease the firmware allows is 50 ms
ROLES = ("aoa",)  # what an output can be used as; "aoa": the model's angle of attack


class OutputError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# How the screens show each output, and its limits: a switch, a level in %, the hue (0-360°) or
# saturation (%) of a light, an angle (limits from the servo's params), or a plain value.
MOTOR_FAILSAFE_MS = 1000  # a motor's node must bring it to 0 % within this long without commands
MOTOR_SEND_S = 2.0  # a motor's 0 % is sent at once, given up after this long (the repeater goes on)
MOTOR_FAILSAFE = "Set the motor's failsafe to 0 % first: Nodes → Configure → If no command arrives."
LIMITS = {"switch": (0.0, 1.0), "level": (0.0, 100.0), "hue": (0.0, 360.0), "sat": (0.0, 100.0)}
UNITS = {"level": "%", "hue": "°", "sat": "%", "angle": "°"}


UNITS["motor"] = "%"


def _pct(deg: float, motor: dict) -> float:
    """A motor's servo angle as throttle: its angle range is 0 to 100 %."""
    return (float(deg) - motor["min_deg"]) / (motor["max_deg"] - motor["min_deg"]) * 100.0


def _deg(pct: float, motor: dict) -> float:
    return motor["min_deg"] + float(pct) / 100.0 * (motor["max_deg"] - motor["min_deg"])


MOTOR_RATE = "Set the motor's rate limit to 0 first: Nodes → Configure (the ESC ramps by itself)."


def _not_safe(comp: dict, params: dict, row: dict, session: Any) -> str | None:
    """Why a servo can't run a motor above 0 % (None: it can): its node must bring it to its
    lowest end (0 %) within 1 s when no command arrives or the link drops, at once (no rate limit
    of its own, which would slow that down), and must run the setup stored here."""
    fs = comp.get("failsafe") if isinstance(comp.get("failsafe"), dict) else {}
    lo, t, v = params.get("min_deg"), fs.get("timeout_ms"), fs.get("value")
    if not (fs.get("action") == "value" and isinstance(t, (int, float)) and 0 < t <= MOTOR_FAILSAFE_MS
            and isinstance(v, (int, float)) and lo is not None and abs(float(v) - float(lo)) < 1e-9):
        return MOTOR_FAILSAFE
    if float(params.get("max_rate_deg_s") or 0) != 0:
        return MOTOR_RATE
    if session is None:
        return "The node is offline."
    if getattr(session, "config_error", None):
        return f"The node did not take its setup ({session.config_error}): fix it in Nodes → Configure."
    if getattr(session, "running_hash", None) != config_hash(row.get("config")):
        return "The node does not run its stored setup yet: wait until it has taken it."
    return None


def _kind(driver: str, channel: str, unit: str) -> str:
    if driver == "gpio_out":
        return "switch"
    if driver == "pwm_out":
        return "level"
    if driver == "rgb_led":  # one light on the screens: brightness, colour (hue) and saturation
        return {"level": "level", "hue": "hue", "sat": "sat"}.get(channel, "value")
    if unit in ("deg", "°"):
        return "angle"
    return "value"


class Outputs:
    def __init__(self, hub: NodeHub, db: Any, store: Any, events: Any) -> None:
        self.hub = hub
        self.db = db
        self.store = store
        self.events = events  # callable(kind, data): the screens get "outputs.changed"
        self.values: dict[str, float] = {k: float(v) for k, v in (db.get_setting("outputs", {}) or {}).items()}
        # Which set() call each value is from: a failed send rolls back only its own values, not
        # one set meanwhile by another call (an operator's, while a sequence's send hangs).
        self._version: dict[str, int] = {}
        self._next_version = 0
        self.roles: dict[str, str] = dict(db.get_setting("output_roles", {}) or {})
        self.dashboard: set[str] = set(db.get_setting("output_dashboard", []) or [])
        self.motors: dict[str, dict] = dict(db.get_setting("output_motors", {}) or {})  # key -> {"max": %}
        # still air being measured ("Zeroing", Core sets it to the fan's hold): no motor above 0 % then
        self.still: Callable[[], str | None] = lambda: None
        self._zero: dict[str, float] = {}  # each motor's 0 % (its lowest angle), for motors_running()
        self._held: set[str] = set()  # motors whose node's setup is changing: nothing is sent for them
        self._tasks: set[asyncio.Task] = set()
        # A motor never resumes by itself: not after a restart (a crash, a power cut), and not when
        # its node connects again (after a dropped link or a reboot, which applies the first
        # setpoint without a rate limit). It starts again only when set again.
        hub.on_session.append(lambda did: self.stop_motors("node connected", did))
        # the node's failsafe stopped a motor (commands late, the link still up): it stays stopped, the
        # repeater must not bring its throttle back
        hub.on_failsafe.append(lambda did, comp: self.stop_motors("node failsafe", did, comp))
        self.stop_motors("startup")

    # --- what there is ----------------------------------------------------------------------
    def entries(self) -> list[dict]:
        """Every output of every adopted node, with its limits, the value set here and the value
        the node reports it is driving (its `<channel>_cmd` input, while fresh)."""
        out = []
        online = set(self.hub.sessions)
        for did, row in self.hub.node_rows().items():
            cat = {d["driver"]: d for d in self.hub.catalog_cache.get(row.get("catalog_hash") or "", [])}
            for comp in (row.get("config") or {}).get("components", []):
                d = cat.get(comp.get("driver"))
                if not d:
                    continue
                params = {p["name"]: p.get("default") for p in d.get("params", [])} | (comp.get("params") or {})
                for ch in d.get("channels", []):
                    if ch.get("dir") != "out":
                        continue
                    key = f"{row['alias']}.{comp['id']}.{ch['name']}"
                    kind = _kind(comp["driver"], ch["name"], ch.get("unit", ""))
                    lo, hi = LIMITS.get(kind, (None, None))
                    servo = comp["driver"] == "servo_pwm" and kind == "angle"
                    rate = None
                    if kind == "angle":
                        lo, hi = params.get("min_deg"), params.get("max_deg")
                        rate = float(params.get("max_rate_deg_s") or 0) or None
                    now = self.store.current(f"{key}_cmd")
                    value, reported = self.values.get(key), now[1] if now else None
                    motor = None
                    note = None
                    if servo and key in self.motors and lo is not None and hi is not None and hi > lo:
                        span = float(hi) - float(lo)
                        motor = {"max": float(self.motors[key]["max"]), "min_deg": float(lo), "max_deg": float(hi),
                                 "min_us": params.get("min_us"), "max_us": params.get("max_us")}
                        kind, lo, hi = "motor", 0.0, motor["max"]
                        self._zero[key] = motor["min_deg"]
                        value, reported = (None if x is None else _pct(x, motor) for x in (value, reported))
                        rate = rate and rate / span * 100.0
                    out.append({
                        "key": key, "node": did, "node_name": row["name"], "component": comp["id"],
                        "channel": ch["name"], "driver": comp["driver"], "kind": kind,
                        "unit": UNITS.get(kind, ch.get("unit", "")),
                        "min": lo, "max": hi, "online": did in online,
                        "value": value, "reported": reported, "rate": rate,
                        "roles": [r for r, k in self.roles.items() if k == key],
                        "dashboard": key in self.dashboard,
                        "motor": motor,
                        "failsafe_ok": (note := _not_safe(comp, params, row, self.hub.sessions.get(did))) is None
                        if servo else None,
                        "failsafe_note": note if servo else None,
                    })
        return out

    def _entry(self, key: str) -> dict:
        e = next((x for x in self.entries() if x["key"] == key), None)
        if not e:
            raise OutputError("not_found", f"There is no output {key}.")
        return e

    def role(self, role: str) -> dict | None:
        """The output used as `role` ("aoa"), if it is still there."""
        key = self.roles.get(role)
        return next((x for x in self.entries() if x["key"] == key), None) if key else None

    # --- setting ------------------------------------------------------------------------------
    async def set(self, values: dict[str, float], persist: bool = True, strict: bool = False) -> list[dict]:
        """Sets several outputs at once (a light's hue and saturation from the colour wheel):
        all are checked first, then each node gets one message. Returns their entries.
        persist=False: the values are sent and repeated but not stored (a sequence's ramp, D63,
        stores only its end, with save()). strict: a node that is offline or a message that cannot
        be sent is an error ("offline", "send_failed"), not a value kept for later."""
        if not values:
            raise OutputError("invalid_value", "Nothing to set.")
        entries = {e["key"]: e for e in self.entries()}
        checked: dict[str, float] = {}
        for key, value in values.items():
            e = entries.get(key)
            if not e:
                raise OutputError("not_found", f"There is no output {key}.")
            if key in self._held:
                raise OutputError("busy", "The node's setup is changing: set the motor again in a moment.")
            if not math.isfinite(value):
                raise OutputError("invalid_value", "Enter a number.")
            if e["kind"] == "switch":
                value = 1.0 if value >= 0.5 else 0.0
            elif e["kind"] == "hue":
                value = value % 360.0  # round the colour circle: 360° and -10° are 0° and 350°
            lo, hi = e["min"], e["max"]
            if lo is not None and hi is not None and not lo <= value <= hi:
                unit = e["unit"]
                if e["kind"] == "motor":
                    raise OutputError("out_of_range", f"The motor {e['component']} on {e['node_name']} goes from 0 % to "
                                                      f"its maximum throttle of {hi:g} % (set on the Nodes screen).")
                raise OutputError("out_of_range", f"{e['component']} on {e['node_name']} goes from {lo:g}{unit} to {hi:g}{unit}.")
            if e["kind"] == "motor":
                if value > 0 and not e["failsafe_ok"]:
                    raise OutputError("motor_failsafe", e["failsafe_note"] or MOTOR_FAILSAFE)
                if value > 0 and (hold := self.still()):
                    raise OutputError("busy", f"{hold} is in progress: the motor can run when it is done.")
                value = _deg(value, e["motor"])  # the node gets the servo angle
            if strict and not e["online"]:
                raise OutputError("offline", f"The node “{e['node_name']}” is offline: {e['component']} can't be set.")
            checked[key] = value
        # Not in the event log (a slider sends several a second): the node records what it
        # drives in the `<key>_cmd` channels.
        before = {k: self.values.get(k) for k in checked}
        self._next_version += 1
        mine = self._next_version
        self.values.update(checked)
        self._version.update(dict.fromkeys(checked, mine))
        try:
            for did in dict.fromkeys(entries[k]["node"] for k in checked):
                await self._send(did, strict)
        except BaseException:
            # Not sent (strict: the node went away, or the send was cut off): the values before
            # stay, so the repeater never sends a command that failed later on.
            for k, v in before.items():
                if self._version.get(k) != mine:
                    continue  # set again meanwhile: that newer value stays
                if v is None:
                    self.values.pop(k, None)
                else:
                    self.values[k] = v
            raise
        if persist:
            self.save()
        shown = {k: values[k] if entries[k]["kind"] == "motor" else v for k, v in checked.items()}
        self.events("outputs.changed", {"values": shown})
        return [{**entries[k], "value": v} for k, v in shown.items()]

    def shown_value(self, key: str) -> float | None:
        """The value set here as the screens and sequences see it (a motor's in %)."""
        e = next((x for x in self.entries() if x["key"] == key), None)
        if e is None:
            return self.values.get(key)
        return e["value"] if e["value"] is not None else e["reported"]

    # --- motors (D64) ---------------------------------------------------------------------------
    async def set_motor(self, key: str, on: bool, max_pct: float | None) -> dict:
        """Uses a servo output as a motor (through its ESC) with a maximum throttle, or as a servo
        again. Either way the output goes to its lowest end (0 %) at once: an angle it held must
        never become a throttle."""
        e = self._entry(key)
        if e["driver"] != "servo_pwm" or e["kind"] not in ("angle", "motor"):
            raise OutputError("not_a_servo", "Only a servo output (servo_pwm) can drive a motor through its ESC.")
        if on:
            if max_pct is None or not (math.isfinite(max_pct) and 1.0 <= max_pct <= 100.0):
                raise OutputError("invalid_value", "The maximum throttle is 1 to 100 %.")
            if key in self.roles.values():
                raise OutputError("invalid_value", "This servo moves the angle of attack: choose another output for "
                                                   "it first.")
            self.motors[key] = {"max": float(max_pct)}
        else:
            self.motors.pop(key, None)
        self.db.set_setting("output_motors", self.motors)
        self.db.event("output.motor", {"key": key, "motor": self.motors.get(key)})
        if e["min"] is not None or e["kind"] == "motor":
            lo = e["motor"]["min_deg"] if e["kind"] == "motor" else float(e["min"])
            self.values[key] = lo
            self._next_version += 1
            self._version[key] = self._next_version
            self.save()
            self._send_soon(e["node"])
        self.events("outputs.changed", {"key": key, "motor": self.motors.get(key)})
        return self._entry(key)

    def motors_running(self) -> bool:
        """Whether a motor is set above 0 % (cheap: called by the control loop)."""
        return any(self.values.get(k, z) > z + 1e-9 for k, z in self._zero.items() if k in self.motors)

    def motor_nodes(self) -> set[str]:
        return {e["node"] for e in self.entries() if e["kind"] == "motor"}

    def stop_motors(self, reason: str = "", node: str | None = None, component: str | None = None) -> None:
        """Every motor (of one node, or all; or one component of a node) to 0 % at once (STOP, an
        alarm, the end of a sequence, a node that connects, its failsafe acting). Never waits for a node: the value is stored and sent in
        the background (the repeater sends it too), so a node whose connection hangs cannot hold
        up a STOP."""
        changed: dict[str, float] = {}
        nodes: set[str] = set()
        entries = self.entries()
        # A motor whose output is not known right now (its node's driver list not there yet) has
        # no 0 % to send: its value is forgotten, so nothing is sent for it until it is set again.
        known = {e["key"] for e in entries}
        alias = self.hub.alias_of(node) if node else None
        for k in [k for k in self.motors if k not in known and k in self.values]:
            if (alias is None and node is not None) or component is not None:
                break
            if node is None or k.startswith(f"{alias}."):
                self.values.pop(k)
                changed[k] = 0.0
        for e in entries:
            if (e["kind"] == "motor" and (node is None or e["node"] == node) and e["key"] not in self._held
                    and (component is None or e["component"] == component)):
                lo = e["motor"]["min_deg"]
                if self.values.get(e["key"]) != lo:
                    changed[e["key"]] = 0.0
                self.values[e["key"]] = lo
                self._next_version += 1
                self._version[e["key"]] = self._next_version
                nodes.add(e["node"])
        if not nodes and not changed:
            return
        try:
            self.save()
        except Exception:  # noqa: BLE001 - the motors go to 0 % whatever the disk does
            log.exception("could not store the motors' 0 %")
        for did in nodes:
            self._send_soon(did)
        # every screen drops a throttle it has not sent yet (a slider's last position), so it can't
        # follow this stop, also when nothing changed here
        self.events("motors.stopped", {"reason": reason})
        if changed:
            self.db.event("output.motors_stopped", {"reason": reason, "keys": sorted(changed)})
            self.events("outputs.changed", {"values": changed})

    async def hold_motors(self, reason: str, node: str) -> None:
        """Before a node's setup changes: its motors to 0 % and sent; then nothing is sent for them
        (no stored value the repeater could send) until release_motors(), since an angle of the old
        range can mean another throttle on the new one. A node that does not answer within
        MOTOR_SEND_S is left to its failsafe."""
        self.stop_motors(reason, node)
        try:
            await asyncio.wait_for(self._send(node), MOTOR_SEND_S)
        except Exception:  # noqa: BLE001 - the failsafe brings it to 0 %
            log.warning("motor 0 %% not sent to %s before its setup changed", node)
        for e in self.entries():
            if e["kind"] == "motor" and e["node"] == node:
                self._held.add(e["key"])
                self.values.pop(e["key"], None)

    def release_motors(self, node: str) -> None:
        """After the setup: the node's motors at 0 % of their range now (sent once the node runs
        that setup, see _send)."""
        alias = self.hub.alias_of(node)
        mine = {k for k in self._held if alias and k.startswith(f"{alias}.")}
        self._held -= mine
        for e in self.entries():
            if e["key"] in mine and e["kind"] == "motor":
                self.values[e["key"]] = e["motor"]["min_deg"]
        if mine:
            self.save()
            self._send_soon(node)
            self.events("outputs.changed", {"values": dict.fromkeys(sorted(mine), 0.0)})

    def _send_soon(self, device_id: str) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return  # no event loop (a test, or shutting down): the repeater sends it when it runs

        async def send() -> None:
            try:
                await asyncio.wait_for(self._send(device_id), MOTOR_SEND_S)
            except Exception:  # noqa: BLE001 - the repeater tries again
                log.warning("motor 0 %% not sent to %s yet", device_id)

        task = loop.create_task(send())
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def save(self) -> None:
        """Store the values set here (they are sent again after a restart)."""
        self.db.set_setting("outputs", self.values)

    def set_dashboard(self, key: str, on: bool) -> None:
        """Whether the output has a control on the Tunnel screen (beside the value cards). Kept
        for outputs that are not there right now (a node being reconfigured keeps its choice)."""
        if on:
            self.dashboard.add(key)
        else:
            self.dashboard.discard(key)
        self.db.set_setting("output_dashboard", sorted(self.dashboard))
        self.events("outputs.changed", {"key": key, "dashboard": on})

    def set_role(self, role: str, key: str | None) -> None:
        if role not in ROLES:
            raise OutputError("invalid_role", f"Unknown role {role}.")
        if key is None:
            self.roles.pop(role, None)
        else:
            e = self._entry(key)
            if role == "aoa" and e["kind"] != "angle":
                raise OutputError("invalid_role", "The angle of attack is moved by an output in degrees (a servo).")
            self.roles[role] = key
        self.db.set_setting("output_roles", self.roles)
        self.db.event("output.role", {"role": role, "key": key})
        self.events("outputs.changed", {"role": role, "key": key})

    def prune(self) -> dict[str, float]:
        """After a node's configuration changed: forget values, roles and Tunnel-screen choices
        of outputs that are no longer there (a component removed or renamed, a node forgotten),
        so a later output of the same name, or a node that gets the freed alias, starts from its
        own initial state; and bring values inside limits that were narrowed (the node would
        clamp them, and what is recorded must be where it is). Returns the values it moved."""
        now = {e["key"]: e for e in self.entries()}
        keys = set(now)
        values: dict[str, float] = {}
        moved: dict[str, float] = {}
        for k, v in self.values.items():
            if k not in now:
                continue
            lo, hi = now[k]["min"], now[k]["max"]
            if now[k]["kind"] == "motor":  # kept in degrees: inside its range up to its highest throttle (the
                m = now[k]["motor"]  # motors of a node whose setup changes are at 0 % already, see hold_motors)
                lo, hi = m["min_deg"], _deg(m["max"], m)
            nv = min(max(v, lo), hi) if lo is not None and hi is not None else v
            values[k] = nv
            if nv != v:
                moved[k] = nv
        roles = {r: k for r, k in self.roles.items() if k in keys}
        dashboard = self.dashboard & keys
        motors = {k: m for k, m in self.motors.items() if k in keys and now[k]["driver"] == "servo_pwm"}
        if (values, roles, dashboard, motors) != (self.values, self.roles, self.dashboard, self.motors):
            self.values, self.roles, self.dashboard, self.motors = values, roles, dashboard, motors
            self.db.set_setting("outputs", self.values)
            self.db.set_setting("output_roles", self.roles)
            self.db.set_setting("output_dashboard", sorted(self.dashboard))
            self.db.set_setting("output_motors", self.motors)
            self.events("outputs.changed", {})
        return moved

    # --- to the nodes -------------------------------------------------------------------------
    async def _send(self, device_id: str, strict: bool = False) -> None:
        """Every value set here for one node's outputs as it is configured now, in one `set`
        message (the node's lease starts over)."""
        if device_id not in self.hub.sessions:
            if strict:
                raise OutputError("offline", "The node is offline.")
            return
        mine = {e["key"]: f"{e['component']}.{e['channel']}" for e in self.entries() if e["node"] == device_id}
        motors = {e["key"] for e in self.entries() if e["node"] == device_id and e["kind"] == "motor"}
        if motors and not self._runs_stored(device_id):
            # its angle means a throttle only on the setup stored here: not to a node running another
            # (so its lease runs out and its own failsafe acts)
            mine = {k: n for k, n in mine.items() if k not in motors}
        v = {name: self.values[key] for key, name in mine.items() if key in self.values}
        if v:
            try:
                await self.hub.set_outputs(device_id, v)
            except (NodeError, OSError, RuntimeError) as e:
                if strict:
                    raise OutputError("send_failed", f"The value could not be sent to the node: {e}") from e

    def _runs_stored(self, device_id: str) -> bool:
        """Whether the node runs the setup stored here (as far as is known)."""
        s = self.hub.sessions.get(device_id)
        row = self.hub.node_rows().get(device_id) or {}
        return (s is not None and not getattr(s, "config_error", None)
                and getattr(s, "running_hash", None) == config_hash(row.get("config")))

    def _repeat_s(self, device_id: str) -> float:
        """How often a node's values are repeated: every 0.5 s (half the default lease of 1 s),
        or a third of a shorter lease configured on one of its outputs (failsafe.timeout_ms)."""
        row = self.hub.node_rows().get(device_id) or {}
        leases = [c["failsafe"]["timeout_ms"] / 1000 for c in (row.get("config") or {}).get("components", [])
                  if isinstance(c, dict) and isinstance(c.get("failsafe"), dict)
                  and isinstance(c["failsafe"].get("timeout_ms"), (int, float)) and c["failsafe"]["timeout_ms"] > 0]
        return max(MIN_REPEAT_S, min([REPEAT_S, *(t / 3 for t in leases)]))

    async def _send_logged(self, device_id: str) -> None:
        try:
            await self._send(device_id)
        except Exception:  # noqa: BLE001 - one node must not stop the others
            log.exception("sending outputs to %s", device_id)

    async def run(self) -> None:
        """Each node in its own task: a node whose connection is stuck (its send does not return)
        is skipped until it does, and never holds up the leases of the others."""
        due: dict[str, float] = {}
        sending: dict[str, asyncio.Task] = {}
        loop = asyncio.get_running_loop()
        while True:
            now = loop.time()
            for did in list(self.hub.sessions):
                if now < due.get(did, 0.0) or (did in sending and not sending[did].done()):
                    continue
                due[did] = now + self._repeat_s(did)
                sending[did] = loop.create_task(self._send_logged(did))
            for did in [d for d, t in sending.items() if t.done() and d not in self.hub.sessions]:
                del sending[did]
            await asyncio.sleep(MIN_REPEAT_S)
