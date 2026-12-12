"""Application factory and wiring (spec backend §3)."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import secrets
import subprocess
import time
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import __version__
from .api import router
from .calsession import CalibrationSession
from .channels import ChannelStore
from .clock import US, now_us
from .config import AP_ADDRESS, Settings, load_settings
from .control import ControlService, SimulatedFan
from .db import Database, SampleWriter
from .derive import Deriver
from .library import ModelLibrary
from .nodes import NodeError, NodeHub
from .outputs import NodeFan, Outputs
from .sequences import SequenceRunner
from .services import Auth, Jobs, Recorder, RunService
from .sim.nodes import SimNode, make_nodes
from .sim.plant import Plant
from .system import AgentClient, AgentError, DemoAgent, SimulatedAgent, follow_agent_job, normalize_usb
from .ui_hub import UiHub

log = logging.getLogger("windtunnel")

# Held from the start until it is known whether an update, repair or rollback still runs.
STARTUP_HOLD = "A check for an update still running"
# The agent's job kinds for update, repair and rollback: the backend's job kind and title for each.
SYSTEM_JOBS = {"update": ("update.install", "Install update"), "apply": ("apply", "Repair"), "rollback": ("rollback", "Roll back")}
SIM_BY_DEVICE = {"wt-5e1f000a0a01": "aoa"}
SIM_NAMES = {"pitot": ("Pitot", "pitot"), "balance": ("Force balance", "balance"),
             "balance6": ("6-component balance", "balance6"), "aoa": ("AoA servo", "aoa")}


def _secret(settings: Settings, db: Database, name: str, make: Callable[[], str]) -> str:
    if settings.secrets_dir:
        p = settings.secrets_dir / name
        if p.exists():
            return p.read_text().strip()
    key = f"secret_{name}"
    val = db.get_setting(key)
    if not val:
        val = make()
        db.set_setting(key, val)
    return val


def _chip_build(folder: Path, build: Any) -> dict | None:
    """One chip's build from manifest.json, or None when it is malformed, a file is missing, an
    image a first flash needs is not there, or it has no `prov` partition (the provisioning
    image's place): that chip is left out, the others are used."""
    def offset(v: Any) -> int:
        return int(v, 0) if isinstance(v, str) else int(v)
    try:
        app = build["app"]
        prov = next((p for p in build.get("partitions", []) if p.get("label") == "prov"), None)
        images = [{"offset": offset(i["offset"]), "file": str(i["file"]), "role": i.get("role")} for i in build["images"]]
        if (not prov or {"bootloader", "partition-table", "app"} - {i["role"] for i in images}
                or not all((folder / i["file"]).is_file() for i in images) or not (folder / app["file"]).is_file()):
            return None
        return {"app": str(app["file"]), "size": int(app["size"]), "sha256": str(app["sha256"]),
                "images": [{"offset": i["offset"], "file": i["file"]} for i in images], "prov_offset": offset(prov["offset"])}
    except (KeyError, TypeError, ValueError, AttributeError):
        return None


# The node's settings area (firmware partitions.csv: nvs): cleared when a node is flashed, so
# entries of a firmware that ran on the board before do not fill it.
NVS_OFFSET, NVS_SIZE = 0x9000, 0x6000


class Core:
    def __init__(self, settings: Settings, start_sim: bool = True) -> None:
        self.settings = settings
        self.start_sim = start_sim
        settings.data_dir.mkdir(parents=True, exist_ok=True)
        self.db = Database(settings.db_path)
        self.store = ChannelStore()
        self.writer = SampleWriter(settings.db_path)
        self.ui = UiHub(self)
        # Every screen reloads channel metadata when a channel appears or changes (e.g. a formula's unit).
        self.store.on_channel(lambda ch: self.ui.event("channels.changed", {"key": ch.key}))
        self.jobs = Jobs(self.ui.event)
        self.flags: dict[str, Any] = {"uplink": None, "update": None, "usb": [], "last_job": None}
        # The question after a press of the Pi's power button (agent `system.button`): open while
        # it waits for an answer, with the seconds left.
        self.power_button: dict[str, Any] = {"open": False, "left_s": 0.0, "refused": None}
        self.https_up = False  # the HTTPS server runs (cli._run_https): the screens offer https:// links
        self._clock_offset: float | None = None  # wall minus monotonic clock, see check_clock
        self.plant: Plant | None = Plant() if settings.simulated else None
        self.deriver = Deriver(self.store, self.db, self.plant)
        self.sync_plant()
        self.node_token = _secret(settings, self.db, "node_token", lambda: secrets.token_hex(16))
        self.hub = NodeHub(self.db, self.store, self.node_token, self.ui.event)
        self.outputs = Outputs(self.hub, self.db, self.store, self.ui.event)
        # The fan's setpoint goes to a node output (D70); in a demo it drives the simulated tunnel.
        fan = SimulatedFan(self.plant) if self.plant else NodeFan(self.outputs, self.db.get_setting("pwm_linearisation"))
        self.control = ControlService(self.store, self.db, fan, self.ui.event,
                                      airspeed_key=lambda: self.deriver.roles["airspeed"] or "airspeed")
        if isinstance(fan, NodeFan):  # the node did not report 0 % after a stop (a DAC's bus stuck)
            fan.on_stuck = lambda msg: self.control.raise_alarm("fan_output", msg)
        self.deriver.holding_airspeed = lambda: self.control.mode == "airspeed"
        self.deriver.warn = self.control.warn
        # Runs keep the constants with the reference values the formulas used (area, ref_offset).
        self.balcal = CalibrationSession(self.db, self.store, self.deriver, self.control, self.plant, self.ui.event)
        self.runs = RunService(self.db, self.deriver.run_constants)
        self.library = ModelLibrary(self.db)
        self._after_stop()
        if self.plant:
            self._seed_demo()
        # The first PIN: the demo PIN in a demo, otherwise 4 random digits (`./windtunnel info`).
        self.auth = Auth(self.db, Auth.DEMO_PIN if settings.simulated else f"{secrets.randbelow(10**4):04d}")
        self.control.on_stop.append(self.outputs.stop_motors)  # every fan stop (STOP, an alarm): motors to 0 % (D64)
        self.control.motors_running = self.outputs.motors_running  # the no-screen watchdog stops them too
        self.outputs.still = lambda: self.control.hold  # no motor runs while still air is measured
        self.outputs.fan_running = lambda: self.control.mode != "stopped"  # the fan's output stays while it runs
        self.sequences = SequenceRunner(self.db, self.control, self.runs, self.outputs, self.store, self.ui.event,
                                        self.aoa_follows)
        self.sequences.blocked = lambda: ("The controller tuning is running. Start the sequence when it is done."
                                          if self.tuning_job is not None and self.tuning_job.state == "running" else None)
        self.recorder = Recorder(self.store, self.db, self.writer, self.control, self.runs, self.sequences)
        # The tunnel: the real agent. A demo: the real one for what the machine can do, simulated
        # for the rest (agent_simulate). Tests and development without an agent: all simulated.
        self.agent: Any = (SimulatedAgent(settings.data_dir) if not settings.agent_socket
                           else DemoAgent(AgentClient(settings.agent_socket), SimulatedAgent(settings.data_dir), settings.agent_simulate)
                           if settings.agent_simulate else AgentClient(settings.agent_socket))
        self.sim_nodes: list[SimNode] = []
        self.sim_spawn: Callable[[str], None] | None = None
        self.tasks: list[asyncio.Task] = []
        self.ap_restore_task: asyncio.Task | None = None
        self.console_job: str | None = None  # the agent job reading a new node's console (Add node)
        self.tuning_job: Any = None  # the controller tuning's job (D62): settings stay as they are while it runs
        # Starting and stopping that reading take turns: a stop waits for a start under way, then ends it.
        self.console_lock = asyncio.Lock()
        self._fw_cache: tuple[float, dict] = (0.0, {})

    def _after_stop(self) -> None:
        """After the backend was down (also mains off at the end of a session): the newest stored
        sample tells when recording stopped. A run left open across a real gap (over 10 min, not
        a quick restart) ends there, so it does not span the downtime nor keep idle compaction
        off. A clock now earlier than that sample is wrong (RTC battery empty, an old saved time):
        clock_ok turns false until the clock passes it again (hardware review)."""
        _, last = self.db.data_span()
        self.newest_at_start = last or 0
        if not last:
            return
        now = now_us()
        run = self.runs.open_run()
        # Also when the clock now is before that sample (it is wrong): the run would otherwise
        # span the downtime once the time is set right.
        if run and run["t0"] < last and (now - last > 600 * US or now < last - 60 * US):
            self.db.execute("UPDATE runs SET t1=? WHERE id=?", (last, run["id"]))
            self.db.event("run.ended", {"id": run["id"], "reason": "the controller was off"})
            log.info("run %s ended at the last stored sample: the controller was off since then", run["id"])
        if now < last - 60 * US:
            log.warning("the clock (%s) is before the newest stored data: it is wrong", time.ctime(now / US))
            self.db.event("clock.behind_data", {"now": now, "newest": last})

    def clock_ok(self) -> bool:
        """A plausible clock: after 2026-01-01 and not before the newest data from before the start."""
        return time.time() > 1_767_225_600 and now_us() >= self.newest_at_start - 60 * US

    def aoa_follows(self, value: float, persist: bool = True) -> None:
        """The servo that moves the model was set (its node card, the Tunnel screen, a sequence):
        the recorded AoA, and what the coefficients use, is where it was sent. persist=False: a
        step of a sequence's ramp, kept in memory only (stored at its end)."""
        if persist:
            self.deriver.set_constants({"aoa": value})
            self.ui.event("constants.changed", self.deriver.constants_dict())
        else:
            self.deriver.constants["aoa"] = float(value)
        self.sync_plant()

    def sync_plant(self) -> None:
        """Demo: the simulated model is the one the constants describe."""
        if self.plant:
            c = self.deriver.constants
            env = self.deriver.constant_env()
            self.plant.aoa_deg = float(c["aoa"])
            self.plant.area, self.plant.chord, self.plant.ref_offset = env["area"], env["chord"], env["ref_offset"]
            if self.plant.balance is not self.deriver.balance:
                self.plant.set_balance(self.deriver.balance)

    def _seed_demo(self) -> None:
        """Demo: a few library models, so the screens show something. Only into a database made just
        now: a demo start on the tunnel's own database adds nothing to its library."""
        if not self.db.created:
            return
        for tag, name, code, chord, pivot in (("1", "NACA 0012", "0012", 0.100, 0.025), ("2", "NACA 2412", "2412", 0.120, 0.030),
                                              ("3", "NACA 4415", "4415", 0.150, 0.0375), ("4", "NACA 23012", "23012", 0.120, 0.030)):
            self.library.save(None, {"tag": tag, "kind": "airfoil", "name": name, "shape": {"kind": "naca", "code": code},
                                     "chord": chord, "span": 0.2, "pivot": pivot, "note": "Demo entry: 3D-printed, PETG"})
        self.library.save(None, {"tag": "12", "kind": "other", "name": "Glider model 1:20", "chord": 0.08, "area": 0.045,
                                 "ref_offset": 0.015, "note": "Demo entry: reference point at the centre of gravity"})

    # --- info ------------------------------------------------------------------------------
    def version(self) -> dict:
        info = {"backend": __version__}
        p = Path(__file__).resolve().parents[1] / "BUILD_INFO.json"
        if p.exists():
            with contextlib.suppress(ValueError):
                info.update(json.loads(p.read_text()))
        return info

    def firmware_info(self) -> dict:
        """Node firmware under firmware_dir/<version>/manifest.json (release zip, see firmware-release.yml):
        exactly the version the checkout pins (so a rollback also rolls the nodes back), or the
        newest installed one when none is pinned (development). One build per chip:
        {version, dir, chips: {chip: {app, size, sha256, images, prov_offset}}}."""
        if time.monotonic() - self._fw_cache[0] < 30:
            return self._fw_cache[1]
        best: dict = {}
        d = self.settings.firmware_dir
        if d and d.exists():
            for m in sorted(d.glob("*/manifest.json")):
                try:
                    man = json.loads(m.read_text())
                    ver = str(man["version"])
                    chips = {chip: _chip_build(m.parent, build) for chip, build in man["chips"].items()}
                except (ValueError, KeyError, TypeError, AttributeError):
                    continue
                chips = {chip: b for chip, b in chips.items() if b}
                pinned = self.settings.firmware_version
                if not chips or (pinned and ver != pinned) or (not pinned and best and _vkey(ver) <= _vkey(best["version"])):
                    continue
                best = {"version": ver, "dir": str(m.parent), "chips": chips}
        if not best and self.settings.simulated:
            best = {"version": "1.1.0", "dir": "", "simulated": True,
                    "chips": {"esp32": {"app": "esp32-firmware.bin", "size": 1_200_000, "sha256": "0" * 64,
                                        "images": [], "prov_offset": 0x3A0000}}}
        self._fw_cache = (time.monotonic(), best)
        return best

    def firmware_summary(self) -> dict:
        """What the screens show: the version and the chips it is built for."""
        fw = self.firmware_info()
        return {"version": fw.get("version"), "chips": sorted(fw.get("chips", {})), "simulated": bool(fw.get("simulated"))}

    def addresses(self) -> list[dict]:
        """The IPv4 addresses this machine is reachable at, per network interface (the access
        point, the uplink: a phone's hotspot, a LAN), for the System screen."""
        try:
            out = subprocess.run(["ip", "-j", "-4", "addr", "show", "scope", "global"], capture_output=True, text=True,
                                 timeout=3, check=True).stdout
            return [{"iface": i["ifname"], "ip": a["local"]} for i in json.loads(out) for a in i.get("addr_info", [])
                    if a.get("family") == "inet" and a.get("local")]
        except (OSError, subprocess.SubprocessError, ValueError, KeyError):
            return []

    def browser_flash_images(self, chip: str, name: str) -> list[dict]:
        """What a browser writes to a node it flashes itself (Web Serial, D54): the chip's build,
        the node's settings area cleared (0xFF, as the agent's erase-region does), and a freshly
        made provisioning image. {offset, data} with the bytes."""
        fw = self.firmware_info()
        build = fw["chips"][chip]
        images = [{"offset": i["offset"], "data": (Path(fw["dir"]) / i["file"]).read_bytes()} for i in build["images"]]
        images.append({"offset": NVS_OFFSET, "data": b"\xff" * NVS_SIZE})
        prov = self.prov_path(f"browser-{secrets.token_hex(4)}")
        try:
            self.flash_images(fw, chip, name, prov)  # makes the provisioning image (flash_images lists it last)
            images.append({"offset": build["prov_offset"], "data": prov.read_bytes()})
        finally:
            prov.unlink(missing_ok=True)  # it holds the network passphrase and the node token
        return images

    def prov_path(self, job_id: str) -> Path:
        """The provisioning image of one flash job (one file per job: two flashes at once must not
        overwrite or delete each other's)."""
        return self.settings.data_dir / "provisioning" / f"provisioning-{job_id}.bin"

    def flash_images(self, fw: dict, chip: str, name: str, prov_path: Path) -> list[dict]:
        """Images of the chip's build for a first flash, and a freshly generated provisioning NVS
        partition."""
        if fw.get("simulated") or not fw.get("dir"):
            return []
        from .provision import make_provisioning_image
        # Not under firmware_dir: that folder is served at /firmware without a login.
        ssid, psk, server = self.node_network()
        make_provisioning_image(prov_path, ssid=ssid, psk=psk, server=server, token=self.node_token, name=name)
        build = fw["chips"][chip]
        images = [{"offset": img["offset"], "path": str(Path(fw["dir"]) / img["file"])} for img in build["images"]]
        images.append({"offset": build["prov_offset"], "path": str(prov_path)})
        return images

    def node_network(self) -> tuple[str, str, str]:
        """Wi-Fi name, passphrase and server address a newly flashed node gets: the Pi's access
        point and 10.42.0.1, or the network set in config.toml [nodes] for a bench test."""
        net = self.settings.nodes
        if not net.wifi_ssid:
            return (*self.ap_credentials(), net.server or AP_ADDRESS)
        psk = ""
        sd = self.settings.secrets_dir
        if sd and (sd / "node_wifi_psk").exists():
            psk = (sd / "node_wifi_psk").read_text().strip()
        return net.wifi_ssid, psk, net.server or AP_ADDRESS

    def ap_credentials(self) -> tuple[str, str]:
        """AP name from /etc/windtunnel/ap.json (managed by the agent), passphrase from secrets/ap_psk."""
        ssid, psk = "windtunnel", ""
        sd = self.settings.secrets_dir
        if sd and (sd / "ap_psk").exists():
            psk = (sd / "ap_psk").read_text().strip()
        apj = (sd.parent / "ap.json") if sd else None
        if apj and apj.exists():
            with contextlib.suppress(ValueError, OSError):
                ssid = json.loads(apj.read_text()).get("ssid", ssid)
        return ssid, psk

    def system_flags(self) -> dict:
        # usb_simulated: USB sticks are simulated here (a demo), so the screens offer to pretend one is plugged in
        return {"usb_simulated": self.agent.simulates("usb"),
                # the power button is simulated (a demo): the screens offer to press it
                "power_simulated": self.agent.simulates("system"),
                # where https:// answers (D54): null while it does not run (no certificate, port taken)
                "https_port": self.settings.https_port if self.https_up else None,
                "uplink": self.flags.get("uplink"),
                "update": self.flags.get("update"), "usb": self.flags.get("usb"), "last_job": self.flags.get("last_job"),
                "writer_dropped": self.writer.dropped,
                "writer_error": self.writer.error if self.writer.is_alive() else "The recorder stopped. Restart the Pi.",
                "clock_ok": self.clock_ok(),
                # the clock follows a time server: it is not set by hand (the agent refuses it then)
                "clock_synced": bool((self.flags.get("time") or {}).get("synced"))}

    # --- background ----------------------------------------------------------------------------
    async def refresh_flags(self) -> None:
        while True:
            for key, action in (("uplink", "uplink.status"), ("usb", "usb.list"), ("time", "time.status")):
                try:
                    res = await self.agent.call(action, timeout=5)
                    self.flags[key] = normalize_usb(res.get("devices")) if key == "usb" else res
                except (TimeoutError, AgentError, OSError):
                    self.flags[key] = [] if key == "usb" else None
            await asyncio.sleep(10)

    def set_power_button(self, res: dict) -> None:
        """Takes the agent's `system.button` answer; the screens hear when the question opens
        (again: a new press) or closes."""
        new = {"open": bool(res.get("open")), "left_s": float(res.get("left_s") or 0.0), "refused": res.get("refused")}
        presses = res.get("presses")
        changed = (new["open"] != self.power_button["open"] or (new["open"] and presses != self.power_button.get("presses"))
                   or new["refused"] != self.power_button["refused"])
        self.power_button = {**new, "presses": presses}
        if changed:
            self.ui.event("power.button", new)

    async def watch_power_button(self) -> None:
        """Asks the agent once a second whether the power button was pressed. These calls also
        tell the agent that someone can answer the question on the screens (otherwise a press
        shuts down at once)."""
        while True:
            try:
                # With the number of screens: with none, nobody could answer, and a press shuts down.
                self.set_power_button(await self.agent.call("system.button", {"screens": len(self.ui.clients)},
                                                            timeout=3))
            except (TimeoutError, AgentError, OSError):
                pass
            await asyncio.sleep(1)

    # --- update, repair, roll back: agent jobs that restart this backend near their end ----------
    def follow_system_job(self, kind: str, title: str, agent_job: str | None = None) -> Any:
        """Run (agent_job None) or follow again (after this backend restarted) an update, repair or
        rollback. The fan is held while it runs: it restarts the backend, which stops the fan. When
        it ends, `last_job` tells the Software update panel how, with the agent's job id (the same
        before and after a restart); after an update the check for updates runs again, so the panel
        can say "up to date"."""
        hold = f"{title} (the control software restarts)"
        self.control.hold = hold

        async def run(job: Any) -> dict:
            jid = agent_job
            try:
                jid = jid or (await self.agent.call(kind))["job"]
                code = await follow_agent_job(self.agent, jid, lambda line: self.jobs.update(job, line=line))
            except Exception as e:  # not a cancel: this backend being stopped by the job is no failure
                self.flags["last_job"] = {"kind": kind, "title": title, "state": "failed", "finished": time.time(),
                                          "error": str(e) or type(e).__name__, "agent_job": jid}
                raise
            finally:
                if self.control.hold == hold:
                    self.control.hold = None
            ok = code == 0
            finished = time.time()
            with contextlib.suppress(TimeoutError, AgentError, OSError):  # when it really ended (it may be a while ago)
                finished = float((await self.agent.call("job.status", {"job": jid})).get("finished") or finished)
            self.flags["last_job"] = {"kind": kind, "title": title, "state": "done" if ok else "failed",
                                      "finished": finished, "error": None if ok else f"exit code {code}",
                                      "agent_job": jid}
            if ok and kind == "update.install" and time.time() - finished < 3600:
                # in the background: the job is done now, however slow GitHub is
                self.tasks.append(asyncio.get_running_loop().create_task(self.check_for_updates()))
            if not ok:
                raise RuntimeError(f"{title} failed (exit code {code})")
            return {"exit": code}

        return self.jobs.start(kind, title, run)

    async def check_for_updates(self) -> None:
        """After an update: what is still to come (normally nothing), so the panel can say "up to
        date". The agent fetches from GitHub, which can take a while or fail when offline."""
        with contextlib.suppress(TimeoutError, AgentError, OSError):
            self.flags["update"] = await self.agent.call("update.check", timeout=60)

    def hold_until_resumed(self) -> None:
        """Called before the API serves: the fan cannot start until resume_system_job knows whether
        an update still runs (the agent may take a while to answer after a restart). Not for the
        simulated agent, which lives in this process and has no job left from before it."""
        if not self.agent.simulates("update") and not self.control.hold:
            self.control.hold = STARTUP_HOLD

    async def resume_system_job(self) -> None:
        """After a restart (an update restarts this backend near its end), find the agent's newest
        update, repair or rollback: still running, it is followed again, so its log and result
        reach the screens; finished, `last_job` says how it ended."""
        try:
            await self._resume_system_job()
        finally:
            if self.control.hold == STARTUP_HOLD:
                self.control.hold = None

    async def _resume_system_job(self) -> None:
        for _ in range(15):  # the agent may be restarting too (about 30 s at most)
            try:
                jobs = (await self.agent.call("job.list", timeout=5)).get("jobs", [])
                break
            except (TimeoutError, AgentError, OSError):
                await asyncio.sleep(2)
        else:
            log.warning("the agent did not answer: an update still running is not followed")
            return
        mine = sorted((j for j in jobs if j.get("kind") in SYSTEM_JOBS), key=lambda j: j.get("created") or 0)
        if not mine:
            return
        last = mine[-1]
        kind, title = SYSTEM_JOBS[last["kind"]]
        # Still running, or ended in the last 6 hours (the time the panel shows a result): followed
        # like a running one, so its whole log comes back, also when it failed during the restart.
        recent = last.get("state") == "running" or time.time() - (last.get("finished") or 0) < 6 * 3600
        if recent and self.control.hold in (None, STARTUP_HOLD) and self.control.mode == "stopped":
            self.follow_system_job(kind, title, agent_job=last["job"])  # replaces the startup hold
            return
        if last.get("state") != "running":
            self.flags["last_job"] = {"kind": kind, "title": title, "state": last.get("state"),
                                      "finished": last.get("finished"),
                                      "error": None if last.get("state") == "done" else f"exit code {last.get('exit')}",
                                      "agent_job": last.get("job")}

    # --- access point change: the nodes follow it, and are given the old network back in time ---
    async def nodes_wifi(self, ssid: str, psk: str) -> None:
        """Stage credentials on every connected node (each reverts by itself if it cannot reconnect)."""
        for did in list(self.hub.sessions):
            with contextlib.suppress(NodeError):
                await self.hub.command(did, "wifi.set", {"ssid": ssid, "psk": psk, "server": AP_ADDRESS})

    def schedule_node_restore(self, ssid: str, psk: str, deadline: float) -> None:
        """The agent puts the old AP back at `deadline` (wall time) unless the change is confirmed;
        nodes commit new credentials as soon as they reconnect, so 15 s before that they are given
        the old ones back. Stored in the database, so a backend restart in between keeps the plan."""
        self.cancel_node_restore()
        self.db.set_setting("ap_rollback", {"ssid": ssid, "psk": psk, "deadline": deadline})

        async def restore() -> None:
            await asyncio.sleep(max(0.0, deadline - 15.0 - time.time()))
            await self.nodes_wifi(ssid, psk)
            self.db.event("ap.unconfirmed", {"restored_nodes_to": ssid})
            self.db.set_setting("ap_rollback", None)

        self.ap_restore_task = asyncio.get_running_loop().create_task(restore())

    async def stop_console(self) -> None:
        """Ends reading a node's console (it holds the serial port, and the agent runs one job at a
        time): before a flash, and when the Add node dialog no longer needs it."""
        # Under the lock until the reading has ended: a second stop or a new start waits for it,
        # so nothing finds the port or the agent's one job still taken.
        async with self.console_lock:
            await self.stop_console_locked()

    async def stop_console_locked(self) -> None:
        """stop_console with console_lock already held (a new reading replaces the one before it
        in one step, so two starts at once cannot both find the agent free)."""
        jid, self.console_job = self.console_job, None
        if not jid:
            return
        with contextlib.suppress(AgentError):
            await self.agent.call("job.stop", {"job": jid})
            for _ in range(40):  # it ends within a read (0.5 s); the port is free once it has
                if (await self.agent.call("job.status", {"job": jid})).get("state") != "running":
                    break
                await asyncio.sleep(0.25)

    def cancel_node_restore(self) -> None:
        if self.ap_restore_task:
            self.ap_restore_task.cancel()
            self.ap_restore_task = None
        self.db.set_setting("ap_rollback", None)

    def check_clock(self) -> None:
        """Compare the wall clock with the monotonic clock. A backward step (time set by hand, or NTP
        stepping a wrong boot time once the Pi is online) would leave live samples in the future,
        where they stay "fresh": the live buffers are reset so a stale airspeed cannot be used."""
        offset = time.time() - time.monotonic()
        if self._clock_offset is not None and abs(offset - self._clock_offset) > 0.1:
            # Any step (chrony may step it at any time, makestep 1 -1): the nodes' clock offsets
            # move with it at once, or their values would count as stale until the next estimate.
            self.hub.pi_clock_stepped(round((offset - self._clock_offset) * US))
        if self._clock_offset is not None and offset < self._clock_offset - 1.0:
            step = round(offset - self._clock_offset, 1)
            log.warning("wall clock stepped back by %.1f s: live buffers reset", -step)
            self.store.reset_live()
            self.ui.clock_stepped()
            self.db.event("clock.stepped", {"by_s": step})
            self.ui.event("clock.changed", {"by_s": step})
        self._clock_offset = offset

    async def clock_watch(self) -> None:
        while True:
            self.check_clock()
            await asyncio.sleep(0.5)

    async def plant_loop(self) -> None:
        assert self.plant
        while True:
            await asyncio.sleep(0.05)
            self.plant.step(0.05)

    def start(self) -> None:
        self.writer.start()
        self.hold_until_resumed()
        loop = asyncio.get_running_loop()
        self.ui.loop = loop
        self.jobs.loop = loop
        for coro in (self.control.run(), self.deriver.run(), self.recorder.run(), self.ui.run(),
                     self.refresh_flags(), self.clock_watch(), self.resume_system_job(), self.outputs.run(),
                     self.watch_power_button()):
            self.tasks.append(loop.create_task(coro))
        pending = self.db.get_setting("ap_rollback")
        if pending:  # an AP change was waiting for confirmation when the backend stopped
            self.schedule_node_restore(pending["ssid"], pending["psk"], float(pending["deadline"]))
        if self.plant:
            self.tasks.append(loop.create_task(self.plant_loop()))
        if self.settings.simulated and self.start_sim:
            url = f"ws://127.0.0.1:{self.settings.port}/api/nodes/ws"
            self.sim_nodes = make_nodes(self.settings.sim.nodes, url, self.node_token, self.plant)  # type: ignore[arg-type]
            for n in self.sim_nodes:
                name, tpl = SIM_NAMES.get(n.kind, (n.kind, "empty"))
                self.hub.ensure_adopted(n.device_id, name, tpl)
                self.tasks.append(loop.create_task(n.run()))

            def spawn(kind: str) -> None:
                if any(n.kind == kind for n in self.sim_nodes):
                    return
                node = make_nodes([kind], url, self.node_token, self.plant)[0]  # type: ignore[arg-type]
                self.sim_nodes.append(node)
                self.tasks.append(loop.create_task(node.run()))

            self.sim_spawn = spawn
            for did, row in self.hub.node_rows().items():
                kind = SIM_BY_DEVICE.get(did)
                if kind and row.get("template") == kind:
                    spawn(kind)

    async def stop(self) -> None:
        self.control.stop("shutdown")
        await self.sequences.shutdown()
        self.control.fan.safe_off()
        for t in self.tasks:
            t.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        self.writer.stop()
        self.writer.join(timeout=5)


def _vkey(v: str) -> tuple:
    return tuple(int(x) if x.isdigit() else 0 for x in v.split("."))


def create_app(settings: Settings | None = None, start_sim: bool = True) -> FastAPI:
    settings = settings or load_settings()
    core = Core(settings, start_sim=start_sim)

    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        core.start()
        log.info("wind tunnel backend started in %s mode", settings.mode)
        yield
        await core.stop()

    app = FastAPI(title="Wind Tunnel Controller", version=__version__, lifespan=lifespan,
                  docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None)
    app.state.core = core
    app.include_router(router)

    @app.exception_handler(HTTPException)
    async def http_error(_: Request, exc: HTTPException) -> JSONResponse:
        d = exc.detail if isinstance(exc.detail, dict) else {"code": "error", "message": str(exc.detail)}
        return JSONResponse({"error": d}, status_code=exc.status_code)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        first = exc.errors()[0] if exc.errors() else {}
        where = ".".join(str(x) for x in first.get("loc", [])[1:])
        return JSONResponse({"error": {"code": "invalid_request", "message": f"{where}: {first.get('msg', 'invalid')}".strip(": ")}},
                            status_code=422)

    @app.get("/api/nodes/probe", include_in_schema=False)
    async def node_probe() -> dict:
        """What a node asks before it opens its WebSocket: whether this is a wind tunnel server.
        It asks with a plain request that follows no redirect: a router answering on port 80
        with a redirect to its own login page made the WebSocket client open a connection per
        redirect without closing any, until the node had no sockets left."""
        return {"service": "windtunnel", "proto": 1}

    @app.websocket("/api/nodes/ws")
    async def node_ws(ws: WebSocket) -> None:
        await core.hub.handle(ws)

    @app.websocket("/api/ui/ws")
    async def ui_ws(ws: WebSocket) -> None:
        await core.ui.handle(ws)

    if settings.firmware_dir:
        settings.firmware_dir.mkdir(parents=True, exist_ok=True)
        app.mount("/firmware", StaticFiles(directory=settings.firmware_dir), name="firmware")

    fe = settings.frontend_dir
    if fe and (fe / "index.html").exists():
        if (fe / "assets").exists():
            app.mount("/assets", StaticFiles(directory=fe / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        async def spa(path: str) -> FileResponse:
            if path.startswith("api/"):
                raise HTTPException(404, detail={"code": "not_found", "message": "No such endpoint"})
            p = (fe / path).resolve()
            if path and p.is_file() and fe.resolve() in p.parents:
                return FileResponse(p)
            return FileResponse(fe / "index.html", headers={"Cache-Control": "no-cache"})

    return app
