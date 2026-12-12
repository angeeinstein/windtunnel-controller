"""Simulated ESP32 nodes that speak the real node protocol v1 over WebSocket.

Used in demo/dev mode (started by the backend) and standalone:
    python -m windtunnel.sim.nodes --server ws://host/api/nodes/ws --token <token> [--fan 40]
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import logging
import math
import time
from pathlib import Path
from typing import Any

import websockets

from .plant import Plant

log = logging.getLogger("windtunnel.sim.nodes")
FW_VERSION = "1.0.3"

# The real firmware's driver catalogue (firmware/test_host: `tests --catalog`), so forms match real nodes.
CATALOG: list[dict[str, Any]] = json.loads((Path(__file__).parent / "catalog.json").read_text())
CATALOG_TEXT = json.dumps(CATALOG, separators=(",", ":"), ensure_ascii=False)
CATALOG_HASH = "sha256:" + hashlib.sha256(CATALOG_TEXT.encode()).hexdigest()
# The pins each chip allows per role, as the firmware reports them (`tests --pins <chip>`).
PINS: dict[str, dict[str, Any]] = {chip: json.loads((Path(__file__).parent / f"pins_{chip}.json").read_text())
                                   for chip in ("esp32", "esp32s3")}
# The status LED's GPIO the firmware is built with per chip (firmware/src/Kconfig.projbuild); the
# node lists it with its pins' remarks and warns when a component takes it over.
STATUS_LED = {"esp32": 2, "esp32s3": 38}
LED_NOTE = "is the status LED; the LED is disabled while this config runs"
CHIP = {"balance6": "esp32s3"}  # the 6-component balance's node is an ESP32-S3 (its datasheet); the others ESP32s


def config_hash(config: dict | None) -> str | None:
    """Hash of a node config, as the firmware computes it (None without config)."""
    from ..nodes import config_hash as canonical_hash
    return canonical_hash(config) or None


class SimNode:
    def __init__(self, kind: str, server: str, token: str, plant: Plant, mac_suffix: str) -> None:
        self.kind = kind
        self.server = server
        self.token = token
        self.plant = plant
        self.device_id = "wt-5e1f00" + mac_suffix
        self.chip = CHIP.get(kind, "esp32")
        self.config: dict | None = None
        self.adopted = False
        self.fw = FW_VERSION
        self.boot = time.time()
        self.confirm_at = 0.0  # a new image is confirmed then (shorter than the real 45 s, for demos)
        self.servo = {"angle": None, "target": None, "lease": 0.0}
        self.levels: dict[str, float] = {}  # "<component>.<channel>": what a switch, dimmer or light drives
        self.stop = asyncio.Event()
        self.reboot = asyncio.Event()
        self.identify_until = 0.0
        self.seq = 0

    async def run(self) -> None:
        backoff = [1, 2, 5, 10]
        attempt = 0
        while not self.stop.is_set():
            try:
                async with websockets.connect(self.server, ping_interval=None, open_timeout=5) as ws:
                    attempt = 0
                    await self.session(ws)
            except (TimeoutError, OSError, websockets.WebSocketException) as e:
                log.debug("%s: link down (%s)", self.device_id, e)
            if self.stop.is_set():
                break
            await asyncio.sleep(backoff[min(attempt, len(backoff) - 1)])
            attempt += 1

    async def session(self, ws: Any) -> None:
        await ws.send(json.dumps({
            "t": "hello", "proto": 1, "device_id": self.device_id, "token": self.token,
            "fw": {"version": self.fw, "build": "simulated", "idf": "sim", "partition": "ota_0"},
            "hw": {"chip": self.chip, "cores": 2, "rev": 3, "flash_mb": 4, "board": "simulated", "pins": self.pins()},
            "encodings": ["json"], "catalog_hash": CATALOG_HASH, "config_hash": config_hash(self.config),
            "config_warnings": self.warnings(self.config) if self.config else [],
            "reset_reason": "poweron", "time_synced": True, "simulated": True,
        }))
        welcome = json.loads(await asyncio.wait_for(ws.recv(), 10))
        if welcome.get("t") != "welcome":
            return
        self.adopted = bool(welcome.get("adopted"))
        if welcome.get("need_catalog"):
            await ws.send(f'{{"t":"event","kind":"catalog","data":{{"catalog_hash":"{CATALOG_HASH}","drivers":{CATALOG_TEXT}}}}}')
        if welcome.get("config"):
            await self.apply_config(ws, welcome["config"])
        self.reboot.clear()
        tasks = [asyncio.create_task(self.sender(ws)), asyncio.create_task(self.state_loop(ws))]
        try:
            async for raw in ws:
                msg = json.loads(raw)
                if msg.get("t") == "cmd":
                    await self.command(ws, msg)
                elif msg.get("t") == "set":
                    for k, v in (msg.get("v") or {}).items():
                        if k.endswith(".angle"):
                            self.servo["target"] = float(v)
                        elif k.endswith((".state", ".duty", ".level", ".hue", ".sat")):  # switches, dimmers, lights: at once
                            self.levels[k] = float(v)
                    self.servo["lease"] = time.time()
                if self.reboot.is_set():
                    break
        finally:
            for t in tasks:
                t.cancel()

    def pins(self) -> dict[str, Any]:
        """hw.pins as the firmware sends it: the chip's pins, and its status LED with the remarks."""
        pins = PINS[self.chip]
        return {**pins, "notes": [*pins["notes"], {"pins": [STATUS_LED[self.chip]], "text": LED_NOTE}]}

    def warnings(self, cfg: dict) -> list[dict]:
        """The firmware's remark about a component on the status LED's pin (core/config.cpp)."""
        led = STATUS_LED[self.chip]
        return [{"component": c.get("id"), "field": f"pins.{name}",
                 "msg": f"GPIO {led} {LED_NOTE}"}
                for c in cfg.get("components", []) for name, g in (c.get("pins") or {}).items() if g == led]

    async def apply_config(self, ws: Any, cfg: dict) -> None:
        self.config = cfg
        await ws.send(json.dumps({"t": "event", "kind": "config.applied",
                                  "data": {"ok": True, "config_hash": config_hash(cfg), "changed": True,
                                           "warnings": self.warnings(cfg)}}))

    def components(self, driver: str) -> list[dict]:
        return [c for c in (self.config or {}).get("components", []) if c.get("driver") == driver]

    async def command(self, ws: Any, msg: dict) -> None:
        op, args, rid = msg.get("op"), msg.get("args") or {}, msg.get("id")

        async def reply(ok: bool = True, result: Any = None, code: str = "", text: str = "") -> None:
            m: dict[str, Any] = {"t": "reply", "re": rid, "ok": ok}
            if ok:
                m["result"] = result if result is not None else {}
            else:
                m["error"] = {"code": code, "msg": text}
            await ws.send(json.dumps(m))

        if op == "node.info":
            await reply(result={"device_id": self.device_id, "fw": {"version": self.fw}, "uptime_s": int(time.time() - self.boot),
                                "rssi": self.rssi(), "time_synced": True, "heap": 182000})
        elif op == "config.get":
            await reply(result={"config": self.config, "hash": config_hash(self.config)})
        elif op == "config.set":
            cfg = args.get("config") or {}
            known = {d["driver"] for d in CATALOG}
            bad = [c.get("id") for c in cfg.get("components", []) if c.get("driver") not in known]
            if bad:
                await reply(False, code="invalid_config", text=f"unknown driver in {bad}")
                return
            self.config = cfg
            self.adopted = True
            await reply(result={"config_hash": config_hash(cfg), "changed": True, "warnings": self.warnings(cfg)})
        elif op == "catalog.get":
            await reply(result={"hash": CATALOG_HASH, "drivers": CATALOG})
        elif op == "component.action":
            action = args.get("action")
            if action == "scan":  # i2c_bus: the SDP811 answers at 0x26
                await reply(result={"addresses": [38]})
            else:
                await reply(False, code="unsupported", text=f"action {action}")
        elif op == "node.identify":
            self.identify_until = time.time() + float(args.get("seconds", 10))
            await reply()
        elif op == "node.reboot":
            await reply()
            await asyncio.sleep(float(args.get("delay_ms", 200)) / 1000)
            self.reboot.set()
            self.boot = time.time() + 3
            await ws.close()
        elif op == "ota.start" and not str(args.get("url", "")).startswith(("/", "http://", "https://")):
            await reply(False, code="invalid_args", text="url must be http://… or a path on the server")
        elif op == "ota.start":
            for p in range(0, 101, 10):
                await ws.send(json.dumps({"t": "event", "kind": "ota.progress",
                                          "data": {"state": "download" if p < 100 else "done", "pct": p}}))
                await asyncio.sleep(0.3)
            self.fw = str(args.get("version", self.fw))
            self.confirm_at = time.time() + 8
            await reply(result={"version": self.fw, "bytes": int(args.get("size", 0)), "rebooting": True})
            self.reboot.set()
            await ws.close()
        elif op in ("node.factory_reset",):
            self.config = None
            await reply()
        elif op in ("wifi.set", "log.level"):
            await reply()
        else:
            await reply(False, code="unsupported", text=f"unknown op {op}")

    def rssi(self) -> int:
        return -57 if self.kind == "pitot" else -63

    async def state_loop(self, ws: Any) -> None:
        while True:
            await ws.send(json.dumps({"t": "state", "ts": int(time.time() * 1e6), "uptime_s": int(time.time() - self.boot), "rssi": self.rssi(),
                                      "heap": 182000, "time_synced": True,
                                      "ota": "valid" if time.time() >= self.confirm_at else "pending_verify",
                                      "identify": time.time() < self.identify_until,
                                      "config_hash": config_hash(self.config), "adopted": self.adopted,
                                      "components": {c["id"]: {"driver": c["driver"], "state": "ok", "rates": self.rates(c)}
                                                     for c in (self.config or {}).get("components", [])}}))
            await asyncio.sleep(5)

    @property
    def period(self) -> float:
        return 0.01 if self.kind == "pitot" else 0.1

    def rates(self, comp: dict) -> dict[str, float]:
        """Effective rate per input channel, as the firmware reports it (all simulated inputs run at `period`)."""
        names = {"sdp8xx": ["dp", "temp"], "hx711": ["raw"], "servo_pwm": ["angle_cmd"], "sim": ["value"],
                 "gpio_out": ["state_cmd"], "pwm_out": ["duty_cmd"], "gp8403": ["level_cmd"], "rgb_led": ["level_cmd", "hue_cmd", "sat_cmd"],
                 "ads1115": ["mv"], "bme280": ["pressure", "temp", "humidity"], "as5600": ["angle", "raw"],
                 "pulse_counter": ["rpm"]}
        return {n: 1 / self.period for n in names.get(comp.get("driver", ""), [])}

    async def sender(self, ws: Any) -> None:
        """Sample at the driver rate and send batches every 100 ms."""
        period = self.period
        buf: dict[str, dict[str, list]] = {}
        t0 = int(time.time() * 1e6)
        last_send = time.monotonic()
        while True:
            await asyncio.sleep(period)
            now = int(time.time() * 1e6)
            if self.config and self.adopted:
                for name, value in self.read_all():
                    b = buf.setdefault(name, {"dt": [], "v": [], "st": []})
                    b["dt"].append(now - t0)
                    b["v"].append(None if value is None or not math.isfinite(value) else round(value, 5))
                    b["st"].append(1)
            if time.monotonic() - last_send >= 0.1:
                if buf:
                    self.seq += 1
                    await ws.send(json.dumps({"t": "data", "seq": self.seq, "t0": t0, "ch": buf, "drops": 0}))
                buf = {}
                t0 = int(time.time() * 1e6)
                last_send = time.monotonic()

    def read_all(self) -> list[tuple[str, float | None]]:
        out: list[tuple[str, float | None]] = []
        for c in self.components("sdp8xx"):
            s, t = self.plant.sdp_reading()
            out += [(f"{c['id']}.dp", s), (f"{c['id']}.temp", t)]
        # The cells of the balance in use carry its loads; the other balance's cells read their
        # idle values. A simulated node's alias is its kind (the template it is adopted with).
        raw = self.plant.cell_raw() if self.components("hx711") else {}
        for c in self.components("hx711"):
            key = f"{self.kind}.{c['id']}.raw"
            out.append((f"{c['id']}.raw", raw[key] if key in raw else self.plant.idle_raw(key)))
        for c in self.components("servo_pwm"):
            self.step_servo(c)
            out.append((f"{c['id']}.angle_cmd", self.servo["angle"]))
            if self.servo["angle"] is not None:
                self.plant.aoa_deg = self.servo["angle"]
        g = self.plant.gauss
        for c in self.components("ads1115"):  # e.g. an analogue pressure sensor: 0.5 V at zero
            out.append((f"{c['id']}.mv", 500.0 + 40.0 * self.plant.v + 0.5 * g()))
        for c in self.components("bme280"):  # the room as it is (the typed-in pressure is a little off)
            out += [(f"{c['id']}.pressure", self.plant.p_amb + 0.02 * g()), (f"{c['id']}.temp", self.plant.t_air - 0.4 + 0.01 * g()),
                    (f"{c['id']}.humidity", self.plant.rh + 0.1 * g())]
        for c in self.components("as5600"):  # on the model's rod: the servo stops a little short under load
            p = c.get("params") or {}
            angle = self.plant.aoa_deg - 0.02 * self.plant.v * self.plant.v / 10 + 0.03 * g()
            raw = ((-angle if p.get("invert") else angle) + float(p.get("zero_deg", 0))) % 360.0
            out += [(f"{c['id']}.angle", angle), (f"{c['id']}.raw", raw)]
        for c in self.components("pulse_counter"):  # on the fan shaft: about 1500 rpm at full drive
            out.append((f"{c['id']}.rpm", max(0.0, 15.0 * self.plant.drive * (1 + 0.002 * g()))))
        for c in self.components("sim"):
            out.append((f"{c['id']}.value", math.sin(time.time() * 2 * math.pi / 10)))
        for drv, ch, start in (("gpio_out", "state", "initial"), ("pwm_out", "duty", "initial"), ("gp8403", "level", "initial")):
            for c in self.components(drv):
                key = f"{c['id']}.{ch}"
                v = self.levels.get(key, float((c.get("params") or {}).get(start, 0)))
                out.append((f"{key}_cmd", 1.0 if drv == "gpio_out" and v >= 0.5 else 0.0 if drv == "gpio_out" else v))
        for c in self.components("rgb_led"):  # starts white at its initial brightness, like the firmware
            start = {"level": float((c.get("params") or {}).get("initial", 0)), "hue": 0.0, "sat": 0.0}
            out += [(f"{c['id']}.{ch}_cmd", self.levels.get(f"{c['id']}.{ch}", v)) for ch, v in start.items()]
        return out

    def step_servo(self, comp: dict) -> None:
        p = comp.get("params", {})
        fs = comp.get("failsafe") or {}
        if self.servo["target"] is None:
            return
        target = self.servo["target"]
        if time.time() - self.servo["lease"] > fs.get("timeout_ms", 1000) / 1000:
            if fs.get("action") != "value":
                return  # "hold", and "disable" (a servo without pulses stays where it is)
            target = float(fs.get("value", 0))  # moved there at its rate, like the firmware
        cur = self.servo["angle"] if self.servo["angle"] is not None else target
        step = float(p.get("max_rate_deg_s", 10)) * 0.1
        tgt = min(max(target, p.get("min_deg", -15)), p.get("max_deg", 25))
        self.servo["angle"] = cur + max(-step, min(step, tgt - cur))


