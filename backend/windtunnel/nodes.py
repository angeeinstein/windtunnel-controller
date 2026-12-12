"""Node link (spec node-protocol v1): sessions, adoption, config push, commands, data intake."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import re
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect

from .channels import FUTURE_US, Channel, ChannelStore
from .clock import now_us
from .db import Database

LATE_US = 5_000_000  # a batch start older than this: the node clock is off, receive time is used
PAST_US = 30_000_000  # a sample older than this is not from the batch that just arrived
# A node's clock against the Pi's, from the smallest gap between receiving a `state` and the node
# time it carries (`ts`) over the last LAG_WINDOW of them (every 5 s; the gap is Wi-Fi latency plus
# the clock offset, and the smallest one is nearly the offset alone). Not from the data: a sample's
# time is when it was measured, which for averaging drivers (HX711: middle of its window, minus the
# filter delay) is well before the batch is sent. A node more than CLOCK_SLACK_US behind, or any
# amount ahead, is shifted by it: after the Pi's clock steps (internet time after running on the
# RTC) its samples would otherwise count as stale until the node's next time sync (10 min).
LAG_WINDOW = 4
CLOCK_SLACK_US = 250_000
CLOCK_SLACK_OFF_US = 100_000  # once shifting, until the offset is below this (no flapping)

log = logging.getLogger("windtunnel.nodes")

TEMPLATES: dict[str, dict[str, Any]] = {
    # The tunnel's nodes are classic ESP32 boards (WROOM-32): their pins are for that chip. On
    # another chip a template brings its components and settings, and the pins are set in
    # Configure (NodeHub.adopt). Templates saved from a node are in the setting "node_templates".
    "pitot": {
        "title": "Pitot node", "alias": "pitot", "chips": ["esp32"],
        "config": {"schema": 1, "batch_ms": 100, "components": [
            # 100 kHz: the ESP32's internal pull-ups are weak and the SDP811 has none, so 400 kHz
            # edges are marginal on a cable (hardware review). A reading takes ~1 ms either way.
            {"id": "i2c0", "driver": "i2c_bus", "pins": {"sda": 16, "scl": 5}, "params": {"freq_hz": 100000}},
            {"id": "sdp", "driver": "sdp8xx", "pins": {}, "uses": {"bus": "i2c0"},
             "params": {"address": 38, "rate_hz": 100, "averaging": True}},
        ]},
    },
    "balance": {
        "title": "Force-balance node", "alias": "balance", "chips": ["esp32"],
        "config": {"schema": 1, "batch_ms": 100, "components": [
            {"id": "lift_front", "driver": "hx711", "pins": {"dout": 16, "sck": 4}, "params": {"gain": 128, "rate_hz": 10}},
            {"id": "lift_rear", "driver": "hx711", "pins": {"dout": 18, "sck": 19}, "params": {"gain": 128, "rate_hz": 10}},
            {"id": "drag", "driver": "hx711", "pins": {"dout": 17, "sck": 5}, "params": {"gain": 128, "rate_hz": 10}},
        ]},
    },
    # The 6-component platform balance (D65, docs/hardware/force-balance.md): an ESP32-S3 with six
    # HX711s on the datasheet's pins (DOUT/SCK).
    "balance6": {
        "title": "6-component balance node", "alias": "balance6", "chips": ["esp32s3"],
        "config": {"schema": 1, "batch_ms": 100, "components": [
            {"id": f"c{i}", "driver": "hx711", "pins": {"dout": dout, "sck": dout + 1}, "params": {"gain": 128, "rate_hz": 10}}
            for i, dout in enumerate((11, 13, 15, 17, 39, 41), 1)]},
    },
    "aoa": {
        "title": "AoA servo node", "alias": "aoa", "chips": ["esp32"],
        "config": {"schema": 1, "batch_ms": 100, "components": [
            {"id": "aoa", "driver": "servo_pwm", "pins": {"signal": 25},
             "params": {"min_us": 1000, "max_us": 2000, "min_deg": -15, "max_deg": 25, "max_rate_deg_s": 10},
             "failsafe": {"timeout_ms": 1000, "action": "hold"}},
        ]},
    },
    # The fan's setpoint (D70): a node at the drive cabinet whose output goes to its 0–10 V input,
    # set up as the fan needs it (starts at 0 %, no fade, 0 % within half a second without
    # commands). "Drives the fan" is then ticked in Configure.
    "fan_pwm": {
        "title": "Fan node (PWM → 0–10 V module)", "alias": "fan", "chips": ["esp32"],
        "config": {"schema": 1, "batch_ms": 100, "components": [
            {"id": "drive", "driver": "pwm_out", "pins": {"pin": 25},
             "params": {"freq_hz": 2000, "invert": False, "initial": 0, "max_rate_pct_s": 0},
             "failsafe": {"timeout_ms": 500, "action": "value", "value": 0}},
        ]},
    },
    "fan_dac": {
        "title": "Fan node (GP8403 0–10 V converter)", "alias": "fan", "chips": ["esp32"],
        "config": {"schema": 1, "batch_ms": 100, "components": [
            {"id": "i2c0", "driver": "i2c_bus", "pins": {"sda": 21, "scl": 22}, "params": {"freq_hz": 100000}},
            {"id": "drive", "driver": "gp8403", "pins": {}, "uses": {"bus": "i2c0"},
             "params": {"address": 88, "output": 0, "range_v": 10, "initial": 0, "max_rate_pct_s": 0},
             "failsafe": {"timeout_ms": 500, "action": "value", "value": 0}},
        ]},
    },
    "empty": {"title": "Empty (configure later)", "alias": "node", "config": {"schema": 1, "batch_ms": 100, "components": []}},
}


def chip_name(chip: str) -> str:
    """esp32s3 → ESP32-S3: how esptool and the boards name the chip."""
    return f"ESP32-{chip[5:].upper()}" if chip.startswith("esp32") and len(chip) > 5 else chip.upper() or "unknown chip"


def canonical(o: Any) -> Any:
    """Whole-number floats become integers, exactly like the firmware's canonical JSON."""
    if isinstance(o, float) and o.is_integer() and abs(o) < 2**53:
        return int(o)
    if isinstance(o, dict):
        return {k: canonical(v) for k, v in o.items()}
    if isinstance(o, list):
        return [canonical(v) for v in o]
    return o


