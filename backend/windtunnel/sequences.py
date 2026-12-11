"""Sequences (D63, docs/spec/sequences.md): the saved programs, the runner and the results tables.

The runner is an async interpreter of the program tree that sequence_lang.parse makes. It ticks
at 10 Hz, drives the fan controller (airspeed target, fan power) and the node outputs, and writes
a row into a results table for each capture line. Whatever way it ends (finished, stopped,
failed), the fan turns off and then the `at end` block runs.
"""

from __future__ import annotations

import asyncio
import contextlib
import csv
import io
import json
import logging
import math
import re
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from typing import Any

from . import sequence_lang as L
from .channels import VALID, Channel, ChannelStore, Sample
from .clock import US, monotonic, now_us
from .control import ControlService
from .db import Database
from .formula import Formula, num_text
from .outputs import OutputError, Outputs

log = logging.getLogger(__name__)

MAX_NAME = 80
MAX_CODE = 20_000
RAMP_SEND_S = 0.2  # a node output's ramp is sent at 5 Hz
NODE_TIMEOUT_S = 2.0  # a node output that takes longer to be sent fails the sequence
STOP_WAIT_S = 5.0  # Stop waits this long for the sequence to end, then cancels it
MAX_RUN_S = 24 * 3600.0  # a sequence that runs longer (paused or not) fails
MAX_ROWS = 10_000  # rows of one results table in one run
CHECK_WAIT_S = 10.0  # a check waits this long for the one before it, then the server says it is busy
LATE_TICKS = 10  # a capture waits up to 1 s for samples measured before its end that arrive late


class SequenceError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class _End(Exception):
    """The program ends here: stopped (stop line, STOP, taken over by hand) or failed (a run error)."""

    def __init__(self, outcome: str, message: str, line: int | None, takeover: bool = False) -> None:
        super().__init__(message)
        self.outcome, self.message, self.line = outcome, message, line
        self.takeover = takeover  # the operator took the fan over by hand: it is left as they set it


def _problem_text(p: dict) -> str:
    return f"Line {p['line']}: {p['message']}" if p.get("line") else p["message"]


