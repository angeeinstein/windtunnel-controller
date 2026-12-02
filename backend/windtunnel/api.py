"""REST API (spec backend §11). 🔒 endpoints depend on `admin`."""

from __future__ import annotations

import asyncio
import csv
import io
import json
import math
import os
import shutil
import time
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi import Path as PathParam
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from .channels import stats_of
from .clock import US, now_us
from .config import AP_ADDRESS
from .control import measure_fan
from .export import export_channels, file_name, free_path, make_writer, preview, write_csv
from .formula import FormulaError
from .nodes import TEMPLATES, NodeError
from .physics import fit_polynomial
from .system import AgentError, follow_agent_job, normalize_usb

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


class ControllerBody(Body):
    kp: float | None = Field(None, ge=0, le=50)
    ki: float | None = Field(None, ge=0, le=20)
    feedforward: bool | None = None
    ramp: float | None = Field(None, gt=0, le=20)
    max_airspeed: float | None = Field(None, ge=1, le=40)
    tolerance: float | None = Field(None, gt=0, le=5)
    integ_band: float | None = Field(None, gt=0, le=10)
    operator_timeout_s: float | None = Field(None, ge=0, le=3600)


@router.put("/control/settings", dependencies=ADMIN)
async def put_controller_settings(body: ControllerBody, c: Core = Depends(core)) -> dict:
    c.control.update_settings(body.model_dump(exclude_none=True))
    c.ui.event("controller.changed", c.control.settings_dict())  # every screen shows the same settings
    return c.control.settings_dict()


# ---------------------------------------------------------------- fan curve and output voltage
@router.get("/control/fan")
def fan_info(c: Core = Depends(core)) -> dict:
    return c.control.fan_info()


@router.post("/control/fan/measure", dependencies=ADMIN)
async def fan_measure(c: Core = Depends(core)) -> dict:
    """Measure the fan curve (a job): the fan steps from 10 to 90 % and the settled airspeed of
    each step is recorded. Nothing is changed until the result is saved (PUT /control/fan)."""
    if c.control.mode != "stopped" or c.sequences.active:
        raise fail(409, "tunnel_running", "Stop the fan first: the measurement starts from standstill.")
    if c.control.airspeed_now() is None:
        raise fail(409, "no_airspeed", "No current airspeed reading. Check that the Pitot node is online.")

    async def run(job: Any) -> dict:
        points = await measure_fan(c.control, lambda p, line: c.jobs.update(job, p, line))
        return {"points": [list(p) for p in points]}

    return c.jobs.start("fan_measure", "Measure the fan", run).as_dict()


class FanCurveBody(Body):
    points: list[tuple[float, float]] | None = Field(None, min_length=3, max_length=50)  # (fan %, m/s); None: the model's


@router.put("/control/fan", dependencies=ADMIN)
async def put_fan_curve(body: FanCurveBody, c: Core = Depends(core)) -> dict:
    try:
        if body.points is None:
            c.control.reset_fan_curve()
        else:
            c.control.set_fan_curve(body.points)
    except ValueError as e:
        raise fail(400, "invalid_curve", str(e)) from e
    return c.control.fan_info()


class LinearisationBody(Body):
    points: list[tuple[float, float]] | None = Field(None, min_length=2, max_length=20)  # (fan %, volts); None: off


@router.put("/control/linearisation", dependencies=ADMIN)
async def put_linearisation(body: LinearisationBody, c: Core = Depends(core)) -> dict:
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


class ConstantsBody(Body):
    model: str | None = Field(None, max_length=120)
    aoa: float | None = Field(None, ge=-90, le=90)
    chord: float | None = Field(None, gt=0, le=5)
    span: float | None = Field(None, gt=0, le=5)
    p_amb: float | None = Field(None, ge=500, le=1200)


@router.patch("/constants")
async def patch_constants(body: ConstantsBody, c: Core = Depends(core)) -> dict:
    values = body.model_dump(exclude_none=True)
    c.deriver.set_constants(values)
    if "aoa" in values and c.plant is not None:
        c.plant.aoa_deg = values["aoa"]
    c.ui.event("constants.changed", c.deriver.constants_dict())  # other screens show what the formulas use
    return c.deriver.constants_dict()


@router.get("/formulas")
def formulas(c: Core = Depends(core)) -> dict:
    return {"formulas": c.deriver.formula_rows(), "names": c.deriver.env_names()}


class FormulaTest(Body):
    key: str = "test"
    expression: str = Field(max_length=500)


