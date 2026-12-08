"""Recorder glue, runs, PIN auth and background jobs."""

from __future__ import annotations

import asyncio
import hmac
import json
import secrets
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from .channels import Channel, ChannelStore, Sample
from .clock import US, monotonic, now_us
from .control import ControlService
from .db import Database, SampleWriter

if TYPE_CHECKING:
    from .sequences import SequenceRunner


# ---------------------------------------------------------------- recorder
class Recorder:
    """Feeds every sample to the writer; switches raw node channels to 1 s means when idle (D43)."""

    IDLE_AFTER_S = 600

    def __init__(self, store: ChannelStore, db: Database, writer: SampleWriter, control: ControlService,
                 runs: RunService, sequences: SequenceRunner) -> None:
        self.store, self.db, self.writer, self.control = store, db, writer, control
        self.runs, self.sequences = runs, sequences
        self.active_since = monotonic()
        store.subscribe(self._on)
        store.on_channel(self._on_channel)
        # Full rate from the first sample of a run or a fan start, not from the next check.
        control.on_start.append(self.wake)
        runs.on_start.append(self.wake)
        for ch in store.channels.values():
            self._on_channel(ch)

    def _on_channel(self, ch: Channel) -> None:
        cid = self.db.define_channel(ch.key, ch.label, ch.unit, ch.kind, ch.meta())
        # Every channel is averaged to 1 s while idle: the node and pitot channels, and also the
        # 10 Hz ones (fan output, setpoint, forces, coefficients, formulas), which alone wrote about
        # 8 MB per hour while nothing ran.
        self.writer.compact.add(cid)

    def _on(self, ch: Channel, samples: list[Sample]) -> None:
        cid = self.db.channel_id(ch.key, ch.label, ch.unit, ch.kind, ch.meta())
        for t, v, st in samples:
            self.writer.put(cid, t, v, st)

    def wake(self) -> None:
        self.active_since = monotonic()
        if self.writer.idle:
            self.writer.idle = False
            self.db.event("recorder.idle_compaction", {"on": False})

    def update_idle(self) -> None:
        busy = self.control.mode != "stopped" or self.runs.open_run() is not None or self.sequences.active is not None
        if busy:
            self.active_since = monotonic()
        idle = monotonic() - self.active_since > self.IDLE_AFTER_S
        if idle != self.writer.idle:
            self.writer.idle = idle
            self.db.event("recorder.idle_compaction", {"on": idle})

    async def run(self) -> None:
        while True:
            self.update_idle()
            await asyncio.sleep(1.0)


# ---------------------------------------------------------------- runs
class RunService:
    def __init__(self, db: Database, constants: Callable[[], dict]) -> None:
        self.db = db
        self.constants = constants
        self.on_start: list[Callable[[], None]] = []  # called before a run starts

    @staticmethod
    def _row(r: Any) -> dict:
        d = dict(r)
        d["meta"] = json.loads(d["meta"] or "{}")
        d["keep"] = bool(d["keep"])
        return d

    def list(self) -> list[dict]:
        return [self._row(r) for r in self.db.query("SELECT * FROM runs ORDER BY t0 DESC")]

    def get(self, run_id: int) -> dict | None:
        r = self.db.query("SELECT * FROM runs WHERE id=?", (run_id,))
        return self._row(r[0]) if r else None

    def open_run(self) -> dict | None:
        r = self.db.query("SELECT * FROM runs WHERE t1 IS NULL ORDER BY t0 DESC LIMIT 1")
        return self._row(r[0]) if r else None

    def start(self, name: str, notes: str = "", meta: dict | None = None) -> dict:
        self.end()
        for fn in self.on_start:
            fn()
        meta = {"constants": self.constants(), **(meta or {})}
        cur = self.db.execute("INSERT INTO runs(name,notes,t0,meta) VALUES(?,?,?,?)", (name, notes, now_us(), json.dumps(meta)))
        self.db.event("run.started", {"id": cur.lastrowid, "name": name})
        return self.get(cur.lastrowid)  # type: ignore[return-value]

    def create(self, name: str, t0: int, t1: int, notes: str = "") -> dict:
        if t1 <= t0:
            raise ValueError("The end must be after the start")
        cur = self.db.execute("INSERT INTO runs(name,notes,t0,t1,meta) VALUES(?,?,?,?,?)",
                              (name, notes, t0, t1, json.dumps({"constants": self.constants()})))
        return self.get(cur.lastrowid)  # type: ignore[return-value]

    def end(self, run_id: int | None = None) -> dict | None:
        """End the open run; with run_id only if that is the open one."""
        r = self.open_run()
        if r and (run_id is None or r["id"] == run_id):
            self.db.execute("UPDATE runs SET t1=? WHERE id=?", (now_us(), r["id"]))
            self.db.event("run.ended", {"id": r["id"]})
        return r

    def update(self, run_id: int, name: str | None, notes: str | None, keep: bool | None) -> dict | None:
        if name is not None:
            self.db.execute("UPDATE runs SET name=? WHERE id=?", (name, run_id))
        if notes is not None:
            self.db.execute("UPDATE runs SET notes=? WHERE id=?", (notes, run_id))
        if keep is not None:
            self.db.execute("UPDATE runs SET keep=? WHERE id=?", (int(keep), run_id))
        return self.get(run_id)

    def delete(self, run_id: int) -> None:
        self.db.execute("DELETE FROM runs WHERE id=?", (run_id,))


