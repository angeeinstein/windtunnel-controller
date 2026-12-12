"""REST API (spec backend §11). 🔒 endpoints depend on `admin`."""

from __future__ import annotations

import asyncio
import base64
import csv
import io
import json
import math
import os
import shutil
import socket
import time
from collections.abc import AsyncIterator, Iterator
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi import Path as PathParam
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from . import sequence_lang as seq_lang
from .balance import MAX_MM, BalanceCalibration, BalanceError, Converter, fit_scales, known_load
from .balance import fit as fit_balance
from .calsession import (
    AVERAGE_S,
    MAX_AVERAGE_S,
    MAX_GRAMS,
    MAX_PLAN,
    MAX_SETTLE_S,
    SETTLE_S,
    STEADY_S,
    PlanError,
    SessionError,
    parse_plan,
    robust_stats,
)
from .calsession import HOLD as CAL_HOLD
from .channels import stats_of
from .clock import US, now_us
from .config import AP_ADDRESS
from .control import KI_MAX, KP_MAX, RAMP_MAX, TOLERANCE_MAX
from .derive import Q_MIN_PA
from .export import FAT32_MAX, export_channels, file_name, free_path, fs_type, make_writer, preview, write_csv
from .formula import FormulaError
from .library import KINDS, LibraryError, check_shape, constants_of
from .nodes import NodeError, chip_name
from .outputs import OutputError
from .physics import AirspeedCalibration, fit_polynomial
from .sequences import MAX_CODE, SequenceError
from .system import AgentError, follow_agent_job, normalize_usb
from .tuning import MAX_FAN_TOO_LOW, MIN_MAX_FAN, Tuning, summary
from .units import factor, units_like

if TYPE_CHECKING:
    from .app import Core

router = APIRouter(prefix="/api")


def core(request: Request) -> Core:
    return request.app.state.core


def admin(request: Request) -> None:
    if not request.app.state.core.auth.valid(request.cookies.get("wt_admin")):
        raise HTTPException(403, detail={"code": "admin_required", "message": "This needs the admin PIN."})


def fail(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status, detail={"code": code, "message": message})


ADMIN = [Depends(admin)]


# ---------------------------------------------------------------- state / control
@router.get("/state")
def get_state(request: Request, c: Core = Depends(core)) -> dict:
    return c.ui.snapshot(request.cookies.get("wt_admin"))


# Integers SQLite can hold: larger ones would fail deep in a query with a 500.
MAX_INT = 2**62
Micros = Annotated[int, Query(ge=0, le=MAX_INT)]  # a time in µs since 1970
RowId = Annotated[int, PathParam(ge=1, le=MAX_INT)]


class Body(BaseModel):
    """Every request body: NaN and infinity are refused (JSON parsing accepts them, and a NaN
    passes every comparison-based limit)."""

    model_config = ConfigDict(allow_inf_nan=False)


class StartBody(Body):
    mode: Literal["manual", "airspeed"]


class TargetBody(Body):
    airspeed: float | None = Field(None, ge=0, le=60)
    fan: float | None = Field(None, ge=0, le=100)


class ModeBody(Body):
    mode: Literal["manual", "airspeed"]


@router.post("/control/start")
async def control_start(body: StartBody, c: Core = Depends(core)) -> dict:
    try:
        c.control.start(body.mode)
    except ValueError as e:
        raise fail(409, "cannot_start", str(e)) from e
    return c.control.state_dict()


@router.post("/control/stop")
async def control_stop(c: Core = Depends(core)) -> dict:
    c.control.stop("user")
    return c.control.state_dict()


@router.put("/control/target")
async def control_target(body: TargetBody, c: Core = Depends(core)) -> dict:
    if body.airspeed is not None:
        c.control.set_target(body.airspeed)
        c.db.set_setting("last_target", c.control.target)
    if body.fan is not None:
        c.control.set_manual(body.fan)
        c.db.set_setting("last_manual", c.control.manual)
    return c.control.state_dict()


@router.put("/control/mode")
async def control_mode(body: ModeBody, c: Core = Depends(core)) -> dict:
    try:
        if c.control.mode == "stopped":
            c.db.set_setting("preferred_mode", body.mode)
        else:
            c.control.set_mode(body.mode)
    except ValueError as e:
        raise fail(409, "cannot_switch", str(e)) from e
    return c.control.state_dict()


@router.get("/control/settings")
def controller_settings(c: Core = Depends(core)) -> dict:
    return c.control.settings_dict()


class TunnelModelBody(Body):
    points: list[tuple[float, float, float, float]] = Field(max_length=30)  # [m/s, gain, dead time s, time constant s]


class ControllerBody(Body):
    kp: float | None = Field(None, ge=0, le=KP_MAX)
    ki: float | None = Field(None, ge=0, le=KI_MAX)
    feedforward: bool | None = None
    ramp: float | None = Field(None, gt=0, le=RAMP_MAX)
    max_airspeed: float | None = Field(None, ge=1, le=40)
    tolerance: float | None = Field(None, gt=0, le=TOLERANCE_MAX)
    integ_band: float | None = Field(None, gt=0, le=10)
    operator_timeout_s: float | None = Field(None, ge=0, le=3600)
    structure: Literal["pi", "smith"] | None = None
    gain_table: list[tuple[float, float, float]] | None = Field(None, max_length=30)  # [m/s, kp, ki]; []: kp and ki
    model: TunnelModelBody | None = None


def _tuning_running(c: Core) -> bool:
    return c.tuning_job is not None and c.tuning_job.state == "running"


@router.put("/control/settings", dependencies=ADMIN)
async def put_controller_settings(body: ControllerBody, c: Core = Depends(core)) -> dict:
    if _tuning_running(c):
        raise fail(409, "busy", "The controller tuning is running. Change the settings when it is done.")
    try:
        c.control.update_settings(body.model_dump(exclude_none=True))
    except ValueError as e:
        raise fail(400, "invalid_settings", str(e)) from e
    c.ui.event("controller.changed", c.control.settings_dict())  # every screen shows the same settings
    return c.control.settings_dict()


# ---------------------------------------------------------------- controller tuning (D62)
class TuningBody(Body):
    length: Literal["quick", "standard", "thorough"] = "standard"
    max_fan: float = Field(100.0, gt=0, le=100)
    confirm_empty: bool = False


def _report_row(r: Any) -> dict:
    return {**json.loads(r["data"]), "id": r["id"], "created": r["created"], "applied": bool(r["active"])}


@router.post("/control/tuning", dependencies=ADMIN)
async def start_tuning(body: TuningBody, c: Core = Depends(core)) -> dict:
    """Runs the controller tuning (a job, spec tuning.md). Its result is {"report": id}; nothing is
    changed until the report is applied."""
    if not body.confirm_empty:
        raise fail(400, "confirm_empty", "Confirm that the test section is empty: the fan runs up to the power you "
                                         "allowed, and a model would be measured with it.")
    if body.max_fan < MIN_MAX_FAN:
        raise fail(400, "max_fan_too_low", MAX_FAN_TOO_LOW)
    if _tuning_running(c):
        raise fail(409, "busy", "The controller tuning is already running.")
    if c.control.hold:
        raise fail(409, "busy", f"{c.control.hold} is in progress. Try again when it is done.")
    if c.sequences.engaged:
        raise fail(409, "tunnel_running", "A sequence is running or starting: stop it first.")
    if c.control.mode != "stopped":
        raise fail(409, "tunnel_running", "Stop the fan first: the tuning starts from standstill.")
    if c.control.airspeed_now() is None:
        raise fail(409, "no_airspeed", "No current airspeed reading. Check that the Pitot node is online.")

    async def run(job: Any) -> dict:
        if c.control.mode != "stopped" or c.control.airspeed_now() is None:  # changed since the request
            raise ValueError("The fan was started, or the airspeed reading was lost, before the tuning began.")
        run = c.runs.start(f"Controller tuning {_today()}", meta={"tuning": body.length})
        c.ui.event("run.started", {"id": run["id"], "name": run["name"]})
        tuning: Tuning | None = None

        def progress(p: float, line: str) -> None:  # the phase too, so a reloaded screen knows where it is
            c.jobs.update(job, p, line, meta={"phase": tuning.phase if tuning else None})

        try:
            tuning = Tuning(c.control, progress, body.length, body.max_fan)
            report = await tuning.run()
        finally:
            if c.runs.end(run["id"]):
                c.ui.event("run.ended", {"id": run["id"]})
        report["run_id"] = run["id"]
        cur = c.db.execute("INSERT INTO calibrations(kind,created,active,data) VALUES(?,?,0,?)",
                           ("tuning", now_us(), json.dumps(sanitize(report))))
        c.db.event("tuning.report", {"id": cur.lastrowid, "completed": report["completed"]})
        c.jobs.update(job, line="Done: the report is ready." if report["completed"] else
                      f"Stopped: {report['stopped_reason']} The report keeps what was measured.")
        c.ui.event("tuning.changed", {"id": cur.lastrowid})
        return {"report": cur.lastrowid}

    c.tuning_job = c.jobs.start("tuning", "Controller tuning", run)
    c.tuning_job.meta.update({"length": body.length, "phase": None})
    return c.tuning_job.as_dict()


@router.get("/control/tuning")
def tuning_reports(c: Core = Depends(core)) -> dict:
    rows = c.db.query("SELECT * FROM calibrations WHERE kind='tuning' ORDER BY id DESC")
    out = []
    for r in rows:
        rep = _report_row(r)
        out.append({"id": rep["id"], "created": rep["created"], "length": rep["length"], "completed": rep["completed"],
                    "applied": rep["applied"], "summary": summary(rep)})
    return {"reports": out}


def _tuning_report(c: Core, report_id: int) -> dict:
    rows = c.db.query("SELECT * FROM calibrations WHERE kind='tuning' AND id=?", (report_id,))
    if not rows:
        raise fail(404, "not_found", "There is no such tuning report.")
    return _report_row(rows[0])


@router.get("/control/tuning/{report_id}")
def tuning_report(report_id: RowId, c: Core = Depends(core)) -> dict:
    return _tuning_report(c, report_id)


@router.post("/control/tuning/{report_id}/apply", dependencies=ADMIN)
async def apply_tuning(report_id: RowId, c: Core = Depends(core)) -> dict:
    """Uses the report's recommendation: structure, Kp/Ki, gain table, model, the fan curve as the
    feedforward table, tolerance and ramp. Returns the new controller settings."""
    rep = _tuning_report(c, report_id)
    if _tuning_running(c):
        raise fail(409, "busy", "The controller tuning is running. Apply a report when it is done.")
    if not rep.get("recommendation"):
        raise fail(409, "no_recommendation", "This run was stopped before it measured enough for a recommendation.")
    if (c.db.get_setting("pwm_linearisation_changed") or 0) > rep["created"]:
        raise fail(409, "fan_curve_outdated", "The output correction (Measure output voltage) was changed after this "
                                              "tuning, so its fan curve no longer fits. Run the tuning again.")
    curve = [(u, v) for u, v in (rep["fan_curve"].get("up", []) + rep["fan_curve"].get("down", []))]
    by_fan: dict[float, list[float]] = {}
    for u, v in curve:
        by_fan.setdefault(u, []).append(v)
    try:
        c.control.apply_tuning(rep["recommendation"], [(u, sum(vs) / len(vs)) for u, vs in sorted(by_fan.items())],
                               rep["created"])
    except ValueError as e:
        raise fail(409, "cannot_apply", str(e)) from e
    c.db.atomic([("UPDATE calibrations SET active=0 WHERE kind='tuning'", ()),
                 ("UPDATE calibrations SET active=1 WHERE id=?", (report_id,))])
    c.ui.event("controller.changed", c.control.settings_dict())
    c.ui.event("tuning.changed", {"id": report_id})
    return c.control.settings_dict()


