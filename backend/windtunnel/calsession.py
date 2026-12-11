"""The force balance's weight calibration as a session kept on the Pi (D67).

A calibration of ~35 load cases takes an hour or two, so it is stored as it goes: a reload, the
kiosk restarting or another device carries on where it was. Each capture is a reading of every
cell: the settling time is waited, then the averaging time is averaged robustly (samples farther
than 5 · 1.4826 · MAD from the median are left out). The readings alternate:

    zero (nothing on it) → load → zero → load → zero …

A load case is its loaded reading minus its zeros before and after, interpolated in time to the
loaded reading: the cells' drift and creep over the session do not reach the fit. The zero after
one case is the zero before the next. How far the cells came back to zero is shown per case; a
case whose readings moved during the averaging, did not come back to zero or had many samples
left out is flagged, never refused.

`method`: "matrix" (the full calibration), "scales" (the quick one) or "check" (known loads read
with the calibration in use, after mounting it elsewhere: nothing is fitted)."""

from __future__ import annotations

import asyncio
import csv
import io
import json
import logging
import math
import uuid
from collections.abc import Callable, Iterable
from datetime import datetime
from typing import Any

from . import balance as bal
from .channels import Sample, is_valid
from .clock import US, now_us
from .physics import G

log = logging.getLogger(__name__)

KEY = "balance_calibration"  # the session, a setting (one at a time)
METHODS = ("matrix", "scales", "check")
ROBUST_K = 5.0  # samples farther than this many robust standard deviations from the median are left out
MAD_SIGMA = 1.4826  # the MAD of normal noise times this is its standard deviation
REJECT_WARN = 0.02  # a reading that left out more than this share of its samples is flagged
CHAIN_S = 120.0  # a zero older than this before a load: a fresh one is suggested
RETURN_SHARE = 0.005  # coming back to zero worse than this share of the known load (in N) is flagged
RETURN_NOISE = 4.0  # … and worse than this many standard errors of the two zeros' difference
DRIFT_SDS = 2.0  # a reading moved more than this many sample standard deviations while it was averaged: unsteady
MIN_MAD = 1.0  # counts: a reading of a quiet or quantized cell (MAD 0) still leaves out a misread
FEW_SHARE = 0.5  # a reading with fewer samples than this share of the cell's usual count is flagged
MIN_SAMPLES = 3  # fewer: the reading is refused (the node dropped out)
STEADY_S = 5.0  # the live steadiness looks at the last 5 s
SETTLE_S, AVERAGE_S = 10.0, 15.0  # the defaults
MAX_SETTLE_S, MAX_AVERAGE_S = 120.0, 120.0
MAX_READINGS = 500
MAX_PLAN = 200
MAX_GRAMS = 20000.0
HOLD = "Calibrating the balance"


class SessionError(ValueError):
    """Refused, with the reason in words (the API answers 409)."""


class PlanError(ValueError):
    """A load plan that cannot be read, in words with its line (the API answers 400)."""