class SequenceRunner:
    def __init__(self, db: Database, control: ControlService, runs: Any, outputs: Outputs, store: ChannelStore,
                 events: Callable[[str, dict], None], aoa_follows: Callable[[float, bool], None],
                 sleep: Callable[[float], Awaitable[None]] = asyncio.sleep, now: Callable[[], float] = monotonic) -> None:
        self.db, self.control, self.runs, self.outputs, self.store = db, control, runs, outputs, store
        self.events, self.aoa_follows = events, aoa_follows
        self.sleep, self.now = sleep, now
        self.active: dict | None = None  # {id, name, run_id, started, program, plan}
        self.task: asyncio.Task | None = None
        self.paused = False
        self._starting: int | None = None  # the sequence being checked before it starts
        self._start_cancelled: str | None = None  # STOP or Stop came while it was checked
        self.blocked: Callable[[], str | None] = lambda: None  # what else holds the tunnel (the tuning, Core sets it)
        self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="sequence-check")
        self._check_lock = asyncio.Lock()
        self._reset()
        store.subscribe(self._on_samples)
        control.on_stop.append(self._on_stop)
        outputs.hub.on_session.append(lambda did: self._on_node(did, "connected again: its motor was stopped"))
        outputs.hub.on_offline.append(lambda did: self._on_node(did, "went offline: its failsafe stops its motor"))
        outputs.hub.on_failsafe.append(lambda did, comp: self._on_node(
            did, "stopped its motor: no command arrived in time (its failsafe)", comp))
        self._recover()

    def _reset(self) -> None:
        self.paused = False
        self.skip = False
        self.elapsed = 0.0
        self._mark = 0.0  # when program time was last counted (see _tick)
        self._ticks = 0  # how many steps were waited: a loop round with none waits one
        self.cur: dict | None = None  # the statement running now
        self.loops: list[dict] = []
        self.doing = ""
        self.set_values: dict[str, float] = {}
        self.outs: dict[str, L.Out] = {}  # set statement id → its output
        self.var_units: dict[str, str] = {}
        self._end_req: tuple[str, str, int | None] | None = None
        self._exp: tuple[str, float, float] = ("stopped", 0.0, 0.0)  # mode, target, fan power the sequence expects
        self._cap: dict | None = None  # a capture: {t0, t1, acc: {key: [n, mean, m2]}, latest: {key: t}}
        self._ending = False
        self._takeover = False
        self._aoa_unsaved: float | None = None  # the AoA of a ramp, not stored yet
        self._row_count: dict[str, int] = {}  # rows per results table in this run
        self._t_start = 0.0
        self._step_line: int | None = None
        self._formulas: dict[str, Formula] = {}

    def _recover(self) -> None:
        """A sequence was running when the backend stopped (a crash, mains off): it is closed as
        stopped, later data is no longer attributed to it, and its run ends."""
        last = self.db.last_event("sequence.step", now_us() + US)
        if last and last["data"].get("sequence"):
            self.db.event("sequence.step", {"sequence": None, "step": None})
        rows = self.db.query("SELECT kind, data FROM events WHERE kind IN ('sequence.started', 'sequence.ended') "
                             "ORDER BY t DESC, id DESC LIMIT 1")
        if not rows or rows[0]["kind"] != "sequence.started":
            return
        d = json.loads(rows[0]["data"])
        message = "The control software restarted while the sequence was running."
        ended = {"id": d.get("id"), "name": d.get("name"), "outcome": "stopped", "message": message, "line": None,
                 "run_id": d.get("run_id")}
        self.db.event("sequence.ended", ended)
        run = self.runs.open_run()
        if run and run["id"] == d.get("run_id"):
            self.runs.end()
        self._last_run(d.get("id"), {"run_id": d.get("run_id"), "started": d.get("started"), "ended": now_us(),
                                     "outcome": "stopped", "message": message, "line": None})

    # --- the tunnel as the check sees it --------------------------------------------------------
    def context(self) -> L.Context:
        c = self.control
        entries = self.outputs.entries()
        initial: dict[str, float | None] = {e["key"]: e["value"] if e["value"] is not None else e["reported"] for e in entries}
        initial["airspeed"] = c.target if c.mode == "airspeed" else 0.0
        initial["fan"] = c.manual if c.mode == "manual" else 0.0
        channels = [{"key": k, "name": ch.name or k, "unit": ch.unit, "label": ch.label} for k, ch in self.store.channels.items()]
        ctx = L.build_context(entries, self.outputs.roles, channels, c.cfg.max_airspeed, c.cfg.ramp, initial)
        for o in ctx.outputs:
            if o.kind == "light":
                ctx.initial[o.key] = initial.get(o.parts.get("level", ""))
        return ctx

    def names(self) -> dict:
        """The names code uses, exactly as the check resolves them (for the block editor's
        pickers): every output under its own name, the channels conditions read, and the names
        the tunnel keeps for itself."""
        ctx = self.context()
        outs = [{**{k: v for k, v in o.info().items() if k != "node"}, "label": o.label, "node": o.node,
                 "node_name": o.node_name, "builtin": o.node is None} for o in ctx.outputs]
        reserved = ["airspeed", "fan"] + (["aoa"] if any(o.role == "aoa" for o in ctx.outputs) else [])
        return {"outputs": outs, "channels": [{"name": n, "key": c["key"], "unit": c["unit"]} for n, c in ctx.channels.items()],
                "reserved": reserved}

    # --- saved sequences ------------------------------------------------------------------------
    @staticmethod
    def _entry(r: dict, ctx: L.Context) -> dict:
        """A list entry. Pure (it runs in a thread): one sequence that can't be read never breaks
        the list."""
        entry = {"id": r["id"], "name": r["name"], "code": r["code"], "updated": r["updated"], "runnable": False,
                 "duration_s": 0.0, "estimated": True, "outputs": [], "offline": [],
                 "last_run": json.loads(r["last_run"]) if r["last_run"] else None}
        try:
            res = L.analyse(r["code"], ctx)
        except Exception:  # noqa: BLE001 - listed as not runnable; the check says why when it is opened
            log.exception("sequence %s could not be checked", r["id"])
            return entry
        used = {o.key: o for name in res["plan"]["outputs"] for o in ctx.resolve(name)}
        return {**entry, "runnable": not any(p["severity"] == "error" for p in res["problems"]),
                "duration_s": res["plan"]["duration_s"], "estimated": res["plan"]["estimated"],
                "outputs": res["plan"]["outputs"],
                "offline": sorted({o.node_name for o in used.values() if o.node and not o.online and o.node_name})}

    async def _offload(self, fn: Callable[..., Any], *args: Any) -> Any:
        """Checks run one at a time, on their own thread: however many screens ask, the control
        loop keeps its pace. A request that waits too long is told to try again."""
        try:
            await asyncio.wait_for(self._check_lock.acquire(), CHECK_WAIT_S)
        except TimeoutError as e:
            raise SequenceError("check_busy", "The server is busy checking other sequences: try again in a "
                                              "moment.") from e
        try:
            return await asyncio.get_running_loop().run_in_executor(self._pool, fn, *args)
        finally:
            self._check_lock.release()

    async def analyse(self, code: str, tree: dict | None = None) -> dict:
        """The check of code (or of a block editor's tree) against the tunnel as it is now. The
        context is read here; the work runs in a thread, so the control loop keeps its pace."""
        ctx = self.context()
        if tree is not None:
            return await self._offload(L.analyse, code, ctx, tree)
        return await self._offload(L.analyse, code, ctx)

    async def list(self) -> list[dict]:
        ctx = self.context()
        rows = [dict(r) for r in self.db.query("SELECT * FROM sequences ORDER BY id")]
        return await self._offload(lambda: [self._entry(r, ctx) for r in rows])

    async def get(self, seq_id: int) -> dict:
        rows = self.db.query("SELECT * FROM sequences WHERE id=?", (seq_id,))
        if not rows:
            raise SequenceError("not_found", "There is no such sequence.")
        ctx = self.context()
        return await self._offload(self._entry, dict(rows[0]), ctx)

    async def save(self, seq_id: int | None, name: str, code: str) -> dict:
        """Saves a sequence, also with errors (a draft: not runnable until they are fixed)."""
        name = " ".join(name.split())
        if not 1 <= len(name) <= MAX_NAME:
            raise SequenceError("invalid_name", f"A sequence needs a name of 1 to {MAX_NAME} characters.")
        if len(code) > MAX_CODE:
            raise SequenceError("too_long", f"A sequence can have at most {MAX_CODE} characters.")
        taken = self.db.query("SELECT id FROM sequences WHERE name=? AND id IS NOT ?", (name, seq_id))
        if taken:
            raise SequenceError("name_taken", f"There is a sequence called “{name}” already: choose another name.")
        if seq_id is not None and seq_id in ((self.active or {}).get("id"), self._starting):
            # the runner keeps the program it started with: the saved one must be the one that runs
            raise SequenceError("running", "Stop the sequence to change it.")
        if seq_id is None:
            seq_id = self.db.execute("INSERT INTO sequences(name, code, updated) VALUES(?,?,?)", (name, code, now_us())).lastrowid
        elif not self.db.execute("UPDATE sequences SET name=?, code=?, updated=? WHERE id=?", (name, code, now_us(), seq_id)).rowcount:
            raise SequenceError("not_found", "There is no such sequence.")
        self.events("sequences.changed", {"id": seq_id})
        return await self.get(seq_id)  # type: ignore[arg-type]

    def delete(self, seq_id: int) -> None:
        """Deletes a sequence; its results stay (with its name)."""
        if seq_id in ((self.active or {}).get("id"), self._starting):  # also while it is being started
            raise SequenceError("running", "This sequence is running: stop it first.")
        if not self.db.execute("DELETE FROM sequences WHERE id=?", (seq_id,)).rowcount:
            raise SequenceError("not_found", "There is no such sequence.")
        self.events("sequences.changed", {"id": seq_id})

    def _last_run(self, seq_id: int | None, data: dict) -> None:
        if seq_id is not None:
            self.db.execute("UPDATE sequences SET last_run=? WHERE id=?", (json.dumps(data), seq_id))

    # --- status ---------------------------------------------------------------------------------
    def _line(self) -> int | None:
        return self.cur["line"] if self.cur else None

    def status(self) -> dict | None:
        a = self.active
        if not a:
            return None
        plan = a["plan"]
        return {"id": a["id"], "name": a["name"], "state": "paused" if self.paused else "running",
                "line": self._line(), "stmt_id": self.cur["id"] if self.cur else None,
                "loops": [dict(x) for x in self.loops], "elapsed_s": round(self.elapsed, 1),
                "left_s": round(max(0.0, plan["duration_s"] - self.elapsed), 1), "estimated": plan["estimated"],
                "doing": self.doing, "started": a["started"], "run_id": a["run_id"]}

    # --- starting and the operator's commands ---------------------------------------------------
    def _can_start(self) -> None:
        if self.active or self._starting is not None:
            name = self.active["name"] if self.active else "Another sequence"
            raise SequenceError("busy", f"“{name}” is running. Stop it first." if self.active else
                                "Another sequence is starting.")
        if self.control.hold:
            raise SequenceError("busy", f"{self.control.hold} is in progress. Start the sequence when it is done.")
        if self.control.saved_cfg is not None:
            raise SequenceError("busy", "The controller tuning is trying settings. Start the sequence when it is done.")
        other = self.blocked()
        if other:
            raise SequenceError("busy", other)

    @property
    def engaged(self) -> bool:
        """A sequence runs or is starting: the tunnel is not free for the tuning or an update."""
        return self.active is not None or self._starting is not None

    async def start(self, seq_id: int) -> dict:
        """Starts a sequence: it must check without errors against the tunnel as it is now. It
        takes over the fan as it is (stopped, or running under the operator)."""
        self._can_start()
        rows = self.db.query("SELECT * FROM sequences WHERE id=?", (seq_id,))
        if not rows:
            raise SequenceError("not_found", "There is no such sequence.")
        r = rows[0]
        ctx = self.context()
        self._starting, self._start_cancelled = seq_id, None
        try:
            res = await self._offload(L.analyse, r["code"], ctx)
        finally:
            self._starting = None
        if self._start_cancelled:  # STOP while it was checked: it never starts (nor touches the fan)
            msg, self._start_cancelled = self._start_cancelled, None
            raise SequenceError("cannot_start", msg)
        self._can_start()  # again: things may have changed while it was checked
        errors = [p for p in res["problems"] if p["severity"] == "error"]
        if errors:
            raise SequenceError("cannot_start", _problem_text(errors[0]))
        loop = asyncio.get_running_loop()
        self._reset()
        self._t_start = self._mark = self.now()
        prog = res["program"]
        for s in [*L.walk(prog["body"]), *L.walk(prog["at_end"])]:
            if s["t"] == "set":
                self.outs[s["id"]] = ctx.resolve(s["out"])[0]
        self.var_units = self._var_units(prog)
        name = r["name"]
        run = self.runs.start(f"Sequence · {name}", meta={"sequence": name, "sequence_id": r["id"]})
        self.events("run.started", {"id": run["id"], "name": run["name"]})
        self.active = {"id": r["id"], "name": name, "run_id": run["id"], "started": now_us(), "program": prog,
                       "plan": res["plan"]}
        c = self.control
        self._exp = (c.mode, c.target, c.manual)
        if c.mode != "stopped":
            c.sequence_owner = name  # it holds the fan from now on
        data = {"id": r["id"], "name": name, "run_id": run["id"], "started": self.active["started"]}
        self.db.event("sequence.started", data)
        self._last_run(r["id"], {"run_id": run["id"], "started": self.active["started"], "ended": None,
                                 "outcome": None, "message": None, "line": None})
        self.events("sequence.started", data)
        self.task = loop.create_task(self._main())
        return self.status()  # type: ignore[return-value]

    def pause(self, paused: bool) -> None:
        if not self.active:
            raise SequenceError("not_running", "No sequence is running.")
        if paused != self.paused:
            self.paused = paused
            self.db.event("sequence.paused", {"paused": paused, "line": self._line()})

    def skip_wait(self) -> None:
        if not self.active:
            raise SequenceError("not_running", "No sequence is running.")
        if self.paused:
            raise SequenceError("paused", "The sequence is paused: continue it first.")
        if not self.cur or self.cur["t"] != "wait":
            raise SequenceError("no_wait", "The sequence is not waiting right now.")
        self.skip = True
        self.db.event("sequence.skip_wait", {"line": self._line()})

    async def stop(self, message: str = "Stopped by hand.") -> None:
        """Ends the running sequence as stopped: the fan turns off at once (unless the operator
        has taken it over), then at end runs. Waits until it has ended; a sequence stuck on
        something (a node that does not answer) is cancelled."""
        task = self.task
        if self._starting is not None and not self.active:
            self._start_cancelled = "The sequence was stopped while it was starting."
            return
        if not self.active or task is None:
            return
        if not self._ending:
            self._end_req = ("stopped", message, self._line())
            if self.control.mode != "stopped" and not self._taken_over():
                self.control.stop("sequence_stopped")
        with contextlib.suppress(asyncio.TimeoutError, asyncio.CancelledError):
            await asyncio.wait_for(asyncio.shield(task), STOP_WAIT_S)
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.TimeoutError, asyncio.CancelledError):
                await asyncio.wait_for(asyncio.shield(task), 1.0)
        if self.active and self.task is task:  # never left active by a task that did not end
            self._close("stopped", message, self._line())

    def _on_node(self, device_id: str, what: str, component: str | None = None) -> None:
        """A node went offline (its failsafe stops its motors), connected again (its motors were
        set to 0 %, D64), or its failsafe stopped one motor (`component`; commands came late). A
        sequence that set one of them can't go on as if it ran, nor record results with that
        throttle: it fails at once."""
        if not self.active or self._ending or self._end_req:
            return
        hit = next((o for o in self.outs.values() if o.kind == "motor" and o.node == device_id
                    and o.name in self.set_values and (component is None or o.key.split(".")[1] == component)), None)
        if hit:
            self._end_req = ("failed", f"The node “{hit.node_name}” {what}.",
                             self._line())

    def motors_by_hand(self, values: dict[str, float]) -> None:
        """Someone sets motors by hand (a screen's slider, its Stop). A motor this sequence has set
        is the sequence's: 0 % (Stop) stops the sequence, which then can't send it again; more is
        refused."""
        if not self.active or self._ending:
            return
        mine = {o.key: o for o in self.outs.values() if o.kind == "motor" and o.name in self.set_values}
        hit = [mine[k] for k in values if k in mine]
        if not hit:
            return
        if any(values[o.key] > 0 for o in hit):
            raise SequenceError("running", f"The sequence drives the motor {hit[0].name}: stop the sequence first.")
        if not self._end_req:
            self._end_req = ("stopped", f"Stopped: the motor {hit[0].name} was stopped by hand.", self._line())

    def _on_stop(self, reason: str) -> None:
        """The fan was stopped: by STOP (anywhere), or by the controller itself (an alarm)."""
        if self._starting is not None and not self.active:
            self._start_cancelled = ("STOP was pressed while the sequence was starting." if reason == "user" else
                                     "The fan was stopped while the sequence was starting.")
            return
        if not self.active or self._ending or self._end_req:
            return
        if reason in ("user", "sequence_stopped"):
            req = ("stopped", "Stopped with STOP.")
        elif reason == "shutdown":
            req = ("stopped", "The control software stopped.")
        else:
            alarm = (self.control.alarm or {}).get("message")
            req = ("failed", alarm or f"The fan stopped ({reason.replace('_', ' ')}).")
        self._end_req = (*req, self._line())

    # --- the interpreter ------------------------------------------------------------------------
    async def _main(self) -> None:
        assert self.active
        outcome, message, line, takeover = "finished", "", None, False
        try:
            await self._block(self.active["program"]["body"], {})
            self._check()  # a STOP or a takeover during the last line's send: not "finished"
        except _End as e:
            outcome, message, line, takeover = e.outcome, e.message, e.line, e.takeover
        except asyncio.CancelledError:
            self._close("stopped", "The control software stopped while the sequence was running.", self._line())
            raise
        except Exception as e:  # noqa: BLE001 - whatever went wrong, the sequence ends and the fan stops
            log.exception("sequence failed")
            outcome, message, line = "failed", f"An error in the control software: {e}", self._line()
        try:
            await self._finish(outcome, message, line, takeover)
        except asyncio.CancelledError:
            self._close(outcome, message, line)
            raise

    def _taken_over(self) -> bool:
        """The fan runs, and not as the sequence last set it: the operator holds it now."""
        c = self.control
        mode, target, manual = self._exp
        if c.mode == "stopped":
            return False
        if c.mode != mode:
            return True
        return abs(c.target - target) > 1e-6 if mode == "airspeed" else abs(c.manual - manual) > 1e-6

    def _check(self) -> None:
        """Ends the program when asked to (STOP, Stop, an alarm) or when the operator took over
        the fan: another mode, or another target, than the sequence set."""
        if self._ending:
            return
        if self._end_req:
            raise _End(*self._end_req)
        c = self.control
        mode, target, manual = self._exp
        line = self._line()
        if c.mode != mode:
            if c.mode == "stopped":
                raise _End("stopped", "The fan was stopped.", line)
            what = "fan power" if c.mode == "manual" else "airspeed control" if c.mode == "airspeed" else c.mode
            raise _End("stopped", f"The fan was switched to {what} by hand.", line, takeover=True)
        if mode == "airspeed" and abs(c.target - target) > 1e-6:
            raise _End("stopped", "The airspeed target was changed by hand.", line, takeover=True)
        if mode == "airspeed" and c.target > c.cfg.max_airspeed + 1e-6:
            raise _End("failed", f"The maximum airspeed was lowered to {num_text(c.cfg.max_airspeed)} m/s, below the "
                                 f"sequence's {num_text(round(c.target, 3))} m/s.", line)
        if self.now() - self._t_start > MAX_RUN_S:
            raise _End("failed", f"The sequence ran longer than {MAX_RUN_S / 3600:.0f} h.", line)
        if mode == "manual" and abs(c.manual - manual) > 1e-6:
            raise _End("stopped", "The fan power was changed by hand.", line, takeover=True)

    async def _tick(self) -> float:
        """One step of 0.1 s; the program time that passed since the last step or the start of
        the line (none while paused). It includes the time a node took to take a value, so a ramp
        keeps its rate and a limit its length however long the sends take."""
        await self.sleep(L.TICK_S)
        self._ticks += 1
        now = self.now()
        dt, self._mark = max(0.0, now - self._mark), now
        self._check()
        if self.paused:
            return 0.0
        self.elapsed += dt
        return dt

    def _at(self, s: dict) -> None:
        now = self.now()  # the time since the last step belongs to the line before
        if not self.paused:
            self.elapsed += max(0.0, now - self._mark)
        self._mark = now
        self.cur = s
        if s["line"] != self._step_line and self.active:  # the export's Sequence and Step columns
            self._step_line = s["line"]
            self.db.event("sequence.step", {"sequence": self.active["name"], "step": s["line"]})

    async def _gate(self) -> None:
        """While paused, nothing goes on: no line starts and no condition is tested; only STOP,
        Stop and the operator taking over end it."""
        self._check()
        while self.paused:
            await self._tick()

    async def _block(self, stmts: list[dict], env: dict[str, float]) -> None:
        for s in stmts:
            if s["t"] == "note":
                continue
            await self._gate()
            self._at(s)
            await getattr(self, "_x_" + s["t"])(s, env)

    async def _round(self, body: list[dict], env: dict[str, float]) -> None:
        """One round of a loop; a round that did not wait waits one tick, so nothing spins and the
        controller, the sensors and STOP are always served (counted in steps, not in time: the
        time between lines advances even when nothing waited)."""
        n = self._ticks
        await self._block(body, env)
        if self._ticks == n:
            await self._tick()

    def _fail(self, message: str) -> _End:
        """A run error; an end asked for meanwhile (Stop, STOP) comes first."""
        if self._end_req and not self._ending:
            return _End(*self._end_req)
        return _End("failed", message, self._line())

    def _formula(self, text: str) -> Formula:
        f = self._formulas.get(text)
        if f is None:
            f = self._formulas[text] = L.parse_expr(text)
        return f

    def _eval(self, text: str, env: dict[str, float]) -> float:
        """A value or condition, from loop values and fresh channel values only: a channel without
        a fresh value ends the sequence (it never acts on old data)."""
        f = self._formula(text)
        values: dict[str, float | None] = {}
        for n in f.names:
            if n in env:
                values[n] = env[n]
                continue
            ch = self.store.by_name(n)
            if ch is None:
                raise self._fail(f"There is no channel “{n}” any more.")
            cur = self.store.current(ch.key)
            if cur is None:
                raise self._fail(f"{n} has no fresh value: the sequence stopped so it never acts on old data. "
                                 "Check its node and sensor.")
            values[n] = cur[1]
        v = f.evaluate(values)
        if v is None:
            raise self._fail(f"“{text}” could not be worked out (for example a division by 0).")
        return v

    # --- statements -----------------------------------------------------------------------------
    async def _x_mark(self, s: dict, env: dict[str, float]) -> None:
        assert self.active
        t = now_us()
        self.db.event("sequence.mark", {"text": s["text"], "sequence": self.active["name"], "line": s["line"],
                                        "run_id": self.active["run_id"]}, t=t)
        # with its time, so the plots draw it where the recording has it (GET /api/marks)
        self.events("sequence.mark", {"t": t, "text": s["text"], "line": s["line"], "sequence": self.active["name"]})

    async def _x_stop(self, s: dict, env: dict[str, float]) -> None:
        raise _End("stopped", s["text"] or "The sequence stopped at its stop line.", s["line"])

    async def _x_for(self, s: dict, env: dict[str, float]) -> None:
        vals, _ = L.range_values(s["range"])
        entry = {"var": s["var"], "value": None, "index": 0, "count": len(vals)}
        self.loops.append(entry)
        try:
            for i, v in enumerate(vals, 1):
                entry["value"], entry["index"] = v, i
                await self._round(s["body"], {**env, s["var"]: v})
        finally:
            self.loops.remove(entry)

    async def _x_repeat(self, s: dict, env: dict[str, float]) -> None:
        entry = {"var": None, "value": None, "index": 0, "count": int(s["n"])}
        self.loops.append(entry)
        try:
            for i in range(1, int(s["n"]) + 1):
                entry["index"] = i
                await self._round(s["body"], env)
        finally:
            self.loops.remove(entry)

    async def _x_while(self, s: dict, env: dict[str, float]) -> None:
        times = s["max_unit"] == "times"
        limit = float(s["max"]) if times else L.seconds(s["max"], s["max_unit"])
        entry = {"var": None, "value": None, "index": 0, "count": int(limit) if times else None}
        self.loops.append(entry)
        t0, n = self.elapsed, 0
        try:
            while (n < limit if times else self.elapsed - t0 < limit):
                await self._gate()
                self._at(s)
                if not self._eval(s["cond"], env):
                    break
                n += 1
                entry["index"] = n
                await self._round(s["body"], env)
        finally:
            self.loops.remove(entry)

    async def _x_if(self, s: dict, env: dict[str, float]) -> None:
        for b in s["branches"]:
            if self._eval(b["cond"], env):
                await self._block(b["body"], env)
                return
        if s["else"] is not None:
            await self._block(s["else"], env)

    async def _x_wait(self, s: dict, env: dict[str, float]) -> None:
        self.skip = False
        c = self.control
        if s["kind"] == "time":
            d = L.seconds(s["n"], s["unit"])
            self.doing = f"Waiting {L.duration_text(d)}"
            t = 0.0
            while t < d - 1e-9 and not self.skip:
                t += await self._tick()
            return
        limit = L.seconds(s["max"], s["max_unit"]) if s["max"] is not None else L.STEADY_DEFAULT_S
        if s["kind"] == "steady":
            if c.mode != "airspeed":
                raise self._fail("wait until steady needs the airspeed to be controlled: put set airspeed to … "
                                 "before it.")
            self.doing = "Waiting until the airspeed is steady"

            def done() -> bool:
                return c.ctl.state == "steady" and abs(c.ctl.sp - c.target) < 1e-6
            missed = f"The airspeed did not get steady within {L.duration_text(limit)}."
        else:
            self.doing = f"Waiting until {s['cond']}"

            def done() -> bool:
                return bool(self._eval(s["cond"], env))
            missed = f"“{s['cond']}” did not happen within {L.duration_text(limit)}."
        t = 0.0
        while True:
            await self._gate()
            if self.skip or done():
                return
            if t >= limit - 1e-9:
                raise self._fail(missed)
            t += await self._tick()

    async def _x_capture(self, s: dict, env: dict[str, float]) -> None:
        """Averages every channel over the capture's time, by when each sample was measured (a
        node's batch may arrive late). A pause during a capture discards it: it starts again
        when the sequence goes on, so its times and its values agree."""
        assert self.active
        a = self.active
        if self._row_count.get(s["table"], 0) >= MAX_ROWS:
            raise self._fail(f"The results table “{s['table']}” has {MAX_ROWS} rows, as many as one run can have.")
        d = L.seconds(s["n"], s["unit"])
        self.doing = f"Capturing {L.duration_text(d)} into “{s['table']}”"
        try:
            while True:
                await self._gate()
                cap = self._cap = {"t0": now_us(), "t1": None, "acc": {}, "latest": {}}
                t = 0.0
                while t < d - 1e-9 and not self.paused:
                    t += await self._tick()
                if not self.paused:
                    break
            cap["t1"] = now_us()
            for _ in range(LATE_TICKS):  # samples measured before the end may still be on their way
                if all(cap["latest"].get(k, 0) >= cap["t1"] for k in cap["acc"]):
                    break
                await self._tick()
        finally:
            self._cap = None
        t0, t1 = cap["t0"], cap["t1"]
        values: dict[str, list] = {}
        units: dict[str, str] = {}
        for key, (n, mean, m2) in sorted(cap["acc"].items()):
            ch = self.store.channels.get(key)
            if ch is None or not n:
                continue
            name = ch.name or key
            values[name] = [mean, math.sqrt(m2 / n), int(n)]
            units[name] = ch.unit
        loop_vars = {x["var"]: x["value"] for x in self.loops if x["var"]}
        out_units = {o.name: o.unit for o in self.outs.values()}
        row = {"t": (t0 + t1) // 2, "t0": t0, "t1": t1, "vars": loop_vars, "set": dict(self.set_values), "values": values,
               "units": {"vars": {v: self.var_units.get(v, "") for v in loop_vars},
                         "set": {k: out_units.get(k, "") for k in self.set_values}, "values": units}}
        rid = self.db.execute("INSERT INTO results(run_id, sequence_id, sequence, tbl, t, row) VALUES(?,?,?,?,?,?)",
                              (a["run_id"], a["id"], a["name"], s["table"], row["t"], json.dumps(row))).lastrowid
        self._row_count[s["table"]] = self._row_count.get(s["table"], 0) + 1
        self.db.event("sequence.capture", {"table": s["table"], "row": rid, "t0": t0, "t1": t1, "line": s["line"],
                                           "sequence": a["name"], "run_id": a["run_id"]})
        self.events("results.changed", {"run_id": a["run_id"], "sequence_id": a["id"], "table": s["table"], "row": rid})

    def _on_samples(self, ch: Channel, samples: list[Sample]) -> None:
        cap = self._cap
        if cap is None:
            return
        t0, t1, acc, latest = cap["t0"], cap["t1"], cap["acc"], cap["latest"]
        for t, v, st in samples:
            if t > latest.get(ch.key, 0):
                latest[ch.key] = t
            if t < t0 or (t1 is not None and t > t1) or v is None or st not in VALID:
                continue
            a = acc.get(ch.key)
            if a is None:
                a = acc[ch.key] = [0.0, 0.0, 0.0]
            a[0] += 1
            d = v - a[1]
            a[1] += d / a[0]
            a[2] += d * (v - a[1])

    # --- setting outputs ------------------------------------------------------------------------
    async def _x_set(self, s: dict, env: dict[str, float], at_end: bool = False) -> None:
        o = self.outs[s["id"]]
        text = s["value"]
        if o.kind == "light":
            parts = self._light(o, text, env)
            self.doing = f"Setting {o.name} to {text}"
            await self._node({o.parts[k]: v for k, v in parts.items() if k in o.parts}, o, persist=True)
            if "level" in parts:
                self.set_values[o.name] = parts["level"]
            return
        to = (1.0 if text == "on" else 0.0) if text in ("on", "off") else self._eval(text, env)
        if o.kind == "switch":
            to = 1.0 if to >= 0.5 else 0.0
        if o.kind in ("airspeed", "fan") and not (o.min or 0.0) <= to <= (self.control.cfg.max_airspeed if o.kind == "airspeed" else 100.0):
            hi = self.control.cfg.max_airspeed if o.kind == "airspeed" else 100.0
            raise self._fail(f"{o.name}: {num_text(round(to, 3))} {o.unit} is outside 0 to {num_text(hi)} {o.unit}.")
        frm = self._now_value(o)
        ramp = s["mode"] != "step" and not at_end and o.kind not in ("switch",)
        d = 0.0
        if ramp and frm is None:
            raise self._fail(f"{o.name}: where it is now is not known, so it can't ramp from there. Set it with a "
                             f"step first (set {o.name} to …).")
        if ramp and frm is not None:
            d = L.seconds(s["dur"], s["dur_unit"]) if s["mode"] == "over" else abs(to - frm) / float(s["rate"])
            if not math.isfinite(d) or d > L.MAX_RAMP_S:
                raise self._fail(f"{o.name}: at this rate the ramp would take longer than 1 h.")
        unit = "°" if o.unit == "°" else f" {o.unit}" if o.unit else ""
        if d <= 0:
            self.doing = f"Setting {o.name} to {num_text(round(to, 3))}{unit}"
            await self._apply(o, to, persist=True)
            self.set_values[o.name] = to
            return
        self.doing = f"Ramping {o.name} to {to:.1f}{unit}"
        t, sent = 0.0, -math.inf
        assert frm is not None
        while t < d - 1e-9:
            dt = await self._tick()
            if self.paused:  # nothing is applied while paused, not even the ramp's first value
                await self._gate()
                continue
            t += dt
            v = frm + (to - frm) * min(1.0, t / d)
            if o.node and t - sent < RAMP_SEND_S and t < d - 1e-9:
                continue
            sent = t
            await self._apply(o, v, persist=t >= d - 1e-9)
            self.set_values[o.name] = v
        if self.set_values.get(o.name) != to:
            await self._apply(o, to, persist=True)
            self.set_values[o.name] = to

    def _now_value(self, o: L.Out) -> float | None:
        c = self.control
        if o.kind == "airspeed":
            return c.target if c.mode == "airspeed" else (c.airspeed_now() or 0.0)
        if o.kind == "fan":
            return c.manual if c.mode == "manual" else c.output
        return self.outputs.shown_value(o.key)  # set here, else as the node reports it (a motor's in %)

    def _light(self, o: L.Out, text: str, env: dict[str, float]) -> dict[str, float]:
        if text == "off":
            return {"level": 0.0}
        if text == "on":
            return {"level": 100.0}
        word = text.split()[0]
        if word in L.COLOURS:
            hue, sat = L.COLOURS[word]
            rest = text[len(word):].strip()
            return {"hue": float(hue), "sat": float(sat), "level": self._eval(rest, env) if rest else 100.0}
        return {"level": self._eval(text, env)}

    async def _apply(self, o: L.Out, v: float, persist: bool) -> None:
        c = self.control
        try:
            if o.kind == "airspeed":
                if c.mode == "manual":
                    c.set_mode("airspeed")  # bumpless: from the airspeed there is now
                elif c.mode == "stopped":
                    c.set_target(v)
                    c.start("airspeed")
                c.set_target(v)
                c.sequence_owner = self.active["name"] if self.active else None
                self._exp = ("airspeed", c.target, c.manual)
            elif o.kind == "fan":
                if c.mode == "airspeed":
                    c.set_mode("manual")  # bumpless: from the power there is now
                c.set_manual(v)
                if c.mode == "stopped":
                    c.start("manual")
                c.sequence_owner = self.active["name"] if self.active else None
                self._exp = ("manual", c.target, c.manual)
            else:
                await self._node({o.key: v}, o, persist)
        except ValueError as e:
            raise self._fail(str(e)) from e

    async def _node(self, values: dict[str, float], o: L.Out, persist: bool) -> None:
        try:
            await asyncio.wait_for(self.outputs.set(values, persist=persist, strict=True), NODE_TIMEOUT_S)
        except OutputError as e:
            raise self._fail(f"{o.name}: {e.message}") from e
        except TimeoutError as e:
            raise self._fail(f"{o.name}: the node “{o.node_name}” does not answer.") from e
        if o.role == "aoa":
            v = next(iter(values.values()))
            self.aoa_follows(v, persist)
            self._aoa_unsaved = None if persist else v

    def _var_units(self, prog: dict) -> dict[str, str]:
        """A loop variable's unit: that of the output it is set to directly (set airspeed to v)."""
        units: dict[str, str] = {}
        for s in L.walk(prog["body"]):
            if s["t"] == "set" and s["id"] in self.outs:
                units.setdefault(s["value"], self.outs[s["id"]].unit)
        return {s["var"]: units.get(s["var"], "") for s in L.walk(prog["body"]) if s["t"] == "for"}

    # --- the end --------------------------------------------------------------------------------
    async def _finish(self, outcome: str, message: str, line: int | None, takeover: bool = False) -> None:
        """Every end: the fan turns off first, then at end runs (its sets at once; not the
        airspeed or the fan). After a takeover by hand the fan stays as the operator set it: they
        hold it now. Values of a ramp cut short are stored where they are (the AoA too). Whatever
        fails on the way (a node, the disk), the sequence is closed."""
        assert self.active
        takeover = takeover or self._taken_over()  # also when a failure was noticed first
        self._ending = True
        self._end_req = None
        self.paused = False
        c = self.control
        try:
            if c.mode != "stopped" and not takeover:
                c.stop("sequence_end")  # which also sets the motors to 0 %
            c.sequence_owner = None
            self.outputs.stop_motors("sequence_end")  # every end, a takeover too: it was about the fan (D64)
            self.doing = "Ending" if takeover else "Ending: the fan turns off"
            for s in self.active["program"]["at_end"]:
                o = self.outs.get(s["id"])
                if s["t"] != "set" or o is None or o.kind in ("airspeed", "fan", "motor"):
                    continue
                try:
                    self._at(s)
                    self.doing = "Running at end"
                    await self._x_set(s, {}, at_end=True)
                except _End as e:
                    message = (message + " " if message else "") + f"At end, line {s['line']}: {e.message}"
                    if outcome == "finished":
                        outcome, line = "failed", s["line"]
                except Exception as e:  # noqa: BLE001 - the other lines of at end still run
                    log.exception("at end failed")
                    message = (message + " " if message else "") + f"At end, line {s['line']}: {e}"
                    if outcome == "finished":
                        outcome, line = "failed", s["line"]
            with contextlib.suppress(Exception):
                self.outputs.save()
            if self._aoa_unsaved is not None:
                with contextlib.suppress(Exception):
                    self.aoa_follows(self._aoa_unsaved, True)
                self._aoa_unsaved = None
        finally:
            self._close(outcome, message, line)

    def _close(self, outcome: str, message: str, line: int | None) -> None:
        a = self.active
        if not a:
            return
        data = {"id": a["id"], "name": a["name"], "outcome": outcome, "message": message, "line": line,
                "run_id": a["run_id"]}
        try:
            self.db.event("sequence.step", {"sequence": None, "step": None})
            self.db.event("sequence.ended", data)
            self._last_run(a["id"], {"run_id": a["run_id"], "started": a["started"], "ended": now_us(),
                                     "outcome": outcome, "message": message, "line": line})
            ended = self.runs.end(a["run_id"])  # its own run only, not one the operator started meanwhile
            if ended:
                self.events("run.ended", {"id": ended["id"]})
        finally:
            self.active = None
            self.task = None
            self.cur = None
            self.loops = []
            self.paused = False
            self._cap = None
            self._ending = False
            with contextlib.suppress(Exception):
                self.events("sequence.ended", data)

    async def shutdown(self) -> None:
        await self.stop("The control software stopped.")

    # --- results --------------------------------------------------------------------------------
    @staticmethod
    def _columns(rows: list[dict]) -> list[dict]:
        """The columns of a table: its loop variables, the values set and the channels, each
        with a key no other column has (a loop variable called airspeed is `airspeed_loop`,
        beside the measured `airspeed`) and its name as written."""
        found: dict[tuple[str, str], str] = {}
        for r in rows:
            for group in ("vars", "set", "values"):
                units = (r.get("units") or {}).get(group) or {}
                for k in r.get(group) or {}:
                    found.setdefault((group, k), units.get(k, ""))
        order = {"values": 0, "vars": 1, "set": 2}  # the measured channels keep their names
        taken: set[str] = set()

        def clash(k: str, values: bool) -> bool:
            """A channel's column comes with its _std and _n columns in the CSV: none may be taken."""
            return k in taken or (values and (f"{k}_std" in taken or f"{k}_n" in taken))

        cols = []
        for (group, name), unit in sorted(found.items(), key=lambda x: order[x[0][0]]):
            key = {"vars": name, "set": f"set_{name}", "values": name}[group]
            if group == "vars" and clash(key, False):
                key = f"{name}_loop"
            base, i = key, 2
            while clash(key, group == "values"):
                key, i = f"{base}_{i}", i + 1
            taken |= {key, f"{key}_std", f"{key}_n"} if group == "values" else {key}
            cols.append({"key": key, "name": name, "group": group, "unit": unit})
        show = {"vars": 0, "set": 1, "values": 2}
        return sorted(cols, key=lambda c: show[c["group"]])

    def _rows(self, run_id: int) -> list[Any]:
        return self.db.query("SELECT * FROM results WHERE run_id=? ORDER BY id", (run_id,))

    def results(self, run_id: int) -> dict:
        """A run's results tables: each with its columns (loop variables, the values set, the
        channels' means) and its rows."""
        rows = self._rows(run_id)
        run = self.runs.get(run_id)
        if not rows and not run:
            raise SequenceError("not_found", "There is no such run.")
        tables: dict[str, list[dict]] = {}
        for r in rows:
            tables.setdefault(r["tbl"], []).append({"id": r["id"], **json.loads(r["row"])})
        first = rows[0] if rows else None
        return {"run": {k: run[k] for k in ("id", "name", "t0", "t1")} if run else None,
                "sequence": {"id": first["sequence_id"], "name": first["sequence"]} if first else None,
                "tables": [{"name": name, "columns": self._columns(rs), "rows": rs} for name, rs in tables.items()]}

    def result_runs(self, seq_id: int | None) -> list[dict]:
        """The runs that have results (of one sequence, or all), newest first."""
        where, args = ("WHERE sequence_id=?", (seq_id,)) if seq_id is not None else ("", ())
        rows = self.db.query(f"SELECT run_id, sequence_id, sequence, tbl, COUNT(*) AS n, MIN(t) AS t0, MAX(t) AS t1 "
                             f"FROM results {where} GROUP BY run_id, tbl ORDER BY MAX(id) DESC", args)
        runs: dict[int, dict] = {}
        for r in rows:
            e = runs.get(r["run_id"])
            if e is None:
                run = self.runs.get(r["run_id"]) if r["run_id"] is not None else None
                e = runs[r["run_id"]] = {"run_id": r["run_id"], "run": run["name"] if run else None,
                                         "sequence_id": r["sequence_id"], "sequence": r["sequence"],
                                         "t0": run["t0"] if run else r["t0"], "t1": run["t1"] if run else r["t1"],
                                         "tables": []}
            e["tables"].append({"name": r["tbl"], "rows": r["n"]})
        return sorted(runs.values(), key=lambda e: e["t0"] or 0, reverse=True)

    def export_csv(self, run_id: int, table: str) -> tuple[str, str]:
        """One results table as CSV for MATLAB: a line of names, a line of units, one row per
        capture; t in s from the start of the run, each channel's mean, its _std and its _n (the
        number of samples)."""
        rows = [r for r in self._rows(run_id) if r["tbl"] == table]
        if not rows:
            raise SequenceError("not_found", "There is no such results table.")
        data = [json.loads(r["row"]) for r in rows]
        run = self.runs.get(run_id)
        start = run["t0"] if run else data[0]["t"]
        cols = self._columns(data)
        header, units, getters = ["t"], ["s"], [lambda d: (d["t"] - start) / US]
        for c in cols:
            group, name = c["group"], c["name"]
            if group == "values":
                header += [c["key"], f"{c['key']}_std", f"{c['key']}_n"]
                units += [c["unit"], c["unit"], ""]
                getters += [lambda d, n=name, i=i: ((d["values"].get(n) or []) + [None] * 3)[i] for i in range(3)]
            else:
                header.append(c["key"])
                units.append(c["unit"])
                getters.append(lambda d, g=group, n=name: d[g].get(n))
        buf = io.StringIO()
        w = csv.writer(buf, lineterminator="\n")
        w.writerow(_matlab_names(header))
        w.writerow([_text_cell(u) for u in units])
        for d in data:
            w.writerow(["" if (v := g(d)) is None else f"{v:.10g}" for g in getters])
        when = datetime.fromtimestamp(start / US).strftime("%Y-%m-%d_%H%M")
        fname = re.sub(r"[^A-Za-z0-9_.-]+", "_", f"{rows[0]['sequence']}_{table}_{when}").strip("_") + ".csv"
        return fname, buf.getvalue()


def _text_cell(text: str) -> str:
    """A text cell a spreadsheet will not read as a formula."""
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


def _matlab_names(names: list[str]) -> list[str]:
    """Column names MATLAB's readtable keeps as they are: letters, digits and _, starting with a
    letter, each once."""
    out: list[str] = []
    for n in names:
        m = re.sub(r"[^A-Za-z0-9_]", "_", n)
        if not m or not m[0].isalpha():
            m = "x" + m
        base, i = m, 2
        while m in out:
            m, i = f"{base}_{i}", i + 1
        out.append(m)
    return out
