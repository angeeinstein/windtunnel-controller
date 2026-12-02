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
from typing import Any

import websockets

from .plant import Plant

log = logging.getLogger("windtunnel.sim.nodes")
FW_VERSION = "1.0.0"

CATALOG: list[dict[str, Any]] = [
    {"driver": "i2c_bus", "version": 1, "title": "I²C bus",
     "pins": [{"name": "sda", "role": "io", "required": True}, {"name": "scl", "role": "io", "required": True}],
     "params": [{"name": "freq_hz", "type": "int", "min": 10000, "max": 1000000, "default": 400000}],
     "channels": [], "actions": []},
    {"driver": "sdp8xx", "version": 1, "title": "Sensirion SDP8xx/SDP3x differential pressure",
     "pins": [], "uses": [{"name": "bus", "driver": "i2c_bus"}],
     "params": [{"name": "address", "type": "enum", "values": ["0x25", "0x26"], "default": "0x26"},
                {"name": "averaging", "type": "bool", "default": True}],
     "channels": [{"name": "dp", "dir": "in", "unit": "Pa", "type": "float", "nominal_rate_hz": 100},
                  {"name": "temp", "dir": "in", "unit": "°C", "type": "float", "nominal_rate_hz": 100}],
     "actions": [{"name": "zero", "args": [], "help": "Store the current reading as zero flow"}]},
    {"driver": "hx711", "version": 1, "title": "HX711 load-cell ADC",
     "pins": [{"name": "dout", "role": "input", "required": True}, {"name": "sck", "role": "output", "required": True}],
     "params": [{"name": "gain", "type": "enum", "values": [128, 64, 32], "default": 128},
                {"name": "avg", "type": "int", "min": 1, "max": 64, "default": 1}],
     "channels": [{"name": "raw", "dir": "in", "unit": "counts", "type": "float", "nominal_rate_hz": 10}],
     "actions": [{"name": "tare", "args": [{"name": "samples", "type": "int", "default": 20}],
                  "help": "Measure and store the zero offset on the node"}]},
    {"driver": "servo_pwm", "version": 1, "title": "Hobby servo (PWM)",
     "pins": [{"name": "signal", "role": "output", "required": True}],
     "params": [{"name": "min_us", "type": "int", "min": 500, "max": 2500, "default": 1000},
                {"name": "max_us", "type": "int", "min": 500, "max": 2500, "default": 2000},
                {"name": "min_deg", "type": "float", "min": -90, "max": 90, "default": -15},
                {"name": "max_deg", "type": "float", "min": -90, "max": 90, "default": 25},
                {"name": "max_rate_deg_s", "type": "float", "min": 0.1, "max": 360, "default": 10}],
     "channels": [{"name": "angle", "dir": "out", "unit": "°", "type": "float"},
                  {"name": "angle_cmd", "dir": "in", "unit": "°", "type": "float", "nominal_rate_hz": 10}],
     "actions": []},
    {"driver": "sim", "version": 1, "title": "Signal generator (simulated data)",
     "pins": [], "params": [{"name": "shape", "type": "enum", "values": ["sine", "step", "noise"], "default": "sine"},
                            {"name": "period_s", "type": "float", "min": 0.1, "max": 3600, "default": 10}],
     "channels": [{"name": "value", "dir": "in", "unit": "", "type": "float", "nominal_rate_hz": 10}],
     "actions": []},
]
CATALOG_HASH = "sha256:" + hashlib.sha256(json.dumps(CATALOG, sort_keys=True).encode()).hexdigest()