# ---------------------------------------------------------------- fan curve and output voltage
@router.get("/control/fan")
def fan_info(c: Core = Depends(core)) -> dict:
    return c.control.fan_info()


class LinearisationBody(Body):
    points: list[tuple[float, float]] | None = Field(None, min_length=2, max_length=20)  # (fan %, volts); None: off


@router.put("/control/linearisation", dependencies=ADMIN)
async def put_linearisation(body: LinearisationBody, c: Core = Depends(core)) -> dict:
    if _tuning_running(c):  # its fan curve is measured in % of the output as corrected now
        raise fail(409, "busy", "The controller tuning is running. Change the output correction when it is done.")
    if body.points and any(not (0 < u <= 100 and 0 <= v <= 10.5) for u, v in body.points):
        raise fail(400, "invalid_points", "Fan power must be 1–100 % and the voltage 0–10.5 V.")
    try:
        c.control.set_linearisation(body.points)
    except ValueError as e:
        raise fail(400, "invalid_points", str(e)) from e
    return c.control.fan_info()


# ---------------------------------------------------------------- data
@router.get("/channels")
async def channels(c: Core = Depends(core)) -> list[dict]:  # in the event loop: no channel changes meanwhile
    return [ch.meta() for ch in c.store.channels.values()]


MAX_HISTORY_CHANNELS = 32  # as many as a client may subscribe to live (ui_hub.MAX_SUBSCRIPTIONS)


@router.get("/history")
def history(ch: str, t0: Micros, t1: Micros, points: int = Query(1500, ge=10, le=10000), c: Core = Depends(core)) -> dict:
    out: dict[str, list] = {}
    for key in [k for k in ch.split(",") if k][:MAX_HISTORY_CHANNELS]:
        start = c.store.buffer_start(key)
        if start is not None and t0 >= start:
            out[key] = _bucket(c.store.range(key, t0, t1, from_thread=True), t0, t1, points)  # runs in the threadpool
        else:
            out[key] = [list(r) for r in c.db.history(key, t0, t1, points)]
    return {"t0": t0, "t1": t1, "series": out}


MAX_MARKS = 500


@router.get("/marks")
def marks(t0: Micros, t1: Micros, c: Core = Depends(core)) -> dict:
    """The sequences' marks (`mark "…"` lines, events sequence.mark) in [t0, t1], for the plots:
    [{t, text, sequence}], the last MAX_MARKS of them; `from`: where the list is complete (t0, or
    the first mark returned when older ones were left out)."""
    evs = c.db.latest_events("sequence.mark", t0, t1, MAX_MARKS + 1)
    cut = len(evs) > MAX_MARKS
    evs = evs[-MAX_MARKS:]
    return {"marks": [{"t": e["t"], "text": str(e["data"].get("text", "")), "sequence": e["data"].get("sequence")}
                      for e in evs],
            "from": evs[0]["t"] if cut else t0}


@router.get("/stats")
async def stats(ch: str, t0: Micros, t1: Micros, c: Core = Depends(core)) -> dict:
    """Exact statistics of every sample in [t0, t1] (the plots only hold bucket means for older
    data, whose spread is far smaller than the samples' own)."""
    keys = [k for k in ch.split(",") if k][:MAX_HISTORY_CHANNELS]

    def compute() -> dict:
        c.writer.flush()  # include the samples still on their way to the database
        out = {}
        for key in keys:
            start = c.store.buffer_start(key)
            if start is not None and t0 >= start:
                st = stats_of(c.store.range(key, t0, t1, from_thread=True), (t1 - t0) / US)
                out[key] = {"n": st.n, "mean": st.mean, "sd": st.sd, "min": st.min, "max": st.max}
            else:
                out[key] = c.db.stats(key, t0, t1)
        return out

    return {"t0": t0, "t1": t1, "stats": await asyncio.to_thread(compute)}


