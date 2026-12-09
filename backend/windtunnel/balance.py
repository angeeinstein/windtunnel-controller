"""The force balance (D65): its setup (the load cells with their lines of action, how it is
mounted, where the model is held), the presets, which loads it measures, the nominal loads from
the geometry and the cells' rated output, the weight calibration, and the transfer of the loads to
the tunnel's axes at the model's moment reference point.

Frames. The **balance frame** has its origin O at the centre of the platform's underside (the
6-component balance's datasheet; the floor balance puts it under the rod), x along the flow
(downstream), y across, z up out of the platform; the geometry is entered in it in mm. The
**tunnel frame**: x downstream, y across (to the left looking downstream), z up. Lift = +Fz,
drag = +Fx, side force = +Fy, rolling moment = Mx, pitching moment = My (nose-up positive),
yawing moment = Mz. Forces in N, moments in N·m. A balance mounted **inverted** (platform down,
on the test-section ceiling) is turned 180° about x: (x, y, z) → (x, −y, −z).
"""

from __future__ import annotations

import copy
import math
import re
from dataclasses import asdict, dataclass, field
from typing import Any

from .physics import G, _conditioning, _solve

LOADS = ("Fx", "Fy", "Fz", "Mx", "My", "Mz")
# The channel each load is shown as (lift, drag and moment keep the keys recordings use).
CHANNEL_OF = {"Fx": "drag", "Fy": "side", "Fz": "lift", "Mx": "roll", "My": "moment", "Mz": "yaw"}
FORCE_CHANNELS = tuple(CHANNEL_OF[k] for k in ("Fz", "Fx", "My", "Fy", "Mx", "Mz"))  # lift, drag, moment, side, roll, yaw
WORDS = {"Fx": "drag", "Fy": "side force", "Fz": "lift", "Mx": "rolling moment", "My": "pitching moment",
         "Mz": "yawing moment"}
DIRS: dict[str, tuple[float, float, float]] = {"+x": (1, 0, 0), "-x": (-1, 0, 0), "+y": (0, 1, 0), "-y": (0, -1, 0),
                                               "+z": (0, 0, 1), "-z": (0, 0, -1)}
MOUNTS = {"upright": (1, 1, 1), "inverted": (1, -1, -1)}  # the rotation to the tunnel frame (diagonal)
PULLS = ("+x", "-x", "+y", "-y", "down")  # how a known load acts in a calibration ("down": a weight)
STANDINGS = ("up", "down")  # the platform during a calibration: up (on the table) or down (mounted)
GAINS = (128, 64, 32)
MAX_CELLS = 12
MAX_MM = 5000.0
HALF_SCALE = 2**23  # HX711: counts at the positive end of its input range
ID_RE = r"[A-Za-z0-9_-]{1,40}"


class BalanceError(ValueError):
    """A setup or a calibration that cannot be used, in words for the person setting it up."""


# --- the setup --------------------------------------------------------------------------------
@dataclass
class Cell:
    """A load cell: the channel it is read from, its line of action (a direction and a point on
    it, mm, balance frame) and, for the nominal values, its capacity, rated output and gain."""

    id: str
    label: str
    channel: str | None
    dir: str
    point: list[float]
    capacity_kg: float
    rated_mv_v: float = 1.0
    gain: int = 128
    invert: bool = False

    def counts_at_capacity(self) -> float:
        """HX711 counts at the rated load: the bridge gives rated_mv_v per volt of excitation,
        and the HX711's input range is ±0.5 · supply / gain over ±2²³ counts. The bridge is fed
        from the HX711's own supply, so the supply cancels (ratiometric)."""
        return self.rated_mv_v * 1e-3 * 2 * self.gain * HALF_SCALE

    def scale(self) -> float:
        """Newtons per count along the cell's direction (negative when it is inverted)."""
        s = self.capacity_kg * G / self.counts_at_capacity()
        return -s if self.invert else s


@dataclass
class Setup:
    preset: str
    name: str
    mount: str
    cells: list[Cell]
    model_point: list[float]  # where the model is held (its rod, its pivot at 0°), mm, balance frame

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    def channels(self) -> dict[str, str | None]:
        return {c.id: c.channel for c in self.cells}

    def standing(self) -> str:
        """How the platform stands when the balance is mounted."""
        return "down" if self.mount == "inverted" else "up"


