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

    def simulates(self, group: str) -> bool:
        """Whether actions of this group ("usb", "serial", ...) are simulated: never here."""
        return False

    def __init__(self, socket_path: str) -> None:
        self.path = socket_path

    LONG = {"uplink.join", "uplink.list", "update.check", "serial.list", "serial.detect", "usb.mount", "usb.eject", "ap.set"}

    async def call(self, action: str, args: dict | None = None, timeout: float = 30.0) -> Any:
        if action in self.LONG:
            timeout = max(timeout, 120.0)
        try:
            # job.log answers carry up to 256 KiB of log, more once JSON-escaped: room for 4 MiB.
            reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(self.path, limit=4 << 20), 5)
        except (TimeoutError, OSError) as e:
            raise AgentError("The system agent is not running") from e
        try:
            writer.write((json.dumps({"action": action, "args": args or {}}) + "\n").encode())
            await writer.drain()
            line = await asyncio.wait_for(reader.readline(), timeout)
        except TimeoutError as e:
            raise AgentError("The system agent did not answer in time") from e
        except (OSError, ValueError) as e:  # connection lost, or an answer longer than the limit
            raise AgentError(f"Lost the connection to the system agent ({e})") from e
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
    """Demo/dev stand-in for the root agent. Nothing on the host is changed.

    Every answer has exactly the shape of the real agent's (agent/windtunnel_agent.py, contract in
    docs/spec/conventions.md), so demo mode exercises the same backend and UI code as the Pi.
    """

    AP_REVERT_S = 180

    def simulates(self, group: str) -> bool:
        return True

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.jobs: dict[str, dict] = {}
        self.usb_present = True
        self.usb_mounted = False
        self.usb_path = data_dir / "exports"
        self.saved: list[str] = ["Phone hotspot"]
        self.uplink: dict[str, Any] = {"state": "none", "device": None, "type": None, "connection": None}
        self.ap = {"ssid": "windtunnel", "channel": 6, "psk": "demo-passphrase"}
        self.ap_old: dict | None = None
        self.ap_deadline = 0.0
        self.button_at: float | None = None  # a simulated press of the power button (demo)
        self.button_presses = 0

    def _job(self, kind: str, title: str, lines: list[str]) -> dict:
        jid = f"{time.strftime('%Y%m%d-%H%M%S')}-{kind}-{secrets.token_hex(2)}"
        self.jobs[jid] = {"started": time.monotonic(), "created": time.time(), "kind": kind, "title": title,
                          "lines": lines}
        return {"job": jid}

    def _job_view(self, jid: str) -> tuple[dict, str, str]:
        j = self.jobs.get(jid)
        if not j:
            raise AgentError(f"no job {jid}")
        n = int((time.monotonic() - j["started"]) / 0.5)
        done = n >= len(j["lines"])
        text = "".join(line + "\n" for line in j["lines"][:n])
        summary = {"job": jid, "kind": j["kind"], "title": j["title"], "state": "done" if done else "running",
                   "exit": 0 if done else None, "created": j["created"],
                   "finished": j["created"] + 0.5 * len(j["lines"]) if done else None}
        return summary, text, summary["state"]

    def _ap_expire(self) -> None:
        if self.ap_old and time.time() >= self.ap_deadline:
            self.ap, self.ap_old = self.ap_old, None

    async def call(self, action: str, args: dict | None = None, timeout: float = 30.0) -> Any:
        args = args or {}
        await asyncio.sleep(0.05)
        if action == "ping":
            return {"version": "simulated", "profile": "demo"}
        if action == "update.check":
            return {"behind": 0, "commits": [], "branch": "main", "commit": "0" * 40, "detached": False,
                    "previous": None, "fetch_error": None}
        if action in ("update.install", "apply", "rollback"):
            cmd = {"update.install": "update"}.get(action, action)
            return self._job(cmd, cmd.capitalize(), [f"$ windtunnel {cmd}", "Demo mode: nothing is changed on this machine.",
                                                     "PLAY RECAP: ok=0 changed=0 failed=0", "✓ Done"])
        if action == "job.status":
            summary, text, _ = self._job_view(str(args.get("job", "")))
            return {**summary, "log_tail": text[-4000:]}
        if action == "job.log":
            _, text, state = self._job_view(str(args.get("job", "")))
            offset = int(args.get("offset", 0))
            return {"text": text[offset:], "offset": len(text), "state": state}
        if action == "job.list":
            return {"jobs": [self._job_view(j)[0] for j in list(self.jobs)[-20:]]}
        if action == "uplink.status":
            return dict(self.uplink)
        if action == "uplink.list":
            active = self.uplink.get("connection")
            return {"adapters": ["wlan1"], "saved": [{"ssid": s, "active": f"uplink {s}" == active} for s in self.saved],
                    "visible": [{"ssid": "Phone hotspot", "signal": 62, "security": "WPA2", "in_use": False},
                                {"ssid": "Lab guests", "signal": 41, "security": "WPA2", "in_use": False}]
                    if args.get("scan", True) is not False else []}
        if action == "uplink.join":
            ssid = str(args.get("ssid", ""))
            self.saved = sorted(set(self.saved) | {ssid})
            return {"saved": True, "connected": False, "message": "Demo mode: no network is joined."}
        if action == "uplink.forget":
            found = [s for s in self.saved if s == args.get("ssid")]
            if not found:
                raise AgentError(f"no saved network {args.get('ssid')}")
            self.saved = [s for s in self.saved if s not in found]
            return {"forgotten": len(found)}
        if action == "ap.get":
            self._ap_expire()
            pending = {"revert_in": max(0, round(self.ap_deadline - time.time()))} if self.ap_old else None
            return {**self.ap, "active": True, "interface": "wlan0", "pending": pending}
        if action == "ap.set":
            self._ap_expire()
            if self.ap_old:
                raise AgentError("an earlier change of the access point waits for its confirmation (ap.confirm)")
            new = {**self.ap, **{k: args[k] for k in ("ssid", "psk", "channel") if k in args}}
            if new == self.ap:
                return {"changed": False}
            self.ap_old = dict(self.ap)
            self.ap, self.ap_deadline = new, time.time() + self.AP_REVERT_S
            return {"changed": True, "revert_in": self.AP_REVERT_S}
        if action == "ap.confirm":
            if not self.ap_old:
                raise AgentError("no access point change is waiting for confirmation")
            self.ap_old = None
            return {"confirmed": True}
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
        if action == "usb.simulate_insert":  # demo only: the UI's "insert a stick" button
            self.usb_present = True
            return {}
        if action == "serial.list":
            name = "usb-Silicon_Labs_CP2102_USB_to_UART_Bridge_Controller_0001-if00-port0"
            return {"ports": [{"port": "/dev/ttyUSB0", "by_id": f"/dev/serial/by-id/{name}", "description": name,
                               "usb_id": "10c4:ea60"}]}
        if action == "serial.detect":
            return {"chip": "esp32", "name": "ESP32"}
        if action == "serial.flash":
            return self._job("serial-flash", f"Flash the node on {Path(str(args.get('port', ''))).name}",
                             ["esptool v5.7 (simulated)", "Connecting....", "Connected to ESP32 on /dev/ttyUSB0:",
                              "Writing bootloader…", "Writing partition table…", "Writing app…", "Writing provisioning…",
                              "Hash of data verified.", "Hard resetting via RTS pin…"])
        if action == "serial.monitor":
            return self._job("serial-monitor", f"Read the node's console on {Path(str(args.get('port', ''))).name}",
                             ["Reading the node's console.",
                              "I (318) main: windtunnel node wt-5e1f00c0ffee, firmware 1.0.5 (built simulated), "
                              "partition ota_0, reset: external",
                              "I (842) net: connecting to WiFi 'windtunnel'",
                              "I (2214) net: got IP 10.42.0.23, gateway 10.42.0.1",
                              "I (2266) link: connecting to ws://10.42.0.1:80/api/nodes/ws"])
        if action == "job.stop":
            j = self.jobs.get(str(args.get("job", "")))
            if not j or j["kind"] != "serial-monitor":
                raise AgentError("only reading a node's console can be stopped")
            j["lines"] = j["lines"][: int((time.monotonic() - j["started"]) / 0.5)]  # ends now
            return {"stopping": True}
        if action == "time.status":  # a demo has no time server: the clock can be set by hand
            return {"synced": False}
        if action == "time.set":
            return {"time": time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())}
        if action in ("system.reboot", "system.shutdown"):
            self.button_at = None
            return {"in_seconds": 3}  # demo: nothing happens
        if action == "system.button":  # the real agent's answer: 30 s to answer a press
            left = 30 - (time.monotonic() - self.button_at) if self.button_at is not None else 0
            if left <= 0:
                self.button_at, left = None, 0
            return {"found": True, "presses": self.button_presses, "open": left > 0, "left_s": round(left, 1),
                    "refused": None}
        if action == "system.button.cancel":
            self.button_at = None
            return {"open": False}
        if action == "system.button.press":  # demo only: what the real agent reads from the button
            self.button_presses += 1
            self.button_at = time.monotonic()
            return {"open": True}
        raise AgentError(f"unknown action {action}")