def _bucket(rows: list, t0: int, t1: int, points: int) -> list:
    if len(rows) <= points:
        return [[t, v, v, v] for t, v, st in rows if v is not None and st in (0, 1)]
    width = max(1, (t1 - t0) // points)
    out: list = []
    cur, acc = None, []
    for t, v, st in rows:
        if v is None or st not in (0, 1):
            continue
        b = (t - t0) // width
        if b != cur and acc:
            out.append([t0 + cur * width + width // 2, min(acc), sum(acc) / len(acc), max(acc)])  # type: ignore[operator]
            acc = []
        cur = b
        acc.append(v)
    if acc and cur is not None:
        out.append([t0 + cur * width + width // 2, min(acc), sum(acc) / len(acc), max(acc)])
    return out


@router.get("/storage")
def storage(c: Core = Depends(core)) -> dict:
    du = shutil.disk_usage(c.settings.data_dir)
    first, last = c.db.data_span()
    return {"db_bytes": c.db.size_bytes(), "disk_total": du.total, "disk_free": du.free, "first": first, "last": last,
            "idle_compaction": c.writer.idle, "dropped": c.writer.dropped}


@router.get("/overview")
def overview(t0: Micros, t1: Micros, points: int = Query(800, ge=50, le=4000), c: Core = Depends(core)) -> dict:
    """Airspeed over a long range for the Data timeline."""
    return {"airspeed": [list(r) for r in c.db.history("airspeed", t0, t1, points)]}


# ---------------------------------------------------------------- runs
class RunBody(Body):
    name: str = Field(min_length=1, max_length=120)
    notes: str = Field("", max_length=4000)
    t0: int | None = Field(None, ge=0, le=MAX_INT)
    t1: int | None = Field(None, ge=0, le=MAX_INT)


class RunPatch(Body):
    name: str | None = Field(None, min_length=1, max_length=120)
    notes: str | None = Field(None, max_length=4000)
    keep: bool | None = None


@router.get("/runs")
def runs(c: Core = Depends(core)) -> list[dict]:
    return c.runs.list()


@router.post("/runs")
async def create_run(body: RunBody, c: Core = Depends(core)) -> dict:
    if body.t0 is not None and body.t1 is not None:
        try:
            return c.runs.create(body.name, body.t0, body.t1, body.notes)
        except ValueError as e:
            raise fail(400, "invalid_range", str(e)) from e
    run = c.runs.start(body.name, body.notes)
    c.ui.event("run.started", {"id": run["id"], "name": run["name"]})
    return run


@router.post("/runs/end")
async def end_run(c: Core = Depends(core)) -> dict:
    r = c.runs.end()
    c.ui.event("run.ended", {"id": r["id"] if r else None})
    return {"ended": r}


@router.patch("/runs/{run_id}")
async def patch_run(run_id: RowId, body: RunPatch, c: Core = Depends(core)) -> dict:
    r = c.runs.update(run_id, body.name, body.notes, body.keep)
    if not r:
        raise fail(404, "not_found", "No such run")
    return r


@router.delete("/runs/{run_id}")
async def delete_run(run_id: RowId, c: Core = Depends(core)) -> dict:
    c.runs.delete(run_id)
    return {}


# ---------------------------------------------------------------- constants / formulas
@router.get("/constants")
def constants(c: Core = Depends(core)) -> dict:
    return c.deriver.constants_dict()


class ShapeBody(Body):
    """An airfoil's section shape, for drawings: a NACA code, or coordinates (library.check_shape)."""
    kind: Literal["naca", "points"]
    code: str | None = Field(None, max_length=5)
    name: str | None = Field(None, max_length=60)
    points: list[tuple[float, float]] | None = Field(None, max_length=400)


class ConstantsBody(Body):
    model: str | None = Field(None, max_length=120)
    model_tag: str | None = Field(None, max_length=20)  # a library number: sets the model from the library
    kind: Literal["airfoil", "other"] | None = None
    shape: ShapeBody | None = None
    aoa: float | None = Field(None, ge=-90, le=90)
    chord: float | None = Field(None, gt=0, le=5)
    span: float | None = Field(None, ge=0, le=5)
    pivot: float | None = Field(None, ge=0, le=5)
    area: float | None = Field(None, ge=0, le=10)
    ref_offset: float | None = Field(None, ge=-5, le=5)
    p_amb: float | None = Field(None, ge=500, le=1200)
    t_air: float | None = Field(None, ge=-30, le=70)  # °C: the air temperature while no sensor gives it


MODEL_FIELDS = ("model", "kind", "shape", "chord", "span", "pivot", "area", "ref_offset")
BODY_FIELDS = ("kind", "shape", "chord", "span", "pivot", "area", "ref_offset")  # what the model physically is


def _swapped(old: dict, new: dict) -> bool:
    """Whether a different model is now mounted (it weighs differently: tare). Another library
    number for a library model, or other dimensions or section; not a rename, and not adding the
    mounted model to the library."""
    if old.get("model_tag") and new.get("model_tag") and old["model_tag"] != new["model_tag"]:
        return True
    return any(old.get(k) != new.get(k) for k in BODY_FIELDS)


@router.patch("/constants")
async def patch_constants(body: ConstantsBody, c: Core = Depends(core)) -> dict:
    values = body.model_dump(exclude_none=True)
    if values.get("model_tag"):
        row = c.library.by_tag(values["model_tag"])
        if row is None:
            raise fail(404, "unknown_model", f"There is no model number {values['model_tag']} in the library.")
        values.update(constants_of(row))
    elif any(k in values for k in MODEL_FIELDS):
        values["model_tag"] = ""  # own values: no longer the library's model
        if "shape" in values:
            try:
                values["shape"] = check_shape(values["shape"])
            except LibraryError as e:
                raise fail(400, "invalid_shape", str(e)) from e
    if any(k in values for k in MODEL_FIELDS):
        # The model as it will be must have what its kind needs (as the library checks it).
        m = {**c.deriver.constants, **values}
        if m["kind"] == "airfoil":
            if m["span"] <= 0:
                raise fail(400, "invalid_model", "An airfoil needs a span more than 0.")
            if m["pivot"] > m["chord"]:
                raise fail(400, "invalid_pivot", f"The rod ({m['pivot'] * 1000:.1f} mm from the leading edge) would be behind "
                           f"the trailing edge (chord {m['chord'] * 1000:.1f} mm). Change the rod position first.")
        else:
            if m["area"] <= 0:
                raise fail(400, "invalid_model", "Another model needs a reference area more than 0.")
            values.update({"span": 0.0, "pivot": 0.0, "shape": {}})  # an airfoil's dimensions do not apply
    try:
        c.deriver.check_typed_in(values)
    except FormulaError as e:
        raise fail(409, "holding_airspeed", str(e)) from e
    aoa_out = c.outputs.role("aoa") if "aoa" in values else None
    if aoa_out:  # the AoA has a servo (D57): once all else is checked it moves there; a refused angle is not stored
        try:
            await c.outputs.set({aoa_out["key"]: float(values["aoa"])})
        except OutputError as e:
            raise fail(400, e.code, e.message) from e
    before = dict(c.deriver.constants)
    c.deriver.set_constants(values)
    if _swapped(before, c.deriver.constants):
        c.deriver.set_tare_needed(True)
    c.sync_plant()
    c.ui.event("constants.changed", c.deriver.constants_dict())  # other screens show what the formulas use
    return c.deriver.constants_dict()


class ModelBody(Body):
    tag: str = Field(min_length=1, max_length=20)
    kind: Literal["airfoil", "other"]
    name: str = Field(min_length=1, max_length=120)
    shape: ShapeBody | None = None
    chord: float = Field(gt=0, le=5)  # an airfoil's chord; another model's reference length
    span: float = Field(0.0, ge=0, le=5)
    pivot: float = Field(0.0, ge=0, le=5)
    area: float = Field(0.0, ge=0, le=10)
    ref_offset: float = Field(0.0, ge=-5, le=5)
    note: str = Field("", max_length=500)


def _models(c: Core) -> dict:
    return {"models": c.library.list(), "next_tag": c.library.next_tag(), "kinds": list(KINDS)}


def _follow_library(c: Core, row: dict | None, old_tag: str | None = None, deleted: bool = False) -> None:
    """The model constants follow a change to the library model that is in the tunnel."""
    current = c.deriver.constants.get("model_tag")
    if row is None or not current or current != (old_tag or row["tag"]):
        return
    c.deriver.set_constants({"model_tag": ""} if deleted else constants_of(row))
    c.sync_plant()
    c.ui.event("constants.changed", c.deriver.constants_dict())


@router.get("/models")
def models(c: Core = Depends(core)) -> dict:
    return _models(c)


@router.post("/models")
async def add_model(body: ModelBody, c: Core = Depends(core)) -> dict:
    try:
        c.library.save(None, body.model_dump())
    except LibraryError as e:
        raise fail(400, "invalid_model", str(e)) from e
    c.ui.event("models.changed", {})
    return _models(c)


@router.put("/models/{model_id}")
async def put_model(model_id: RowId, body: ModelBody, c: Core = Depends(core)) -> dict:
    old = c.library.get(model_id)
    if old is None:
        raise fail(404, "unknown_model", "This model is no longer in the library.")
    try:
        row = c.library.save(model_id, body.model_dump())
    except LibraryError as e:
        raise fail(400, "invalid_model", str(e)) from e
    _follow_library(c, row, old_tag=old["tag"])
    c.ui.event("models.changed", {})
    return _models(c)


@router.delete("/models/{model_id}")
async def delete_model(model_id: RowId, c: Core = Depends(core)) -> dict:
    _follow_library(c, c.library.delete(model_id), deleted=True)
    c.ui.event("models.changed", {})
    return _models(c)


@router.get("/formulas")
def formulas(c: Core = Depends(core)) -> dict:
    return {"formulas": c.deriver.formula_rows(), "names": c.deriver.env_names()}


class FormulaTest(Body):
    key: str | None = Field(None, max_length=200)  # the formula being changed: it cannot use itself
    expression: str = Field(max_length=500)


@router.post("/formulas/test")
async def test_formula(body: FormulaTest, c: Core = Depends(core)) -> dict:
    """The value the formula (written with channel names) gives now, and the unit it gives (D60)."""
    try:
        f, found = c.deriver.check_formula(body.key, body.expression)
    except FormulaError as e:
        return {"ok": False, "error": str(e)}
    # unit None: its inputs are in units of different scale, the person chooses one of `units`
    unit, units = found.unit, units_like(found.unit if found.unit is not None else found.quantity)
    env = dict(c.deriver.constant_env())
    for n in f.names:
        env.setdefault(n, c.store.value(n))  # type: ignore[arg-type]
    # Like the saved formulas: values of the flow or the forces are given only with flow.
    q = c.store.value("q")
    if c.deriver.flow_names() & set(f.names) and q is not None and q < Q_MIN_PA:
        return {"ok": True, "value": None, "unit": unit, "quantity": found.quantity, "show_units": units,
                "note": f"No value without flow: it is given once q is above {Q_MIN_PA:g} Pa."}
    return {"ok": True, "value": f.evaluate(env), "unit": unit, "quantity": found.quantity, "show_units": units}


class FormulaBody(Body):
    name: str = Field(min_length=1, max_length=64)
    label: str = Field(min_length=1, max_length=60)
    unit: str | None = Field(None, max_length=80)  # None: the unit worked out from the formula; "": no unit
    expression: str = Field(min_length=1, max_length=500)
    digits: int = Field(3, ge=0, le=8)


def _save_formula(c: Core, key: str | None, body: FormulaBody) -> dict:
    try:
        key = c.deriver.save_formula(key, body.name, body.label, body.unit, body.expression, body.digits)
    except FormulaError as e:
        raise fail(400, "invalid_formula", str(e)) from e
    c.ui.event("channels.changed", {"key": key})
    return {"key": key, **formulas(c)}


@router.post("/formulas", dependencies=ADMIN)
async def create_formula(body: FormulaBody, c: Core = Depends(core)) -> dict:
    return _save_formula(c, None, body)


@router.put("/formulas/{key}", dependencies=ADMIN)
async def put_formula(key: str, body: FormulaBody, c: Core = Depends(core)) -> dict:
    if key not in c.deriver.formulas:
        raise fail(404, "not_found", f"There is no formula {key}.")
    return _save_formula(c, key, body)


@router.delete("/formulas/{key}", dependencies=ADMIN)
async def delete_formula(key: str, c: Core = Depends(core)) -> dict:
    try:
        c.deriver.delete_formula(key)
    except FormulaError as e:
        raise fail(400, "in_use", str(e)) from e
    c.ui.event("channels.changed", {"key": key})
    return formulas(c)


# ---------------------------------------------------------------- calibration
@router.get("/calibrations")
def calibrations(c: Core = Depends(core)) -> dict:
    from dataclasses import asdict
    rows = c.db.query("SELECT id,kind,created,active FROM calibrations ORDER BY id DESC LIMIT 50")
    bal = c.deriver.bal_cal
    return {"airspeed": asdict(c.deriver.air_cal), "balance": asdict(bal) if bal else None,
            "balance_state": c.deriver.balance_state(), "history": [dict(r) for r in rows], "sources": c.deriver.sources}


STILL_AIR_MS = 1.5  # m/s: above this 2 s mean the air is not still
STILL_AIR_FIRST_MS = 3.0  # before the first zero: the sensor's offset alone may read this much


def _require_still(c: Core) -> None:
    if c.control.hold:
        raise fail(409, "busy", f"{c.control.hold} is already in progress.")
    if c.control.mode != "stopped":
        raise fail(409, "fan_running", "Stop the fan first and wait for still air.")
    if c.control.motors_running():
        raise fail(409, "motor_running", "Set the motors to 0 % first and wait for still air.")
    # The 2 s mean. Before the first zero the limit is well above what the sensor's zero offset
    # alone can read (its offset can reach ~2 m/s), so that zero is not refused; after it, air
    # still coasting at 2-3 m/s must not be taken as zero or tare. Reversed tubing reads flow as
    # negative: hence abs.
    v = c.store.stats("airspeed", 2.0).mean
    limit = STILL_AIR_MS if c.deriver.air_cal.zero_offset != 0.0 else STILL_AIR_FIRST_MS
    if v is not None and abs(v) > limit:
        raise fail(409, "flow", "There is still flow in the tunnel. Wait until the air is still.")


async def _still_air_window(c: Core, what: str, seconds: float = 2.0) -> None:
    """Hold the fan off while still-air readings are taken; the readings are the last `seconds`."""
    _require_still(c)
    if c.control.hold:
        raise fail(409, "busy", f"{c.control.hold} is in progress. Try again when it is done.")
    c.control.hold = what
    try:
        await asyncio.sleep(seconds)
    finally:
        if c.control.hold == what:  # only its own hold
            c.control.hold = None
    # Belt and braces: the hold blocks starts, but a stop/start from elsewhere must not slip through.
    if c.control.mode != "stopped" or c.control.motors_running():
        raise fail(409, "fan_running", "The fan or a motor was started during the measurement. Nothing was saved.")


def _pitot_stats(c: Core, seconds: float) -> tuple[float | None, float | None, int]:
    """Mean, standard deviation and count of the pitot pressure in Pa (its channel may be a scaled
    sensor in another pressure unit, D60)."""
    key = c.deriver.sources["dp"]
    if not key or key not in c.store.channels:
        raise fail(409, "no_source", "No pitot pressure is chosen. Choose one on the Channels screen (Airspeed).")
    st = c.store.stats(key, seconds)
    k = factor(c.store.channels[key].unit, "Pa")
    return (None if st.mean is None else st.mean * k), (None if st.sd is None else st.sd * k), st.n


@router.post("/calibration/zero-airspeed")
async def zero_airspeed(c: Core = Depends(core)) -> dict:
    await _still_air_window(c, "Zeroing the airspeed")
    mean, _, n = _pitot_stats(c, 2.0)
    if not n:
        raise fail(409, "no_data", "No pitot data. Check the Pitot node.")
    from dataclasses import asdict
    cal = asdict(c.deriver.air_cal)
    cal["zero_offset"] = mean  # reading at zero flow
    c.deriver.save_calibration("airspeed", cal, fitted=False)
    c.ui.event("calibration.changed", {"kind": "airspeed"})
    return {"zero_offset": cal["zero_offset"]}


def _cell_means(c: Core, seconds: float) -> dict[str, dict[str, float]]:
    """Each load cell's reading (by its id) over the last `seconds`: robust (D67), outliers left out."""
    if c.deriver.balance_state() == "none":
        raise fail(409, "no_cells", "A cell of the force balance has no channel. Choose one in the balance setup.")
    out: dict[str, dict[str, float]] = {}
    t1 = now_us()
    for cell in c.deriver.balance.cells:
        st = robust_stats(c.store.range(cell.channel, t1 - int(seconds * US), t1))  # type: ignore[arg-type]
        if st is None:
            raise fail(409, "no_data", f"No data from the load cell {cell.label or cell.id}. Check the force-balance node.")
        out[cell.id] = st
    return out


def _balance_changed(c: Core) -> dict:
    out = c.deriver.balance_dict()
    c.ui.event("balance.changed", out)
    c.ui.event("calibration.changed", {"kind": "balance"})
    return out


@router.post("/calibration/tare-balance")
async def tare_balance(c: Core = Depends(core)) -> dict:
    """The balance's zero: each cell's reading with nothing on the model, in still air."""
    if c.deriver.balance_state() == "none":
        raise fail(409, "no_cells", "A cell of the force balance has no channel. Choose one in the balance setup.")
    await _still_air_window(c, "Zeroing the balance")
    zero = {cell: m["mean"] for cell, m in _cell_means(c, 2.0).items()}
    c.deriver.set_balance_zero(zero)
    _balance_changed(c)
    c.ui.event("constants.changed", c.deriver.constants_dict())  # the Model screen's tare request is done
    return {"zero": zero}


Mm = Annotated[float, Field(ge=-MAX_MM, le=MAX_MM)]
Point = tuple[Mm, Mm, Mm]  # mm, balance frame


class CaptureBody(Body):
    seconds: float = Field(5.0, ge=1, le=30)


@router.post("/calibration/capture", dependencies=ADMIN)
async def capture(body: CaptureBody, c: Core = Depends(core)) -> dict:
    """The pitot pressure averaged over `seconds`, for the airspeed calibration (the balance's
    captures belong to its calibration session, /balance/calibration)."""
    await asyncio.sleep(body.seconds)
    mean, sd, n = _pitot_stats(c, body.seconds)
    if not n:
        raise fail(409, "no_data", "No data from the sensor")
    return {"mean": mean, "sd": sd, "n": n, "sensors": c.deriver.sensors("airspeed")}


def _same_sensors(c: Core, kind: str, sensors: str) -> None:
    """Refuses a fit to points captured with other sensors than the ones chosen now (D60)."""
    if sensors != c.deriver.sensors(kind):
        raise fail(409, "sensors_changed", "The sensors were changed after the points were captured. "
                   "Start the calibration again.")


# ---------------------------------------------------------------- the balance's weight calibration (D67)
class CalStart(Body):
    # matrix: the full calibration (every load, from enough cases to part them); scales: the quick
    # one (the geometry kept, each cell's scale measured); check: known loads read with the
    # calibration in use, nothing fitted (e.g. after mounting the balance elsewhere)
    method: Literal["matrix", "scales", "check"]
    standing: Literal["up", "down"]  # the platform during the calibration (sets which way a weight pulls)
    settle_s: float = Field(SETTLE_S, ge=0, le=MAX_SETTLE_S)
    average_s: float = Field(AVERAGE_S, ge=1, le=MAX_AVERAGE_S)
    # a load plan from a CSV file (name, direction, grams, x_mm, y_mm, z_mm) instead of the
    # preset's, `offset` (mm) added to every point; checked before anything changes
    csv: str | None = Field(None, max_length=200_000)
    offset: Point = (0.0, 0.0, 0.0)
    # a calibration in progress with readings not saved is replaced only when this says so
    replace: bool = False


class CalSettings(Body):
    standing: Literal["up", "down"] | None = None
    settle_s: float | None = Field(None, ge=0, le=MAX_SETTLE_S)
    average_s: float | None = Field(None, ge=1, le=MAX_AVERAGE_S)


class CalLoad(Body):
    """A known load on the balance: a weight ("down") or a pull over a pulley along ±x or ±y, of
    `grams`, acting at `point`."""
    name: str = Field("", max_length=40)
    plan: int | None = Field(None, ge=0, le=MAX_PLAN)  # its place in the plan, when it is one of it
    grams: float = Field(gt=0, le=MAX_GRAMS)
    dir: Literal["+x", "-x", "+y", "-y", "down"]
    point: Point


class CalCapture(Body):
    kind: Literal["zero", "load"]
    load: CalLoad | None = None


class CalFit(Body):
    save: bool = False  # False: only fit, to show the result before it is saved
    note: str = Field("", max_length=500)


def _session_error(e: SessionError) -> HTTPException:
    return fail(409, "calibration", str(e))


# All of them run on the event loop: the session and its capture task live there.
@router.get("/balance/calibration")
async def get_balance_calibration(c: Core = Depends(core)) -> dict:
    """The weight calibration in progress (kept on the Pi): its settings, plan, load cases with
    their flags, what to capture next and the capture running; {session: null} without one."""
    return c.balcal.view()


@router.post("/balance/calibration", dependencies=ADMIN)
async def start_balance_calibration(body: CalStart, c: Core = Depends(core)) -> dict:
    """Starts a new weight calibration. One in progress with readings that were not saved is
    replaced only with `replace` (its readings are lost); answers `warnings` about the plan file."""
    if c.deriver.balance_state() == "none":
        raise fail(409, "no_cells", "A cell of the force balance has no channel. Choose one in the balance setup.")
    plan, warnings = None, []
    if body.csv is not None:
        try:
            plan, warnings = parse_plan(body.csv, list(body.offset))
        except PlanError as e:
            raise fail(400, "bad_plan", f"The plan file cannot be used: {e}") from e
    try:
        c.balcal.start(body.method, body.standing, body.settle_s, body.average_s, body.replace, plan,
                       list(body.offset) if plan is not None else None)
    except SessionError as e:
        raise _session_error(e) from e
    return {**c.balcal.view(), "warnings": warnings}


@router.patch("/balance/calibration", dependencies=ADMIN)
async def balance_calibration_settings(body: CalSettings, c: Core = Depends(core)) -> dict:
    try:
        c.balcal.settings(body.standing, body.settle_s, body.average_s)
    except SessionError as e:
        raise _session_error(e) from e
    return c.balcal.view()


@router.post("/balance/calibration/capture", dependencies=ADMIN)
async def balance_calibration_capture(body: CalCapture, c: Core = Depends(core)) -> dict:
    """Starts a capture: the settling time, then the averaging time, with the fan held off. It
    runs on after this answers; event balance.calibration follows it."""
    _require_still(c)
    if c.control.hold:
        raise fail(409, "busy", f"{c.control.hold} is in progress. Try again when it is done.")
    if c.control.mode != "stopped" or c.control.motors_running():
        raise fail(409, "fan_running", "Stop the fan and the motors first.")
    c.control.hold = CAL_HOLD
    started = False
    try:
        c.balcal.begin(body.kind, body.load.model_dump() if body.load else None)
        started = True
    except SessionError as e:
        raise _session_error(e) from e
    finally:
        if not started and c.control.hold == CAL_HOLD:  # whatever went wrong, the fan is not left held
            c.control.hold = None
    return c.balcal.view()


@router.post("/balance/calibration/cancel", dependencies=ADMIN)
async def balance_calibration_cancel(c: Core = Depends(core)) -> dict:
    c.balcal.cancel()
    return c.balcal.view()


@router.delete("/balance/calibration/cases/{case_id}", dependencies=ADMIN)
async def balance_calibration_remove(case_id: Annotated[int, PathParam(ge=1)], c: Core = Depends(core)) -> dict:
    """Removes a load case, to capture it again or leave it out."""
    try:
        c.balcal.remove(case_id)
    except SessionError as e:
        raise _session_error(e) from e
    return c.balcal.view()


@router.delete("/balance/calibration", dependencies=ADMIN)
async def balance_calibration_discard(c: Core = Depends(core)) -> dict:
    c.balcal.discard()
    return c.balcal.view()


@router.get("/balance/calibration/steadiness")
async def balance_calibration_steadiness(c: Core = Depends(core)) -> dict:
    """Per cell over the last 5 s: whether it stays put (its drift within twice its noise)."""
    return {"cells": c.balcal.steadiness(), "window_s": STEADY_S}


def _balance_result(c: Core) -> tuple[dict[str, Any], dict[str, Any]]:
    """The fit of the session's complete load cases (or, method check, how far the calibration in
    use reads them off): (what a saved calibration stores, the answer)."""
    s = c.balcal
    if s.data is None:
        raise fail(409, "calibration", "No calibration is started.")
    if s.stale():
        raise fail(409, "sensors_changed", "The balance was set up again since this calibration started. Start a new one.")
    setup = c.deriver.balance
    inputs = [cell.id for cell in setup.cells]
    loads = list(c.deriver.bal.loads)
    method, standing = s.data["method"], s.data["standing"]
    cases = s.complete()
    if not cases:
        raise fail(400, "bad_points", "No complete load case yet: each needs its zero after it.")
    pts = [{"raw": cs["reading"], "grams": cs["grams"], "dir": cs["dir"], "point": cs["point"]} for cs in cases]
    ids = [cs["id"] for cs in cases]
    notes: list[str] = []
    data: dict[str, Any] = {"inputs": inputs, "loads": loads, "method": method, "standing": standing, "frame": "balance",
                            "made_with": setup.channels()}
    try:
        if method == "check":
            conv = c.deriver.bal
            residuals = []
            for p in pts:
                got = conv.about_o([p["raw"][i] for i in inputs])
                known = known_load(p["dir"], p["grams"], p["point"], standing)
                residuals.append([got[k] - known[k] for k in loads])
            load_states = dict(conv.load_states)
        else:
            zero = dict.fromkeys(inputs, 0.0)  # each case's reading has its own zeros removed
            if method == "matrix":
                data["matrix"], residuals = fit_balance(inputs, loads, zero, pts, standing)
            else:
                data["scales"], data["fitted"], residuals, notes = fit_scales(setup, zero, pts, standing)
            load_states = Converter(setup, BalanceCalibration.from_dict({**data, "zero": zero})).load_states
    except BalanceError as e:
        raise fail(400, "bad_points", str(e)) from e
    except (OverflowError, ZeroDivisionError) as e:
        raise fail(400, "bad_points", "These readings are out of range. Capture the load cases again.") from e
    worst = {k: max(abs(r[i]) for r in residuals) for i, k in enumerate(loads)}
    rms = {k: math.sqrt(sum(r[i] ** 2 for r in residuals) / len(residuals)) for i, k in enumerate(loads)}
    data["residuals"] = residuals
    data["points"] = [{"id": cs["id"], "name": cs["name"], "reading": cs["reading"], "grams": cs["grams"], "dir": cs["dir"],
                       "point": cs["point"], "flags": [f["code"] for f in cs["flags"]]} for cs in cases]
    out = {k: data[k] for k in ("method", "inputs", "loads", *(("matrix",) if method == "matrix" else ("scales", "fitted")
                                                                 if method == "scales" else ()))}
    answer = {"ok": True, **out, "case_ids": ids, "residuals": residuals, "worst": worst, "rms": rms,
              "load_states": load_states, "notes": notes}
    return data, answer


@router.post("/balance/calibration/fit", dependencies=ADMIN)
async def balance_calibration_fit(body: CalFit, c: Core = Depends(core)) -> dict:
    """Fits the balance's calibration to the complete load cases (D65, D67): its matrix, or
    (scales) the cells' scales with the geometry kept; check: how far the calibration in use reads
    each case off. save: true stores it, with every reading of the session."""
    data, answer = _balance_result(c)
    if body.save:
        s = c.balcal
        if data["method"] == "check":
            raise fail(400, "bad_points", "A check is not saved: it only shows how the calibration in use reads the loads.")
        if s.data and s.data["saved"]:
            raise fail(409, "calibration", f"This calibration was saved already ({s.data['saved']}).")
        zero = s.last_zero()
        if zero is None:
            raise fail(400, "bad_points", "No zero was captured.")
        when = _today()
        c.deriver.save_calibration("balance", {
            **data, "zero": zero, "session": s.stored(),
            "note": f"{len(data['points'])} known loads" + (f", {body.note}" if body.note else ""), "calibrated": when},
            fitted=True)
        s.mark_saved(when)
        _setup_changed(c)  # the screens' warning to calibrate again goes
        _balance_changed(c)
        c.ui.event("constants.changed", c.deriver.constants_dict())
    return answer


@router.get("/balance/calibration/export.csv")
async def balance_calibration_export(c: Core = Depends(core)) -> Response:
    """Every load case of the calibration in progress as CSV, with how far off the fit reads it."""
    if c.balcal.data is None:
        raise fail(409, "calibration", "No calibration is started.")
    loads = list(c.deriver.bal.loads)
    residuals: dict[int, list[float]] = {}
    try:
        _, answer = _balance_result(c)
        residuals = dict(zip(answer["case_ids"], answer["residuals"], strict=True))
    except HTTPException:
        pass  # not enough cases for a fit yet: the readings alone
    text = c.balcal.export_csv(loads, residuals)
    name = "balance-calibration-" + datetime.now().strftime("%Y-%m-%d_%H%M") + ".csv"
    return Response(text, media_type="text/csv; charset=utf-8", headers={"Content-Disposition": f'attachment; filename="{name}"'})


# ---------------------------------------------------------------- force balance setup (D65)
@router.get("/balance")
def get_balance(c: Core = Depends(core)) -> dict:
    """The balance setup, the presets, what it measures, its state (calibrated, nominal or none),
    the suggested load plan for its calibration, and what keeps it from giving loads."""
    return c.deriver.balance_dict()


class BalanceCellBody(Body):
    id: str = Field(min_length=1, max_length=40)
    label: str = Field("", max_length=60)
    channel: str | None = Field(None, max_length=200)
    dir: Literal["+x", "-x", "+y", "-y", "+z", "-z"]
    point: Point  # a point on its line of action, mm, balance frame
    capacity_kg: float = Field(gt=0, le=10000)
    rated_mv_v: float = Field(1.0, gt=0, le=100)
    gain: Literal[128, 64, 32] = 128
    invert: bool = False


class BalanceSetupBody(Body):
    preset: Literal["platform6", "floor3", "custom"]
    name: str = Field(min_length=1, max_length=80)
    mount: Literal["upright", "inverted"]
    cells: list[BalanceCellBody] = Field(min_length=1, max_length=12)
    model_point: Point  # where the model is held, mm, balance frame


class BalanceBody(Body):
    setup: BalanceSetupBody


@router.put("/balance", dependencies=ADMIN)
def put_balance(body: BalanceBody, c: Core = Depends(core)) -> dict:
    """A new balance setup (D65). The force channels follow it; a weight calibration made with
    other cells is kept but not used (the loads are nominal until it is calibrated again)."""
    if c.sequences.engaged:
        raise fail(409, "running", "A sequence is running: change the balance when it is done.")
    try:
        c.deriver.set_balance(body.setup.model_dump())
    except BalanceError as e:
        raise fail(400, "invalid_balance", str(e)) from e
    except FormulaError as e:
        raise fail(409, "holding", str(e)) from e
    c.sync_plant()
    c.ui.event("channels.changed", {"key": "balance"})
    c.ui.event("constants.changed", c.deriver.constants_dict())  # a new mounting asks for a tare (Model screen)
    _setup_changed(c)
    return _balance_changed(c)


# An airspeed curve has two coefficients (s and s², through zero): a third point is the first that
# can show a wrong one. The calibration dialog asks for as many.
AIRSPEED_MIN_POINTS = 3


class CalibrationBody(Body):
    kind: Literal["airspeed"]
    points: list[tuple[float, float]] = Field(max_length=200)
    reference: str = Field("", max_length=200)
    tubing: str = Field("", max_length=200)
    note: str = Field("", max_length=500)
    sensors: str = Field(min_length=1, max_length=1000)  # as the first capture reported them


@router.post("/calibrations", dependencies=ADMIN)
async def save_calibration(body: CalibrationBody, c: Core = Depends(core)) -> dict:
    """The airspeed calibration from captured points (the balance has its own: /calibrations/balance)."""
    from dataclasses import asdict
    if len(body.points) < AIRSPEED_MIN_POINTS:
        raise fail(400, "too_few_points", f"Capture at least {AIRSPEED_MIN_POINTS} points over the whole range "
                   "(8 to 15 are recommended).")
    _same_sensors(c, "airspeed", body.sensors)
    pts = [(s - c.deriver.air_cal.zero_offset, p) for s, p in body.points]
    try:
        coeffs = fit_polynomial(pts, degree=2, through_origin=True)
    except ValueError as e:
        raise fail(400, "bad_points", str(e)) from e
    resid = [p - sum(k * s**i for i, k in enumerate(coeffs)) for s, p in pts]
    check = AirspeedCalibration(coeffs=coeffs, zero_offset=c.deriver.air_cal.zero_offset, points=body.points)
    if not check.rising():
        # A curve that bends back reads more flow as less: in airspeed mode the controller would
        # push the fan to full while the reading falls (hardware review).
        raise fail(400, "bad_points", "This curve does not rise over the whole measured range, so more flow would read "
                   "as less. Check the points (a reading may be wrong) and capture more over the whole range.")
    cal = asdict(c.deriver.air_cal)
    cal.update({"coeffs": coeffs, "points": body.points, "reference": body.reference or cal["reference"],
                "calibrated": _today(),
                "tubing": body.tubing or cal["tubing"], "note": body.note or "Calibrated in the UI"})
    c.deriver.save_calibration("airspeed", cal, fitted=True)
    _setup_changed(c)  # the screens' warning to calibrate again goes
    return {"coeffs": coeffs, "residuals": resid}


def _today() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M")


# ---------------------------------------------------------------- sequences (D63)
class SequenceBody(Body):
    name: str = Field(max_length=200)
    code: str = Field(max_length=MAX_CODE)


class CheckBody(Body):
    code: str | None = Field(None, max_length=MAX_CODE)
    program: dict[str, Any] | None = None


SEQUENCE_STATUS = {"not_found": 404, "name_taken": 409, "busy": 409, "cannot_start": 409, "running": 409,
                   "not_running": 409, "no_wait": 409, "paused": 409, "check_busy": 503}


def _sequence_error(e: SequenceError) -> HTTPException:
    return fail(SEQUENCE_STATUS.get(e.code, 400), e.code, e.message)


@router.get("/sequences")
async def sequences(c: Core = Depends(core)) -> dict:
    return {"sequences": await c.sequences.list(), "status": c.sequences.status()}


@router.get("/sequences/names")
def sequence_names(c: Core = Depends(core)) -> dict:
    """The output and channel names sequences use, as the check resolves them."""
    return c.sequences.names()


@router.post("/sequences/check")
async def check_sequence(body: CheckBody, c: Core = Depends(core)) -> dict:
    """Reads code, or a program tree from the block editor, and checks it against the tunnel as
    it is now: {code, formatted, program, problems, plan}. Nothing is saved."""
    if body.program is not None:
        try:
            code = seq_lang.format_program(body.program)
        except (seq_lang.ProgramError, RecursionError) as e:
            raise fail(400, "invalid_program", str(e) if isinstance(e, seq_lang.ProgramError)
                       else "The program is nested too deeply.") from e
        if len(code) > MAX_CODE:
            raise fail(400, "too_long", f"A sequence can have at most {MAX_CODE} characters.")
        return await c.sequences.analyse(code, body.program)
    if body.code is not None:
        return await c.sequences.analyse(body.code)
    raise fail(400, "invalid_request", "Send the code or the program.")


@router.post("/sequences", dependencies=ADMIN)
async def create_sequence(body: SequenceBody, c: Core = Depends(core)) -> dict:
    try:
        return await c.sequences.save(None, body.name, body.code)
    except SequenceError as e:
        raise _sequence_error(e) from e


@router.put("/sequences/{seq_id}", dependencies=ADMIN)
async def update_sequence(seq_id: RowId, body: SequenceBody, c: Core = Depends(core)) -> dict:
    try:
        return await c.sequences.save(seq_id, body.name, body.code)
    except SequenceError as e:
        raise _sequence_error(e) from e


@router.delete("/sequences/{seq_id}", dependencies=ADMIN)
def delete_sequence(seq_id: RowId, c: Core = Depends(core)) -> dict:
    try:
        c.sequences.delete(seq_id)
    except SequenceError as e:
        raise _sequence_error(e) from e
    return {}


@router.post("/sequences/{seq_id}/start")
async def start_sequence(seq_id: RowId, c: Core = Depends(core)) -> dict:
    if _tuning_running(c):
        raise fail(409, "cannot_start", "The controller tuning is running. Start the sequence when it is done.")
    try:
        return {"status": await c.sequences.start(seq_id)}
    except SequenceError as e:
        if e.code == "not_found":
            raise _sequence_error(e) from e
        raise fail(409, "cannot_start", e.message) from e


class PauseBody(Body):
    paused: bool


@router.post("/sequences/pause")
async def pause_sequence(body: PauseBody, c: Core = Depends(core)) -> dict:
    try:
        c.sequences.pause(body.paused)
    except SequenceError as e:
        raise _sequence_error(e) from e
    return {"status": c.sequences.status()}


@router.post("/sequences/skip-wait")
async def skip_wait(c: Core = Depends(core)) -> dict:
    try:
        c.sequences.skip_wait()
    except SequenceError as e:
        raise _sequence_error(e) from e
    return {"status": c.sequences.status()}


@router.post("/sequences/stop")
async def stop_sequence(c: Core = Depends(core)) -> dict:
    await c.sequences.stop()
    return {"status": c.sequences.status()}


RunQuery = Annotated[int, Query(ge=1, le=MAX_INT)]


@router.get("/sequences/results")
def sequence_results(run: RunQuery, c: Core = Depends(core)) -> dict:
    try:
        return c.sequences.results(run)
    except SequenceError as e:
        raise _sequence_error(e) from e


@router.get("/sequences/results/runs")
def sequence_result_runs(sequence: Annotated[int | None, Query(ge=1, le=MAX_INT)] = None,
                         c: Core = Depends(core)) -> dict:
    return {"runs": c.sequences.result_runs(sequence)}


@router.get("/sequences/results/export")
def export_results(run: RunQuery, table: Annotated[str, Query(max_length=80)], c: Core = Depends(core)) -> Response:
    try:
        name, text = c.sequences.export_csv(run, table)
    except SequenceError as e:
        raise _sequence_error(e) from e
    return Response(text, media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


# ---------------------------------------------------------------- nodes
async def _node(coro: Any) -> Any:
    try:
        return await coro
    except NodeError as e:
        raise fail(409 if e.code in ("offline", "timeout", "busy") else 400, e.code, e.message) from e


@router.get("/nodes")
def nodes(c: Core = Depends(core)) -> dict:
    # network: the Wi-Fi newly flashed nodes join (the access point's, or a bench test's)
    return {"nodes": c.hub.summary(), "firmware": c.firmware_summary(),
            "network": {"ssid": c.node_network()[0], "bench": bool(c.settings.nodes.wifi_ssid)},
            "templates": {k: {"title": v["title"], "chips": v.get("chips"), "user": bool(v.get("user"))}
                          for k, v in c.hub.templates().items()}}


@router.get("/nodes/{device_id}/catalog")
def node_catalog(device_id: str, c: Core = Depends(core)) -> dict:
    return {"drivers": c.hub.catalog(device_id)}


class IdentifyBody(Body):
    seconds: int = Field(10, ge=1, le=120)


@router.post("/nodes/{device_id}/identify")
async def identify(device_id: str, body: IdentifyBody, c: Core = Depends(core)) -> dict:
    return await _node(c.hub.command(device_id, "node.identify", {"seconds": body.seconds}))


class ActionBody(Body):
    component: str
    action: str
    args: dict[str, Any] = {}


@router.post("/nodes/{device_id}/action")
async def node_action(device_id: str, body: ActionBody, c: Core = Depends(core)) -> dict:
    _not_the_running_fan(c, device_id)  # e.g. a bus scan would hold up the fan converter's writes
    return await _node(c.hub.command(device_id, "component.action", body.model_dump(), timeout=45))


class AdoptBody(Body):
    name: str = Field(min_length=1, max_length=60)
    template: str


@router.post("/nodes/{device_id}/adopt", dependencies=ADMIN)
async def adopt(device_id: str, body: AdoptBody, c: Core = Depends(core)) -> dict:
    """draft: the template's components without pins when it was made for another chip (the
    node starts empty; the Configure dialog opens with them to set the pins)."""
    return await _node(c.hub.adopt(device_id, body.name, body.template))


# ---------------------------------------------------------------- channel setup (D60)
def _setup_changed(c: Core) -> dict:
    out = c.deriver.setup_dict()
    c.ui.event("setup.changed", out)
    return out


@router.get("/setup")
def get_setup(c: Core = Depends(core)) -> dict:
    """Which channels feed the built-in values (sources), what the tunnel uses (roles), and the
    scaled sensors."""
    return c.deriver.setup_dict()


class SourceBody(Body):
    key: str | None = Field(None, max_length=200)


@router.put("/setup/sources/{what}", dependencies=ADMIN)
def set_source(what: str, body: SourceBody, c: Core = Depends(core)) -> dict:
    """dp (pitot pressure), temp (air temperature), pressure and humidity (ambient air; null:
    typed-in pressure, dry air). The force balance's cells are chosen in its setup (PUT /api/balance)."""
    try:
        c.deriver.set_source(what, body.key)
    except FormulaError as e:
        raise fail(400, "invalid_source", str(e)) from e
    c.sync_plant()
    return _setup_changed(c)


class SetupRoleBody(Body):
    key: str | None = Field(None, max_length=200)


@router.put("/setup/roles/{role}", dependencies=ADMIN)
def set_setup_role(role: str, body: SetupRoleBody, c: Core = Depends(core)) -> dict:
    """airspeed: what the fan controller holds; aoa: the measured model angle (null: none)."""
    try:
        c.deriver.set_role(role, body.key)
    except FormulaError as e:
        raise fail(400, "invalid_role", str(e)) from e
    return _setup_changed(c)


class LookBody(Body):
    label: str | None = Field(None, min_length=1, max_length=60)
    name: str | None = Field(None, max_length=64)
    digits: int | None = Field(None, ge=0, le=8)
    color: str | None = Field(None, max_length=24)
    show_unit: str | None = Field(None, max_length=80)


@router.put("/channels/{key}/look", dependencies=ADMIN)
def set_look(key: str, body: LookBody, c: Core = Depends(core)) -> dict:
    """A channel's name, key for formulas, digits, colour and the unit it is shown in (D60)."""
    try:
        c.deriver.set_look(key, body.model_dump(exclude_none=True))
    except FormulaError as e:
        raise fail(400, "invalid_look", str(e)) from e
    c.ui.event("channels.changed", {"key": key})
    return c.store.channels[key].meta()


class ScaledBody(Body):
    name: str = Field(min_length=1, max_length=64)
    label: str = Field(min_length=1, max_length=60)
    digits: int = Field(3, ge=0, le=8)
    input: str = Field(min_length=1, max_length=200)
    x0: float = 0.0
    k: float = 1.0
    unit: str = Field(min_length=1, max_length=20)


def _save_scaled(c: Core, key: str | None, body: ScaledBody) -> dict:
    try:
        key = c.deriver.save_scaled(key, body.name, body.label, body.digits, body.input, body.x0, body.k, body.unit)
    except FormulaError as e:
        raise fail(400, "invalid_scaled", str(e)) from e
    c.ui.event("channels.changed", {"key": key})
    return {"key": key, **_setup_changed(c)}


@router.post("/setup/scaled", dependencies=ADMIN)
def create_scaled(body: ScaledBody, c: Core = Depends(core)) -> dict:
    """A scaled sensor: a node channel to a physical unit, (input − x0) · k."""
    return _save_scaled(c, None, body)


@router.put("/setup/scaled/{key}", dependencies=ADMIN)
def change_scaled(key: str, body: ScaledBody, c: Core = Depends(core)) -> dict:
    if key not in c.deriver.scaled:
        raise fail(404, "not_found", f"There is no scaled sensor {key}.")
    return _save_scaled(c, key, body)


@router.delete("/setup/scaled/{key}", dependencies=ADMIN)
def delete_scaled(key: str, c: Core = Depends(core)) -> dict:
    try:
        c.deriver.delete_scaled(key)
    except FormulaError as e:
        raise fail(400, "in_use", str(e)) from e
    c.ui.event("channels.changed", {"key": key})
    return _setup_changed(c)


@router.post("/setup/scaled/{key}/zero", dependencies=ADMIN)
async def zero_scaled(key: str, c: Core = Depends(core)) -> dict:
    """Takes the scaled sensor's zero from its input's last 2 s, in still air with the fan off:
    zeroed in flow, a pressure sensor would read the flow away (and the controller chase it)."""
    if key not in c.deriver.scaled:
        raise fail(404, "not_found", f"There is no scaled sensor {key}.")
    if key == c.deriver.sources["dp"]:
        raise fail(409, "pitot_zero", "This sensor gives the pitot pressure: its zero is the airspeed's zero. "
                   "Use Zero airspeed on the Tunnel screen.")
    await _still_air_window(c, f"Zeroing {c.store.channels[key].label if key in c.store.channels else key}")
    try:
        x0 = c.deriver.zero_scaled(key)
    except FormulaError as e:
        raise fail(409, "no_data", str(e)) from e
    _setup_changed(c)
    return {"x0": x0}


# ---------------------------------------------------------------- outputs (D57)
@router.get("/outputs")
def outputs(c: Core = Depends(core)) -> dict:
    """Every output on the adopted nodes: kind (switch, level, hue, sat, angle, motor, value), limits, the value
    set here, the value the node drives (reported), its roles and whether the Tunnel screen shows it."""
    return {"outputs": c.outputs.entries(), "roles": dict(c.outputs.roles)}


class OutputsBody(Body):
    values: dict[str, float] = Field(max_length=16)  # key -> value; a light sends its hue and saturation together


# Without the PIN, like the fan: whoever runs the tunnel switches its lights and moves the model.
@router.put("/outputs")
async def set_outputs(body: OutputsBody, c: Core = Depends(core)) -> dict:
    try:
        c.sequences.motors_by_hand(body.values)  # a motor a sequence drives: Stop ends it, more is refused
    except SequenceError as e:
        raise _sequence_error(e) from e
    try:
        res = await c.outputs.set(body.values)
    except OutputError as e:
        raise fail(404 if e.code == "not_found" else 400, e.code, e.message) from e
    aoa = next((e for e in res if c.outputs.roles.get("aoa") == e["key"]), None)
    if aoa:
        c.aoa_follows(aoa["value"])
    return {"outputs": res}


class DashboardBody(Body):
    on: bool


@router.put("/outputs/{key}/dashboard", dependencies=ADMIN)
def set_output_dashboard(key: str, body: DashboardBody, c: Core = Depends(core)) -> dict:
    try:
        c.outputs.set_dashboard(key, body.on)
    except OutputError as e:  # the fan's output has no control there (D70)
        raise fail(400, e.code, e.message) from e
    return {"key": key, "dashboard": body.on}


class MotorBody(Body):
    on: bool
    max: float | None = Field(None, ge=1, le=100)  # the maximum throttle, %


@router.put("/outputs/{key}/motor", dependencies=ADMIN)
async def set_output_motor(key: str, body: MotorBody, c: Core = Depends(core)) -> dict:
    """A servo output used as a motor through its ESC (D64), with its maximum throttle; on: false
    makes it a servo again. Either way it goes to its lowest end (0 %) at once."""
    if c.sequences.engaged:
        raise fail(409, "running", "A sequence is running: change the motor when it is done.")
    try:
        return await c.outputs.set_motor(key, body.on, body.max)
    except OutputError as e:
        raise fail(404 if e.code == "not_found" else 400, e.code, e.message) from e


class RoleBody(Body):
    key: str | None = Field(None, max_length=200)


@router.put("/output-roles/{role}", dependencies=ADMIN)
def set_output_role(role: str, body: RoleBody, c: Core = Depends(core)) -> dict:
    """Which output is used as `role`: "aoa", the model's angle of attack (a servo), or "fan", the
    output that drives the fan (D70: `pwm_out` or `gp8403`; not while the fan runs); null: none."""
    try:
        c.outputs.set_role(role, body.key)
    except OutputError as e:
        raise fail(409 if e.code == "busy" else 400, e.code, e.message) from e
    chosen = c.outputs.role("aoa") if role == "aoa" else None
    if chosen and chosen["value"] is not None:  # the model is where the servo was sent: not moved now
        c.aoa_follows(chosen["value"])
    return {"roles": dict(c.outputs.roles)}


class TemplateBody(Body):
    device_id: str = Field(max_length=64)
    title: str = Field(min_length=1, max_length=60)
    components: list[dict] = Field(max_length=32)
    replace: bool = False  # a template of the same name is replaced (the dialog asked)


@router.post("/node-templates", dependencies=ADMIN)
def save_template(body: TemplateBody, c: Core = Depends(core)) -> dict:
    """A node's configuration as a template for further nodes (Configure → Save as template)."""
    try:
        return {"key": c.hub.save_template(body.device_id, body.title.strip(), body.components, body.replace)}
    except NodeError as e:
        raise fail(409 if e.code == "exists" else 400, e.code, e.message) from e


@router.delete("/node-templates/{key}", dependencies=ADMIN)
def delete_template(key: str, c: Core = Depends(core)) -> dict:
    try:
        c.hub.delete_template(key)
    except NodeError as e:
        raise fail(400, e.code, e.message) from e
    return {"deleted": key}


class ConfigBody(Body):
    config: dict[str, Any]


def _not_the_running_fan(c: Core, device_id: str) -> None:
    """The node whose output drives the fan (D70) is not set up again, restarted or forgotten while
    the fan runs: the fan would stop on an alarm, mid-run."""
    fan = c.outputs.role("fan")
    if c.control.mode != "stopped" and fan and fan["node"] == device_id:
        raise fail(409, "tunnel_running", "Stop the fan first: this node drives the fan.")


@router.put("/nodes/{device_id}/config", dependencies=ADMIN)
async def put_config(device_id: str, body: ConfigBody, c: Core = Depends(core)) -> dict:
    _not_the_running_fan(c, device_id)
    held = device_id in c.outputs.motor_nodes()
    if held:
        # A new setup changes what a motor's angle means (its range, failsafe, rate limit): the
        # motor is at 0 % and nothing is sent for it until the new setup is in; and not while a
        # sequence may drive it (D64).
        if c.sequences.engaged:
            raise fail(409, "running", "A sequence is running: change this node's setup when it is done "
                                       "(it drives a motor).")
        await c.outputs.hold_motors("setup changed", device_id)
    try:
        applied = await _node(c.hub.set_config(device_id, body.config))
        # Outputs removed or renamed keep no old value, role or card; values outside narrowed limits
        # are brought inside, and the AoA follows its servo there.
        moved = c.outputs.prune()
    finally:
        if held:
            c.outputs.release_motors(device_id)
    aoa_key = c.outputs.roles.get("aoa")
    if aoa_key in moved:
        c.aoa_follows(moved[aoa_key])
    return {"ok": True, "applied": applied}


class RenameBody(Body):
    name: str = Field(min_length=1, max_length=60)


@router.patch("/nodes/{device_id}", dependencies=ADMIN)
async def rename_node(device_id: str, body: RenameBody, c: Core = Depends(core)) -> dict:
    c.hub.rename(device_id, body.name)
    return {"ok": True}


@router.delete("/nodes/{device_id}", dependencies=ADMIN)
async def forget_node(device_id: str, c: Core = Depends(core)) -> dict:
    _not_the_running_fan(c, device_id)
    await c.hub.forget(device_id)
    c.outputs.prune()
    c.ui.event("channels.changed", {"key": None})
    return {"ok": True}


@router.post("/nodes/{device_id}/reboot", dependencies=ADMIN)
async def reboot_node(device_id: str, c: Core = Depends(core)) -> dict:
    _not_the_running_fan(c, device_id)
    return await _node(c.hub.command(device_id, "node.reboot", {"delay_ms": 300}))


class OtaBody(Body):
    ids: list[str]


@router.post("/nodes/ota", dependencies=ADMIN)
async def ota(body: OtaBody, c: Core = Depends(core)) -> dict:
    fw = c.firmware_info()
    if not fw.get("version"):
        raise fail(409, "no_firmware", "No node firmware image is installed on this system.")
    if c.control.mode != "stopped" or c.sequences.engaged:
        # A node restarts after its update: the pitot node's airspeed would go away and stop the fan.
        raise fail(409, "tunnel_running", "Stop the fan first: a node restarts after its update.")

    async def run(job: Any) -> dict:
        for i, did in enumerate(body.ids):
            c.jobs.update(job, i / max(1, len(body.ids)), f"Updating {did} to {fw['version']}…")
            # Only a session after the update counts: the one before may still be there for a moment
            # and already run that version (installing the same version again).
            old = c.hub.sessions.get(did)
            # Each node gets the build for its chip (it says which in hello).
            chip = str(((old.hello if old else {}).get("hw") or {}).get("chip") or "")
            build = fw["chips"].get(chip)
            if not build:
                raise RuntimeError(f"{did}: there is no firmware {fw['version']} for its chip ({chip_name(chip) if chip else 'unknown'})")
            # A path, not a URL: the node resolves it against the server it is connected to. The
            # browser's Host header (localhost on the kiosk) would point the node at itself.
            url = f"/firmware/{fw['version']}/{build['app']}"
            # The node replies only after download and verification (firmware/README.md): allow minutes.
            await c.hub.command(did, "ota.start", {"url": url, "sha256": build["sha256"], "size": build["size"], "version": fw["version"]},
                                timeout=600)
            # Done once the new image has confirmed itself (state.ota "valid"): it does so after 45 s
            # with the server, and the bootloader rolls it back if that has not happened within 150 s
            # (node-protocol.md, OTA update).
            seen = False
            for _ in range(300):
                await asyncio.sleep(1)
                s = c.hub.sessions.get(did)
                if s is old:
                    continue
                running = s.hello.get("fw", {}).get("version") if s else None
                if running == fw["version"] and not seen:
                    seen = True
                    c.jobs.update(job, line=f"{did}: running {fw['version']}, waiting until it confirms it")
                elif seen and running and running != fw["version"]:
                    raise RuntimeError(f"{did} went back to {running}: the new firmware did not confirm itself")
                if seen and s and s.state.get("ota") == "valid":
                    c.jobs.update(job, line=f"{did}: {fw['version']} confirmed")
                    break
            else:
                raise RuntimeError(f"{did} did not come back with the new firmware" if not seen
                                   else f"{did} runs {fw['version']} but did not confirm it")
        return {"updated": body.ids}

    return c.jobs.start("ota", "Update node firmware", run).as_dict()


@router.get("/serial-ports", dependencies=ADMIN)
async def serial_ports(c: Core = Depends(core)) -> dict:
    try:
        return await c.agent.call("serial.list")
    except AgentError as e:
        raise fail(503, "agent", str(e)) from e


class BrowserFlashBody(Body):
    chip: str = Field(pattern=r"^esp32[a-z0-9]{0,4}$")
    name: str = Field("", max_length=60)


@router.post("/nodes/flash-images", dependencies=ADMIN)
async def browser_flash_images(body: BrowserFlashBody, c: Core = Depends(core)) -> dict:
    """The images a browser flashes onto a node plugged into the laptop (Web Serial, D54): the build
    for the chip the browser found, and the provisioning image with the network passphrase and the
    node token (hence the admin PIN)."""
    fw = c.firmware_info()
    if body.chip not in fw.get("chips", {}) or not fw.get("dir"):
        built = ", ".join(chip_name(k) for k in sorted(fw.get("chips", {}))) or "no chip"
        raise fail(409, "no_firmware", f"There is no node firmware for the {chip_name(body.chip)} on this system "
                                       f"(firmware {fw.get('version') or '—'} is built for {built}).")
    images = await asyncio.to_thread(c.browser_flash_images, body.chip, body.name)
    return {"version": fw["version"], "chip": body.chip,
            "images": [{"offset": i["offset"], "data": base64.b64encode(i["data"]).decode()} for i in images]}


class FlashBody(Body):
    port: str
    name: str = Field("", max_length=60)


@router.post("/nodes/flash", dependencies=ADMIN)
async def flash(body: FlashBody, c: Core = Depends(core)) -> dict:
    fw = c.firmware_info()
    if not fw.get("version") and not c.agent.simulates("serial"):
        raise fail(409, "no_firmware", "No node firmware image is installed on this system.")

    async def run(job: Any) -> dict:
        await c.stop_console()  # a console still read from an earlier try holds the port
        # Which chip is plugged in decides which build is flashed (esp32, esp32s3, esp32c3, …).
        try:
            found = await c.agent.call("serial.detect", {"port": body.port})
        except AgentError as e:
            raise RuntimeError(f"{e} Check the cable; if it still does not answer, hold BOOT while it connects.") from e
        chip = found["chip"]
        c.jobs.update(job, line=f"Found an {found['name']}.")
        if chip in fw.get("chips", {}):
            prov = c.prov_path(job.id)
            # Makes the provisioning image with a subprocess (1-2 s on the Pi): not on the event loop.
            images = await asyncio.to_thread(c.flash_images, fw, chip, body.name, prov)
        elif c.agent.simulates("serial") and not fw.get("version"):
            prov, images = c.prov_path(job.id), []  # a demo without firmware: the simulated agent "flashes"
        else:
            built = ", ".join(chip_name(k) for k in sorted(fw.get("chips", {})))
            no_wifi = " It has no Wi-Fi, which a node needs." if chip.startswith(("esp32h", "esp32p")) else ""
            raise RuntimeError(f"The {found['name']} is not supported.{no_wifi} Node firmware {fw.get('version')} is built "
                               f"for {built}.")
        try:
            res = await c.agent.call("serial.flash", {"port": body.port, "chip": chip, "images": images})
            code = await follow_agent_job(c.agent, res["job"], lambda line: c.jobs.update(job, line=line))
        finally:
            prov.unlink(missing_ok=True)  # it holds the AP passphrase and the node token
        if code != 0:
            raise RuntimeError("Flashing failed. Check the cable and hold BOOT while it connects.")
        if c.agent.simulates("serial") and c.sim_spawn:
            c.sim_spawn("aoa")
        return {"ok": True}

    return c.jobs.start("flash", "Flash a new node", run).as_dict()


class ConsoleBody(Body):
    port: str = Field(max_length=300)
    restart: bool = False  # restart the board first (also one on the chip's own USB)


@router.post("/nodes/console", dependencies=ADMIN)
async def node_console(body: ConsoleBody, c: Core = Depends(core)) -> dict:
    """Reads the console of the node just flashed on the Pi's USB, as a job whose log is the
    console: the Add node dialog shows from it how the node joins the network, and why not. Ends
    after two minutes, or with POST /nodes/console/stop. restart: restart the board first (the
    dialog's Restart the node; a board behind a USB-serial adapter is restarted anyway)."""

    async def run(job: Any) -> dict:
        # One step under the lock: end the reading before this one, start this one. A stop or
        # another start meanwhile waits for it.
        async with c.console_lock:
            await c.stop_console_locked()
            res = await c.agent.call("serial.monitor", {"port": body.port, "seconds": 120, "restart": body.restart})
            c.console_job = res["job"]
        try:
            await follow_agent_job(c.agent, res["job"], lambda line: c.jobs.update(job, line=line))
        finally:
            if c.console_job == res["job"]:
                c.console_job = None
        return {"ok": True}

    return c.jobs.start("console", "Read the node's console", run).as_dict()


# Without the PIN: it only stops reading (the dialog may close after the PIN ran out).
@router.post("/nodes/console/stop")
async def node_console_stop(c: Core = Depends(core)) -> dict:
    await c.stop_console()
    return {"stopped": True}


# ---------------------------------------------------------------- system
@router.get("/system")
def system(c: Core = Depends(core)) -> dict:
    return {**c.system_flags(), "mode": c.settings.mode, "version": c.version(), "firmware": c.firmware_summary(),
            # where the UI can be opened (D54): this machine's name and addresses (https_port: flags)
            "hostname": socket.gethostname(), "addresses": c.addresses(), "port": c.settings.port}


async def _agent(c: Core, action: str, args: dict | None = None) -> Any:
    try:
        return await c.agent.call(action, args or {})
    except AgentError as e:
        raise fail(503, "agent", str(e)) from e


@router.post("/system/update/check", dependencies=ADMIN)
async def update_check(c: Core = Depends(core)) -> dict:
    res = await _agent(c, "update.check")
    c.flags["update"] = res
    return res


def _agent_job(c: Core, action: str, title: str) -> dict:
    if c.control.mode != "stopped" or c.sequences.engaged:
        # The job restarts the backend, which stops the fan and cuts a program short.
        raise fail(409, "tunnel_running", f"Stop the fan first: {title.lower()} restarts the control software, "
                                          "which stops the fan.")
    if c.control.hold:
        raise fail(409, "busy", f"{c.control.hold} is in progress. Try again when it is done.")
    # The fan must not start meanwhile either: the hold is set here, before the job is even
    # scheduled, so no start can slip in between.
    return c.follow_system_job(action, title).as_dict()


@router.post("/system/update/install", dependencies=ADMIN)
async def update_install(c: Core = Depends(core)) -> dict:
    return _agent_job(c, "update.install", "Install update")


@router.post("/system/rollback", dependencies=ADMIN)
async def rollback(c: Core = Depends(core)) -> dict:
    return _agent_job(c, "rollback", "Roll back")


@router.post("/system/repair", dependencies=ADMIN)
async def repair(c: Core = Depends(core)) -> dict:
    return _agent_job(c, "apply", "Repair")


@router.get("/system/network")
async def network(request: Request, c: Core = Depends(core)) -> dict:
    """Access point, internet uplink and connected nodes. The AP passphrase only for the admin.
    `adapters`: the Wi-Fi adapters for the uplink (the USB stick), empty when none is plugged in.
    `bench`: the network the nodes join instead of the access point (config.toml [nodes], a
    bench test), or null."""
    agent_ap = await _agent(c, "ap.get")
    ap = {k: v for k, v in agent_ap.items() if k != "psk"}
    ap["address"] = AP_ADDRESS
    if c.auth.valid(request.cookies.get("wt_admin")):
        ap["psk"] = agent_ap.get("psk", "")
    up = await _agent(c, "uplink.status")
    try:  # saved uplink networks and the Wi-Fi adapters besides the access point's (the USB stick)
        listed = await c.agent.call("uplink.list", {"scan": False})
    except AgentError:  # no NetworkManager here
        listed = {}
    ssid, _, server = c.node_network()
    bench = {"ssid": ssid, "server": server} if c.settings.nodes.wifi_ssid else None
    return {"ap": ap, "uplink": up, "saved": listed.get("saved", []), "adapters": listed.get("adapters", []), "bench": bench,
            "clients": [n for n in c.hub.summary() if n["online"]]}


class ApBody(Body):
    ssid: str = Field(min_length=1, max_length=32)
    psk: str | None = Field(None, min_length=8, max_length=63)  # None: keep the current passphrase
    channel: int = Field(6, ge=1, le=11)  # 1-11: the channels an ESP32 finds before it knows the country


@router.put("/system/ap", dependencies=ADMIN)
async def set_ap(body: ApBody, c: Core = Depends(core)) -> dict:
    """Change the AP. The agent reverts it after `revert_in` s unless confirmed; nodes commit new
    credentials as soon as they reconnect, so before that revert they are given the old ones back."""
    if c.settings.nodes.wifi_ssid:  # a bench test: the nodes are on another network, which this would cut them off
        raise fail(409, "bench_network", f"The nodes use the Wi-Fi “{c.settings.nodes.wifi_ssid}” set in "
                                         "config/local.yml, not the tunnel network. Change it there, then flash them again.")
    old = await _agent(c, "ap.get")
    old_ssid, old_psk = str(old.get("ssid", "")), str(old.get("psk", ""))
    # Nodes reconnect as soon as they get new credentials: only tell them about a real change.
    if old.get("pending"):
        raise fail(409, "busy", "An earlier change of the network waits for confirmation. "
                                "Keep it, or wait until the old settings are back.")
    psk = body.psk or old_psk  # the nodes are given the whole network, the passphrase too
    if not psk:
        raise fail(400, "psk_needed", "The access point has no password yet: enter one (8 to 63 characters).")
    if (old_ssid, old_psk, int(old.get("channel", 0))) == (body.ssid, psk, body.channel):
        return {"changed": False}
    await c.nodes_wifi(body.ssid, psk)
    try:
        res = await _agent(c, "ap.set", {"ssid": body.ssid, "psk": psk, "channel": body.channel})
    except HTTPException:
        await c.nodes_wifi(old_ssid, old_psk)  # refused: the nodes keep the network they are on
        raise
    if res.get("changed", True) and old_psk:
        c.schedule_node_restore(old_ssid, old_psk, time.time() + float(res.get("revert_in", 180)))
    return res


@router.post("/system/ap/confirm", dependencies=ADMIN)
async def confirm_ap(c: Core = Depends(core)) -> dict:
    res = await _agent(c, "ap.confirm")
    c.cancel_node_restore()
    return res


class UplinkBody(Body):
    ssid: str = Field(min_length=1, max_length=32)
    psk: str = Field("", max_length=63)


@router.get("/system/uplink/scan", dependencies=ADMIN)
async def uplink_scan(c: Core = Depends(core)) -> dict:
    """The Wi-Fi networks the USB stick sees, strongest first, to pick one to save."""
    listed = await _agent(c, "uplink.list", {"scan": True})
    return {"adapters": listed.get("adapters", []), "visible": listed.get("visible", [])}


@router.post("/system/uplink", dependencies=ADMIN)
async def uplink_join(body: UplinkBody, c: Core = Depends(core)) -> dict:
    return await _agent(c, "uplink.join", body.model_dump())


@router.delete("/system/uplink/{ssid}", dependencies=ADMIN)
async def uplink_forget(ssid: str, c: Core = Depends(core)) -> dict:
    return await _agent(c, "uplink.forget", {"ssid": ssid})


class TimeBody(Body):
    iso: str


@router.put("/system/time", dependencies=ADMIN)
async def set_time(body: TimeBody, c: Core = Depends(core)) -> dict:
    res = await _agent(c, "time.set", {"iso": body.iso})
    c.check_clock()  # at once rather than on the next watch tick
    return res


class PowerBody(Body):
    action: Literal["restart", "shutdown"]


@router.post("/system/power", dependencies=ADMIN)
async def power(body: PowerBody, c: Core = Depends(core)) -> dict:
    c.control.stop("power")
    return await _agent(c, "system.reboot" if body.action == "restart" else "system.shutdown")


class ButtonBody(Body):
    action: Literal["shutdown", "restart", "cancel", "press"]


@router.post("/system/power/button")
async def power_button(body: ButtonBody, c: Core = Depends(core)) -> dict:
    """The answer to the question a press of the Pi's power button opens on the screens (shut down,
    restart or cancel). No PIN: whoever pressed it stands at the machine, and only the 30 s after a
    press accept it. `press`
    stands in for the button in a demo."""
    if body.action == "press":
        if not c.agent.simulates("system"):
            raise fail(404, "not_found", "Only a demo simulates the power button.")
        await _agent(c, "system.button.press")
    elif body.action == "cancel":
        await _agent(c, "system.button.cancel")
    else:
        if not (await _agent(c, "system.button")).get("open"):
            raise fail(409, "not_pressed", "The power button was pressed too long ago. Press it again.")
        # First the shutdown or restart, which the agent refuses while an update runs: a refused one
        # must not stop a test. It follows in 3 s; stopping the backend stops the fan, and so does this.
        await _agent(c, "system.reboot" if body.action == "restart" else "system.shutdown")
        c.control.stop("power button")
        await _agent(c, "system.button.cancel")
    c.set_power_button(await _agent(c, "system.button"))
    return {k: c.power_button[k] for k in ("open", "left_s", "refused")}


@router.get("/display")
def get_display(c: Core = Depends(core)) -> dict:
    return c.db.get_setting("display", {"theme": "auto", "vunit": "m/s", "decimal": "."})


class DisplayBody(Body):
    theme: Literal["auto", "light", "dark"] = "auto"
    vunit: Literal["m/s", "km/h"] = "m/s"
    decimal: Literal[".", ","] = "."


@router.put("/display")
async def put_display(body: DisplayBody, c: Core = Depends(core)) -> dict:
    c.db.set_setting("display", body.model_dump())
    c.ui.event("display.changed", body.model_dump())
    return body.model_dump()


# ---------------------------------------------------------------- USB + export
@router.get("/usb")
async def usb(c: Core = Depends(core)) -> dict:
    res = await _agent(c, "usb.list")
    devices = normalize_usb(res.get("devices"))
    c.flags["usb"] = devices
    return {"devices": devices}


class DeviceBody(Body):
    device: str


@router.post("/usb/eject")
async def usb_eject(body: DeviceBody, c: Core = Depends(core)) -> dict:
    await _agent(c, "usb.eject", {"device": body.device})
    c.flags["usb"] = []
    return {"ok": True}


@router.post("/usb/simulate-insert")
async def usb_insert(c: Core = Depends(core)) -> dict:
    if not c.agent.simulates("usb"):
        raise fail(404, "not_found", "Only where USB sticks are simulated (demo mode)")
    await c.agent.call("usb.simulate_insert")
    return await usb(c)


class ExportBody(Body):
    run_id: int | None = Field(None, ge=1, le=MAX_INT)
    t0: int | None = Field(None, ge=0, le=MAX_INT)
    t1: int | None = Field(None, ge=0, le=MAX_INT)
    last_minutes: int | None = Field(None, ge=1, le=100000)
    everything: bool = False
    include_raw: bool = False
    iso_time: bool = True
    decimal: Literal[".", ","] = "."
    # frames: one row per 100 ms (means), one column per channel; samples: every sample (D43)
    layout: Literal["frames", "samples"] = "frames"
    device: str | None = None  # the USB stick (POST /export)


def _export_range(body: ExportBody, c: Core) -> tuple[int, int, str]:
    if body.run_id is not None:
        r = c.runs.get(body.run_id)
        if not r:
            raise fail(404, "not_found", "No such run")
        return r["t0"], r["t1"] or now_us(), r["name"]
    if body.last_minutes:
        return now_us() - body.last_minutes * 60 * US, now_us(), ""
    if body.t0 is not None and body.t1 is not None:
        if body.t1 < body.t0:
            raise fail(400, "invalid_range", "The range ends before it starts.")
        return body.t0, body.t1, ""
    first, last = c.db.data_span()
    return (first or now_us()), (last or now_us()), ""


def _writer(body: ExportBody, c: Core) -> tuple[Any, int, int, str]:
    """The CSV writer for an export request, its range and its file name."""
    t0, t1, name = _export_range(body, c)
    cols = export_channels(c.db, t0, t1, body.include_raw)
    fw = make_writer(body.layout, c.db, cols, body.iso_time, body.decimal, name)
    return fw, t0, t1, file_name(t0, name, body.layout)


@router.post("/export/preview")
def export_preview(body: ExportBody, c: Core = Depends(core)) -> dict:
    c.writer.flush()  # include samples still on their way to the database (runs in the threadpool)
    fw, t0, t1, fname = _writer(body, c)
    if body.layout == "samples":
        rows_est, more = fw.count(t0, t1)
        row_bytes = 75
    else:
        rows_est, more, row_bytes = max(0, (t1 - t0) // 100_000), False, len(fw.columns) * 9 + 50
    return {"text": preview(fw, t0, t1), "file": fname, "rows": rows_est, "more": more, "columns": len(fw.header()),
            "bytes": rows_est * row_bytes}


@router.get("/export/download")
async def export_download(body: Annotated[ExportBody, Query()], c: Core = Depends(core)) -> StreamingResponse:
    """The export as a download to the device that asks (a laptop or phone on the Wi-Fi). The
    CSV is written while it is sent, so nothing is stored on the Pi."""
    await asyncio.to_thread(c.writer.flush)
    fw, t0, t1, fname = _writer(body, c)

    def lines() -> Iterator[str]:
        buf = io.StringIO()
        w = csv.writer(buf, delimiter=fw.sep, lineterminator="\n")
        w.writerow(fw.header())
        for i, row in enumerate(fw.rows(t0, t1), start=1):
            w.writerow(row)
            if i % 2000 == 0:
                yield buf.getvalue()
                buf.seek(0)
                buf.truncate()
        yield buf.getvalue()

    async def chunks() -> AsyncIterator[str]:
        # The rows are read in a worker thread, chunk by chunk. If the browser goes away, the
        # generator is closed here, which closes its database read at once (Starlette would
        # leave it open until garbage collection, holding a read snapshot).
        gen = lines()
        try:
            while (chunk := await asyncio.to_thread(next, gen, None)) is not None:
                yield chunk
        finally:
            await asyncio.to_thread(gen.close)

    return StreamingResponse(chunks(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{fname}"'})


@router.post("/export")
async def export(body: ExportBody, c: Core = Depends(core)) -> dict:
    if not body.device:
        raise fail(400, "no_device", "Choose the USB stick to export to.")
    # A run that just ended may still have samples queued or in the writer's open batch.
    await asyncio.to_thread(c.writer.flush)
    fw, t0, t1, fname = _writer(body, c)

    async def run(job: Any) -> dict:
        m = await c.agent.call("usb.mount", {"device": body.device})
        path = free_path(Path(m["mountpoint"]) / fname)
        loop = asyncio.get_running_loop()

        last = [-1.0, 0.0]  # progress and time of the last update sent

        def prog(p: float) -> None:
            # One call per CSV row: pass on at most every 1 % or 0.5 s (each update goes to every screen).
            now = time.monotonic()
            if p - last[0] >= 0.01 or now - last[1] >= 0.5:
                last[0], last[1] = p, now
                loop.call_soon_threadsafe(c.jobs.update, job, p)

        limit = FAT32_MAX if fs_type(path.parent) in ("vfat", "msdos") else None
        rows = await asyncio.to_thread(write_csv, fw, t0, t1, path, prog, limit)
        await asyncio.to_thread(os.sync)
        c.jobs.update(job, 1.0, f"Saved {path.name} ({rows} rows)")
        return {"file": path.name, "rows": rows, "device": body.device}

    return c.jobs.start("export", "Export to USB stick", run).as_dict()


# ---------------------------------------------------------------- auth
class PinBody(Body):
    pin: str = Field(min_length=4, max_length=8, pattern=r"^\d+$")


@router.post("/auth/unlock")
async def unlock(body: PinBody, response: Response, c: Core = Depends(core)) -> dict:
    token = c.auth.unlock(body.pin)
    if not token:
        raise fail(401, "wrong_pin", "Wrong PIN. Try again.")
    response.set_cookie("wt_admin", token, httponly=True, samesite="strict", max_age=24 * 3600)
    return {"remaining": c.auth.remaining(token)}


@router.post("/auth/lock")
async def lock(request: Request, response: Response, c: Core = Depends(core)) -> dict:
    c.auth.lock(request.cookies.get("wt_admin"))
    response.delete_cookie("wt_admin")
    return {"remaining": 0}


@router.get("/auth/status")
def auth_status(request: Request, c: Core = Depends(core)) -> dict:
    return {"remaining": c.auth.remaining(request.cookies.get("wt_admin"))}


@router.put("/auth/pin", dependencies=ADMIN)
async def set_pin(body: PinBody, c: Core = Depends(core)) -> dict:
    try:
        c.auth.set_pin(body.pin)
    except ValueError as e:
        raise fail(400, "invalid_pin", str(e)) from e
    c.ui.event("pin.changed", c.auth.info(c.settings.simulated))  # the dialogs' dots and demo hint
    return {"ok": True}


# ---------------------------------------------------------------- jobs
@router.get("/jobs")
def jobs(c: Core = Depends(core)) -> list[dict]:
    return [j.as_dict(20) for j in reversed(c.jobs.jobs.values())]


@router.get("/jobs/{job_id}")
def job(job_id: str, c: Core = Depends(core)) -> dict:
    j = c.jobs.jobs.get(job_id)
    if not j:
        raise fail(404, "not_found", "No such job")
    return j.as_dict()


def sanitize(obj: Any) -> Any:
    """Replace NaN/inf for JSON."""
    if isinstance(obj, float) and not math.isfinite(obj):
        return None
    if isinstance(obj, dict):
        return {k: sanitize(v) for k, v in obj.items()}
    if isinstance(obj, list | tuple):
        return [sanitize(v) for v in obj]
    return obj


_ = json  # keep import for future use
