"""System actions through the root agent (conventions.md), or a simulated agent in demo/dev mode."""

from __future__ import annotations

import asyncio
import json
import secrets
import shutil
import time
from pathlib import Path
from typing import Any


class AgentError(Exception):
    pass


class AgentClient:
    """One JSON line per request over the agent's Unix socket."""

    simulated = False

    def __init__(self, socket_path: str) -> None:
        self.path = socket_path

    LONG = {"uplink.join", "update.check", "serial.list", "usb.mount", "usb.eject", "ap.set"}

    async def call(self, action: str, args: dict | None = None, timeout: float = 30.0) -> Any:
        if action in self.LONG:
            timeout = max(timeout, 120.0)
        try:
            reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(self.path), 5)
        except (TimeoutError, OSError) as e:
            raise AgentError("The system agent is not running") from e
        try:
            writer.write((json.dumps({"action": action, "args": args or {}}) + "\n").encode())
            await writer.drain()
            line = await asyncio.wait_for(reader.readline(), timeout)
        finally:
            writer.close()
        try:
            resp = json.loads(line or b"{}")
        except ValueError as e:
            raise AgentError("Invalid answer from the system agent") from e
        if not resp.get("ok"):
            raise AgentError(resp.get("error") or "The system agent refused the action")
        return resp.get("result")


def human_bytes(n: int | None) -> str:
    if n is None:
        return "—"
    for unit in ("B", "kB", "MB", "GB", "TB"):
        if n < 1000 or unit == "TB":
            return f"{n:.0f} {unit}" if unit in ("B", "kB") else f"{n:.1f} {unit}"
        n /= 1000  # type: ignore[assignment]
    return f"{n} B"


def normalize_usb(devices: list[dict] | None) -> list[dict]:
    """The agent's usb.list entries (conventions.md) → the shape the UI shows.

    A stick is offered for export when its filesystem is supported and it is not mounted somewhere
    else. Free space is read from the stick when it is mounted.
    """
    out = []
    for d in devices or []:
        mp = d.get("mountpoint")
        free = None
        if mp:
            try:
                free = shutil.disk_usage(mp).free
            except OSError:
                free = None
        supported = bool(d.get("supported", True))
        out.append({
            "present": supported and not d.get("mounted_elsewhere", False),
            "device": d.get("device", ""), "disk": d.get("disk"),
            "label": d.get("label") or d.get("model") or Path(str(d.get("device", "USB stick"))).name,
            "model": d.get("model", ""), "fstype": d.get("fstype", ""), "supported": supported,
            "mounted_elsewhere": bool(d.get("mounted_elsewhere", False)),
            "size": human_bytes(int(d["size"])) if d.get("size") else "—", "free": human_bytes(free),
            "mounted": bool(mp), "path": mp or "",
        })
    return out