def config_hash(config: dict | None) -> str:
    """sha256 of the canonical config JSON (firmware/README.md, firmware/test_host/config_hash.py)."""
    if not config:
        return ""
    text = json.dumps(canonical(config), sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


UNITS = {"degC": "°C", "deg": "°"}


def _rates(state: dict) -> dict[str, dict[str, float]]:
    """{component: {channel: Hz}} from a node's state message."""
    comps = state.get("components") or {}
    return {cid: dict(c.get("rates") or {}) for cid, c in comps.items() if isinstance(c, dict)}


def max_age_ms(rate_hz: float, batch_ms: int) -> int:
    """A channel is stale after three missed samples plus one batch (data arrives in batches)."""
    return int(3000 / max(rate_hz, 0.01) + batch_ms + 300)


# As the firmware: channel names (<node>.<id>.<channel>) must be usable as names in formulas.
COMPONENT_ID = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,31}$")


def check_config(cfg: Any, drivers: list[dict] | None) -> list[str]:
    """The shape the node firmware accepts (firmware/README.md "Config"), checked on the server
    too: a config for an offline node is stored and only reaches the node later. Pins and
    parameter ranges are checked by the node itself when it gets the config."""
    if not isinstance(cfg, dict):
        return ["the config must be an object"]
    errs = []
    if cfg.get("schema", 1) != 1:
        errs.append("schema must be 1")
    batch = cfg.get("batch_ms", 100)
    if not isinstance(batch, int) or isinstance(batch, bool) or not 20 <= batch <= 1000:
        errs.append("batch_ms must be a whole number from 20 to 1000")
    comps = cfg.get("components", [])
    if not isinstance(comps, list) or len(comps) > 16:
        return [*errs, "components must be a list of at most 16 components"]
    known = {d.get("driver") for d in drivers} if drivers else None
    seen: set[str] = set()
    for i, c in enumerate(comps, 1):
        if not isinstance(c, dict):
            errs.append(f"component {i} must be an object")
            continue
        cid = c.get("id")
        if not isinstance(cid, str) or not COMPONENT_ID.match(cid):
            errs.append(f"component {i}: the id must start with a letter and use only letters, digits and _ (at most 32)")
        elif cid in seen:
            errs.append(f"component {i}: the id {cid} is used twice")
        else:
            seen.add(cid)
        drv = c.get("driver")
        if not isinstance(drv, str) or (known is not None and drv not in known):
            errs.append(f"component {i}: unknown driver {drv!r}")
        for key in ("pins", "params", "uses"):
            if key in c and not isinstance(c[key], dict):
                errs.append(f"component {i}: {key} must be an object")
    return errs


def _comp_state(v: Any, online: bool) -> str:
    if not online:
        return "offline"
    if isinstance(v, dict):
        return str(v.get("state", "unknown"))
    return str(v) if v else "unknown"


class NodeError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message



def _clean_hello(hello: dict) -> dict:
    """The hello with the fields the server reads in the types it expects (a device that is not
    our firmware may send anything): `fw` an object, the hashes and `hw` strings or None."""
    out = dict(hello)
    out["fw"] = hello["fw"] if isinstance(hello.get("fw"), dict) else {}
    for k in ("catalog_hash", "config_hash"):
        out[k] = hello[k] if isinstance(hello.get(k), str) else None
    out["hw"] = _clean_hw(hello.get("hw"))
    out["simulated"] = hello.get("simulated") is True
    return out


CHIP = re.compile(r"^esp32[a-z0-9]{0,4}$")
PIN_ROLES = ("input", "output", "io", "analog")