def _number(v: Any, what: str) -> float:
    if isinstance(v, bool) or not isinstance(v, int | float) or not math.isfinite(v):
        raise BalanceError(f"{what} must be a number.")
    return float(v)


def _point(v: Any, what: str) -> list[float]:
    if not isinstance(v, list | tuple) or len(v) != 3:
        raise BalanceError(f"{what} needs x, y and z.")
    p = [_number(x, what) for x in v]
    if any(abs(x) > MAX_MM for x in p):
        raise BalanceError(f"{what} is more than {MAX_MM:.0f} mm from the balance's origin.")
    return p


def parse(d: Any) -> Setup:
    """A setup from its JSON form, checked; BalanceError in words when it cannot be used. Whether
    its channels exist is checked by the caller (it knows the channels)."""
    if not isinstance(d, dict):
        raise BalanceError("The balance setup is missing.")
    preset = d.get("preset")
    if preset not in (*PRESETS, "custom"):
        raise BalanceError(f"Unknown preset {preset!r}.")
    mount = d.get("mount")
    if mount not in MOUNTS:
        raise BalanceError("Choose how the balance is mounted: upright (platform up) or inverted (platform down).")
    name = d.get("name")
    if not isinstance(name, str) or not name.strip() or len(name) > 80:
        raise BalanceError("The balance needs a name (at most 80 characters).")
    raw = d.get("cells")
    if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_CELLS:
        raise BalanceError(f"A balance has 1 to {MAX_CELLS} load cells.")
    cells: list[Cell] = []
    for i, c in enumerate(raw, 1):
        if not isinstance(c, dict):
            raise BalanceError(f"Cell {i} is not a cell.")
        cid = c.get("id")
        if not isinstance(cid, str) or not re.fullmatch(ID_RE, cid):
            raise BalanceError(f"Cell {i} needs a short name of letters, digits, _ or - (at most 40).")
        what = f"Cell {cid}"
        if cid in (x.id for x in cells):
            raise BalanceError(f"Two cells are called {cid}: each needs a name of its own.")
        label = c.get("label", "")
        if not isinstance(label, str) or len(label) > 60:
            raise BalanceError(f"{what}: its label is too long (at most 60 characters).")
        channel = c.get("channel")
        if channel is not None and (not isinstance(channel, str) or not channel or len(channel) > 200):
            raise BalanceError(f"{what}: choose a channel for it.")
        if channel is not None and channel in (x.channel for x in cells):
            raise BalanceError(f"{what} has the same channel as another cell: each cell needs a channel of its own.")
        if c.get("dir") not in DIRS:
            raise BalanceError(f"{what}: its direction is one of +x, −x, +y, −y, +z, −z.")
        capacity = _number(c.get("capacity_kg"), f"{what}: its capacity")
        rated = _number(c.get("rated_mv_v", 1.0), f"{what}: its rated output")
        if capacity <= 0 or rated <= 0:
            raise BalanceError(f"{what}: its capacity and rated output must be more than 0.")
        gain = c.get("gain", 128)
        if gain not in GAINS or isinstance(gain, bool):
            raise BalanceError(f"{what}: the HX711's gain is 128, 64 or 32.")
        invert = c.get("invert", False)
        if not isinstance(invert, bool):
            raise BalanceError(f"{what}: invert is yes or no.")
        cells.append(Cell(cid, label, channel, c["dir"], _point(c.get("point"), f"{what}: its point"), capacity, rated,
                          int(gain), invert))
    setup = Setup(preset, name.strip(), mount, cells, _point(d.get("model_point"), "The model point"))
    measured_loads(setup)  # refused when the cells cannot tell its loads apart
    return setup


# --- what it measures -------------------------------------------------------------------------
def _cross(a: Any, b: Any) -> list[float]:
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]


def nominal_matrix(setup: Setup) -> list[list[float]]:
    """A (6 × cells): the loads about O (Fx Fy Fz in N, Mx My Mz in N·m) from the cells' forces
    in N, W = A · F. Column i is [e_i ; p_i × e_i], p_i in m."""
    cols = []
    for c in setup.cells:
        e = DIRS[c.dir]
        cols.append([*e, *_cross([x / 1000 for x in c.point], e)])
    return [[col[r] for col in cols] for r in range(6)]


def _join(words: list[str]) -> str:
    return words[0] if len(words) == 1 else ", the ".join(words[:-1]) + " and the " + words[-1]


