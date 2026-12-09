"""Derived channels (spec backend §6; D60): airspeed and scaled sensors per sample; balance loads
and formula channels on a 10 Hz frame from fresh inputs only. Which channels feed them (the
sources and the balance setup, D65), what the tunnel uses (the roles) and how each channel looks
are chosen by people."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import re
from dataclasses import asdict, replace
from typing import Any

from . import balance as bal
from .balance import CHANNEL_OF, FORCE_CHANNELS, BalanceCalibration, BalanceError, Converter, Setup
from .channels import Channel, ChannelStore, Sample, St, is_valid
from .clock import now_us
from .db import Database
from .formula import CONSTANTS, FUNCTIONS, Formula, FormulaError, substitute
from .library import reference
from .physics import AirspeedCalibration, air_density, airspeed
from .units import Found, UnitError, factor, infer, same_quantity, show_units

log = logging.getLogger("windtunnel.derive")

# The model in the test section (D50, D51): its name, library number ("" when it is not from the
# library), kind (airfoil or other) and section shape (for drawings), the angle of attack (°), its
# dimensions (m: an airfoil's chord, span and rod position; another model's reference area (m²),
# reference length as `chord` and moment reference point behind the mount), the ambient pressure
# (hPa) and the air temperature (°C, D62), typed in for when no sensor gives them. The reference
# values the formulas use come from library.reference().
DEFAULT_CONSTANTS: dict[str, Any] = {
    "model": "NACA 0012", "model_tag": "", "kind": "airfoil", "shape": {},
    "aoa": 0.0, "chord": 0.10, "span": 0.20, "pivot": 0.025, "area": 0.0, "ref_offset": 0.0, "p_amb": 975.0,
    "t_air": 20.0}
TEXT_CONSTANTS = {"model", "model_tag", "kind"}
DEFAULT_FORMULAS = [
    {"key": "ld", "label": "L/D", "unit": "", "expression": "lift / drag", "digits": 1},
    {"key": "cl", "label": "C_L", "unit": "", "expression": "lift / (q * area)", "digits": 3},
    {"key": "cd", "label": "C_D", "unit": "", "expression": "drag / (q * area)", "digits": 4},
    {"key": "cm", "label": "C_m", "unit": "", "expression": "moment / (q * area * chord)", "digits": 4},
    # Only computable with a balance that measures them (D65): the 6-component one.
    {"key": "cy", "label": "C_Y", "unit": "", "expression": "side / (q * area)", "digits": 4},
    {"key": "cl_roll", "label": "C_l", "unit": "", "expression": "roll / (q * area * span)", "digits": 4},
    {"key": "cn", "label": "C_n", "unit": "", "expression": "yaw / (q * area * span)", "digits": 4},
]
# The channels the built-in values are made from (D60), each chosen on the Channels screen:
#   dp: the pitot tube's differential pressure → airspeed and q
#   temp, pressure, humidity: the air temperature, ambient pressure and relative humidity → air
#     density (and the tair channel); None: the typed-in temperature (constant t_air; the SDP8xx's
#     own temperature is that of its warm box, D62) and pressure (constant p_amb), and dry air
# The force balance's cells are chosen in its setup (D65, setting "balance").
SOURCES: dict[str, str | None] = {"dp": "pitot.sdp.dp", "temp": None, "pressure": None, "humidity": None}
# The quantity each source must measure (the unit of its channel, at any scale).
SOURCE_UNIT = {"dp": "Pa", "temp": "°C", "pressure": "hPa", "humidity": "%"}
# What the tunnel uses, each a channel chosen on the Channels screen (D60): the airspeed the fan
# controller holds, and the model's angle as a sensor measures it (shown beside the AoA).
ROLES: dict[str, str | None] = {"airspeed": "airspeed", "aoa": None}
ROLE_UNIT = {"airspeed": "m/s", "aoa": "°"}
# A measured value outside these is not used (a garbled reading; the typed-in values must be in the
# same range): the typed-in pressure or temperature, or dry air, instead.
PLAUSIBLE = {"pressure": (500.0, 1200.0), "humidity": (0.0, 100.0), "temp": (-30.0, 70.0)}
NAME_RE = r"[A-Za-z_][A-Za-z0-9_]{0,63}"  # chosen names have no dots: node keys (a.b.c) do
SOURCE_TEXT = {"dp": "pitot pressure", "temp": "air temperature", "pressure": "ambient pressure", "humidity": "humidity"}
ROLE_TEXT = {"airspeed": "the airspeed the fan controller holds", "aoa": "the measured model angle"}
# The units of the model constants formulas can use (constant_env).
CONSTANT_UNITS = {"aoa": "°", "chord": "m", "span": "m", "pivot": "m", "area": "m²", "ref_offset": "m", "p_amb": "hPa"}
Q_MIN_PA = 3.0
FLOW_BASE = {"q", "airspeed"}  # formulas using these, or the balance's force channels, need flow (Deriver.flow_names)
# The force channels (D65): label, unit, digits, colour.
FORCE_LOOK = {"lift": ("Lift", "N", 3, "--lift"), "drag": ("Drag", "N", 3, "--drag"),
              "moment": ("Pitching moment", "N·m", 4, "--moment"), "side": ("Side force", "N", 3, "auto"),
              "roll": ("Rolling moment", "N·m", 4, "auto"), "yaw": ("Yawing moment", "N·m", 4, "auto")}
NOMINAL = "nominal: geometry and rated output, not calibrated (±15 %)"
WORDS_OF_KEY = {CHANNEL_OF[k]: w for k, w in bal.WORDS.items()}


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
    def __init__(self, store: ChannelStore, db: Database, demo: Any = None) -> None:
        self.store = store
        self.db = db
        # Demo: the simulated plant. Its balance's exact calibration (for the setup at the start)
        # and its cells' readings at rest stand in while none is saved; they are never written to
        # the database (a demo start on the tunnel must not calibrate or zero the real balance).
        self.demo = demo
        self.constants: dict[str, Any] = {**DEFAULT_CONSTANTS, **db.get_setting("constants", {})}
        self._move_old_cells()
        self.sources: dict[str, Any] = {**SOURCES, **(db.get_setting("sources", {}) or {})}
        self.roles: dict[str, str | None] = {**ROLES, **{k: v for k, v in (db.get_setting("roles", {}) or {}).items() if k in ROLES}}
        # Scaled sensors (D60): key → {input, x0, k, unit}: (input − x0) · k, in `unit`.
        self.scaled: dict[str, dict] = db.get_setting("scaled", {}) or {}
        store.looks = db.get_setting("channel_looks", {}) or {}
        self.air_cal = AirspeedCalibration()
        self.balance: Setup = self._load_balance()
        # The cells' readings with nothing on them (the tare), by channel: a zero belongs to the
        # cell's channel, so a changed setup keeps the zeros of the cells it still uses.
        self.zero: dict[str, float] = self._load_zero()
        # Demo: the exact calibrations of the simulated balance as set up at the start and as each
        # preset sets it up, so switching presets in a demo keeps it calibrated.
        self.demo_cals = [BalanceCalibration.from_dict(demo.exact_calibration(x))
                          for x in (self.balance, *(bal.preset(k) for k in bal.PRESETS))] if demo else []
        self.bal_cal: BalanceCalibration | None = None  # the stored (or demo) calibration, also one for other cells
        self.bal: Converter = Converter(self.balance, None)  # readings → loads about O, for the setup in use
        self.force_keys: dict[str, str] = {}  # measured load → the channel it is shown in (not one people made)
        # A different model was mounted since the balance was last zeroed (D51): the Model screen
        # asks for a tare. Kept in the settings, so a reload or restart does not lose it.
        self.tare_needed: bool = bool(db.get_setting("tare_needed", False))
        self.formulas: dict[str, Formula] = {}
        self.formula_order: list[str] = []
        self.formula_cyclic: set[str] = set()
        self._drop_old_balance_calibrations()
        self._load_calibrations()
        self._define()
        self._define_scaled()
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
        # The balance (D65): the newest weight calibration made with the cells in use (each
        # balance keeps its own when people switch between them); else the nominal loads from its
        # geometry and the cells' rated output, and the last calibration saved, to say it was made
        # with other cells.
        loads = bal.measured_loads(self.balance)
        cals: list[tuple[bool, BalanceCalibration]] = []
        for r in self.db.query("SELECT id, active, data FROM calibrations WHERE kind='balance' ORDER BY id DESC"):
            try:
                cals.append((bool(r["active"]), BalanceCalibration.from_dict(json.loads(r["data"]))))
            except ValueError as e:  # only checked calibrations are stored: a damaged database
                log.error("Balance calibration %s cannot be read (%s): it is not used.", r["id"], e)
        cals += [(not cals and i == 0, cal) for i, cal in enumerate(self.demo_cals)]
        self.bal_cal = next((cal for _, cal in cals if cal.fits(self.balance, loads)),
                            next((cal for active, cal in cals if active), None))
        self.bal = Converter(self.balance, self.bal_cal)

    def _drop_old_balance_calibrations(self) -> None:
        """Balance calibrations from before D65 (the 3 × 3 matrix of lift, drag and moment about
        the rod) are removed once: only test calibrations were made with them (owner, 2026-12-09)."""
        def old_form(data: str) -> bool:
            try:
                return "loads" not in json.loads(data)
            except ValueError:
                return False  # unreadable: _load_calibrations says so and does not use it

        old = [r["id"] for r in self.db.query("SELECT id, data FROM calibrations WHERE kind='balance'") if old_form(r["data"])]
        if old:
            self.db.atomic([("DELETE FROM calibrations WHERE id=?", (i,)) for i in old])
            log.warning("Removed %d force-balance calibration(s) of the old form (before D65). Calibrate the balance "
                        "again: System, Calibration, Force balance.", len(old))
            self.db.event("calibration.removed", {"kind": "balance", "count": len(old),
                                                  "reason": "old form (before D65): calibrate the balance again"})

    def _move_old_cells(self) -> None:
        """The cells chosen on the Channels screen before D65 (sources.cells) become the floor
        balance's setup, once, unless a balance setup exists already: a choice people made is kept."""
        stored = self.db.get_setting("sources", {}) or {}
        if "cells" not in stored:
            return
        cells = stored.pop("cells")
        if self.db.get_setting("balance") is None and isinstance(cells, dict):
            setup = bal.preset("floor3").to_dict()
            for c in setup["cells"]:
                c["channel"] = cells.get(c["id"], c["channel"])
            self.db.set_setting("balance", setup)
        self.db.set_setting("sources", stored)
        log.info("The force balance's cells moved from the Channels screen to the balance setup (D65).")

    def _load_zero(self) -> dict[str, float]:
        zero: dict[str, float] = {}
        stored = self.db.get_setting("balance_zero", {})
        for k, v in (stored if isinstance(stored, dict) else {}).items():
            try:
                zero[str(k)] = float(v)
            except (TypeError, ValueError):  # a damaged database: that cell needs a tare
                log.error("The stored zero of %s cannot be read (%r): tare the balance.", k, v)
        return zero

    def _load_balance(self) -> Setup:
        stored = self.db.get_setting("balance")
        if stored is None:
            return bal.preset(bal.DEFAULT_PRESET)
        try:
            return bal.parse(stored)
        except BalanceError as e:  # only a setup that was checked is stored: a damaged database
            log.error("The stored balance setup cannot be used (%s): the %s preset stands in. Choose the setup again.",
                      e, bal.PRESETS[bal.DEFAULT_PRESET]["title"])
            return bal.preset(bal.DEFAULT_PRESET)

    def set_tare_needed(self, needed: bool) -> None:
        if needed != self.tare_needed:
            self.tare_needed = needed
            self.db.set_setting("tare_needed", needed)

    def save_calibration(self, kind: str, data: dict, fitted: bool) -> None:
        """Stores a new active calibration. `fitted`: a new curve or matrix, made with the sensors
        chosen now (D60: another sensor needs a calibration of its own); a zero keeps the sensors
        its curve was made with. A balance calibration is always fitted, with the cells in use;
        its zero becomes the balance's zero when it was taken standing as the balance is mounted
        (else the platform's own weight pulls the other way: a tare is asked for)."""
        if kind == "balance":
            data = {**data, "made_with": self.balance.channels()}
        elif fitted:
            data = {**data, "made_with": self._sensor(self.sources["dp"])}
        # One transaction: a power cut in between must not leave no active calibration.
        self.db.atomic([("UPDATE calibrations SET active=0 WHERE kind=?", (kind,)),
                        ("INSERT INTO calibrations(kind,created,active,data) VALUES(?,?,1,?)", (kind, now_us(), json.dumps(data)))])
        self.db.event("calibration.changed", {"kind": kind})
        self._load_calibrations()
        if kind == "balance":
            if data["standing"] == self.balance.standing():
                self.set_balance_zero(data["zero"])  # its zero is taken with this model (a tare)
            else:
                self.set_tare_needed(True)
            self._define_forces()

    # --- the force balance (D65) -------------------------------------------------------------------
    def balance_state(self) -> str:
        """none: a cell has no channel; calibrated: a weight calibration (matrix) made with these
        cells is used; scales: a quick calibration (the cells' scales, with the geometry); nominal:
        the loads come from the geometry and the cells' rated output."""
        if any(c.channel is None for c in self.balance.cells):
            return "none"
        return {"matrix": "calibrated", "scales": "scales"}.get(self.bal.method, "nominal")

    def balance_mismatch(self) -> bool:
        """A weight calibration exists, but for other cells (or other loads) than the setup's."""
        return self.bal_cal is not None and self.bal.cal is None

    def zero_of(self, channel: str | None) -> float | None:
        if channel is None:
            return None
        if channel in self.zero:
            return self.zero[channel]
        return self.demo.offset(channel) if self.demo else None

    def _force_key_taken(self, key: str) -> str | None:
        """Why a force channel's key cannot be the balance's (a channel people made before D65
        has it), in words, or None."""
        what = WORDS_OF_KEY[key]
        if key in self.scaled or self.db.query("SELECT 1 FROM formulas WHERE key=?", (key,)):
            return (f"A channel you made has the key “{key}”, which the balance's {what} needs. Delete it on the "
                    "Channels screen first (and make it again under another name).")
        row = self.db.query("SELECT kind FROM channels WHERE key=?", (key,))
        if row and row[0]["kind"] != "derived" and self.db.has_samples(key):
            return (f"Recordings of another channel are kept under the key “{key}”, which the balance's {what} needs: "
                    f"the {what} is not shown (recorded data is never changed).")
        return None

    def balance_problems(self) -> list[str]:
        """What keeps the balance from giving loads, or makes them less sure, in words."""
        out = []
        for c in self.balance.cells:
            name = c.label or c.id
            if c.channel is None:
                out.append(f"{name} has no channel: choose one in the balance setup.")
            elif c.channel not in self.store.channels:
                out.append(f"{name}: there is no channel {c.channel} (is its node adopted?).")
        if any(c.channel and self.zero_of(c.channel) is None for c in self.balance.cells):
            out.append("Not zeroed yet: tare the balance with nothing on the model (Model or Calibration screen).")
        if self.balance_mismatch():
            out.append("The weight calibration was made with other cells: the loads are nominal until the balance is "
                       "calibrated again.")
        out += [p for k in self.bal.loads if (p := self._force_key_taken(CHANNEL_OF[k]))]
        return out

    def balance_dict(self) -> dict[str, Any]:
        """The balance setup screen's and wizard's view (GET /api/balance)."""
        loads = self.bal.loads
        return {"setup": self.balance.to_dict(), "presets": bal.presets(self.balance), "loads": loads,
                "channels": {k: CHANNEL_OF[k] for k in loads}, "state": self.balance_state(),
                "load_states": dict(self.bal.load_states), "calibration_mismatch": self.balance_mismatch(),
                "plan": bal.plan(self.balance), "plan_quick": bal.plan_quick(self.balance),
                "zero": {c.id: self.zero_of(c.channel) for c in self.balance.cells}, "problems": self.balance_problems()}

    def set_balance(self, d: dict[str, Any]) -> None:
        """A new balance setup (BalanceError in words when it cannot be used). Refused while the
        held airspeed is made from the forces. A new mounting asks for a tare (the platform's own
        weight pulls the other way)."""
        self._not_while_holding(*FORCE_CHANNELS)
        setup = bal.parse(d)
        for c in setup.cells:
            ch = self.store.channels.get(c.channel) if c.channel else None
            if c.channel and (ch is None or ch.kind != "node"):
                raise BalanceError(f"{c.label or c.id}: {c.channel} is not a load cell's channel (the raw reading of a "
                                   "node).")
        for k in bal.measured_loads(setup):
            key = CHANNEL_OF[k]
            if (key in self.scaled or key in self.formulas) and (why := self._force_key_taken(key)):
                raise BalanceError(why)
        if setup.mount != self.balance.mount:
            self.set_tare_needed(True)
        self.balance = setup
        self.db.set_setting("balance", setup.to_dict())
        self.db.event("balance.changed", {"setup": setup.to_dict()})
        self._load_calibrations()
        self._define_forces()

    def set_balance_zero(self, zero: dict[str, float]) -> None:
        """The zero (a tare) by cell id: kept by the cells' channels."""
        for c in self.balance.cells:
            if c.channel and c.id in zero:
                self.zero[c.channel] = float(zero[c.id])
        self.db.set_setting("balance_zero", self.zero)
        self.db.event("balance.zeroed", {"zero": dict(zero)})
        self.set_tare_needed(False)  # a new zero is taken with this model

    HOW = {"matrix": "calibration matrix · (cells − zero)",
           "scales": "geometry and the cells' scales from a quick calibration with weights", "nominal": NOMINAL}

    def _define_forces(self) -> None:
        """The force channels the balance measures (lift, drag and moment keep their keys; side,
        roll and yaw only when measured); the others are removed (their recordings stay). A
        channel people made under such a key before D65 is left as it is (balance_problems)."""
        self.force_keys = {}
        for k in bal.LOADS:
            key = CHANNEL_OF[k]
            if (why := self._force_key_taken(key)) is not None:
                if k in self.bal.loads:
                    log.warning(why)
                continue
            if k not in self.bal.loads:
                self.store.remove(key)
                continue
            self.force_keys[k] = key
            how = self.HOW[self.bal.load_states[k]]
            label, unit, digits, color = FORCE_LOOK[key]
            if k[0] == "M":
                desc = ("About the model's moment reference point (an airfoil's quarter chord)"
                        f"{', nose-up positive' if key == 'moment' else ''}: measured about the balance's origin, moved "
                        f"there with the model's dimensions and angle. Force balance, {how}")
            else:
                desc = f"Force balance, in the tunnel's axes: {how}"
            self.store.define(Channel(key, label, unit, digits, "derived", "Forces", color=color, max_age_ms=500,
                                      description=desc))

    def _define(self) -> None:
        d = self.store.define
        d(Channel("airspeed", "Airspeed", "m/s", 2, "derived", "Flow", color="--accent", max_age_ms=500,
                  description="Pitot Δp → calibration → density"), rate_hz=100)
        d(Channel("q", "Dynamic pressure", "Pa", 1, "derived", "Flow", color="--q", max_age_ms=500,
                  description="Calibrated pitot Δp"), rate_hz=100)
        d(Channel("tair", "Air temperature", "°C", 1, "derived", "Flow", color="--temp", max_age_ms=1000,
                  description="The temperature the air density uses: measured (Channels screen) or typed in"),
          rate_hz=100)
        d(Channel("rho", "Air density", "kg/m³", 3, "derived", "Flow", color="--muted", max_age_ms=1000,
                  description="Dry air: 100 · p_amb / (R · T), p_amb in hPa (measured or typed in), T in K; "
                              "with a humidity sensor, moist air (lighter by the water vapour)"), rate_hz=100)
        self._define_forces()

    # --- scaled sensors and formulas (D60) -------------------------------------------------------
    def _define_scaled(self) -> None:
        for key, sc in self.scaled.items():
            self.store.define(Channel(key, key, sc["unit"], 3, "scaled", "Scaled", color="auto", max_age_ms=1000,
                                      description=f"({sc['input']} − x₀) · k"))

    def _load_formulas(self) -> None:
        if not self.db.query("SELECT 1 FROM formulas LIMIT 1") and not self.db.get_setting("formulas_seeded"):
            for f in DEFAULT_FORMULAS:
                self.db.execute("INSERT INTO formulas(key,unit,expression) VALUES(?,?,?)", (f["key"], f["unit"], f["expression"]))
                self._remember_look(f["key"], {"label": f["label"], "digits": f["digits"]})
            self.db.set_setting("formulas_seeded", True)
        self.formulas.clear()
        for r in self.db.query("SELECT * FROM formulas ORDER BY rowid"):  # oldest first: their colours stay
            try:
                self.formulas[r["key"]] = Formula(r["expression"])
            except FormulaError as e:
                log.warning("formula %s invalid: %s", r["key"], e)
                continue
            self.store.define(Channel(r["key"], r["key"], r["unit"], 3, "formula", "Coefficients",
                                      color="auto", max_age_ms=500, description=self.shown(r["expression"])))
        self.formula_order, self.formula_cyclic = formula_order(self.formulas)

    def shown(self, expression: str) -> str:
        """A stored formula (channel keys) as people read and write it (channel names)."""
        renamed = {k: c.name for k, c in self.store.channels.items() if c.name and c.name != k}
        return substitute(expression, renamed) if renamed else expression

    def to_keys(self, expression: str) -> str:
        """A formula as people write it (channel names) as it is stored (channel keys)."""
        f = Formula(expression)
        consts = self.constant_env()
        mapping = {}
        for n in f.names:
            if n in consts:
                continue
            chs = [c for c in self.store.channels.values() if (c.name or c.key) == n]
            if not chs:
                raise FormulaError(f"Unknown name '{n}'")
            if len(chs) > 1:
                raise FormulaError(f"'{n}' is the name of several channels ({', '.join(c.label for c in chs)}): rename one.")
            mapping[n] = chs[0].key
        return substitute(expression, mapping)

    def unit_of(self, f: Formula) -> Found:
        """The unit of a stored formula's result, from its inputs' units (units.py)."""
        units = {k: c.unit for k, c in self.store.channels.items()} | CONSTANT_UNITS
        return infer(f, units)

    def formula_rows(self) -> list[dict]:
        rows = []
        for r in self.db.query("SELECT * FROM formulas ORDER BY key"):
            ch = self.store.channels.get(r["key"])
            row = {"key": r["key"], "name": ch.name or r["key"] if ch else r["key"], "unit": r["unit"],
                   "expression": self.shown(r["expression"]), "unit_found": None, "quantity": None, "unit_error": None}
            try:
                found = self.unit_of(Formula(r["expression"]))
                row["unit_found"], row["quantity"] = found.unit, found.quantity
            except FormulaError as e:
                row["unit_error"] = str(e)
            rows.append(row)
        return rows

    def env_names(self) -> list[str]:
        """The names a formula can use: channels by their names, and the constants."""
        return sorted({c.name or c.key for c in self.store.channels.values()} | set(self.constant_env()))

    def check_name(self, name: str, key: str) -> None:
        """A channel's name is what formulas use: it must not hide a constant, a function or
        another channel (also one whose node is offline now, or one that only has recordings),
        or calculations would silently use the wrong value. A channel keeps its key as name."""
        if not (re.fullmatch(NAME_RE, name) or name == key and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]{0,199}", name)):
            raise FormulaError("A name for formulas starts with a letter and uses only letters, digits and _ (at most 64).")
        if name in self.constant_env() or name in CONSTANTS:
            raise FormulaError(f"'{name}' is a model constant. Choose another name.")
        if name in FUNCTIONS:
            raise FormulaError(f"'{name}' is a function. Choose another name.")
        if other := self._name_taken(name, key):
            raise FormulaError(f"'{name}' is already the name of {other}. Choose another one.")

    def _name_taken(self, name: str, key: str) -> str | None:
        """Which other channel has `name` (as its name, or as its key while it keeps it)."""
        if name in FORCE_CHANNELS and name != key and name not in self.store.channels:
            return f"the force balance's {FORCE_LOOK[name][0].lower()} (when the balance measures it)"
        for k, c in self.store.channels.items():
            if k != key and (c.name or k) == name:
                return c.label
        for k, look in self.store.looks.items():
            if k != key and look.get("name") == name:
                return look.get("label") or k
        if name != key and self.db.query("SELECT 1 FROM channels WHERE key=?", (name,)):
            return f"the channel {name} (recorded)"
        return None

    def check_formula(self, key: str | None, expression: str) -> tuple[Formula, Found]:
        """The formula as stored (channel keys) and the unit of its result."""
        f = Formula(self.to_keys(expression))
        if key is not None and key in f.names:
            raise FormulaError("A formula cannot use itself")
        if key is not None:
            _, cyclic = formula_order({**self.formulas, key: f})
            if key in cyclic:
                via = sorted(n for n in f.names if n in cyclic)
                raise FormulaError(f"Circular reference through '{self.shown(via[0])}'" if via else "Circular reference")
        return f, self.unit_of(f)

    def _free_key(self, name: str) -> str:
        """A key for a new channel: its name, made unique among all keys ever recorded."""
        base = re.sub(r"[^A-Za-z0-9_.]", "_", name) or "c"
        key, n = base, 1
        while key in self.store.channels or key in CONSTANTS or key in FORCE_CHANNELS or \
                self.db.query("SELECT 1 FROM channels WHERE key=?", (key,)):
            n += 1
            key = f"{base}_{n}"
        return key

    def _check_recorded_unit(self, key: str, unit: str) -> None:
        # Stored values keep the meaning they were recorded with: one unit for all of them.
        known = self.db.query("SELECT unit FROM channels WHERE key=?", (key,))
        if known and known[0]["unit"] != unit and self.db.has_samples(key):
            raise FormulaError(f"{self.store.channels[key].label if key in self.store.channels else key} already has "
                               f"recorded values in {known[0]['unit'] or 'no unit'}. For another unit, make a new channel.")

    def save_formula(self, key: str | None, name: str, label: str, unit: str | None, expression: str,
                     digits: int) -> str:
        """Creates (key None, or a key without a formula) or changes a formula; returns its key.
        `unit` None: the unit worked out from its inputs; else one of the same quantity ("" is no
        unit: a ratio, also from inputs in %)."""
        if key is None or key not in self.formulas and not self.db.query("SELECT 1 FROM formulas WHERE key=?", (key,)):
            key = self._free_key(name)
        self.check_name(name, key)
        self._not_while_holding(key)
        f, found = self.check_formula(key, expression)
        if unit is None:
            if found.unit is None:
                raise UnitError(f"Choose the unit: its inputs are in units of different scale ({found.quantity}).")
            unit = found.unit
        if not same_quantity(unit, found.quantity):
            raise UnitError(f"The formula gives {found.quantity or 'a number without a unit'}, not {unit or 'a number without a unit'}.")
        self._check_recorded_unit(key, unit)
        if key in self.formulas:
            self._check_dependents(key, unit)
        self.db.execute("INSERT INTO formulas(key,unit,expression) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE "
                        "SET unit=excluded.unit, expression=excluded.expression", (key, unit, f.src))
        self._remember_look(key, {"label": label, "name": name, "digits": digits})
        self.db.event("formula.changed", {"key": key, "expression": f.src})
        self._load_formulas()
        return key

    def delete_formula(self, key: str) -> None:
        self._check_unused(key)
        self.db.execute("DELETE FROM formulas WHERE key=?", (key,))
        self.formulas.pop(key, None)
        self.store.remove(key)
        self.formula_order, self.formula_cyclic = formula_order(self.formulas)

    def _check_unused(self, key: str) -> None:
        """A channel that feeds the built-in values or the tunnel, or another formula, stays."""
        for what, k in self.sources.items():
            if k == key:
                raise FormulaError(f"It is the {SOURCE_TEXT.get(what, what)}: choose another channel for that first.")
        for c in self.balance.cells:
            if c.channel == key:
                raise FormulaError(f"It is the force balance's {c.label or c.id}: choose another channel for that cell "
                                   "first (balance setup).")
        for role, k in self.roles.items():
            if k == key:
                raise FormulaError(f"It is {ROLE_TEXT[role]}: choose another channel for that first.")
        for k, f in self.formulas.items():
            if k != key and key in f.names:
                raise FormulaError(f"The formula {self.store.channels[k].label if k in self.store.channels else k} uses it.")

    def save_scaled(self, key: str | None, name: str, label: str, digits: int, input_key: str, x0: float, k: float,
                    unit: str) -> str:
        """Creates or changes a scaled sensor: (input − x0) · k, in `unit` (D60); returns its key."""
        src = self.store.channels.get(input_key)
        if src is None or src.kind != "node":
            raise FormulaError("A scaled sensor is made from a channel of a node.")
        if not math.isfinite(x0) or not math.isfinite(k) or k == 0:
            raise FormulaError("The zero and the slope must be numbers, and the slope not 0.")
        if not unit.strip():
            raise FormulaError("Choose the unit it is scaled to.")
        if key is None or key not in self.scaled:
            key = self._free_key(name)
        self.check_name(name, key)
        self._check_recorded_unit(key, unit)
        if key in self.scaled:
            self._not_while_holding(key)
            self._check_dependents(key, unit)
        renamed = (self.store.channels[key].name or key) != name if key in self.store.channels else False
        self.scaled[key] = {"input": input_key, "x0": x0, "k": k, "unit": unit}
        self.db.set_setting("scaled", self.scaled)
        self._remember_look(key, {"label": label, "name": name, "digits": digits})
        self.db.event("scaled.changed", {"key": key, **self.scaled[key]})
        self._define_scaled()
        if renamed:
            self._load_formulas()  # their descriptions show the new name
        return key

    def delete_scaled(self, key: str) -> None:
        if key not in self.scaled:
            raise FormulaError(f"There is no scaled sensor {key}.")
        self._not_while_holding(key)
        self._check_unused(key)
        del self.scaled[key]
        self.db.set_setting("scaled", self.scaled)
        self.store.remove(key)

    def zero_scaled(self, key: str, seconds: float = 2.0) -> float:
        """The scaled sensor's zero x0 = its input's mean over the last seconds."""
        sc = self.scaled.get(key)
        if sc is None:
            raise FormulaError(f"There is no scaled sensor {key}.")
        if key == self.sources["dp"]:
            # Its zero would shift the readings under the airspeed calibration's own zero.
            raise FormulaError(f"{self._label(key)} gives the pitot pressure: its zero is the airspeed's zero. "
                               "Use Zero airspeed on the Tunnel screen.")
        self._not_while_holding(key)
        st = self.store.stats(sc["input"], seconds)
        if not st.n or st.mean is None:
            raise FormulaError("Its sensor sent no readings in the last seconds.")
        sc["x0"] = st.mean
        self.db.set_setting("scaled", self.scaled)
        self.db.event("scaled.zeroed", {"key": key, "x0": st.mean})
        return st.mean

    # --- appearance, sources and roles (D60) -----------------------------------------------------
    def _remember_look(self, key: str, values: dict) -> None:
        self.store.looks[key] = {**self.store.looks.get(key, {}), **values}
        self.db.set_setting("channel_looks", self.store.looks)

    def set_look(self, key: str, values: dict) -> None:
        """A channel's label, name (its key in formulas), digits, colour and the unit it is shown in."""
        ch = self.store.channels.get(key)
        if ch is None:
            raise FormulaError(f"There is no channel {key}.")
        if "label" in values and not str(values["label"]).strip():
            raise FormulaError("A channel needs a name.")
        if "name" in values:
            self.check_name(values["name"], key)
        if "show_unit" in values and values["show_unit"] not in show_units(ch.unit):
            raise FormulaError(f"{ch.label} cannot be shown in {values['show_unit']}: it is in {ch.unit or 'no unit'}.")
        if "color" in values and not re.fullmatch(r"--[a-z0-9-]{1,20}", str(values["color"])):
            raise FormulaError("Choose one of the colours.")
        self._remember_look(key, values)
        self.store.define(replace(ch))
        if "name" in values:
            self._load_formulas()  # their descriptions show the new name

    def recalibrate(self) -> dict[str, bool]:
        """Whether a calibration was made with other sensors than the ones chosen now."""
        air = self.air_cal.made_with or SOURCES["dp"]
        return {"airspeed": air != self._sensor(self.sources["dp"]), "balance": self.balance_mismatch()}

    def sensors(self, kind: str) -> str:
        """The sensors a calibration of `kind` is made with now: a capture reports it, and a fit is
        refused when they changed before it was saved (its points are of the earlier ones)."""
        return self._sensor(self.sources["dp"]) if kind == "airspeed" else json.dumps(self.balance.channels(), sort_keys=True)

    def _sensor(self, key: str) -> str:
        """What a calibration remembers of a channel: its key, and for a scaled sensor also its
        input and scaling (the calibration's points are its readings: another input, zero or
        slope needs a calibration of its own)."""
        sc = self.scaled.get(key)
        return f"{key} = ({sc['input']} - {sc['x0']:.9g}) * {sc['k']:.9g} {sc['unit']}" if sc else key

    def setup_dict(self) -> dict[str, Any]:
        return {"sources": self.sources, "roles": self.roles, "scaled": self.scaled, "recalibrate": self.recalibrate(),
                "balance_state": self.balance_state()}

    # The fan controller holds an airspeed (set by the app): what it is made from cannot change then.
    holding_airspeed: Any = staticmethod(lambda: False)
    # Shows a warning (code, message) or ends it (code, None); set by the app (ControlService.warn).
    warn: Any = staticmethod(lambda code, message: None)

    def _made_from(self, key: str, seen: set[str] | None = None) -> set[str]:
        """Every channel `key` is made from, itself included."""
        seen = set() if seen is None else seen
        if key in seen:
            return seen
        seen.add(key)
        s = self.sources
        cells = [c.channel for c in self.balance.cells]
        built = {"airspeed": [s["dp"], "rho"], "q": [s["dp"]], "rho": [s["temp"], s["pressure"], s["humidity"]],
                 "tair": [s["temp"]], "p_amb": [s["pressure"]], **dict.fromkeys(FORCE_CHANNELS, cells)}.get(key, [])
        more = built + ([self.scaled[key]["input"]] if key in self.scaled else []) + \
            (list(self.formulas[key].names) if key in self.formulas else [])
        for k in more:
            if k:
                self._made_from(k, seen)
        return seen

    # The built-in values each source feeds (p_amb: the constant formulas can use).
    SOURCE_FEEDS = {"dp": {"airspeed", "q"}, "temp": {"rho", "tair"}, "pressure": {"rho", "p_amb"},
                    "humidity": {"rho"}}

    def _not_while_holding(self, *keys: str | None, what: str = "") -> None:
        """Refuses to change what the held airspeed is made from while the controller holds it."""
        if not self.holding_airspeed():
            return
        path = self._made_from(self.roles["airspeed"] or "airspeed")
        if what or any(k and k in path for k in keys):
            raise FormulaError("The fan controller holds an airspeed made from this. Stop the fan or switch to fan "
                               "power first.")

    def _source_problem(self, what: str, key: str | None, unit: str | None = None) -> str | None:
        """Why `key` cannot feed `what` (with `unit` in place of its own), or None."""
        if what not in SOURCE_UNIT:
            return f"Unknown input {what}."
        if key is None:
            return None if what in ("temp", "pressure", "humidity") else f"The {SOURCE_TEXT[what]} needs a channel."
        ch = self.store.channels.get(key)
        if ch is None or ch.kind not in ("node", "scaled"):
            return f"{key} is not a sensor channel (of a node, or scaled)."
        u = ch.unit if unit is None else unit
        ok = u == "°C" if what == "temp" else same_quantity(u, SOURCE_UNIT[what])
        return None if ok else (f"{ch.label} is in {u or 'no unit'}; the {SOURCE_TEXT[what]} needs a channel in "
                                f"{SOURCE_UNIT[what]}{' or a unit like it' if what != 'temp' else ''}.")

    def _role_problem(self, role: str, key: str | None, unit: str | None = None) -> str | None:
        if key is None:
            return "The fan controller needs an airspeed." if role == "airspeed" else None
        ch = self.store.channels.get(key)
        if ch is None:
            return f"There is no channel {key}."
        if ch.kind not in ("node", "scaled", "derived", "formula") or ch.key.endswith("_cmd"):
            return f"{ch.label} is set by the tunnel, not measured."
        u = ch.unit if unit is None else unit
        if role == "airspeed" and u != "m/s":
            # its setpoints, limits and plot are in m/s (speeds are shown per System, Display)
            return f"{ch.label} is in {u or 'no unit'}; the fan controller holds a speed in m/s."
        if not same_quantity(u, ROLE_UNIT[role]):
            return f"{ch.label} is in {u or 'no unit'}; {ROLE_TEXT[role]} needs a channel in {ROLE_UNIT[role]}."
        return None

    def _check_dependents(self, key: str, unit: str) -> None:
        """A channel whose unit changes must still fit where it is used: as a source, a use of
        the tunnel, or in a formula (whose unit it changes)."""
        for what, k in self.sources.items():
            if what in SOURCE_UNIT and k == key and (p := self._source_problem(what, key, unit)):
                raise FormulaError(p)
        for role, k in self.roles.items():
            if k == key and (p := self._role_problem(role, key, unit)):
                raise FormulaError(p)
        units = {k: c.unit for k, c in self.store.channels.items()} | CONSTANT_UNITS | {key: unit}
        for k, f in self.formulas.items():
            if k != key and key in f.names:
                try:
                    q = infer(f, units).quantity
                except FormulaError as e:
                    raise FormulaError(f"The formula {self._label(k)} would no longer work: {e}.") from e
                if not same_quantity(q, self.store.channels[k].unit if k in self.store.channels else q):
                    raise FormulaError(f"The formula {self._label(k)} would no longer give its unit.")

    def _label(self, key: str) -> str:
        return self.store.channels[key].label if key in self.store.channels else key

    def set_source(self, what: str, key: str | None) -> None:
        """Which channel feeds a built-in value (SOURCES)."""
        if what in self.SOURCE_FEEDS:
            # Refused when the held airspeed uses a value this source feeds, also when it has no
            # source yet (pressure and humidity: the typed-in p_amb and dry air until then).
            held = self._made_from(self.roles["airspeed"] or "airspeed")
            self._not_while_holding(what=what if self.SOURCE_FEEDS[what] & held else "")
        if problem := self._source_problem(what, key):
            raise FormulaError(problem)
        self.sources[what] = key
        self.db.set_setting("sources", self.sources)
        self.db.event("source.changed", {"what": what, "key": key})

    def set_role(self, role: str, key: str | None) -> None:
        """Which channel the tunnel uses as `role` (ROLES)."""
        if role not in ROLES:
            raise FormulaError(f"Unknown use {role}.")
        if role == "airspeed":
            self._not_while_holding(what="airspeed")
        if problem := self._role_problem(role, key):
            raise FormulaError(problem)
        self.roles[role] = key
        self.db.set_setting("roles", self.roles)
        self.db.event("role.changed", {"role": role, "key": key})

    def constants_dict(self) -> dict[str, Any]:
        """The model constants as the UI shows them, with the reference values the formulas use."""
        env = self.constant_env()
        return {**self.constants, "area": env["area"], "ref_offset": env["ref_offset"], "tare_needed": self.tare_needed}

    def measured(self, what: str) -> float | None:
        """What the channel chosen as `what` (temp in °C, pressure in hPa, humidity in %) measures
        now, if it reports a fresh and plausible value."""
        key = self.sources.get(what)
        s = self.store.current(key) if key else None
        if s is None or s[1] is None:
            return None
        v = float(s[1]) * factor(self.store.channels[key].unit, SOURCE_UNIT[what])
        lo, hi = PLAUSIBLE.get(what, (-math.inf, math.inf))
        return v if lo <= v <= hi else None

    def air_temp(self) -> float:
        """The air temperature in °C the air density uses: from its sensor while that reports a
        fresh, plausible value, else the typed-in one. Standing in for a chosen sensor is warned
        about (the airspeed may step a little), until the sensor is back."""
        t = self.measured("temp")
        typed = float(self.constants["t_air"])
        self.warn("air_temp_typed_in", None if t is not None or not self.sources.get("temp") else
                  f"The air temperature sensor gives no fresh, plausible value: the air density uses the typed-in "
                  f"{typed:g} °C until it is back. Check the sensor.")
        return t if t is not None else typed

    TYPED_IN = {"t_air": "temp", "p_amb": "pressure"}  # typed-in constants and the source they stand in for

    def check_typed_in(self, values: dict[str, Any]) -> None:
        """The typed-in temperature and pressure cannot change while the controller holds an
        airspeed made from what they feed (the air density; p_amb also in formulas), as their
        sensors cannot."""
        held = self._made_from(self.roles["airspeed"] or "airspeed")
        for key, source in self.TYPED_IN.items():
            if key in values and float(values[key]) != float(self.constants[key]):
                self._not_while_holding(what=key if held & self.SOURCE_FEEDS[source] else "")

    def ambient(self) -> tuple[float, float | None]:
        """The ambient pressure in hPa and relative humidity in % the air density uses: from their
        sensors while those report plausible values, else the typed-in pressure and dry air."""
        p = self.measured("pressure")
        return (p if p is not None else float(self.constants["p_amb"])), self.measured("humidity")

    def run_constants(self) -> dict[str, Any]:
        """What a run keeps of the setup: the constants, and the air the density used at its start
        (the typed-in p_amb and t_air among the constants may not be it)."""
        p, rh = self.ambient()
        return {**self.constants_dict(), "air": {"p_amb": p, "t_air": self.air_temp(), "humidity": rh}}

    def constant_env(self) -> dict[str, float]:
        """The constants formulas can use: aoa, chord (the reference length), span, area (the
        reference area), pivot, ref_offset (the moment reference point behind the rod), p_amb."""
        c = self.constants
        num = {k: float(c[k]) for k in ("chord", "span", "pivot", "area", "ref_offset")}
        return {"aoa": float(c["aoa"]), "span": num["span"], "pivot": num["pivot"], "p_amb": self.ambient()[0],
                **reference({**num, "kind": c["kind"]})}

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
        for key, sc in self.scaled.items():
            if sc["input"] == ch.key and key in self.store.channels:
                self.store.channels[key].max_age_ms = max(500, ch.max_age_ms)
                x0, k = sc["x0"], sc["k"]
                self.store.add(key, [(t, None if v is None else (v - x0) * k, st) for t, v, st in samples])
        if ch.key != self.sources["dp"]:
            return
        self._follow_freshness(ch, ("airspeed", "q"), 500)
        self._follow_freshness(ch, ("rho", "tair"), 1000)
        to_pa = factor(ch.unit, "Pa")  # the pitot pressure may be a scaled sensor in hPa or kPa
        t_c = self.air_temp()
        p_hpa, rh = self.ambient()
        rho = air_density(p_hpa, t_c, rh)
        out_q, out_v, out_r = [], [], []
        for t, v, st in samples:
            if v is None or not is_valid(st):
                out_q.append((t, None, st))
                out_v.append((t, None, st))
                continue
            dp = self.air_cal.dp(v * to_pa)
            out_q.append((t, dp, st))
            out_v.append((t, airspeed(dp, rho), st))
            out_r.append((t, rho, st))
        self.store.add("q", out_q)
        self.store.add("airspeed", out_v)
        if out_r:
            self.store.add("rho", [out_r[-1]])
            self.store.add("tair", [(out_r[-1][0], t_c, out_r[-1][2])])  # what the density uses

    def _missing_status(self, key: str, now: int) -> int:
        """Why a channel has no usable value now: the error status of its latest sample (e.g.
        saturated, sensor error) if that sample is recent, otherwise stale."""
        s, ch = self.store.latest.get(key), self.store.channels.get(key)
        if s is not None and ch is not None and now - s[0] <= ch.max_age_ms * 1000 and not is_valid(s[2]):
            return int(s[2])
        return int(St.STALE)

    # --- 10 Hz frame: balance and formulas ----------------------------------------------------
    def _balance_frame(self, now: int) -> None:
        """The force channels from the cells' latest readings (D65): minus the zero, to loads about
        the balance's origin (calibrated or nominal), turned to the tunnel's axes and moved to the
        model's moment reference point."""
        keys = list(self.force_keys.values())
        cells = self.balance.cells
        if any(c.channel is None for c in cells):
            return
        r: list[float] = []
        sim = False
        for c in cells:
            s = self.store.current(c.channel, now)  # type: ignore[arg-type]
            if s is None:
                if any(x.channel in self.store.latest for x in cells):
                    st = self._missing_status(c.channel, now)  # type: ignore[arg-type]
                    for k in keys:
                        self.store.add(k, [(now, None, st)])
                return
            z = self.zero_of(c.channel)
            if z is None:  # not zeroed yet
                for k in keys:
                    self.store.add(k, [(now, None, int(St.NOT_COMPUTABLE))])
                return
            r.append(float(s[1]) - z)  # type: ignore[arg-type]
            sim |= s[2] == St.SIMULATED
        c = self.constant_env()
        t = bal.to_tunnel(self.bal.about_o(r), self.balance.mount, self.balance.model_point, c["ref_offset"], c["aoa"])
        st = int(St.SIMULATED if sim else St.OK)
        for k, key in self.force_keys.items():
            self.store.add(key, [(now, t[k], st)])

    def flow_names(self) -> set[str]:
        """What needs flow: q, the airspeed and the force channels the balance makes now (a channel
        people made under one of those keys before D65 is not a force)."""
        return FLOW_BASE | set(self.force_keys.values())

    def frame(self) -> None:
        now = now_us()
        try:
            self._balance_frame(now)
        except (ZeroDivisionError, KeyError, TypeError, ValueError):
            # A broken balance calibration must not stop the formulas below.
            for key in self.force_keys.values():
                self.store.add(key, [(now, None, int(St.NOT_COMPUTABLE))])
        env: dict[str, float | None] = dict(self.constant_env())
        simulated: dict[str, bool] = {}  # per input, so a value cached for one formula keeps its provenance
        missing: dict[str, int] = {}  # why an input has no value: its own error status, or stale
        for key in self.formula_cyclic:
            self.store.add(key, [(now, None, int(St.NOT_COMPUTABLE))])
        # The airspeed the fan controller holds, and what it is made from, is computed at any flow:
        # the controller needs it from rest and at low speeds.
        held = self._made_from(self.roles["airspeed"] or "airspeed")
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
            if self.flow_names() & set(f.names) and key not in held:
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