@router.post("/formulas/test")
async def test_formula(body: FormulaTest, c: Core = Depends(core)) -> dict:
    try:
        f = c.deriver.check_formula(body.key, body.expression)
    except FormulaError as e:
        return {"ok": False, "error": str(e)}
    env = dict(c.deriver.constant_env())
    for n in f.names:
        env.setdefault(n, c.store.value(n))  # type: ignore[arg-type]
    return {"ok": True, "value": f.evaluate(env), "names": f.names}


class FormulaBody(Body):
    label: str = Field(min_length=1, max_length=60)
    unit: str = Field("", max_length=20)
    expression: str = Field(min_length=1, max_length=500)
    digits: int = Field(3, ge=0, le=8)


@router.put("/formulas/{key}", dependencies=ADMIN)
async def put_formula(key: str, body: FormulaBody, c: Core = Depends(core)) -> dict:
    try:
        c.deriver.save_formula(key, body.label, body.unit, body.expression, body.digits)
    except FormulaError as e:
        raise fail(400, "invalid_formula", str(e)) from e
    return formulas(c)


@router.delete("/formulas/{key}", dependencies=ADMIN)
async def delete_formula(key: str, c: Core = Depends(core)) -> dict:
    c.deriver.delete_formula(key)
    c.ui.event("channels.changed", {"key": key})
    return formulas(c)


# ---------------------------------------------------------------- calibration
@router.get("/calibrations")
def calibrations(c: Core = Depends(core)) -> dict:
    from dataclasses import asdict
    rows = c.db.query("SELECT id,kind,created,active FROM calibrations ORDER BY id DESC LIMIT 50")
    return {"airspeed": asdict(c.deriver.air_cal), "balance": asdict(c.deriver.bal_cal), "history": [dict(r) for r in rows],
            "sources": c.deriver.sources}


def _require_still(c: Core) -> None:
    if c.control.hold:
        raise fail(409, "busy", f"{c.control.hold} is already in progress.")
    if c.control.mode != "stopped":
        raise fail(409, "fan_running", "Stop the fan first and wait for still air.")
    v = c.store.value("airspeed")
    if v is not None and abs(v) > 1.5:  # reversed tubing reads flow as negative airspeed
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
    if c.control.mode != "stopped":
        raise fail(409, "fan_running", "The fan was started during the measurement. Nothing was saved.")


@router.post("/calibration/zero-airspeed")
async def zero_airspeed(c: Core = Depends(core)) -> dict:
    await _still_air_window(c, "Zeroing the airspeed")
    st = c.store.stats(c.deriver.sources["dp"], 2.0)
    if not st.n:
        raise fail(409, "no_data", "No pitot data. Check the Pitot node.")
    from dataclasses import asdict
    cal = asdict(c.deriver.air_cal)
    cal["zero_offset"] = st.mean  # raw reading at zero flow
    c.deriver.save_calibration("airspeed", cal)
    c.ui.event("calibration.changed", {"kind": "airspeed"})
    return {"zero_offset": cal["zero_offset"]}


@router.post("/calibration/tare-balance")
async def tare_balance(c: Core = Depends(core)) -> dict:
    await _still_air_window(c, "Taring the balance")
    from dataclasses import asdict
    cal = asdict(c.deriver.bal_cal)
    for cell, key in c.deriver.sources["cells"].items():
        st = c.store.stats(key, 2.0)
        if not st.n:
            raise fail(409, "no_data", "No load-cell data. Check the force-balance node.")
        cal["cells"][cell]["tare"] = st.mean
    c.deriver.save_calibration("balance", cal)
    c.ui.event("calibration.changed", {"kind": "balance"})
    return {"tare": {k: v["tare"] for k, v in cal["cells"].items()}}


class CaptureBody(Body):
    kind: Literal["airspeed", "balance"]
    cell: str | None = None
    seconds: float = Field(5.0, ge=1, le=30)


@router.post("/calibration/capture", dependencies=ADMIN)
async def capture(body: CaptureBody, c: Core = Depends(core)) -> dict:
    key = c.deriver.sources["dp"] if body.kind == "airspeed" else c.deriver.sources["cells"].get(body.cell or "")
    if not key:
        raise fail(400, "invalid_cell", "Unknown load cell")
    await asyncio.sleep(body.seconds)
    st = c.store.stats(key, body.seconds)
    if not st.n:
        raise fail(409, "no_data", "No data from the sensor")
    return {"mean": st.mean, "sd": st.sd, "n": st.n}