def measured_loads(setup: Setup) -> list[str]:
    """The loads the balance measures, in the order of LOADS: those its cells feel at all. Refused
    (BalanceError) when some of them can only be felt together, so no calibration could part them."""
    a = nominal_matrix(setup)
    basis: list[list[float]] = []
    names: list[str] = []
    for k, row in zip(LOADS, a, strict=True):
        if max(abs(v) for v in row) < 1e-9:
            continue
        if basis:
            gram = [[sum(x * y for x, y in zip(b1, b2, strict=True)) for b2 in basis] for b1 in basis]
            coef = _solve(gram, [sum(x * y for x, y in zip(b, row, strict=True)) for b in basis])
            rest = [v - sum(c * b[i] for c, b in zip(coef, basis, strict=True)) for i, v in enumerate(row)]
            if math.sqrt(sum(v * v for v in rest)) <= 1e-6 * math.sqrt(sum(v * v for v in row)):
                others = [WORDS[n] for n, c in zip(names, coef, strict=True) if abs(c) > 1e-9]
                raise BalanceError(f"These cells cannot tell the {WORDS[k]} from the {_join(others)}: they only "
                                   "feel them together. Add a cell, or change a cell's direction or place so "
                                   "that the balance can part them.")
        basis.append(row)
        names.append(k)
    return names


# --- calibration --------------------------------------------------------------------------------
@dataclass
class BalanceCalibration:
    """A weight calibration (D50, D65): loads about O, in the balance frame, = matrix · (raw − zero).
    One row per measured load (`loads`), one column per cell (`inputs`, its id). The matrix comes
    from known loads, so it holds every way one load shows on several cells without relying on
    the geometry. `made_with`: the cells' channels when it was made (D60)."""

    inputs: list[str]
    loads: list[str]
    zero: dict[str, float]
    matrix: list[list[float]]
    made_with: dict[str, str | None]
    standing: str = "up"
    points: list[dict] = field(default_factory=list)
    residuals: list[list[float]] = field(default_factory=list)
    frame: str = "balance"
    method: str = ""
    calibrated: str = ""

    @classmethod
    def from_dict(cls, d: dict) -> BalanceCalibration:
        """A calibration as stored; ValueError when it is not of this form (D65)."""
        try:
            cal = cls(inputs=list(d["inputs"]), loads=list(d["loads"]),
                      zero={k: float(v) for k, v in d["zero"].items()},
                      matrix=[[float(x) for x in row] for row in d["matrix"]], made_with=dict(d["made_with"]),
                      standing=str(d.get("standing", "up")), points=list(d.get("points", [])),
                      residuals=[list(r) for r in d.get("residuals", [])], frame=str(d.get("frame", "balance")),
                      method=str(d.get("method", "")), calibrated=str(d.get("calibrated", "")))
        except (KeyError, TypeError, AttributeError) as e:
            raise ValueError(f"not a balance calibration: {e}") from e
        n = len(cal.inputs)
        if (not n or not cal.loads or not set(cal.loads) <= set(LOADS) or len(cal.matrix) != len(cal.loads)
                or any(len(r) != n for r in cal.matrix) or cal.frame != "balance"):
            raise ValueError("balance calibration has the wrong shape")
        return cal

    def fits(self, setup: Setup, loads: list[str]) -> bool:
        """Whether it was made with these cells (names and channels) for these loads."""
        return self.inputs == [c.id for c in setup.cells] and self.loads == loads and self.made_with == setup.channels()


def known_load(direction: str, grams: float, point_mm: Any, standing: str) -> dict[str, float]:
    """The loads about O (balance frame) a calibration load puts on the balance: a weight ("down":
    gravity, −z with the platform up, +z with it down) or a string pulled level over a pulley
    along ±x or ±y, acting at `point_mm`."""
    f = grams / 1000.0 * G
    u = (0.0, 0.0, -1.0 if standing == "up" else 1.0) if direction == "down" else DIRS[direction]
    force = [f * x for x in u]
    moment = _cross([x / 1000 for x in point_mm], force)
    return dict(zip(LOADS, force + moment, strict=True))