def _config_warnings(result: Any) -> list[dict]:
    """The remarks of a node's config.set reply or config.applied event, as {component, field,
    msg}: what the node sends, with anything malformed left out."""
    items = result.get("warnings") if isinstance(result, dict) else None
    return [{"component": w.get("component") if isinstance(w.get("component"), str) else None,
             "field": w.get("field") if isinstance(w.get("field"), str) else "", "msg": w["msg"]}
            for w in (items if isinstance(items, list) else [])[:32]
            if isinstance(w, dict) and isinstance(w.get("msg"), str)]


def _clean_hw(hw: Any) -> dict:
    """The node's hardware as the server uses it: its chip ("esp32s3") and the pins it allows per
    role with their remarks (hw.pins, firmware 1.0.5 on), each None when missing or malformed."""
    hw = hw if isinstance(hw, dict) else {}
    chip = hw.get("chip") if isinstance(hw.get("chip"), str) and CHIP.match(hw["chip"]) else None
    return {"chip": chip, "pins": _clean_pins(hw.get("pins"))}


def _clean_pins(p: Any) -> dict | None:
    def gpios(v: Any) -> list[int] | None:
        ok = isinstance(v, list) and len(v) <= 64 and all(isinstance(g, int) and not isinstance(g, bool) and 0 <= g < 64 for g in v)
        return list(v) if ok else None
    if not isinstance(p, dict):
        return None
    out: dict[str, Any] = {}
    for role in PIN_ROLES:
        out[role] = gpios(p.get(role))
        if out[role] is None:
            return None
    notes = p.get("notes", [])
    if not isinstance(notes, list) or len(notes) > 16:
        return None
    out["notes"] = []
    for n in notes:
        pins = gpios(n.get("pins")) if isinstance(n, dict) else None
        if pins is None or not isinstance(n.get("text"), str) or len(n["text"]) > 200:
            return None
        out["notes"].append({"pins": pins, "text": n["text"]})
    return out


def _valid_catalog(drivers: Any) -> bool:
    """A driver catalogue as the firmware sends it: a list of drivers, each with a name and lists
    of named pins, parameters, channels and actions."""
    if not isinstance(drivers, list) or not drivers:
        return False
    for d in drivers:
        if not isinstance(d, dict) or not isinstance(d.get("driver"), str):
            return False
        for k in ("pins", "params", "channels", "actions"):
            items = d.get(k, [])
            if not isinstance(items, list) or not all(isinstance(x, dict) and isinstance(x.get("name"), str) for x in items):
                return False
    return True

@dataclass
class Session:
    ws: WebSocket
    device_id: str
    hello: dict
    adopted: bool
    connected_at: float = field(default_factory=time.time)
    state: dict = field(default_factory=dict)
    pending: dict[int, asyncio.Future] = field(default_factory=dict)
    next_id: int = 1
    last_seq: int | None = None
    drops: int = 0
    ota: dict | None = None
    config_error: str | None = None  # the node rejected the stored config (e.g. a pin it cannot use)
    # what the node remarked when it took its config ({component, field, msg}, e.g. "GPIO 2 is the
    # status LED; …"): it runs the config all the same
    config_warnings: list[dict] = field(default_factory=list)
    running_hash: str | None = None  # the hash of the config the node runs, as far as is known
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    lags: deque[int] = field(default_factory=lambda: deque(maxlen=LAG_WINDOW))
    shift_us: int = 0  # added to this node's sample times (its clock offset, see CLOCK_SLACK_US)
    sync_offset: int | None = None  # the correction of the node's last time sync (state.time_offset_us)

    async def send(self, msg: dict) -> None:
        async with self.send_lock:
            await self.ws.send_text(json.dumps(msg))