class CalibrationBody(Body):
    kind: Literal["airspeed", "balance"]
    points: list[tuple[float, float]] = Field(min_length=2, max_length=200)
    cell: str | None = None
    reference: str = Field("", max_length=200)
    tubing: str = Field("", max_length=200)
    note: str = Field("", max_length=500)


@router.post("/calibrations", dependencies=ADMIN)
async def save_calibration(body: CalibrationBody, c: Core = Depends(core)) -> dict:
    from dataclasses import asdict
    if body.kind == "airspeed":
        pts = [(s - c.deriver.air_cal.zero_offset, p) for s, p in body.points]
        try:
            coeffs = fit_polynomial(pts, degree=2, through_origin=True)
        except ValueError as e:
            raise fail(400, "bad_points", str(e)) from e
        resid = [p - sum(k * s**i for i, k in enumerate(coeffs)) for s, p in pts]
        cal = asdict(c.deriver.air_cal)
        cal.update({"coeffs": coeffs, "points": body.points, "reference": body.reference or cal["reference"],
                    "calibrated": _today(),
                    "tubing": body.tubing or cal["tubing"], "note": body.note or "Calibrated in the UI"})
        c.deriver.save_calibration("airspeed", cal)
        return {"coeffs": coeffs, "residuals": resid}
    cal = asdict(c.deriver.bal_cal)
    if body.cell not in cal["cells"]:
        raise fail(400, "invalid_cell", "Unknown load cell")
    # points: (raw counts, mass in g) → slope counts/N
    pts = [(m * 9.80665 / 1000.0, raw) for raw, m in body.points]
    n = len(pts)
    sx, sy = sum(p[0] for p in pts), sum(p[1] for p in pts)
    sxx, sxy = sum(p[0] ** 2 for p in pts), sum(p[0] * p[1] for p in pts)
    den = n * sxx - sx * sx
    if abs(den) < 1e-12:
        raise fail(400, "bad_points", "Use at least two different masses")
    k = (n * sxy - sx * sy) / den
    if not math.isfinite(k) or abs(k) < 1.0:
        raise fail(400, "bad_points", "The readings hardly change with the mass (less than 1 count per newton). "
                   "Check that the weights hang on the selected cell, then capture again.")
    cal["cells"][body.cell]["k"] = k
    cal["method"] = f"{n}-point weights, {body.note}".strip(", ")
    cal["calibrated"] = _today()
    c.deriver.save_calibration("balance", cal)
    return {"k": k}


def _today() -> str:
    from datetime import datetime
    return datetime.now().strftime("%Y-%m-%d %H:%M")


# ---------------------------------------------------------------- sequences
class SequenceBody(Body):
    name: str
    end: Literal["stop", "hold"] = "stop"
    steps: list[dict[str, Any]]


@router.get("/sequences")
def sequences(c: Core = Depends(core)) -> dict:
    return {"sequences": c.sequences.list(), "status": c.sequences.status()}


@router.post("/sequences")
async def create_sequence(body: SequenceBody, c: Core = Depends(core)) -> dict:
    try:
        return c.sequences.save(None, body.model_dump())
    except (ValueError, KeyError, TypeError) as e:
        raise fail(400, "invalid_sequence", str(e)) from e


@router.put("/sequences/{seq_id}")
async def update_sequence(seq_id: RowId, body: SequenceBody, c: Core = Depends(core)) -> dict:
    try:
        return c.sequences.save(seq_id, body.model_dump())
    except (ValueError, KeyError, TypeError) as e:
        raise fail(400, "invalid_sequence", str(e)) from e


@router.delete("/sequences/{seq_id}")
async def delete_sequence(seq_id: RowId, c: Core = Depends(core)) -> dict:
    c.sequences.delete(seq_id)
    return {}


@router.post("/sequences/{seq_id}/start")
async def start_sequence(seq_id: RowId, c: Core = Depends(core)) -> dict:
    try:
        c.sequences.start(seq_id)
    except ValueError as e:
        raise fail(409, "cannot_start", str(e)) from e
    return {"status": c.sequences.status()}


class PauseBody(Body):
    paused: bool


@router.post("/sequences/pause")
async def pause_sequence(body: PauseBody, c: Core = Depends(core)) -> dict:
    c.sequences.pause(body.paused)
    return {"status": c.sequences.status()}


@router.post("/sequences/stop")
async def stop_sequence(c: Core = Depends(core)) -> dict:
    c.sequences.stop()
    c.control.stop("sequence_stopped")
    return {"status": None}