def config_hash(config: dict | None) -> str:
    """Hash of a node config (must match NodeHub.config_hash)."""
    if not config:
        return ""
    return "sha256:" + hashlib.sha256(json.dumps(config, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


class SimNode:
    def __init__(self, kind: str, server: str, token: str, plant: Plant, mac_suffix: str) -> None:
        self.kind = kind
        self.server = server
        self.token = token
        self.plant = plant
        self.device_id = "wt-5e1f00" + mac_suffix
        self.config: dict | None = None
        self.adopted = False
        self.fw = FW_VERSION
        self.boot = time.time()
        self.offsets: dict[str, float] = {}
        self.servo = {"angle": None, "target": None, "lease": 0.0}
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
            "hw": {"chip": "esp32", "rev": 3, "flash_mb": 4, "board": "simulated"},
            "encodings": ["json"], "catalog_hash": CATALOG_HASH, "config_hash": config_hash(self.config),
            "reset_reason": "poweron", "time_synced": True, "simulated": True,
        }))
        welcome = json.loads(await asyncio.wait_for(ws.recv(), 10))
        if welcome.get("t") != "welcome":
            return
        self.adopted = bool(welcome.get("adopted"))
        if welcome.get("need_catalog"):
            await ws.send(json.dumps({"t": "event", "kind": "catalog", "data": {"hash": CATALOG_HASH, "drivers": CATALOG}}))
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
                    self.servo["lease"] = time.time()
                if self.reboot.is_set():
                    break
        finally:
            for t in tasks:
                t.cancel()

    async def apply_config(self, ws: Any, cfg: dict) -> None:
        self.config = cfg
        await ws.send(json.dumps({"t": "event", "kind": "config.applied", "data": {"config_hash": config_hash(cfg)}}))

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
            await reply(result={"hash": config_hash(cfg)})
        elif op == "catalog.get":
            await reply(result={"hash": CATALOG_HASH, "drivers": CATALOG})
        elif op == "component.action":
            comp, action = args.get("component"), args.get("action")
            if action == "zero":
                s, _ = self.plant.sdp_reading()
                self.offsets[comp] = s
                await reply(result={"offset": s})
            elif action == "tare":
                await reply(result={"offset": self.plant.cell_raw().get(comp)})
                self.offsets[comp] = self.plant.cell_raw().get(comp, 0.0)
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
        elif op == "ota.start":
            await reply()
            for p in range(0, 101, 10):
                await ws.send(json.dumps({"t": "event", "kind": "ota.progress", "data": {"percent": p}}))
                await asyncio.sleep(0.3)
            self.fw = str(args.get("version", self.fw))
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
            await ws.send(json.dumps({"t": "state", "uptime_s": int(time.time() - self.boot), "rssi": self.rssi(),
                                      "heap": 182000, "time_synced": True,
                                      "identify": time.time() < self.identify_until,
                                      "components": {c["id"]: "ok" for c in (self.config or {}).get("components", [])}}))
            await asyncio.sleep(5)

    async def sender(self, ws: Any) -> None:
        """Sample at the driver rate and send batches every 100 ms."""
        period = 0.01 if self.kind == "pitot" else 0.1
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
            out += [(f"{c['id']}.dp", s - self.offsets.get(c["id"], 0.0)), (f"{c['id']}.temp", t)]
        raw = self.plant.cell_raw() if self.components("hx711") else {}
        for c in self.components("hx711"):
            key = c["id"]
            val = raw.get(key)
            out.append((f"{key}.raw", None if val is None else val - self.offsets.get(key, 0.0)))
        for c in self.components("servo_pwm"):
            self.step_servo(c)
            out.append((f"{c['id']}.angle_cmd", self.servo["angle"]))
            if self.servo["angle"] is not None:
                self.plant.aoa_deg = self.servo["angle"]
        for c in self.components("sim"):
            out.append((f"{c['id']}.value", math.sin(time.time() * 2 * math.pi / 10)))
        return out

    def step_servo(self, comp: dict) -> None:
        p = comp.get("params", {})
        timeout = (comp.get("failsafe") or {}).get("timeout_ms", 1000) / 1000
        if self.servo["target"] is None:
            return
        if time.time() - self.servo["lease"] > timeout:
            return  # failsafe "hold"
        cur = self.servo["angle"] if self.servo["angle"] is not None else self.servo["target"]
        step = float(p.get("max_rate_deg_s", 10)) * 0.1
        tgt = min(max(self.servo["target"], p.get("min_deg", -15)), p.get("max_deg", 25))
        self.servo["angle"] = cur + max(-step, min(step, tgt - cur))


def make_nodes(kinds: list[str], server: str, token: str, plant: Plant) -> list[SimNode]:
    suffix = {"pitot": "a1b2c3"[:6], "balance": "d4e5f6", "aoa": "0a0a01"}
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
    ap.add_argument("--nodes", nargs="+", default=["pitot", "balance"])
    ap.add_argument("--fan", type=float, default=0.0, help="fan output % for the standalone plant")
    logging.basicConfig(level=logging.INFO)
    asyncio.run(_main(ap.parse_args()))


if __name__ == "__main__":
    main()
