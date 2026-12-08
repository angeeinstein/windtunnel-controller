"""Outputs on the nodes (docs/spec/node-protocol.md, "Actuators and safety"; D57, D58): a switch
(`gpio_out`), a dimmable output (`pwm_out`, 0-100 %), a servo angle (`servo_pwm`) or the
brightness, hue and saturation of RGB LEDs (`rgb_led`), set from the screens. The backend remembers each value (setting "outputs"), sends it at once and then every half
second, so the node's lease (failsafe after 1 s without a setpoint) never runs out while the
server is there, and sends it again when the node reconnects. Which output moves the model's angle
of attack is chosen explicitly (setting "output_roles"), never guessed from a name; which ones
have a control on the Tunnel screen too is chosen in Configure (setting "output_dashboard")."""

from __future__ import annotations

import asyncio
import logging
import math
from typing import Any

from .nodes import NodeError, NodeHub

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
LIMITS = {"switch": (0.0, 1.0), "level": (0.0, 100.0), "hue": (0.0, 360.0), "sat": (0.0, 100.0)}
UNITS = {"level": "%", "hue": "°", "sat": "%", "angle": "°"}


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
                    if kind == "angle":
                        lo, hi = params.get("min_deg"), params.get("max_deg")
                    now = self.store.current(f"{key}_cmd")
                    out.append({
                        "key": key, "node": did, "node_name": row["name"], "component": comp["id"],
                        "channel": ch["name"], "driver": comp["driver"], "kind": kind,
                        "unit": UNITS.get(kind, ch.get("unit", "")),
                        "min": lo, "max": hi, "online": did in online,
                        "value": self.values.get(key),
                        "reported": now[1] if now else None,
                        "roles": [r for r, k in self.roles.items() if k == key],
                        "dashboard": key in self.dashboard,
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
            if not math.isfinite(value):
                raise OutputError("invalid_value", "Enter a number.")
            if e["kind"] == "switch":
                value = 1.0 if value >= 0.5 else 0.0
            elif e["kind"] == "hue":
                value = value % 360.0  # round the colour circle: 360° and -10° are 0° and 350°
            lo, hi = e["min"], e["max"]
            if lo is not None and hi is not None and not lo <= value <= hi:
                unit = e["unit"]
                raise OutputError("out_of_range", f"{e['component']} on {e['node_name']} goes from {lo:g}{unit} to {hi:g}{unit}.")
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
        self.events("outputs.changed", {"values": checked})
        return [{**entries[k], "value": v} for k, v in checked.items()]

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
            nv = min(max(v, lo), hi) if lo is not None and hi is not None else v
            values[k] = nv
            if nv != v:
                moved[k] = nv
        roles = {r: k for r, k in self.roles.items() if k in keys}
        dashboard = self.dashboard & keys
        if (values, roles, dashboard) != (self.values, self.roles, self.dashboard):
            self.values, self.roles, self.dashboard = values, roles, dashboard
            self.db.set_setting("outputs", self.values)
            self.db.set_setting("output_roles", self.roles)
            self.db.set_setting("output_dashboard", sorted(self.dashboard))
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
        v = {name: self.values[key] for key, name in mine.items() if key in self.values}
        if v:
            try:
                await self.hub.set_outputs(device_id, v)
            except (NodeError, OSError, RuntimeError) as e:
                if strict:
                    raise OutputError("send_failed", f"The value could not be sent to the node: {e}") from e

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