# ---------------------------------------------------------------- nodes
async def _node(coro: Any) -> Any:
    try:
        return await coro
    except NodeError as e:
        raise fail(409 if e.code in ("offline", "timeout", "busy") else 400, e.code, e.message) from e


@router.get("/nodes")
def nodes(c: Core = Depends(core)) -> dict:
    return {"nodes": c.hub.summary(), "firmware": c.firmware_info(),
            "templates": {k: {"title": v["title"]} for k, v in TEMPLATES.items()}}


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
    return await _node(c.hub.command(device_id, "component.action", body.model_dump(), timeout=45))


class AdoptBody(Body):
    name: str = Field(min_length=1, max_length=60)
    template: str


@router.post("/nodes/{device_id}/adopt", dependencies=ADMIN)
async def adopt(device_id: str, body: AdoptBody, c: Core = Depends(core)) -> dict:
    return await _node(c.hub.adopt(device_id, body.name, body.template))


class ConfigBody(Body):
    config: dict[str, Any]


@router.put("/nodes/{device_id}/config", dependencies=ADMIN)
async def put_config(device_id: str, body: ConfigBody, c: Core = Depends(core)) -> dict:
    applied = await _node(c.hub.set_config(device_id, body.config))
    return {"ok": True, "applied": applied}


class RenameBody(Body):
    name: str = Field(min_length=1, max_length=60)


@router.patch("/nodes/{device_id}", dependencies=ADMIN)
async def rename_node(device_id: str, body: RenameBody, c: Core = Depends(core)) -> dict:
    c.hub.rename(device_id, body.name)
    return {"ok": True}


@router.delete("/nodes/{device_id}", dependencies=ADMIN)
async def forget_node(device_id: str, c: Core = Depends(core)) -> dict:
    await c.hub.forget(device_id)
    c.ui.event("channels.changed", {"key": None})
    return {"ok": True}


@router.post("/nodes/{device_id}/reboot", dependencies=ADMIN)
async def reboot_node(device_id: str, c: Core = Depends(core)) -> dict:
    return await _node(c.hub.command(device_id, "node.reboot", {"delay_ms": 300}))


class OtaBody(Body):
    ids: list[str]


@router.post("/nodes/ota", dependencies=ADMIN)
async def ota(body: OtaBody, c: Core = Depends(core)) -> dict:
    fw = c.firmware_info()
    if not fw.get("version"):
        raise fail(409, "no_firmware", "No node firmware image is installed on this system.")

    async def run(job: Any) -> dict:
        for i, did in enumerate(body.ids):
            c.jobs.update(job, i / max(1, len(body.ids)), f"Updating {did} to {fw['version']}…")
            # A path, not a URL: the node resolves it against the server it is connected to. The
            # browser's Host header (localhost on the kiosk) would point the node at itself.
            url = f"/firmware/{fw['version']}/{fw['app']}"
            # The node replies only after download and verification (firmware/README.md): allow minutes.
            await c.hub.command(did, "ota.start", {"url": url, "sha256": fw["sha256"], "size": fw["size"], "version": fw["version"]},
                                timeout=600)
            for _ in range(240):
                await asyncio.sleep(1)
                s = c.hub.sessions.get(did)
                if s and s.hello.get("fw", {}).get("version") == fw["version"]:
                    c.jobs.update(job, line=f"{did}: running {fw['version']}")
                    break
            else:
                raise RuntimeError(f"{did} did not come back with the new firmware")
        return {"updated": body.ids}

    return c.jobs.start("ota", "Update node firmware", run).as_dict()


@router.get("/serial-ports", dependencies=ADMIN)
async def serial_ports(c: Core = Depends(core)) -> dict:
    try:
        return await c.agent.call("serial.list")
    except AgentError as e:
        raise fail(503, "agent", str(e)) from e


class FlashBody(Body):
    port: str
    name: str = Field("", max_length=60)


@router.post("/nodes/flash", dependencies=ADMIN)
async def flash(body: FlashBody, c: Core = Depends(core)) -> dict:
    fw = c.firmware_info()
    if not fw.get("version") and not c.agent.simulated:
        raise fail(409, "no_firmware", "No node firmware image is installed on this system.")

    async def run(job: Any) -> dict:
        prov = c.prov_path(job.id)
        images = c.flash_images(fw, body.name, prov)
        try:
            res = await c.agent.call("serial.flash", {"port": body.port, "images": images})
            code = await follow_agent_job(c.agent, res["job"], lambda line: c.jobs.update(job, line=line))
        finally:
            prov.unlink(missing_ok=True)  # it holds the AP passphrase and the node token
        if code != 0:
            raise RuntimeError("Flashing failed. Check the cable and hold BOOT while it connects.")
        if c.agent.simulated and c.sim_spawn:
            c.sim_spawn("aoa")
        return {"ok": True}

    return c.jobs.start("flash", "Flash a new node", run).as_dict()