class NodeHub:
    def __init__(self, db: Database, store: ChannelStore, token: str, events: Any) -> None:
        self.db = db
        self.store = store
        self.token = token
        self.events = events  # callable(kind, data) → broadcast to UI
        self._bg: set[asyncio.Task] = set()  # background closes, kept referenced until done
        self.sessions: dict[str, Session] = {}
        self.pending_nodes: dict[str, dict] = {}  # not adopted yet: device_id → hello summary
        self.catalog_cache: dict[str, list] = {r["hash"]: json.loads(r["data"]) for r in db.query("SELECT * FROM catalogs")}
        self.on_session: list[Callable[[str], None]] = []  # called when a node connects, before it gets anything
        self.on_offline: list[Callable[[str], None]] = []  # called when a node's connection is gone
        # called when a node's failsafe acted on an output (no command in time): device id, component
        self.on_failsafe: list[Callable[[str, str], None]] = []

    # --- registry -----------------------------------------------------------------
    def node_rows(self) -> dict[str, dict]:
        out = {}
        for r in self.db.query("SELECT * FROM nodes"):
            d = dict(r)
            d["config"] = json.loads(d["config"]) if d["config"] else None
            d["info"] = json.loads(d["info"]) if d["info"] else {}
            out[d["device_id"]] = d
        return out

    def alias_of(self, device_id: str) -> str | None:
        r = self.db.query("SELECT alias FROM nodes WHERE device_id=?", (device_id,))
        return r[0]["alias"] if r else None

    def catalog(self, device_id: str) -> list:
        row = self.node_rows().get(device_id)
        h = (row or {}).get("catalog_hash") or (self.sessions.get(device_id).hello.get("catalog_hash")
                                                if device_id in self.sessions else None)
        return self.catalog_cache.get(h or "", [])

    def summary(self) -> list[dict]:
        rows = self.node_rows()
        drafts = self.db.get_setting("node_drafts", {}) or {}
        out = []
        for did, r in rows.items():
            s = self.sessions.get(did)
            out.append(self._summ(did, r, s, drafts.get(did)))
        for did, p in self.pending_nodes.items():
            if did not in rows:
                out.append({"device_id": did, "name": "New node", "alias": None, "adopted": False,
                            "online": did in self.sessions, "fw": (p.get("fw") or {}).get("version"),
                            "chip": (p.get("hw") or {}).get("chip"), "pins": (p.get("hw") or {}).get("pins"),
                            "simulated": bool(p.get("simulated")), "components": [], "state": {}})
        return out

    def _summ(self, did: str, r: dict, s: Session | None, draft: dict | None = None) -> dict:
        comps = []
        cat = {d["driver"]: d for d in self.catalog_cache.get(r.get("catalog_hash") or "", [])}
        for c in (r.get("config") or {}).get("components", []):
            d = cat.get(c.get("driver"), {})
            cs = (s.state.get("components", {}) if s else {}).get(c["id"])
            cs_d = cs if s and isinstance(cs, dict) else {}
            comps.append({**c, "channels": [f"{c['id']}.{ch['name']}" for ch in d.get("channels", [])],
                          "actions": [a["name"] for a in d.get("actions", [])],
                          "status": _comp_state(cs, s is not None),
                          "error": cs_d.get("error"),
                          "note": cs_d.get("note")})  # e.g. "BMP280: no humidity sensor"
        st = dict(s.state) if s else {}
        return {
            "device_id": did, "name": r["name"], "alias": r["alias"], "template": r.get("template"),
            "adopted": True, "online": s is not None, "fw": (s.hello.get("fw", {}).get("version") if s else r.get("fw")),
            # what the node said when it last connected (kept in the database while it is offline)
            **{k: ((s.hello if s else r.get("info") or {}).get("hw") or {}).get(k) for k in ("chip", "pins")},
            "ip": (s.ws.client.host if s and s.ws.client else None), "rssi": st.get("rssi"),
            "uptime_s": st.get("uptime_s"), "time_synced": st.get("time_synced"),
            # the running image: "pending_verify" until it has kept a session for 45 s, then "valid"
            "fw_state": st.get("ota") if isinstance(st.get("ota"), str) else None,
            # the node crashed (firmware 1.0.2) or browned out (1.0.3) repeatedly and started without
            # its configuration; passed on as the node sends it ({reason, crashes, brownouts})
            "safe_mode": st.get("safe_mode") if isinstance(st.get("safe_mode"), dict) else None,
            "simulated": bool(s.hello.get("simulated")) if s else False,
            "components": comps, "config": r.get("config"), "last_seen": r.get("last_seen"), "ota": s.ota if s else None,
            "config_error": s.config_error if s else None,
            "config_warnings": s.config_warnings if s else [],
            "drops": s.drops if s else 0,
            # how far this node's sample times are shifted to the Pi's clock (0: in sync)
            "clock_shift_ms": round(s.shift_us / 1000) if s else 0,
            # a template's components waiting for their pins ({title, components}), or None
            "draft": draft,
        }

    # --- websocket endpoint ------------------------------------------------------------
    async def handle(self, ws: WebSocket) -> None:
        await ws.accept()
        try:
            hello = json.loads(await asyncio.wait_for(ws.receive_text(), 10))
        except (TimeoutError, WebSocketDisconnect, ValueError):
            await ws.close(code=4400)
            return
        if hello.get("t") != "hello" or not isinstance(hello.get("device_id"), str):
            await ws.close(code=4400)
            return
        if hello.get("token") != self.token:
            log.warning("node %s rejected: wrong token", hello.get("device_id"))
            await ws.close(code=4401)
            return
        did = hello["device_id"]
        if not re.fullmatch(r"wt-[0-9a-f]{12}", did):
            await ws.close(code=4400)
            return
        hello = _clean_hello(hello)
        sess = Session(ws=ws, device_id=did, hello=hello, adopted=False)
        try:
            await self._serve(sess)
        except (WebSocketDisconnect, RuntimeError):
            pass
        except ValueError:
            log.warning("node %s sent invalid JSON", did)
        finally:
            if self.sessions.get(did) is sess:
                del self.sessions[did]
                self._fail_pending(sess)
                if sess.adopted:
                    self.db.execute("UPDATE nodes SET last_seen=? WHERE device_id=?", (now_us(), did))
                else:  # a new node is listed only while it is connected
                    self.pending_nodes.pop(did, None)
                self.db.event("node.offline", {"device_id": did})
                for fn in self.on_offline:
                    fn(did)
                self.events("node.offline", {"device_id": did})

    async def _serve(self, sess: Session) -> None:
        """Register a node that passed the token check, greet it and handle its messages."""
        did, hello, ws = sess.device_id, sess.hello, sess.ws
        old = self.sessions.pop(did, None)
        if old:
            self._fail_pending(old)  # its commands get no answer any more: fail them now, not on timeout
            # Closed in the background: a half-open old connection can take over 10 s to close,
            # longer than the node waits for its welcome (it would give up and reconnect again).
            task = asyncio.create_task(self._close_quietly(old.ws))
            self._bg.add(task)
            task.add_done_callback(self._bg.discard)
        row = self.node_rows().get(did)
        sess.adopted = row is not None
        sess.running_hash = hello.get("config_hash")
        # the remarks of the config it runs (a config.applied brings new ones if it gets another)
        sess.config_warnings = _config_warnings({"warnings": hello.get("config_warnings")})
        for fn in self.on_session:  # before anything is sent to it (a motor never resumes by itself, D64)
            try:
                fn(did)
            except Exception:  # noqa: BLE001 - one listener must not keep the node out
                log.exception("session listener failed")
        self.sessions[did] = sess
        welcome: dict[str, Any] = {"t": "welcome", "proto": 1, "server_time_us": now_us(), "adopted": row is not None,
                                   "name": row["name"] if row else None, "encoding": "json",
                                   "need_catalog": hello.get("catalog_hash") not in self.catalog_cache, "config": None}
        if row:
            if row["config"] and config_hash(row["config"]) != hello.get("config_hash"):
                welcome["config"] = row["config"]
            # Its hardware is kept, so the setup screen knows its chip and pins while it is offline.
            self.db.execute("UPDATE nodes SET last_seen=?, fw=?, catalog_hash=?, info=? WHERE device_id=?",
                            (now_us(), hello["fw"].get("version"), hello.get("catalog_hash"),
                             json.dumps({"hw": hello["hw"]}), did))
            self._define_channels(did)
        else:
            self.pending_nodes[did] = {k: hello.get(k) for k in ("fw", "hw", "catalog_hash", "simulated")}
        await sess.send(welcome)
        self.db.event("node.online", {"device_id": did})
        self.events("node.online", {"device_id": did, "name": row["name"] if row else "New node"})
        while True:
            msg = json.loads(await ws.receive_text())
            try:
                if not isinstance(msg, dict):
                    raise TypeError("not an object")
                await self._dispatch(sess, msg)
            except (KeyError, TypeError, ValueError, AttributeError, OverflowError) as e:
                # A malformed message is skipped; the link and the other messages carry on.
                log.warning("node %s: message skipped (%s: %s)", did, type(e).__name__, e)

    @staticmethod
    def _fail_pending(s: Session) -> None:
        for f in s.pending.values():
            if not f.done():
                f.set_exception(NodeError("offline", "node disconnected"))
        s.pending.clear()

    @staticmethod
    async def _close_quietly(ws: WebSocket) -> None:
        try:
            await ws.close(code=4409)
        except Exception:  # noqa: BLE001 - already gone
            pass

    async def _dispatch(self, s: Session, msg: dict) -> None:
        t = msg.get("t")
        if t == "reply":
            fut = s.pending.pop(msg.get("re"), None)
            if fut and not fut.done():
                if msg.get("ok"):
                    fut.set_result(msg.get("result"))
                else:
                    err = msg.get("error") or {}
                    fut.set_exception(NodeError(err.get("code", "error"), err.get("msg", "node error")))
        elif t == "data":
            self._ingest(s, msg)
        elif t == "state":
            off = msg.get("time_offset_us")
            if isinstance(off, (int, float)):
                if s.sync_offset is not None and int(off) != s.sync_offset and abs(off) > CLOCK_SLACK_OFF_US:
                    self._move_lags(s, -int(off))  # the node stepped its clock since its last state
                s.sync_offset = int(off)
            if isinstance(msg.get("ts"), (int, float)):
                self._clock_offset(s, int(msg["ts"]))
            old_rates = _rates(s.state)
            s.state = {k: v for k, v in msg.items() if k != "t"}
            if s.adopted and _rates(s.state) != old_rates:
                self._define_channels(s.device_id)  # freshness follows the rates the node reports
        elif t == "event":
            await self._event(s, msg)

    async def _event(self, s: Session, msg: dict) -> None:
        kind, data = msg.get("kind"), msg.get("data") or {}
        if not isinstance(data, dict):
            raise TypeError("event data is not an object")
        if kind == "catalog":
            # Catalogues are cached by the hash the node announced in its hello. One is stored
            # only if it is well-formed and that hash is not known yet: a known catalogue is never
            # replaced (every node with that firmware uses it).
            h = s.hello.get("catalog_hash")
            drivers = data.get("drivers")
            if not h or h in self.catalog_cache:
                return
            if not _valid_catalog(drivers):
                log.warning("node %s sent a malformed driver catalogue; ignored", s.device_id)
                return
            self.catalog_cache[h] = drivers
            self.db.execute("INSERT INTO catalogs(hash,data) VALUES(?,?)", (h, json.dumps(drivers)))
            if s.adopted:
                self._define_channels(s.device_id)
        elif kind == "ota.progress":
            pct = data.get("pct", data.get("percent"))
            s.ota = {"percent": pct, "state": data.get("state", "download"), "msg": data.get("msg")}
            self.events("node.ota", {"device_id": s.device_id, **(s.ota or {})})
        elif kind in ("component.error", "actuator.failsafe", "config.applied", "config.error"):
            if kind == "config.applied":  # e.g. the config pushed with welcome: the node may reject it
                s.config_error = None if data.get("ok", True) else str((data.get("error") or {}).get("msg", "rejected"))
                if data.get("ok", True):
                    s.config_warnings = _config_warnings(data)
                    row = self.node_rows().get(s.device_id) or {}
                    s.running_hash = config_hash(row.get("config"))
            self.db.event(f"node.{kind}", {**data, "device_id": s.device_id})
            self.events(f"node.{kind}", {**data, "device_id": s.device_id})
            if kind == "actuator.failsafe" and isinstance(data.get("component"), str):
                for fn in self.on_failsafe:
                    fn(s.device_id, data["component"])

    @staticmethod
    def _clock_offset(s: Session, node_now: int) -> None:
        """Takes the node's clock at sending a message (see LAG_WINDOW) and updates its shift."""
        s.lags.append(now_us() - node_now)
        NodeHub._update_shift(s)

    @staticmethod
    def _move_lags(s: Session, by_us: int) -> None:
        """One of the two clocks stepped: the gaps measured before move with it, so the offset is
        right at once instead of after the window (20 s) has passed."""
        s.lags = deque((v + by_us for v in s.lags), maxlen=LAG_WINDOW)
        NodeHub._update_shift(s)

    def pi_clock_stepped(self, by_us: int) -> None:
        """The Pi's clock stepped by by_us (Core.check_clock): every node's offset moves with it."""
        for s in self.sessions.values():
            self._move_lags(s, by_us)

    @staticmethod
    def _update_shift(s: Session) -> None:
        if not s.lags:
            return
        offset = min(s.lags)
        if offset < 0 or offset > (CLOCK_SLACK_OFF_US if s.shift_us else CLOCK_SLACK_US):
            s.shift_us = offset  # the node's clock is ahead (negative lag) or clearly behind
        else:
            s.shift_us = 0

    def _ingest(self, s: Session, msg: dict) -> None:
        if not s.adopted:
            return
        alias = self.alias_of(s.device_id)
        if not alias:
            return
        seq = msg.get("seq")
        if isinstance(seq, int) and s.last_seq is not None and seq > s.last_seq + 1:
            s.drops += seq - s.last_seq - 1
        if isinstance(seq, int):
            s.last_seq = seq
        s.drops += int(msg.get("drops") or 0)
        now = now_us()
        t0 = int(msg.get("t0") or now)
        t0 += s.shift_us
        # A clock far off with no history yet (a broken t0): fall back to receive time.
        if t0 > now + FUTURE_US or t0 < now - LATE_US:
            t0 = now
        for name, b in (msg.get("ch") or {}).items():
            key = f"{alias}.{name}"
            if key not in self.store.channels:
                self._define_channels(s.device_id)
                if key not in self.store.channels:
                    continue
            dts, vs = b.get("dt") or [], b.get("v") or []
            sts = b.get("st") or [0] * len(vs)
            samples = []
            for dt, v, st in zip(dts, vs, sts, strict=False):
                t = t0 + int(dt)
                # From the future it would be stored years ahead; far in the past (a broken dt) it
                # would overwrite stored samples at the same microsecond. A batch spans well under
                # a second, so either one is a broken message: dropped and counted.
                if t > now + FUTURE_US or t < now - PAST_US:
                    s.drops += 1
                    continue
                samples.append((t, None if v is None else float(v), int(st)))
            self.store.add(key, samples)

    def _define_channels(self, device_id: str) -> None:
        row = self.node_rows().get(device_id)
        if not row:
            return
        cat = {d["driver"]: d for d in self.catalog_cache.get(row.get("catalog_hash") or "", [])}
        s = self.sessions.get(device_id)
        reported = _rates(s.state) if s else {}
        batch_ms = int((row.get("config") or {}).get("batch_ms", 100))
        for comp in (row.get("config") or {}).get("components", []):
            d = cat.get(comp.get("driver"))
            if not d:
                continue
            for ch in d.get("channels", []):
                if ch.get("dir") != "in":
                    continue
                # The node reports each channel's effective rate (e.g. HX711 rate_hz / avg); until it
                # has, the configured rate_hz or the catalogue's nominal rate.
                rate = float(reported.get(comp["id"], {}).get(ch["name"])
                             or (comp.get("params") or {}).get("rate_hz") or ch.get("nominal_rate_hz") or 10)
                key = f"{row['alias']}.{comp['id']}.{ch['name']}"
                unit = UNITS.get(ch.get("unit", ""), ch.get("unit", ""))
                self.store.define(Channel(
                    key=key, label=f"{row['name']} · {comp['id']}.{ch['name']}", unit=unit,
                    digits=0 if unit == "counts" else 3, kind="node", group="Raw",
                    origin={"node": device_id, "component": comp["id"], "channel": ch["name"], "driver": comp["driver"]},
                    max_age_ms=max_age_ms(rate, batch_ms), color="auto",
                    description=f"{d.get('title', comp['driver'])} on node {row['name']}"), rate_hz=max(math.ceil(rate), 10))

    # --- commands --------------------------------------------------------------------------
    async def command(self, device_id: str, op: str, args: dict | None = None, timeout: float = 10.0) -> Any:
        s = self.sessions.get(device_id)
        if not s:
            raise NodeError("offline", "The node is not connected")
        rid = s.next_id
        s.next_id += 1
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        s.pending[rid] = fut
        try:
            await s.send({"t": "cmd", "id": rid, "op": op, "args": args or {}})
        except Exception as e:  # noqa: BLE001 - the socket is closing
            s.pending.pop(rid, None)
            raise NodeError("offline", "The node is not connected") from e
        try:
            return await asyncio.wait_for(fut, timeout)
        except TimeoutError as e:
            s.pending.pop(rid, None)
            raise NodeError("timeout", f"The node did not answer '{op}' in time") from e

    async def set_outputs(self, device_id: str, values: dict[str, float]) -> None:
        s = self.sessions.get(device_id)
        if s:
            await s.send({"t": "set", "v": values})

    # --- adoption / config ----------------------------------------------------------------
    def _unique_alias(self, base: str) -> str:
        base = re.sub(r"[^a-z0-9_]", "_", base.lower()).strip("_") or "node"
        taken = {r["alias"] for r in self.db.query("SELECT alias FROM nodes")}
        alias, i = base, 2
        while alias in taken:
            alias, i = f"{base}{i}", i + 1
        return alias

    # --- templates ---------------------------------------------------------------------
    def templates(self) -> dict[str, dict]:
        """The built-in templates and the ones saved from a node ("my-…", user: True)."""
        saved = self.db.get_setting("node_templates", {}) or {}
        return {**TEMPLATES, **{k: {**v, "user": True} for k, v in saved.items()}}

    def save_template(self, device_id: str, title: str, components: list, replace: bool) -> str:
        """A node's components (as the Configure dialog holds them) as a template for further
        nodes: with the node's alias without its number (so a second pitot node's channels are
        found like the first's) and its chip, whose pins it uses."""
        row = self.node_rows().get(device_id)
        if not row:
            raise NodeError("invalid_args", "Unknown node")
        cfg = {"schema": 1, "batch_ms": (row.get("config") or {}).get("batch_ms", 100), "components": components}
        errs = check_config(cfg, self.catalog_cache.get(row.get("catalog_hash") or ""))
        if errs:
            raise NodeError("invalid_config", "; ".join(errs[:3]))
        key = "my-" + (re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-") or "template")
        saved = self.db.get_setting("node_templates", {}) or {}
        if key in saved and not replace:
            raise NodeError("exists", f"There is a template called “{saved[key]['title']}” already.")
        s = self.sessions.get(device_id)
        chip = _clean_hw(((s.hello if s else row.get("info")) or {}).get("hw"))["chip"]
        saved[key] = {"title": title, "alias": re.sub(r"\d+$", "", row["alias"]) or "node",
                      "chips": [chip] if chip else None, "config": cfg}
        self.db.set_setting("node_templates", saved)
        self.db.event("node.template_saved", {"key": key, "from": device_id})
        return key

    def delete_template(self, key: str) -> None:
        saved = self.db.get_setting("node_templates", {}) or {}
        if key not in saved:
            raise NodeError("invalid_args", "Only templates saved from a node can be deleted" if key in TEMPLATES
                            else f"Unknown template '{key}'")
        del saved[key]
        self.db.set_setting("node_templates", saved)
        self.db.event("node.template_deleted", {"key": key})

    def _set_draft(self, device_id: str, draft: dict | None) -> None:
        """A template's components waiting for their pins (setting "node_drafts"): kept until a
        configuration is sent, so closing Configure does not lose them."""
        drafts = self.db.get_setting("node_drafts", {}) or {}
        if draft:
            drafts[device_id] = draft
        elif device_id not in drafts:
            return
        else:
            del drafts[device_id]
        self.db.set_setting("node_drafts", drafts)

    async def adopt(self, device_id: str, name: str, template: str) -> dict:
        """Adopt a node with a template's configuration. A template made for another chip brings
        its components, names and settings without pins (they mean other pins there): the node
        starts empty and `draft` returns them for the Configure dialog, where the pins are set.
        The node keeps the template's alias either way, so its channels are named as expected."""
        tpls = self.templates()
        if template not in tpls:
            raise NodeError("invalid_args", f"Unknown template '{template}'")
        if self.node_rows().get(device_id):
            raise NodeError("invalid_args", "This node is already adopted")
        tpl = tpls[template]
        cfg = {**tpl["config"], "name": name}
        s = self.sessions.get(device_id)
        hello = s.hello if s else {"fw": {}}
        chip = (hello.get("hw") or {}).get("chip")
        draft = None
        if tpl.get("chips") and chip and chip not in tpl["chips"]:  # unknown while offline: the node checks the pins
            draft = {"title": tpl["title"], "components": [{**comp, "pins": {}} for comp in tpl["config"]["components"]]}
            cfg = {**tpl["config"], "components": [], "name": name}
        if s:  # the node takes the config first: if it refuses, the node stays unadopted
            await self.command(device_id, "config.set", {"config": cfg})
            if self.node_rows().get(device_id):
                raise NodeError("invalid_args", "This node is already adopted")
        # The alias is chosen only now, with no await before the insert: two adoptions at the same
        # time must not both take "pitot" (their channels and recorded data would mix).
        alias = self._unique_alias(tpl["alias"])
        self.db.execute("INSERT INTO nodes(device_id,name,alias,template,adopted_at,config,config_hash,catalog_hash,last_seen,fw,info) "
                        "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                        (device_id, name, alias, template, now_us(), json.dumps(cfg), config_hash(cfg),
                         hello.get("catalog_hash"), now_us(), hello["fw"].get("version"), json.dumps({"hw": hello.get("hw") or {}})))
        self.pending_nodes.pop(device_id, None)
        self._set_draft(device_id, draft)
        self.db.event("node.adopted", {"device_id": device_id, "name": name, "template": template})
        current = self.sessions.get(device_id)  # the node may have reconnected while it answered
        if current:
            current.adopted = True
        self._define_channels(device_id)
        return {"alias": alias, "draft": draft["components"] if draft else None}

    async def set_config(self, device_id: str, cfg: dict) -> bool:
        """Store a node's config. True if the node is online and accepted it now; False if it is
        stored and sent when the node connects."""
        row = self.node_rows().get(device_id)
        if not row:
            raise NodeError("invalid_args", "Unknown node")
        errs = check_config(cfg, self.catalog_cache.get(row.get("catalog_hash") or ""))
        if errs:
            raise NodeError("invalid_config", "; ".join(errs[:3]))
        cfg = {**cfg, "name": row["name"]}
        online = device_id in self.sessions
        if online:
            result = await self.command(device_id, "config.set", {"config": cfg})
            # it runs this setup now; an earlier rejection no longer holds (the node reports nothing
            # when the setup it keeps is sent again unchanged)
            s = self.sessions[device_id]
            s.running_hash = config_hash(cfg)
            s.config_error = None
            s.config_warnings = _config_warnings(result)
        self.db.execute("UPDATE nodes SET config=?, config_hash=? WHERE device_id=?",
                        (json.dumps(cfg), config_hash(cfg), device_id))
        self._set_draft(device_id, None)  # sent: the configuration replaces the template's draft
        self.db.event("node.config", {"device_id": device_id})
        self._define_channels(device_id)
        return online

    def ensure_adopted(self, device_id: str, name: str, template: str) -> None:
        """Demo mode: pre-adopt simulated nodes so the tunnel works out of the box."""
        if self.node_rows().get(device_id):
            return
        tpl = TEMPLATES[template]
        cfg = {**tpl["config"], "name": name}
        self.db.execute("INSERT INTO nodes(device_id,name,alias,template,adopted_at,config,config_hash) VALUES(?,?,?,?,?,?,?)",
                        (device_id, name, self._unique_alias(tpl["alias"]), template, now_us(), json.dumps(cfg), config_hash(cfg)))

    def rename(self, device_id: str, name: str) -> None:
        self.db.execute("UPDATE nodes SET name=? WHERE device_id=?", (name, device_id))

    async def forget(self, device_id: str) -> None:
        """Remove a node and its live channels (its stored data stays). A connected node is
        disconnected, so it reconnects at once and appears as a new node to adopt."""
        self.db.execute("DELETE FROM nodes WHERE device_id=?", (device_id,))
        self._set_draft(device_id, None)
        self.db.event("node.forgotten", {"device_id": device_id})
        for key, ch in list(self.store.channels.items()):
            if ch.origin.get("node") == device_id:
                self.store.remove(key)
        s = self.sessions.get(device_id)
        if s:
            s.adopted = False
            await self._close_quietly(s.ws)