class SimulatedAgent:
    """Plausible answers for demo/dev mode. Nothing on the host is changed."""

    simulated = True

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.jobs: dict[str, dict] = {}
        self.usb_present = True
        self.usb_mounted = False
        self.usb_path = data_dir / "exports"
        self.uplink = {"kind": "USB WiFi (wlan1)", "network": "Phone hotspot", "connected": False, "internet": False,
                       "saved": ["Phone hotspot"]}
        self.ap = {"ssid": "windtunnel", "channel": 6, "address": "10.42.0.1"}
        self.update = {"branch": "main", "commit": "demo", "behind": 0, "commits": []}

    def _job(self, lines: list[str]) -> dict:
        jid = secrets.token_hex(4)
        self.jobs[jid] = {"started": time.monotonic(), "lines": lines}
        return {"job": jid}

    async def call(self, action: str, args: dict | None = None, timeout: float = 30.0) -> Any:
        args = args or {}
        await asyncio.sleep(0.05)
        if action == "ping":
            return {"version": "simulated"}
        if action == "update.check":
            return self.update
        if action in ("update.install", "apply", "rollback"):
            return self._job([f"$ windtunnel {action.replace('update.install', 'update')}",
                              "Demo mode: nothing is changed on this machine.", "PLAY RECAP: ok=0 changed=0 failed=0",
                              "✓ Done"])
        if action == "job.status":
            j = self.jobs.get(args.get("job", ""))
            if not j:
                raise AgentError("Unknown job")
            n = int((time.monotonic() - j["started"]) / 0.5)
            done = n >= len(j["lines"])
            return {"state": "done" if done else "running", "exit": 0 if done else None, "log_tail": "\n".join(j["lines"][:n])}
        if action == "job.log":
            j = self.jobs.get(args.get("job", ""))
            n = int((time.monotonic() - j["started"]) / 0.5) if j else 0
            text = "\n".join(j["lines"][:n]) if j else ""
            return {"text": text[int(args.get("offset", 0)):], "offset": len(text)}
        if action == "uplink.status":
            return self.uplink
        if action == "uplink.list":
            return {"saved": self.uplink["saved"]}
        if action == "uplink.join":
            self.uplink["saved"] = sorted(set(self.uplink["saved"]) | {str(args.get("ssid"))})
            return {}
        if action == "uplink.forget":
            self.uplink["saved"] = [s for s in self.uplink["saved"] if s != args.get("ssid")]
            return {}
        if action == "ap.get":
            return self.ap
        if action == "ap.set":
            self.ap.update({k: args[k] for k in ("ssid", "channel") if k in args})
            return {"revert_in_s": 180}
        if action == "ap.confirm":
            return {}
        # USB answers have exactly the real agent's shape (agent/windtunnel_agent.py usb_entries).
        if action == "usb.list":
            if not self.usb_present:
                return {"devices": []}
            return {"devices": [{"device": "/dev/sda1", "disk": "/dev/sda", "label": "DEMO-STICK", "fstype": "vfat",
                                 "size": 28_800_000_000, "model": "Simulated USB stick",
                                 "mountpoint": str(self.usb_path) if self.usb_mounted else None,
                                 "mounted_elsewhere": False, "supported": True}]}
        if action == "usb.mount":
            self.usb_path.mkdir(parents=True, exist_ok=True)
            self.usb_mounted = True
            return {"mountpoint": str(self.usb_path)}
        if action == "usb.eject":
            self.usb_present = self.usb_mounted = False
            return {"ejected": "/dev/sda"}
        if action == "usb.simulate_insert":
            self.usb_present = True
            return {}
        if action == "serial.list":
            return {"ports": [{"port": "/dev/ttyUSB0", "description": "Simulated CP2102 USB-UART", "chip": "ESP32-D0WD-V3"}]}
        if action == "serial.flash":
            return self._job(["esptool.py v4.8 (simulated)", "Connecting....", "Chip is ESP32-D0WD-V3",
                              "Writing bootloader…", "Writing partition table…", "Writing app…", "Writing provisioning…",
                              "Hash of data verified.", "Hard resetting via RTS pin…"])
        if action == "time.set":
            return {}
        if action in ("system.reboot", "system.shutdown"):
            return {"demo": True}
        raise AgentError(f"Unknown action {action}")


async def follow_agent_job(agent: Any, job_id: str, on_line: Any, poll: float = 0.5, timeout: float = 3600) -> int:
    """Stream an agent job's log until it ends. Returns the exit code."""
    offset = 0
    t_end = time.monotonic() + timeout
    while time.monotonic() < t_end:
        log = await agent.call("job.log", {"job": job_id, "offset": offset})
        text = log.get("text", "")
        offset = log.get("offset", offset + len(text))
        for line in text.splitlines():
            if line.strip():
                on_line(line)
        st = await agent.call("job.status", {"job": job_id})
        if st.get("state") in ("done", "failed"):
            return int(st.get("exit") or (0 if st["state"] == "done" else 1))
        await asyncio.sleep(poll)
    raise AgentError("The job did not finish in time")