# ---------------------------------------------------------------- system
@router.get("/system")
def system(c: Core = Depends(core)) -> dict:
    return {**c.system_flags(), "mode": c.settings.mode, "version": c.version(), "firmware": c.firmware_info()}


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
    if c.control.mode != "stopped" or c.sequences.active:
        # The job restarts the backend, which stops the fan and cuts a program short.
        raise fail(409, "tunnel_running", f"Stop the fan first: {title.lower()} restarts the control software, "
                                          "which stops the fan.")
    if c.control.hold:
        raise fail(409, "busy", f"{c.control.hold} is in progress. Try again when it is done.")
    # The fan must not start meanwhile either: the job restarts the backend, which stops it. Set
    # here, before the job is even scheduled, so no start can slip in between.
    hold = f"{title} (the control software restarts)"
    c.control.hold = hold

    async def run(job: Any) -> dict:
        try:
            res = await c.agent.call(action)
            code = await follow_agent_job(c.agent, res["job"], lambda line: c.jobs.update(job, line=line))
        finally:
            if c.control.hold == hold:
                c.control.hold = None
        if code != 0:
            raise RuntimeError(f"{title} failed (exit code {code})")
        return {"exit": code}
    return c.jobs.start(action, title, run).as_dict()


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
    """Access point, internet uplink and connected nodes. The AP passphrase only for the admin."""
    agent_ap = await _agent(c, "ap.get")
    ap = {k: v for k, v in agent_ap.items() if k != "psk"}
    ap["address"] = AP_ADDRESS
    if c.auth.valid(request.cookies.get("wt_admin")):
        ap["psk"] = agent_ap.get("psk", "")
    up = await _agent(c, "uplink.status")
    try:  # saved uplink networks; fails without NetworkManager or the second adapter
        saved = (await c.agent.call("uplink.list", {"scan": False})).get("saved", [])
    except AgentError:
        saved = []
    return {"ap": ap, "uplink": up, "saved": saved, "clients": [n for n in c.hub.summary() if n["online"]]}


class ApBody(Body):
    ssid: str = Field(min_length=1, max_length=32)
    psk: str = Field(min_length=8, max_length=63)
    channel: int = Field(6, ge=1, le=13)


@router.put("/system/ap", dependencies=ADMIN)
async def set_ap(body: ApBody, c: Core = Depends(core)) -> dict:
    """Change the AP. The agent reverts it after `revert_in` s unless confirmed; nodes commit new
    credentials as soon as they reconnect, so before that revert they are given the old ones back."""
    old = await _agent(c, "ap.get")
    old_ssid, old_psk = str(old.get("ssid", "")), str(old.get("psk", ""))
    # Nodes reconnect as soon as they get new credentials: only tell them about a real change.
    if old.get("pending"):
        raise fail(409, "busy", "An earlier change of the network waits for confirmation. "
                                "Keep it, or wait until the old settings are back.")
    if (old_ssid, old_psk, int(old.get("channel", 0))) == (body.ssid, body.psk, body.channel):
        return {"changed": False}
    await c.nodes_wifi(body.ssid, body.psk)
    try:
        res = await _agent(c, "ap.set", body.model_dump())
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
    if not c.agent.simulated:
        raise fail(404, "not_found", "Only available in demo mode")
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

        rows = await asyncio.to_thread(write_csv, fw, t0, t1, path, prog)
        await asyncio.to_thread(os.sync)
        c.jobs.update(job, 1.0, f"Saved {path.name} ({rows} rows)")
        return {"file": path.name, "rows": rows, "device": body.device}

    return c.jobs.start("export", "Export to USB stick", run).as_dict()


# ---------------------------------------------------------------- auth
class PinBody(Body):
    pin: str = Field(min_length=4, max_length=8, pattern=r"^\d+$")


@router.post("/auth/unlock")
async def unlock(body: PinBody, response: Response, c: Core = Depends(core)) -> dict:
    try:
        token = c.auth.unlock(body.pin)
    except PermissionError as e:
        raise fail(429, "too_many", str(e)) from e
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