MIN_CHANGE = 100  # counts: a cell that changes less with the known loads is not connected or carries nothing
EXTRA_CASES = 2   # load cases beyond one per cell, so the check can show a misplaced weight
SEPARATE = 0.002  # the least share (1 − R²) of each known load that the others do not explain
HINTS = {
    "Fx": "Add a pull along x (downstream or upstream), so the drag can be calibrated.",
    "Fy": "Add a pull along y (across the flow), so the side force can be calibrated.",
    "Fz": "Add a weight, so the lift can be calibrated.",
    "Mx": "Add weights at different places across the flow (different y), or pulls along y at another height, so "
          "the rolling moment can be calibrated.",
    "My": "Add weights at places farther apart along the flow (different x), so the pitching moment can be calibrated.",
    "Mz": "Add a pull along y at a different x, so the yawing moment can be calibrated.",
}


def _apart(gram: list[list[float]], j: int) -> float:
    """The share (0…1) of known load j that the other known loads do not explain: 1 − R² of its
    column regressed on the others, from the normalized Gram matrix (Schur complement)."""
    n = len(gram)
    order = [i for i in range(n) if i != j] + [j]
    m = [[gram[a][b] for b in order] for a in order]
    for col in range(n - 1):
        p = m[col][col]
        if p < 1e-12:  # a column the ones before explain: it adds nothing (its row is ~0 too)
            continue
        for r in range(col + 1, n):
            f = m[r][col] / p
            for k in range(col, n):
                m[r][k] -= f * m[col][k]
    return max(m[n - 1][n - 1], 0.0)


def fit(inputs: list[str], loads: list[str], zero: dict[str, float], points: list[dict],
        standing: str) -> tuple[list[list[float]], list[list[float]]]:
    """The calibration matrix (loads × inputs) by least squares from load cases
    {raw: {input: counts}, grams, dir, point}. Returns (matrix, residuals): residuals are reading −
    known load per case and load. BalanceError in words when the cases cannot give a matrix."""
    if len(points) < len(inputs) + EXTRA_CASES:
        # With as many cases as cells the fit passes through every case and cannot show a mistake.
        raise BalanceError(f"Capture at least {len(inputs) + EXTRA_CASES} load cases in all (now {len(points)}): with "
                           "fewer, the check cannot show a load that was misplaced.")
    ws = [[known_load(p["dir"], float(p["grams"]), p["point"], standing)[k] for k in loads] for p in points]
    m = len(loads)
    norms = [math.sqrt(sum(w[j] ** 2 for w in ws)) for j in range(m)]
    for j, k in enumerate(loads):
        if norms[j] < 1e-9:
            raise BalanceError(f"Nothing in these load cases gives a {WORDS[k]}. {HINTS[k]}")
    gram = [[sum(w[a] * w[b] for w in ws) / (norms[a] * norms[b]) for b in range(m)] for a in range(m)]
    mixed = [k for j, k in enumerate(loads) if _apart(gram, j) < SEPARATE]
    if mixed:
        k = mixed[-1]  # the moments come after the forces: a moment is the one a further case parts
        raise BalanceError(f"These load cases cannot tell the {WORDS[k]} from the other loads. {HINTS[k]}")
    xs = [[float(p["raw"][n]) - zero[n] for n in inputs] for p in points]
    for i, name in enumerate(inputs):
        change = max(abs(x[i]) for x in xs)
        if change < MIN_CHANGE:
            raise BalanceError(f"Load cell '{name}' hardly changed with the loads ({change:.0f} counts). Check that it "
                               "is connected and carries the platform.")
    n = len(inputs)
    ata = [[sum(x[a] * x[b] for x in xs) for b in range(n)] for a in range(n)]
    if _conditioning(ata) < 1e-6:
        raise BalanceError("These load cases cannot tell the cells apart: their readings change too much alike. Follow "
                           "the suggested plan: weights at several places and pulls along each direction.")
    try:
        matrix = [_solve(ata, [sum(x[a] * w[o] for x, w in zip(xs, ws, strict=True)) for a in range(n)]) for o in range(m)]
    except ValueError as e:
        raise BalanceError("These load cases cannot tell the cells apart. Follow the suggested plan.") from e
    residuals = [[sum(c * v for c, v in zip(row, x, strict=True)) - w[o] for o, row in enumerate(matrix)]
                 for x, w in zip(xs, ws, strict=True)]
    return matrix, residuals