# --------------------------------------------------------------------------- robust averaging
def _median(sorted_vals: list[float]) -> float:
    n = len(sorted_vals)
    return sorted_vals[n // 2] if n % 2 else 0.5 * (sorted_vals[n // 2 - 1] + sorted_vals[n // 2])


def robust_stats(samples: Iterable[Sample]) -> dict[str, float] | None:
    """A reading from samples: {mean, sd, n, rejected, slope}. Samples farther than ROBUST_K
    robust standard deviations (1.4826 · MAD, the MAD at least MIN_MAD: a quiet cell's misread is
    still left out) from the median are left out, then the rest are averaged. `slope`: counts per
    second over the kept samples (least squares), for the steadiness. None without valid samples."""
    pts = [(t, float(v)) for t, v, st in samples if v is not None and is_valid(st) and math.isfinite(v)]
    if not pts:
        return None
    vals = sorted(v for _, v in pts)
    med = _median(vals)
    mad = _median(sorted(abs(v - med) for v in vals))
    limit = ROBUST_K * MAD_SIGMA * max(mad, MIN_MAD)
    kept = [(t, v) for t, v in pts if abs(v - med) <= limit]
    n = len(kept)
    mean = sum(v for _, v in kept) / n
    sd = math.sqrt(sum((v - mean) ** 2 for _, v in kept) / (n - 1)) if n > 1 else 0.0
    t_first = kept[0][0]
    ts = [(t - t_first) / US for t, _ in kept]
    tm = sum(ts) / n
    stt = sum((t - tm) ** 2 for t in ts)
    slope = sum((t - tm) * (v - mean) for t, (_, v) in zip(ts, kept, strict=True)) / stt if stt > 0 else 0.0
    return {"mean": mean, "sd": sd, "n": n, "rejected": len(pts) - n, "slope": slope}


def steady(stats: dict[str, float], seconds: float) -> bool:
    """Whether a reading stayed put while it was averaged: it moved (slope · time) by no more than
    DRIFT_SDS of its own noise."""
    return abs(stats["slope"]) * seconds <= DRIFT_SDS * stats["sd"]


# --------------------------------------------------------------------------- load plans
DIR_WORDS = {"down": "weight", "+x": "pull downstream (+x)", "-x": "pull upstream (−x)", "+y": "pull to +y", "-y": "pull to −y"}


def _num(text: str, decimal_comma: bool) -> float:
    t = text.strip().replace("−", "-")
    if decimal_comma:
        t = t.replace(",", ".")
    v = float(t)
    if not math.isfinite(v):
        raise ValueError(text)
    return v


def parse_plan(text: str, offset: list[float]) -> tuple[list[dict[str, Any]], list[str]]:
    """A load plan from CSV: columns name (optional), direction (down, +x, −x, +y, −y), grams, x_mm,
    y_mm, z_mm (mm from O, the centre of the platform's top surface, in the balance's axes); other
    columns are ignored. Commas or semicolons (then decimal commas) separate. `offset` (mm) is
    added to every point: where the fixture's own zero is. Returns (items, warnings)."""
    first = next((ln for ln in text.splitlines() if ln.strip()), None)
    if first is None:
        raise PlanError("The file is empty.")
    semi = first.count(";") > first.count(",")
    # each row with its line in the file; rows of nothing but separators (a spreadsheet's) left out
    rows = [(n, r) for n, r in enumerate(csv.reader(text.splitlines(), delimiter=";" if semi else ","), start=1)
            if any(c.strip() for c in r)]
    head = [h.strip().lower() for h in rows[0][1]]
    need = ("direction", "grams", "x_mm", "y_mm", "z_mm")
    missing = [h for h in need if h not in head]
    if missing:
        raise PlanError(f"The first line must name the columns; missing: {', '.join(missing)}. Expected: name, direction, "
                        "grams, x_mm, y_mm, z_mm.")
    col = {h: head.index(h) for h in (*need, "name") if h in head}
    items: list[dict[str, Any]] = []
    for ln, row in rows[1:]:
        if len(items) >= MAX_PLAN:
            raise PlanError(f"At most {MAX_PLAN} load cases.")

        def cell(h: str, row: list[str] = row) -> str:
            i = col[h]
            return row[i].strip() if i < len(row) else ""

        d = cell("direction").replace("−", "-").lower()
        if d not in bal.PULLS:
            raise PlanError(f"Line {ln}: direction '{cell('direction')}' is not one of down, +x, -x, +y, -y.")
        try:
            grams = _num(cell("grams"), semi)
            point = [_num(cell(h), semi) + o for h, o in zip(("x_mm", "y_mm", "z_mm"), offset, strict=True)]
        except ValueError:
            raise PlanError(f"Line {ln}: grams, x_mm, y_mm and z_mm must be numbers.") from None
        if not 0 < grams <= MAX_GRAMS:
            raise PlanError(f"Line {ln}: grams must be above 0 and at most {MAX_GRAMS:.0f}.")
        if any(abs(v) > bal.MAX_MM for v in point):
            raise PlanError(f"Line {ln}: a coordinate is more than {bal.MAX_MM:.0f} mm from O.")
        name = (cell("name") if "name" in col else "") or str(len(items) + 1)
        items.append({"name": name[:40], "text": "", "dir": d, "grams": grams, "point": [round(v, 3) for v in point]})
    if not items:
        raise PlanError("The file has no load cases under its first line.")
    names = [it["name"] for it in items]
    twice = sorted({n for n in names if names.count(n) > 1})
    warnings = [f"These names are used more than once: {', '.join(twice)}."] if twice else []
    return items, warnings


# --------------------------------------------------------------------------- the session
def _well_formed(d: Any) -> bool:
    """A stored session of the shape this module writes (a damaged database is set aside)."""
    try:
        ok = (isinstance(d, dict) and d["method"] in METHODS and d["standing"] in bal.STANDINGS
              and all(isinstance(d[k], (int, float)) for k in ("settle_s", "average_s", "next_id", "started"))
              and isinstance(d["plan"], list) and isinstance(d["setup"], str) and isinstance(d["sensors"], str)
              and isinstance(d["readings"], list) and len(d["offset"]) == 3 and "saved" in d and "id" in d)
        for r in d["readings"] if ok else []:
            ok = ok and r["kind"] in ("zero", "load") and isinstance(r["t0"], int) and isinstance(r["t1"], int) and all(
                isinstance(st[k], (int, float)) for st in r["cells"].values() for k in ("mean", "sd", "n", "rejected", "slope"))
            if r["kind"] == "load":
                ok = ok and r["load"]["dir"] in bal.PULLS and float(r["load"]["grams"]) > 0 and len(r["load"]["point"]) == 3
        return ok
    except (KeyError, TypeError, AttributeError, ValueError):
        return False


def _iso(t_us: int | None) -> str:
    return "" if t_us is None else datetime.fromtimestamp(t_us / US).isoformat(timespec="seconds")


def _mid(r: dict) -> float:
    return 0.5 * (r["t0"] + r["t1"])


class CalibrationSession:
    """The one calibration session (or none), kept in the database as it goes, and its capture.

    `control` holds the fan off while a capture runs; `plant` (demo only) carries the known load
    described, from its capture until the next zero is taken."""

    def __init__(self, db: Any, store: Any, deriver: Any, control: Any, plant: Any, event: Callable[[str, dict], None]):
        self.db, self.store, self.deriver, self.control, self.plant, self._event = db, store, deriver, control, plant, event
        self.data: dict[str, Any] | None = self._load()
        self.capture: dict[str, Any] | None = None  # {kind, phase, until (µs), load}
        self.error: str | None = None  # why the last capture failed (it runs after its request returned)
        self._task: asyncio.Task | None = None

    def _load(self) -> dict[str, Any] | None:
        d = self.db.get_setting(KEY)
        if d is None:
            return None
        if not _well_formed(d):  # a damaged database: kept aside (its readings), not used
            self.db.set_setting(KEY + "_damaged", d)
            self.db.set_setting(KEY, None)
            log.error("The stored balance calibration session cannot be read: it was set aside as setting %s_damaged.", KEY)
            return None
        return d

    def _save(self) -> None:
        self.db.set_setting(KEY, self.data)

    def emit(self) -> None:
        self._event("balance.calibration", self.view())

    # --- what the setup is now
    def _setup(self) -> bal.Setup:
        return self.deriver.balance

    def _setup_key(self) -> str:
        """What a session's readings depend on: the cells (not their labels, the balance's name, its
        mounting or the model point, which a session does not use)."""
        return json.dumps([{k: v for k, v in c.items() if k != "label"} for c in self._setup().to_dict()["cells"]],
                          sort_keys=True)

    def stale(self) -> bool:
        """The balance's cells were set up again (or their channels changed) since the session
        started: what was captured belongs to the old cells."""
        return self.data is not None and (self.data["setup"] != self._setup_key()
                                           or self.data["sensors"] != self.deriver.sensors("balance"))

    # --- starting, settings, plan
    def builtin_plan(self, method: str) -> list[dict[str, Any]]:
        s = self._setup()
        return bal.plan_quick(s) if method == "scales" else bal.plan(s)

    def start(self, method: str, standing: str, settle_s: float, average_s: float, replace: bool = False,
              plan: list[dict[str, Any]] | None = None, offset: list[float] | None = None) -> None:
        """A new session. One in progress with readings that were not saved is replaced only when
        asked for (`replace`): its readings are lost."""
        if self.capture:
            raise SessionError("A capture is running. Wait for it, or cancel it.")
        if self.data is not None and self.data["readings"] and not self.data["saved"] and not replace:
            n = len(self.cases())
            raise SessionError(f"A calibration with {n} load case{'' if n == 1 else 's'} is in progress and not saved. "
                               "Continue it, or say that the new one replaces it.")
        self.data = {"id": uuid.uuid4().hex, "method": method, "standing": standing, "settle_s": settle_s,
                     "average_s": average_s, "offset": offset or [0.0, 0.0, 0.0],
                     "plan": plan if plan is not None else self.builtin_plan(method),
                     "plan_source": "file" if plan is not None else "builtin", "readings": [], "next_id": 1, "started": now_us(),
                     "setup": self._setup_key(), "sensors": self.deriver.sensors("balance"), "saved": None}
        self.error = None
        self._clear_load()
        self._save()
        self.emit()

    def _need(self) -> dict[str, Any]:
        if self.data is None:
            raise SessionError("No calibration is started.")
        return self.data

    def settings(self, standing: str | None, settle_s: float | None, average_s: float | None) -> None:
        """How the platform stands and the times: the same for every reading, so only before the first."""
        d = self._need()
        if d["readings"] or self.capture:
            raise SessionError("The settings are the same for every reading: they cannot change after the first capture. "
                               "Start a new calibration to change them.")
        for k, v in (("standing", standing), ("settle_s", settle_s), ("average_s", average_s)):
            if v is not None:
                d[k] = v
        self._save()
        self.emit()

    # --- capturing
    def next_kind(self) -> str:
        """What to capture next: a zero first, after a load, and when the last zero is old."""
        rs = self._need()["readings"]
        if not rs or rs[-1]["kind"] == "load":
            return "zero"
        return "zero" if (now_us() - rs[-1]["t1"]) / US > CHAIN_S else "load"

    def begin(self, kind: str, load: dict[str, Any] | None) -> None:
        """Starts a capture (it runs on: the request does not wait for it). The caller has checked
        that the air is still and the fan stopped, and holds the fan."""
        d = self._need()
        if self.capture:
            raise SessionError("A capture is running. Wait for it, or cancel it.")
        if self.stale():
            raise SessionError("The balance was set up again since this calibration started: its captures belong to the "
                               "cells before. Start a new calibration.")
        if d["saved"]:
            raise SessionError("This calibration is saved. Start a new one to capture more.")
        if len(d["readings"]) >= MAX_READINGS:
            raise SessionError(f"This calibration has {MAX_READINGS} readings, the most it can hold. Fit it, or start a new one.")
        if kind == "load":
            if load is None:
                raise SessionError("Say which load is on the balance.")
            if not d["readings"] or d["readings"][-1]["kind"] != "zero":
                raise SessionError("Capture the zero first: take everything off the balance, then capture the zero.")
        if any(c.channel is None for c in self._setup().cells):
            raise SessionError("A cell of the force balance has no channel. Choose one in the balance setup.")
        self.error = None
        self.capture = {"kind": kind, "phase": "settling", "until": now_us() + int(d["settle_s"] * US), "load": load}
        self._task = asyncio.get_running_loop().create_task(self._run(kind, load))
        # Cleared when the task is done, also when it was cancelled before it ever ran (its own
        # try/finally would not run then, and the fan would stay held).
        self._task.add_done_callback(self._finished)
        self.emit()

    def _finished(self, task: asyncio.Task) -> None:
        if task is not self._task:
            return
        if self.control.hold == HOLD:
            self.control.hold = None
        self.capture = None
        self._task = None
        self.emit()

    async def _run(self, kind: str, load: dict[str, Any] | None) -> None:
        d = self._need()
        try:
            if self.plant is not None:  # demo: the simulated balance carries the load from now on
                self.plant.test_load = (None if load is None else
                                        (load["grams"], load["dir"], list(load["point"]), d["standing"]))
            await asyncio.sleep(d["settle_s"])
            t0 = now_us()
            self.capture = {**(self.capture or {}), "phase": "averaging", "until": t0 + int(d["average_s"] * US)}
            self.emit()
            await asyncio.sleep(d["average_s"])
            t1 = now_us()
            if self.control.mode != "stopped" or self.control.motors_running():
                raise SessionError("The fan or a motor was started during the capture. Nothing was saved: capture again.")
            if self.stale():
                raise SessionError("The balance was set up again during the capture. Start a new calibration.")
            cells: dict[str, dict[str, float]] = {}
            for c in self._setup().cells:
                st = robust_stats(self.store.range(c.channel, t0, t1))
                if st is None or st["n"] < MIN_SAMPLES:
                    raise SessionError(f"Too few readings from the load cell {c.label or c.id} ({0 if st is None else st['n']}). "
                                       "Check the force-balance node, then capture again.")
                cells[c.id] = st
            rid = d["next_id"]
            d["next_id"] = rid + 1
            d["readings"].append({"id": rid, "kind": kind, "t0": t0, "t1": t1, "cells": cells, "load": load})
            self._save()
        except SessionError as e:
            self.error = str(e)
        except asyncio.CancelledError:
            self.error = None
        except Exception:  # noqa: BLE001 - a fault must not leave the capture running forever
            log.exception("balance calibration capture failed")
            self.error = "The capture failed (see the log). Capture again."

    def cancel(self) -> None:
        if self._task is not None:
            self._task.cancel()

    def _clear_load(self) -> None:
        if self.plant is not None:
            self.plant.test_load = None

    def remove(self, case_id: int) -> None:
        """Removes a load case (its loaded reading; the zeros stay, they serve the cases around it)."""
        d = self._need()
        if self.capture:
            raise SessionError("A capture is running. Wait for it, or cancel it.")
        i = next((i for i, r in enumerate(d["readings"]) if r["id"] == case_id and r["kind"] == "load"), None)
        if i is None:
            raise SessionError("That load case is not in this calibration.")
        del d["readings"][i]
        if i == len(d["readings"]):  # it was the last reading: the load comes off before the next zero
            self._clear_load()
        self._save()
        self.emit()

    def discard(self) -> None:
        self.cancel()
        self.data = None
        self.error = None
        self._clear_load()
        self.db.set_setting(KEY, None)
        self.emit()

    def mark_saved(self, when: str) -> None:
        d = self._need()
        d["saved"] = when
        self._clear_load()
        self._save()
        self.emit()

    # --- the cases
    def _flags(self, d: dict, zb: dict, ld: dict, za: dict | None, scales: dict[str, float],
               usual: dict[str, float]) -> list[dict[str, str]]:
        setup = self._setup()
        label = {c.id: c.label or c.id for c in setup.cells}
        out: list[dict[str, str]] = []
        age = (ld["t0"] - zb["t1"]) / US - d["settle_s"]  # from the zero to pressing Capture (as the prompt)
        if age > CHAIN_S:
            out.append({"code": "old_zero", "text": f"The zero before was taken {age / 60:.1f} min before the load."})
        unsteady = sorted({label[c] for r in (zb, ld, za) if r for c, st in r["cells"].items()
                           if c in label and not steady(st, d["average_s"])})
        if unsteady:
            out.append({"code": "unsteady", "text": f"Still moving while it was averaged: {', '.join(unsteady)}."})
        many = sorted({label[c] for r in (zb, ld, za) if r for c, st in r["cells"].items()
                       if c in label and st["rejected"] > REJECT_WARN * (st["n"] + st["rejected"])})
        if many:
            out.append({"code": "rejected", "text": f"Many samples left out as outliers: {', '.join(many)}."})
        few = sorted({label[c] for r in (zb, ld, za) if r for c, st in r["cells"].items()
                      if c in label and c in usual and st["n"] < FEW_SHARE * usual[c]})
        if few:
            out.append({"code": "few", "text": f"Fewer readings than usual (the node dropped out?): {', '.join(few)}."})
        if za is not None:
            load_n = ld["load"]["grams"] / 1000 * G
            worst = None
            for c, b in zb["cells"].items():
                a = za["cells"].get(c)
                if a is None or c not in scales:
                    continue
                diff = a["mean"] - b["mean"]
                noise = math.sqrt(b["sd"] ** 2 / max(b["n"], 1) + a["sd"] ** 2 / max(a["n"], 1))
                newtons = abs(diff * scales[c])
                if abs(diff) > RETURN_NOISE * noise and newtons > RETURN_SHARE * load_n and (worst is None or newtons > worst[1]):
                    worst = (c, newtons)
            if worst:
                out.append({"code": "return", "text": f"Did not come back to zero: {label[worst[0]]} by about "
                            f"{worst[1]:.3f} N ({100 * worst[1] / load_n:.1f} % of the load)."})
        return out

    def cases(self) -> list[dict[str, Any]]:
        """The load cases: each loaded reading with its zeros before and after. `reading` (counts
        per cell, zero removed: the zeros interpolated in time to the loaded reading) once the
        zero after is captured, else None. `return` per cell: zero after − zero before (counts)."""
        d = self._need()
        rs = d["readings"]
        scales = {c.id: abs(c.scale()) for c in self._setup().cells}
        # each cell's usual sample count in a reading: the median over the session
        counts: dict[str, list[int]] = {}
        for r in rs:
            for c, st in r["cells"].items():
                counts.setdefault(c, []).append(st["n"])
        usual = {c: _median(sorted(float(x) for x in v)) for c, v in counts.items()}
        out = []
        for i, ld in enumerate(rs):
            if ld["kind"] != "load":
                continue
            zb = rs[i - 1] if i > 0 and rs[i - 1]["kind"] == "zero" else None
            za = rs[i + 1] if i + 1 < len(rs) and rs[i + 1]["kind"] == "zero" else None
            if zb is None:  # not made by this module (a load needs a zero before it)
                continue
            reading = ret = None
            if za is not None:
                f = (_mid(ld) - _mid(zb)) / (_mid(za) - _mid(zb))
                reading = {c: ld["cells"][c]["mean"] - (zb["cells"][c]["mean"] + f * (za["cells"][c]["mean"] - zb["cells"][c]["mean"]))
                           for c in ld["cells"] if c in zb["cells"] and c in za["cells"]}
                ret = {c: za["cells"][c]["mean"] - zb["cells"][c]["mean"] for c in reading}
            load = ld["load"]
            out.append({"id": ld["id"], "name": load.get("name") or "", "plan": load.get("plan"), "dir": load["dir"],
                        "grams": load["grams"], "point": load["point"], "t": ld["t0"],
                        "zero_before": zb["cells"], "loaded": ld["cells"], "zero_after": za["cells"] if za else None,
                        "times": [zb["t0"], ld["t0"], za["t0"] if za else None],
                        "reading": reading, "return": ret,
                        "return_n": {c: v * scales.get(c, 0.0) for c, v in ret.items()} if ret else None,
                        "flags": self._flags(d, zb, ld, za, scales, usual)})
        return out

    def complete(self) -> list[dict[str, Any]]:
        return [c for c in self.cases() if c["reading"] is not None]

    def last_zero(self) -> dict[str, float] | None:
        """The cells' means in the last zero reading (the balance's zero at the end)."""
        zs = [r for r in self._need()["readings"] if r["kind"] == "zero"]
        return {c: st["mean"] for c, st in zs[-1]["cells"].items()} if zs else None

    # --- live steadiness
    def steadiness(self) -> dict[str, dict[str, Any]]:
        """Per cell over the last STEADY_S: {steady, sd, slope} (None without data)."""
        t1 = now_us()
        out: dict[str, dict[str, Any]] = {}
        for c in self._setup().cells:
            st = robust_stats(self.store.range(c.channel, t1 - int(STEADY_S * US), t1)) if c.channel else None
            out[c.id] = None if st is None or st["n"] < 3 else {"steady": steady(st, STEADY_S), "sd": st["sd"],
                                                                 "slope": st["slope"]}
        return out

    # --- for the screens and the export
    def view(self) -> dict[str, Any]:
        if self.data is None:
            return {"session": None, "error": self.error}
        d = self.data
        return {"session": {k: d[k] for k in ("id", "method", "standing", "settle_s", "average_s", "offset", "plan",
                                               "plan_source", "started", "saved")},
                "cases": self.cases(), "readings": len(d["readings"]), "next": self.next_kind(),
                "last_zero": self.last_zero(),
                "zero_age_s": next(((now_us() - r["t1"]) / US for r in reversed(d["readings"]) if r["kind"] == "zero"), None),
                "capture": self.capture, "server_time": now_us(), "error": self.error, "stale": self.stale(),
                "chain_s": CHAIN_S}

    def stored(self) -> dict[str, Any]:
        """What a saved calibration keeps of its session: the settings and every reading."""
        d = self._need()
        return {k: d[k] for k in ("id", "method", "standing", "settle_s", "average_s", "offset", "started", "readings")}

    def export_csv(self, loads: list[str], residuals: dict[int, list[float]]) -> str:
        """Every load case: its load, per cell the zero before, the loaded reading, the zero after,
        the case's reading, its spread and samples, the flags, the times and (when a fit could be
        made) how far off each load it reads."""
        rs = self._need()["readings"]
        cells = list(rs[0]["cells"]) if rs else [c.id for c in self._setup().cells]  # the cells it was read from
        buf = io.StringIO()
        w = csv.writer(buf, lineterminator="\n")
        head = ["case", "name", "direction", "grams", "x_mm", "y_mm", "z_mm"]
        for c in cells:
            head += [f"{c}_zero_before", f"{c}_loaded", f"{c}_zero_after", f"{c}_reading", f"{c}_return",
                     f"{c}_sd", f"{c}_n", f"{c}_rejected"]
        head += ["t_zero_before", "t_loaded", "t_zero_after", "flags"]
        head += [f"residual_{k}" for k in loads]
        w.writerow(head)
        for n, cs in enumerate(self.cases(), start=1):
            row: list[Any] = [n, cs["name"], cs["dir"], cs["grams"], *cs["point"]]
            for c in cells:
                zb, ld, za = cs["zero_before"].get(c), cs["loaded"].get(c), (cs["zero_after"] or {}).get(c)
                row += [f"{zb['mean']:.2f}" if zb else "", f"{ld['mean']:.2f}" if ld else "", f"{za['mean']:.2f}" if za else "",
                        f"{cs['reading'][c]:.2f}" if cs["reading"] and c in cs["reading"] else "",
                        f"{cs['return'][c]:.2f}" if cs["return"] and c in cs["return"] else "",
                        f"{ld['sd']:.2f}" if ld else "", ld["n"] if ld else "", ld["rejected"] if ld else ""]
            row += [_iso(t) for t in cs["times"]]
            row.append(" ".join(f["text"] for f in cs["flags"]))
            res = residuals.get(cs["id"])
            row += [f"{v:.6g}" for v in res] if res else [""] * len(loads)
            w.writerow(row)
        return buf.getvalue()