def make_nodes(kinds: list[str], server: str, token: str, plant: Plant) -> list[SimNode]:
    suffix = {"pitot": "a1b2c3", "balance": "d4e5f6", "balance6": "d4e5f7", "aoa": "0a0a01"}
    return [SimNode(k, server, token, plant, suffix.get(k, "ffffff")[-6:]) for k in kinds]


async def _main(args: argparse.Namespace) -> None:
    plant = Plant()
    plant.u = args.fan
    nodes = make_nodes(args.nodes, args.server, args.token, plant)

    async def step() -> None:
        while True:
            plant.step(0.05)
            await asyncio.sleep(0.05)

    await asyncio.gather(step(), *(n.run() for n in nodes))


def main() -> None:
    ap = argparse.ArgumentParser(description="Simulated wind tunnel nodes")
    ap.add_argument("--server", default="ws://127.0.0.1:8000/api/nodes/ws")
    ap.add_argument("--token", required=True)
    ap.add_argument("--nodes", nargs="+", default=["pitot", "balance", "balance6"])
    ap.add_argument("--fan", type=float, default=0.0, help="fan output % for the standalone plant")
    logging.basicConfig(level=logging.INFO)
    asyncio.run(_main(ap.parse_args()))


if __name__ == "__main__":
    main()