# --- from readings to loads ---------------------------------------------------------------------
class Converter:
    """Readings (counts minus zero, per cell) → loads about O in the balance frame: with the
    calibration's matrix when it fits the setup, else nominal (A_m · diag(scale))."""

    def __init__(self, setup: Setup, cal: BalanceCalibration | None) -> None:
        self.loads = measured_loads(setup)
        self.calibrated = cal is not None and cal.fits(setup, self.loads)
        if cal is not None and self.calibrated:
            self.matrix = cal.matrix
        else:
            a = nominal_matrix(setup)
            rows = [a[LOADS.index(k)] for k in self.loads]
            self.matrix = [[row[i] * c.scale() for i, c in enumerate(setup.cells)] for row in rows]

    def about_o(self, r: list[float]) -> dict[str, float]:
        return {k: sum(c * v for c, v in zip(row, r, strict=True)) for k, row in zip(self.loads, self.matrix, strict=True)}


def readings_for(matrix: list[list[float]], w: list[float]) -> list[float]:
    """The readings (counts minus zero) that give the loads w with this matrix: the least ones
    when there are more cells than loads (r = Bᵀ (B Bᵀ)⁻¹ w). For the simulated balance."""
    bbt = [[sum(x * y for x, y in zip(a, b, strict=True)) for b in matrix] for a in matrix]
    y = _solve(bbt, w)
    return [sum(matrix[o][i] * y[o] for o in range(len(matrix))) for i in range(len(matrix[0]))]


def _lever(mount: str, model_point: list[float], ref_offset: float, aoa_deg: float) -> list[float]:
    """The model's moment reference point in the tunnel frame, m, from O: the model point turned
    by the mounting, then d (ref_offset) behind it along the model's reference line, which the
    angle of attack tilts."""
    s = MOUNTS[mount]
    a = math.radians(aoa_deg)
    r = [s[i] * model_point[i] / 1000 for i in range(3)]
    return [r[0] + ref_offset * math.cos(a), r[1], r[2] - ref_offset * math.sin(a)]


def to_tunnel(w: dict[str, float], mount: str, model_point: list[float], ref_offset: float,
              aoa_deg: float) -> dict[str, float]:
    """Loads about O in the balance frame (missing ones count as 0) → loads in the tunnel frame,
    the moments about the model's moment reference point: M_ref = M_O − r × F."""
    s = MOUNTS[mount]
    f = [s[i] * w.get(LOADS[i], 0.0) for i in range(3)]
    m = [s[i] * w.get(LOADS[3 + i], 0.0) for i in range(3)]
    rxf = _cross(_lever(mount, model_point, ref_offset, aoa_deg), f)
    return dict(zip(LOADS, f + [m[i] - rxf[i] for i in range(3)], strict=True))


def from_tunnel(t: dict[str, float], mount: str, model_point: list[float], ref_offset: float,
                aoa_deg: float) -> dict[str, float]:
    """The other way: loads in the tunnel frame about the reference point → about O, balance frame."""
    s = MOUNTS[mount]
    f = [t.get(LOADS[i], 0.0) for i in range(3)]
    rxf = _cross(_lever(mount, model_point, ref_offset, aoa_deg), f)
    m = [t.get(LOADS[3 + i], 0.0) + rxf[i] for i in range(3)]
    return dict(zip(LOADS, [s[i] * f[i] for i in range(3)] + [s[i] * m[i] for i in range(3)], strict=True))


# --- presets and their load plans ---------------------------------------------------------------
def _cell(cid: str, label: str, channel: str, d: str, p: tuple[float, float, float], kg: float) -> dict:
    return {"id": cid, "label": label, "channel": channel, "dir": d, "point": list(p), "capacity_kg": kg,
            "rated_mv_v": 1.0, "gain": 128, "invert": False}