# ---------------------------------------------------------------- auth (D37)
class Auth:
    """One admin PIN (D37, D46). It says "don't change this" rather than guarding a secret, so it
    is kept as it is in the settings, where `./windtunnel info` can show it."""

    UNLOCK_S = 600
    DEMO_PIN = "1234"

    def __init__(self, db: Database, initial_pin: str) -> None:
        self.db = db
        self.sessions: dict[str, float] = {}
        if not db.get_setting("admin_pin"):
            self.set_pin(initial_pin)

    @property
    def pin(self) -> str:
        return str(self.db.get_setting("admin_pin"))

    def set_pin(self, pin: str) -> None:
        if not (pin.isdigit() and 4 <= len(pin) <= 8):
            raise ValueError("The PIN must have 4 to 8 digits")
        self.db.set_setting("admin_pin", pin)

    def info(self, simulated: bool) -> dict:
        """What the PIN dialog may show: the length (its dots), and the PIN itself only while a
        demo still has the well-known demo PIN."""
        pin = self.pin
        return {"length": len(pin), "demo_pin": pin if simulated and pin == self.DEMO_PIN else None}

    def check(self, pin: str) -> bool:
        # No limit on attempts (D48): anyone with physical access has the Pi and the cabinet's
        # manual switch anyway; a lockout would only lock out the people at the tunnel.
        return hmac.compare_digest(pin.encode(), self.pin.encode())

    def unlock(self, pin: str) -> str | None:
        if not self.check(pin):
            return None
        token = secrets.token_urlsafe(24)
        self.sessions[token] = time.monotonic() + self.UNLOCK_S
        return token

    def valid(self, token: str | None) -> bool:
        if not token:
            return False
        exp = self.sessions.get(token)
        if exp is None or exp < time.monotonic():
            self.sessions.pop(token or "", None)
            return False
        self.sessions[token] = time.monotonic() + self.UNLOCK_S  # sliding
        return True

    def remaining(self, token: str | None) -> int:
        exp = self.sessions.get(token or "")
        return max(0, int(exp - time.monotonic())) if exp else 0

    def lock(self, token: str | None) -> None:
        self.sessions.pop(token or "", None)


# ---------------------------------------------------------------- jobs
@dataclass
class Job:
    id: str
    kind: str
    title: str
    state: str = "running"  # running | done | failed
    progress: float | None = None
    log: list[str] = field(default_factory=list)
    result: Any = None
    error: str | None = None
    started: int = field(default_factory=now_us)
    meta: dict = field(default_factory=dict)  # what the job is about, for its screen (e.g. a tuning's length and phase)

    def as_dict(self, log_tail: int = 200) -> dict:
        # lines: how many the log has in all (events carry only the last ones), so a screen that
        # reads every line (the Add node dialog) can tell which of them are new
        return {"id": self.id, "kind": self.kind, "title": self.title, "state": self.state, "progress": self.progress,
                "log": self.log[-log_tail:], "lines": len(self.log), "result": self.result, "error": self.error,
                "started": self.started, "meta": self.meta}


class Jobs:
    def __init__(self, events: Callable[[str, dict], None]) -> None:
        self.jobs: dict[str, Job] = {}
        self.events = events
        self.loop: asyncio.AbstractEventLoop | None = None
        self._tasks: set[asyncio.Task] = set()

    def start(self, kind: str, title: str, fn: Callable[[Job], Awaitable[Any]]) -> Job:
        job = Job(id=secrets.token_hex(4), kind=kind, title=title)
        self.jobs[job.id] = job
        # Keep the last 50; a job still running is never forgotten (its page follows it).
        for old in [j for j in self.jobs.values() if j.state != "running"][: max(0, len(self.jobs) - 50)]:
            self.jobs.pop(old.id)

        async def runner() -> None:
            try:
                job.result = await fn(job)
                job.state = "done"
                job.progress = 1.0
            except Exception as e:  # noqa: BLE001 - report every failure to the UI
                job.state, job.error = "failed", str(e)
                job.log.append(f"Error: {e}")
            self.events("job.update", job.as_dict(20))

        loop = self.loop or asyncio.get_running_loop()
        # A reference to each task, or the event loop may garbage-collect it while it runs.
        loop.call_soon_threadsafe(lambda: self._tasks.add(t := loop.create_task(runner())) or t.add_done_callback(self._tasks.discard))
        self.events("job.update", job.as_dict(20))
        return job

    def update(self, job: Job, progress: float | None = None, line: str | None = None,
               meta: dict | None = None) -> None:
        if meta:
            job.meta.update(meta)
        if progress is not None:
            job.progress = progress
        if line:
            job.log.append(line)
        self.events("job.update", job.as_dict(20))


US_PER_S = US