AGENT_RESTART_S = 90  # how long a job is followed while the agent does not answer


async def follow_agent_job(agent: Any, job_id: str, on_line: Any, poll: float = 0.5, timeout: float = 3600) -> int:
    """Stream an agent job's log until it ends. Returns the exit code. Only whole lines are
    passed on: a read can end in the middle of a line (one still being written, or the end of a
    chunk), and its rest comes with the next read."""
    offset = 0
    partial = ""
    t_end = time.monotonic() + timeout
    unreachable_since: float | None = None

    async def read() -> str:
        """The next part of the log; "" once nothing new comes (the offset does not move on)."""
        nonlocal offset, partial
        log = await agent.call("job.log", {"job": job_id, "offset": offset})
        text = log.get("text", "")
        new = log.get("offset", offset + len(text))
        if new <= offset:
            return ""
        offset = new
        *lines, partial = (partial + text).split("\n")
        for line in lines:
            if line.strip():
                on_line(line)
        return text

    while time.monotonic() < t_end:
        try:
            await read()
            st = await agent.call("job.status", {"job": job_id})
            if st.get("state") in ("done", "failed"):
                # The agent sends at most one chunk per read: read the rest of the log first (a
                # long log ends with what went wrong), then a last line without a line break.
                while await read():
                    pass
                if partial.strip():
                    on_line(partial)
                return int(st.get("exit") or (0 if st["state"] == "done" else 1))
        except AgentError:
            # The job runs in its own unit and goes on while the agent restarts (an update of the
            # agent itself): keep asking for a while before giving up.
            unreachable_since = unreachable_since or time.monotonic()
            if time.monotonic() - unreachable_since > AGENT_RESTART_S:
                raise
            await asyncio.sleep(2)
            continue
        unreachable_since = None
        await asyncio.sleep(poll)
    raise AgentError("The job did not finish in time")


class DemoAgent:
    """A demo on a container or laptop: the real agent for what works there (software updates,
    repair and rollback, with their jobs; flashing real nodes when asked), the simulated agent for
    the groups the machine does not have (USB sticks, the access point, the internet uplink,
    setting the clock, restart and shutdown; flashing, unless real nodes are tried)."""

    def __init__(self, real: AgentClient, sim: SimulatedAgent, simulate: list[str]) -> None:
        self.real, self.sim, self.simulate = real, sim, set(simulate)

    def simulates(self, group: str) -> bool:
        return group in self.simulate

    async def call(self, action: str, args: dict | None = None, timeout: float = 30.0) -> Any:
        group = action.split(".", 1)[0]
        if group == "job":  # a job lives in the agent that started it
            if action == "job.list":
                real = await self.real.call(action, args, timeout)
                return {"jobs": [*real.get("jobs", []), *(await self.sim.call(action, args, timeout))["jobs"]]}
            agent = self.sim if str((args or {}).get("job", "")) in self.sim.jobs else self.real
        else:
            agent = self.sim if group in self.simulate else self.real
        return await agent.call(action, args, timeout)