PRESETS: dict[str, dict[str, Any]] = {
    "platform6": {
        "title": "6-component platform",
        "description": "External platform balance with six bar load cells (datasheet Rev. A): measures all three "
                       "forces and moments. Planned on the test-section ceiling, platform down. The model point "
                       "(0, 0, 100) is a placeholder: measure where the model is held.",
        "setup": {"preset": "platform6", "name": "6-component platform balance", "mount": "inverted",
                  "model_point": [0.0, 0.0, 100.0], "cells": [
                      _cell("c1", "Cell 1 (Fz, upstream)", "balance6.c1.raw", "+z", (-80.8, 0, 0), 5),
                      _cell("c2", "Cell 2 (Fz, downstream, +y side)", "balance6.c2.raw", "+z", (40.4, 70.0, 0), 5),
                      _cell("c3", "Cell 3 (Fz, downstream, −y side)", "balance6.c3.raw", "+z", (40.4, -70.0, 0), 5),
                      _cell("c4", "Cell 4 (Fx, drag)", "balance6.c4.raw", "+x", (0, 0, -21.5), 1),
                      _cell("c5", "Cell 5 (Fy, upstream)", "balance6.c5.raw", "+y", (-91.5, 0, -21.5), 1),
                      _cell("c6", "Cell 6 (Fy, downstream)", "balance6.c6.raw", "+y", (91.5, 0, -21.5), 1)]},
    },
    "floor3": {
        "title": "3-component floor",
        "description": "The balance under the floor from the bachelor thesis: two lift cells and a drag cell, "
                       "measuring lift, drag and pitching moment. Its origin is under the rod, in the plane of the "
                       "lift cells. The geometry is approximate (the drag cell's height above all): only the "
                       "nominal values use it, the weight calibration measures the real balance.",
        "setup": {"preset": "floor3", "name": "3-component floor balance", "mount": "upright",
                  "model_point": [0.0, 0.0, 335.0], "cells": [
                      _cell("lift_front", "Lift, front", "balance.lift_front.raw", "+z", (-29.0, 0, 0), 10),
                      _cell("lift_rear", "Lift, rear", "balance.lift_rear.raw", "+z", (70.0, 0, 0), 10),
                      _cell("drag", "Drag", "balance.drag.raw", "+x", (0, 0, 20.0), 5)]},
    },
}
DEFAULT_PRESET = "floor3"  # the balance in use now (D50)


def preset(key: str) -> Setup:
    return parse(copy.deepcopy(PRESETS[key]["setup"]))


def presets(active: Setup) -> list[dict[str, Any]]:
    """The presets the setup screen offers: the two balances, and a custom one starting from the
    setup in use."""
    custom = {**active.to_dict(), "preset": "custom", "name": active.name if active.preset == "custom" else "Custom balance"}
    return [{"key": k, "title": p["title"], "description": p["description"], "setup": copy.deepcopy(p["setup"])}
            for k, p in PRESETS.items()] + [
        {"key": "custom", "title": "Custom", "description": "Any balance: enter each cell's channel, direction and "
         "place, how it is mounted and where the model is held.", "setup": custom}]


def _item(text: str, d: str, point: list[float], grams: float) -> dict[str, Any]:
    return {"text": text, "dir": d, "point": [round(x, 3) for x in point], "grams": grams}


def plan(setup: Setup) -> list[dict[str, Any]]:
    """The suggested load cases for the setup's preset (the wizard's checklist): {text, dir,
    point (mm, balance frame), grams}. None for a custom balance."""
    out: list[dict[str, Any]] = []
    if setup.preset == "platform6":
        for g in (1000, 2000):
            out.append(_item(f"Weight of {g} g at the centre of the platform", "down", [0, 0, 0], g))
            for x, y, where in ((80, 0, "80 mm downstream of the centre (x +80)"),
                                (-80, 0, "80 mm upstream of the centre (x −80)"),
                                (0, 80, "80 mm to the +y side of the centre"), (0, -80, "80 mm to the −y side of the centre")):
                out.append(_item(f"Weight of {g} g {where}", "down", [x, y, 0], g))
        for d, words in (("+x", "downstream (+x)"), ("-x", "upstream (−x)")):
            for h in (40, 100):
                out.append(_item(f"Pull of 300 g {words}, the string tied at the centre, {h} mm out from O", d, [0, 0, h], 300))
        for d, words in (("+y", "to the +y side"), ("-y", "to the −y side")):
            for x, h, where in ((-60, 40, "60 mm upstream of the centre"), (60, 40, "60 mm downstream of the centre"),
                                (0, 100, "at the centre")):
                out.append(_item(f"Pull of 300 g {words}, the string tied {where}, {h} mm out from O", d, [x, 0, h], 300))
    elif setup.preset == "floor3":
        mp = setup.model_point
        for d, where in ((-20, "20 mm in front of the rod"), (50, "50 mm behind the rod")):
            for g in (500, 700):
                out.append(_item(f"Weight of {g} g on the model, {where} (model at 0°)", "down", [mp[0] + d, mp[1], mp[2]], g))
        for g in (500, 700):
            out.append(_item(f"Pull of {g} g downstream over the pulley, the string tied at the rod", "+x", list(mp), g))
    return out
