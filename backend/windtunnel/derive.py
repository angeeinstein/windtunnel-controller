"""Derived channels (spec backend §6): airspeed per pitot sample; balance loads and formula
channels on a 10 Hz frame from fresh inputs only."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import re
from dataclasses import asdict
from typing import Any

from .channels import Channel, ChannelStore, Sample, St, is_valid
from .clock import now_us
from .db import Database
from .formula import CONSTANTS, FUNCTIONS, Formula, FormulaError
from .library import reference
from .physics import AirspeedCalibration, BalanceCalibration, air_density, airspeed, moment_about

log = logging.getLogger("windtunnel.derive")

# The model in the test section (D50, D51): its name, library number ("" when it is not from the
# library), kind (airfoil or other) and section shape (for drawings), the angle of attack (°), its
# dimensions (m: an airfoil's chord, span and rod position; another model's reference area (m²),
# reference length as `chord` and moment reference point behind the mount), and the ambient
# pressure (hPa). The reference values the formulas use come from library.reference().
DEFAULT_CONSTANTS: dict[str, Any] = {
    "model": "NACA 0012", "model_tag": "", "kind": "airfoil", "shape": {},
    "aoa": 0.0, "chord": 0.10, "span": 0.20, "pivot": 0.025, "area": 0.0, "ref_offset": 0.0, "p_amb": 975.0}
TEXT_CONSTANTS = {"model", "model_tag", "kind"}
DEFAULT_FORMULAS = [
    {"key": "ld", "label": "L/D", "unit": "", "expression": "lift / drag", "digits": 1},
    {"key": "cl", "label": "C_L", "unit": "", "expression": "lift / (q * area)", "digits": 3},
    {"key": "cd", "label": "C_D", "unit": "", "expression": "drag / (q * area)", "digits": 4},
    {"key": "cm", "label": "C_m", "unit": "", "expression": "moment / (q * area * chord)", "digits": 4},
]
SOURCES = {"dp": "pitot.sdp.dp", "temp": "pitot.sdp.temp",
           "cells": {"lift_front": "balance.lift_front.raw", "lift_rear": "balance.lift_rear.raw", "drag": "balance.drag.raw"}}
# What a sensor can measure in place of a typed-in value (D59), and which node channels can (driver,
# channel): the ambient pressure and humidity go into the air density, the model's angle is shown
# beside the angle that was set. Listed rather than found by unit: an output's `_cmd` channels
# (a dimmer in %, a servo in °) and the AS5600's unzeroed `raw` have the same units.
MEASURABLE = {"p_amb": {("bme280", "pressure")}, "humidity": {("bme280", "humidity")}, "aoa": {("as5600", "angle")}}
# A measured value outside these is not used (a garbled reading; the typed-in pressure must be in
# the same range): the typed-in pressure, or dry air, instead.
PLAUSIBLE = {"p_amb": (500.0, 1200.0), "humidity": (0.0, 100.0)}
Q_MIN_PA = 3.0
FLOW_NAMES = {"q", "airspeed", "lift", "drag", "moment"}  # formulas using these need flow


def formula_order(formulas: dict[str, Formula]) -> tuple[list[str], set[str]]:
    """Evaluation order with every formula after the formulas it uses, and the formulas that are
    in (or depend on) a circular reference and so cannot be computed."""
    deps = {k: {n for n in f.names if n in formulas} for k, f in formulas.items()}
    order: list[str] = []
    done: set[str] = set()
    while ready := sorted(k for k, d in deps.items() if k not in done and d <= done):
        order += ready
        done.update(ready)
    return order, set(formulas) - done




class Deriver:
    def __init__(self, store: ChannelStore, db: Database, demo_balance: dict | None = None) -> None:
        self.store = store
        self.db = db
        # Demo: the simulated balance's exact calibration, used while none is saved. It is never
        # written to the database (a demo start on the tunnel must not calibrate the real balance).
        self.demo_balance = demo_balance
        self.constants: dict[str, Any] = {**DEFAULT_CONSTANTS, **db.get_setting("constants", {})}
        self.sources = db.get_setting("sources", SOURCES)
        self.measured_by: dict[str, str | None] = {k: None for k in MEASURABLE} | {
            k: v for k, v in (db.get_setting("measured_by", {}) or {}).items() if k in MEASURABLE}
        self.air_cal = AirspeedCalibration()
        self.bal_cal: BalanceCalibration | None = None  # None: the balance is not calibrated
        # A different model was mounted since the balance was last zeroed (D51): the Model screen
        # asks for a tare. Kept in the settings, so a reload or restart does not lose it.
        self.tare_needed: bool = bool(db.get_setting("tare_needed", False))
        self.formulas: dict[str, Formula] = {}
        self.formula_order: list[str] = []
        self.formula_cyclic: set[str] = set()
        self._load_calibrations()
        self._define()
        self._load_formulas()
        store.subscribe(self._on_samples)

    # --- setup ---------------------------------------------------------------------------
    def _active_calibration(self, kind: str) -> dict | None:
        rows = self.db.query("SELECT data FROM calibrations WHERE kind=? AND active=1 ORDER BY id DESC LIMIT 1", (kind,))
        return json.loads(rows[0]["data"]) if rows else None

    def _load_calibrations(self) -> None:
        data = self._active_calibration("airspeed")
        if data is None:
            self.db.execute("INSERT INTO calibrations(kind,created,active,data) VALUES(?,?,1,?)",
                            ("airspeed", now_us(), json.dumps(asdict(self.air_cal))))
        else:
            for k, v in data.items():
                if hasattr(self.air_cal, k):
                    setattr(self.air_cal, k, [tuple(p) for p in v] if k == "points" else v)
        # The balance has no stand-in: until it is calibrated with known weights it gives no forces.
        data = self._active_calibration("balance")
        self.bal_cal = None
        if data is None and self.demo_balance is not None:
            self.bal_cal = BalanceCalibration.from_dict(self.demo_balance)
        elif data is not None:
            try:
                self.bal_cal = BalanceCalibration.from_dict(data)
            except ValueError:
                # Per-cell factors from before D50: kept in the history, but they cannot give the
                # moment right. The balance needs a calibration with the wizard.
                log.warning("The saved balance calibration is of the old per-cell kind. Calibrate the balance again.")

    def set_tare_needed(self, needed: bool) -> None:
        if needed != self.tare_needed:
            self.tare_needed = needed
            self.db.set_setting("tare_needed", needed)

    def save_calibration(self, kind: str, data: dict) -> None:
        # One transaction: a power cut in between must not leave no active calibration.
        self.db.atomic([("UPDATE calibrations SET active=0 WHERE kind=?", (kind,)),
                        ("INSERT INTO calibrations(kind,created,active,data) VALUES(?,?,1,?)", (kind, now_us(), json.dumps(data)))])
        self.db.event("calibration.changed", {"kind": kind})
        if kind == "balance":
            self.set_tare_needed(False)  # a new zero (tare or calibration) is taken with this model
        self._load_calibrations()

    def _define(self) -> None:
        d = self.store.define
        d(Channel("airspeed", "Airspeed", "m/s", 2, "derived", "Flow", color="--accent", max_age_ms=500,
                  description="Pitot Δp → calibration → density"), rate_hz=100)
        d(Channel("q", "Dynamic pressure", "Pa", 1, "derived", "Flow", color="--q", max_age_ms=500,
                  description="Calibrated pitot Δp"), rate_hz=100)
        d(Channel("tair", "Air temperature", "°C", 1, "derived", "Flow", color="--temp", max_age_ms=1000,
                  description="Pitot node sensor temperature"), rate_hz=100)
        d(Channel("rho", "Air density", "kg/m³", 3, "derived", "Flow", color="--muted", max_age_ms=1000,
                  description="Dry air: 100 · p_amb / (R · T), p_amb in hPa (measured or typed in), T in K; "
                              "with a humidity sensor, moist air (lighter by the water vapour)"), rate_hz=100)
        for key, label, unit, digits, color, desc in (
                ("lift", "Lift", "N", 3, "--lift", "Force balance: calibration matrix · (cells − zero)"),
                ("drag", "Drag", "N", 3, "--drag", "Force balance: calibration matrix · (cells − zero)"),
                ("moment", "Pitching moment", "N·m", 4, "--moment",
                 "About the model's moment reference point (an airfoil's quarter chord), nose-up positive: measured "
                 "about the rod, moved there with the model's dimensions and angle")):
            d(Channel(key, label, unit, digits, "derived", "Forces", color=color, max_age_ms=500, description=desc))

    def _load_formulas(self) -> None:
        if not self.db.query("SELECT 1 FROM formulas LIMIT 1") and not self.db.get_setting("formulas_seeded"):
            for f in DEFAULT_FORMULAS:
                self.db.execute("INSERT INTO formulas(key,label,unit,expression,digits) VALUES(?,?,?,?,?)",
                                (f["key"], f["label"], f["unit"], f["expression"], f["digits"]))
            self.db.set_setting("formulas_seeded", True)
        self.formulas.clear()
        for r in self.db.query("SELECT * FROM formulas ORDER BY rowid"):  # oldest first: their colours stay
            try:
                self.formulas[r["key"]] = Formula(r["expression"])
            except FormulaError as e:
                log.warning("formula %s invalid: %s", r["key"], e)
                continue
            self.store.define(Channel(r["key"], r["label"], r["unit"], r["digits"], "formula", "Coefficients",
                                      color="auto", max_age_ms=500, description=r["expression"]))
        self.formula_order, self.formula_cyclic = formula_order(self.formulas)

    def formula_rows(self) -> list[dict]:
        return [dict(r) for r in self.db.query("SELECT * FROM formulas ORDER BY key")]

    def env_names(self) -> list[str]:
        return sorted(set(self.store.channels) | set(self.constant_env()))

    def constants_dict(self) -> dict[str, Any]:
        """The model constants as the UI shows them, with the reference values the formulas use."""
        env = self.constant_env()
        return {**self.constants, "area": env["area"], "ref_offset": env["ref_offset"], "tare_needed": self.tare_needed,
                "measured_by": dict(self.measured_by)}

    def measured(self, what: str) -> float | None:
        """What the sensor chosen for `what` measures now, if it reports a plausible value."""
        key = self.measured_by.get(what)
        s = self.store.current(key) if key else None
        if s is None or s[1] is None:
            return None
        lo, hi = PLAUSIBLE.get(what, (-math.inf, math.inf))
        return float(s[1]) if lo <= s[1] <= hi else None

    def ambient(self) -> tuple[float, float | None]:
        """The ambient pressure in hPa and relative humidity in % the air density uses: from their
        sensors while those report plausible values, else the typed-in pressure and dry air."""
        p = self.measured("p_amb")
        return (p if p is not None else float(self.constants["p_amb"])), self.measured("humidity")

    def run_constants(self) -> dict[str, Any]:
        """What a run keeps of the setup: the constants, and the air the density used at its start
        (the typed-in p_amb among the constants may not be it)."""
        p, rh = self.ambient()
        return {**self.constants_dict(), "air": {"p_amb": p, "humidity": rh}}

    def set_measured_by(self, what: str, key: str | None) -> None:
        """Which channel measures `what` (MEASURABLE), or None: typed in (the AoA: set only)."""
        if what not in MEASURABLE:
            raise ValueError(f"{what} cannot be measured.")
        if key is not None:
            ch = self.store.channels.get(key)
            if ch is None or ch.kind != "node":
                raise ValueError(f"There is no sensor channel {key}.")
            if (ch.origin.get("driver"), ch.origin.get("channel")) not in MEASURABLE[what]:
                can = " or ".join(sorted(f"{d}.{c}" for d, c in MEASURABLE[what]))
                raise ValueError(f"{ch.label} cannot measure this; it takes a {can} channel.")
        self.measured_by[what] = key
        self.db.set_setting("measured_by", self.measured_by)
        self.db.event("measured_by.changed", {"what": what, "key": key})

    def constant_env(self) -> dict[str, float]:
        """The constants formulas can use: aoa, chord (the reference length), span, area (the
        reference area), pivot, ref_offset (the moment reference point behind the rod), p_amb."""
        c = self.constants
        num = {k: float(c[k]) for k in ("chord", "span", "pivot", "area", "ref_offset")}
        return {"aoa": float(c["aoa"]), "span": num["span"], "pivot": num["pivot"], "p_amb": self.ambient()[0],
                **reference({**num, "kind": c["kind"]})}

    def check_key(self, key: str) -> None:
        """A formula's key is a name other formulas use: it must not hide a constant, a function or
        another channel, or calculations would silently use the wrong value."""
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,31}", key):
            raise FormulaError("The key must start with a letter and use only letters, digits and _ (at most 32).")
        if key in self.constant_env() or key in CONSTANTS:
            raise FormulaError(f"'{key}' is a model constant. Choose another key.")
        if key in FUNCTIONS:
            raise FormulaError(f"'{key}' is a function. Choose another key.")
        ch = self.store.channels.get(key)
        if ch is not None and ch.kind != "formula":
            raise FormulaError(f"'{key}' is already a channel ({ch.label}). Choose another key.")

    def check_formula(self, key: str, expression: str) -> Formula:
        self.check_key(key)
        f = Formula(expression)
        known = set(self.env_names())
        unknown = [n for n in f.names if n not in known]
        if unknown:
            raise FormulaError(f"Unknown name '{unknown[0]}'")
        if key in f.names:
            raise FormulaError("A formula cannot use itself")
        _, cyclic = formula_order({**self.formulas, key: f})
        if key in cyclic:
            via = sorted(n for n in f.names if n in cyclic)
            raise FormulaError(f"Circular reference through '{via[0]}'" if via else "Circular reference")
        return f

    def save_formula(self, key: str, label: str, unit: str, expression: str, digits: int) -> None:
        self.check_formula(key, expression)
        # Stored values keep the meaning they were recorded with. The channels table labels them
        # (also after their formula was deleted), so the checks look there.
        known = self.db.query("SELECT unit FROM channels WHERE key=?", (key,))
        if known and self.db.has_samples(key):
            if not self.db.query("SELECT 1 FROM formulas WHERE key=?", (key,)):
                raise FormulaError(f"'{key}' was used by a deleted formula and still has recorded values under "
                                   "that name. Choose another key.")
            if known[0]["unit"] != unit:
                # A channel has one unit for all its stored values: relabelling them would be wrong.
                raise FormulaError(f"'{key}' already has recorded values in {known[0]['unit'] or 'no unit'}. "
                                   "For another unit, create a new formula with its own key.")
        self.db.execute("INSERT INTO formulas(key,label,unit,expression,digits) VALUES(?,?,?,?,?) ON CONFLICT(key) DO UPDATE "
                        "SET label=excluded.label, unit=excluded.unit, expression=excluded.expression, digits=excluded.digits",
                        (key, label, unit, expression, digits))
        self.db.event("formula.changed", {"key": key, "expression": expression})
        self._load_formulas()

    def delete_formula(self, key: str) -> None:
        self.db.execute("DELETE FROM formulas WHERE key=?", (key,))
        self.formulas.pop(key, None)
        self.store.remove(key)
        self.formula_order, self.formula_cyclic = formula_order(self.formulas)

    def set_constants(self, values: dict[str, Any]) -> None:
        allowed = set(DEFAULT_CONSTANTS)
        for k, v in values.items():
            if k in allowed:
                self.constants[k] = str(v) if k in TEXT_CONSTANTS else v if k == "shape" else float(v)
        self.db.set_setting("constants", self.constants)
        self.db.event("constant.changed", {k: v for k, v in values.items() if k in allowed})

    # --- per-sample: airspeed ------------------------------------------------------------------
    def _follow_freshness(self, src: Channel, keys: tuple[str, ...], floor_ms: int) -> None:
        """Values derived per sample are as fresh as their source: a slow sensor must not look lost."""
        for k in keys:
            self.store.channels[k].max_age_ms = max(floor_ms, src.max_age_ms)

    def _on_samples(self, ch: Channel, samples: list[Sample]) -> None:
        if ch.key == self.sources["temp"]:
            self._follow_freshness(ch, ("tair",), 1000)
            self.store.add("tair", samples)
            return
        if ch.key != self.sources["dp"]:
            return
        self._follow_freshness(ch, ("airspeed", "q"), 500)
        self._follow_freshness(ch, ("rho",), 1000)
        temp = self.store.current(self.sources["temp"])
        t_c = temp[1] if temp else 20.0
        p_hpa, rh = self.ambient()
        rho = air_density(p_hpa, t_c, rh)
        out_q, out_v, out_r = [], [], []
        for t, v, st in samples:
            if v is None or not is_valid(st):
                out_q.append((t, None, st))
                out_v.append((t, None, st))
                continue
            dp = self.air_cal.dp(v)
            out_q.append((t, dp, st))
            out_v.append((t, airspeed(dp, rho), st))
            out_r.append((t, rho, st))
        self.store.add("q", out_q)
        self.store.add("airspeed", out_v)
        if out_r:
            self.store.add("rho", [out_r[-1]])

    def _missing_status(self, key: str, now: int) -> int:
        """Why a channel has no usable value now: the error status of its latest sample (e.g.
        saturated, sensor error) if that sample is recent, otherwise stale."""
        s, ch = self.store.latest.get(key), self.store.channels.get(key)
        if s is not None and ch is not None and now - s[0] <= ch.max_age_ms * 1000 and not is_valid(s[2]):
            return int(s[2])
        return int(St.STALE)

    # --- 10 Hz frame: balance and formulas ----------------------------------------------------
    def frame(self) -> None:
        now = now_us()
        cells = self.sources["cells"]
        raw: dict[str, float] = {}
        sim = False
        missing_st = int(St.STALE)
        for name, key in cells.items():
            s = self.store.current(key, now)
            if s is None:
                raw = {}
                missing_st = self._missing_status(key, now)
                break
            raw[name] = s[1]  # type: ignore[assignment]
            sim |= s[2] == St.SIMULATED
        st = int(St.SIMULATED if sim else St.OK)
        if raw and len(raw) == len(cells):
            try:
                if self.bal_cal is None:
                    raise ValueError("not calibrated")
                loads = self.bal_cal.loads(raw)
                c = self.constant_env()
                loads["moment"] = moment_about(loads["moment"], loads["lift"], loads["drag"], c["ref_offset"], c["aoa"])
            except (ZeroDivisionError, KeyError, TypeError, ValueError):
                # A broken balance calibration must not stop the formulas below.
                loads = {"lift": None, "drag": None, "moment": None}
                st = int(St.NOT_COMPUTABLE)
            for k in ("lift", "drag", "moment"):
                self.store.add(k, [(now, loads[k], st)])
        elif any(k in self.store.latest for k in cells.values()):
            for k in ("lift", "drag", "moment"):
                self.store.add(k, [(now, None, missing_st)])
        env: dict[str, float | None] = dict(self.constant_env())
        simulated: dict[str, bool] = {}  # per input, so a value cached for one formula keeps its provenance
        missing: dict[str, int] = {}  # why an input has no value: its own error status, or stale
        for key in self.formula_cyclic:
            self.store.add(key, [(now, None, int(St.NOT_COMPUTABLE))])
        # Dependencies first, so a formula using another one sees its value from this frame.
        for key in self.formula_order:
            f = self.formulas[key]
            env[key] = None  # until computed below: dependents see "no value", never an older one
            for n in f.names:
                if n in env:
                    continue
                s = self.store.current(n, now)
                env[n] = s[1] if s else None
                simulated[n] = bool(s and s[2] == St.SIMULATED)
                if s is None:
                    missing[n] = self._missing_status(n, now)
            any_sim = any(simulated.get(n, False) for n in f.names)
            absent = [n for n in f.names if env.get(n) is None]
            if absent:
                missing[key] = missing.get(absent[0], int(St.STALE))
                self.store.add(key, [(now, None, missing[key])])
                continue
            if FLOW_NAMES & set(f.names):
                qs = self.store.current("q", now)
                q = qs[1] if qs else None
            else:
                q = None
            if q is not None and q < Q_MIN_PA:
                missing[key] = int(St.NOT_COMPUTABLE)
                self.store.add(key, [(now, None, missing[key])])
                continue
            v = f.evaluate(env)
            if v is None:
                missing[key] = int(St.NOT_COMPUTABLE)
            self.store.add(key, [(now, v, int(St.SIMULATED if any_sim else St.OK) if v is not None else int(St.NOT_COMPUTABLE))])
            env[key] = v
            simulated[key] = any_sim

    async def run(self) -> None:
        while True:
            try:
                self.frame()
            except Exception:  # noqa: BLE001 - keep deriving even if one frame fails
                log.exception("derive frame failed")
            await asyncio.sleep(0.1)
