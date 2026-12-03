"""The model library (D50, D51): the models the institute has, each under the number written on
it. Two kinds:

* airfoil: a 2D section across the test section. Chord, span and the rod's distance from the
  leading edge (pivot) are entered; the reference area is chord · span, the reference length the
  chord, and the moment is taken about the quarter chord.
* other: any other model (an aircraft model, a car, a cylinder). Reference area, reference
  length (stored as `chord`, the name the formulas use) and the moment reference point's distance
  behind the mount (`ref_offset`) are entered.

The section shape of an airfoil (`shape`) is only for drawings: a NACA 4- or 5-digit code, or
coordinates from a .dat file. Choosing a model sets the model constants; runs keep a copy of the
constants they were recorded with, so changing an entry later does not change old runs."""

from __future__ import annotations

import json
import math
import re
from typing import Any

from .db import Database

KINDS = ("airfoil", "other")
FIELDS = ("tag", "kind", "name", "shape", "chord", "span", "pivot", "area", "ref_offset", "note")


class LibraryError(ValueError):
    """A library change that cannot be made, in words for the person making it."""


def check_shape(shape: dict[str, Any]) -> dict[str, Any]:
    """A section shape as stored: {} (none), {"kind": "naca", "code": "2412" or "23012"}, or
    {"kind": "points", "name": ..., "points": [[x, y], ...]} with x along the chord (0 to 1)."""
    if not shape:
        return {}
    kind = shape.get("kind")
    if kind == "naca":
        code = str(shape.get("code") or "")
        if not re.fullmatch(r"[0-9]{4}|[1-6][1-5]0[0-9]{2}", code) or int(code[-2:]) == 0:
            raise LibraryError(f"NACA {code} is not a 4- or 5-digit section this program can draw.")
        return {"kind": "naca", "code": code}
    if kind == "points":
        pts = shape.get("points") or []
        if not 8 <= len(pts) <= 400:
            raise LibraryError("Coordinates need 8 to 400 points (one x y pair per line).")
        clean = []
        for p in pts:
            if len(p) != 2 or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in p):
                raise LibraryError("Every coordinate line needs two numbers, x and y.")
            x, y = float(p[0]), float(p[1])
            if not (-0.05 <= x <= 1.05 and -0.5 <= y <= 0.5):
                raise LibraryError("Coordinates must be in chord fractions: x from 0 to 1, y within ±0.5.")
            clean.append([round(x, 6), round(y, 6)])
        return {"kind": "points", "name": str(shape.get("name") or "")[:60], "points": clean}
    raise LibraryError("Unknown kind of section shape.")


def reference(m: dict[str, Any]) -> dict[str, float]:
    """The reference values the formulas use: area (m²), length (m, as `chord`) and how far the
    moment reference point sits behind the rod or mount (m)."""
    if m["kind"] == "airfoil":
        return {"area": m["chord"] * m["span"], "chord": m["chord"], "ref_offset": m["chord"] / 4.0 - m["pivot"]}
    return {"area": m["area"], "chord": m["chord"], "ref_offset": m["ref_offset"]}


class ModelLibrary:
    def __init__(self, db: Database) -> None:
        self.db = db

    @staticmethod
    def _row(r: Any) -> dict[str, Any]:
        d = dict(r)
        d["shape"] = json.loads(d["shape"] or "{}")
        return d

    def list(self) -> list[dict[str, Any]]:
        rows = [self._row(r) for r in self.db.query("SELECT * FROM models")]
        return sorted(rows, key=lambda r: _tag_order(r["tag"]))

    def get(self, model_id: int) -> dict[str, Any] | None:
        rows = self.db.query("SELECT * FROM models WHERE id=?", (model_id,))
        return self._row(rows[0]) if rows else None

    def by_tag(self, tag: str) -> dict[str, Any] | None:
        rows = self.db.query("SELECT * FROM models WHERE tag=?", (tag,))
        return self._row(rows[0]) if rows else None

    def next_tag(self) -> str:
        """The number to write on the next new model: one more than the highest number so far."""
        nums = [int(r["tag"]) for r in self.list() if _number(r["tag"])]
        return str(max(nums, default=0) + 1)

    def save(self, model_id: int | None, values: dict[str, Any]) -> dict[str, Any]:
        v = {k: values.get(k) for k in FIELDS}
        v["tag"] = str(v["tag"] or "").strip()
        v["name"] = str(v["name"] or "").strip()
        v["note"] = str(v["note"] or "")
        if not v["tag"]:
            raise LibraryError("Give the model a number (the one written on it).")
        if not v["name"]:
            raise LibraryError("Give the model a name, for example NACA 2412.")
        if v["kind"] not in KINDS:
            raise LibraryError("Unknown kind of model.")
        v["shape"] = check_shape(v["shape"] or {}) if v["kind"] == "airfoil" else {}
        for k in ("chord", "span", "pivot", "area", "ref_offset"):
            v[k] = float(v[k] or 0.0)
        if v["chord"] <= 0:
            raise LibraryError("The chord (reference length) must be more than 0.")
        if v["kind"] == "airfoil":
            if v["span"] <= 0:
                raise LibraryError("The span must be more than 0.")
            if not 0 <= v["pivot"] <= v["chord"]:
                raise LibraryError("The rod must sit between the leading and the trailing edge (0 to the chord).")
            v["area"], v["ref_offset"] = 0.0, 0.0  # follow from chord, span and rod
        else:
            if v["area"] <= 0:
                raise LibraryError("The reference area must be more than 0.")
            v["span"], v["pivot"] = 0.0, 0.0
        other = self.by_tag(v["tag"])
        if other and other["id"] != model_id:
            raise LibraryError(f"Number {v['tag']} is already used by {other['name']}. Choose another number.")
        cols = [k if k != "shape" else "shape" for k in FIELDS]
        vals = [json.dumps(v["shape"]) if k == "shape" else v[k] for k in FIELDS]
        if model_id is None:
            model_id = self.db.execute(f"INSERT INTO models({','.join(cols)}) VALUES({','.join('?' * len(cols))})", vals).lastrowid
        elif self.get(model_id) is None:
            raise LibraryError("This model is no longer in the library.")
        else:
            self.db.execute(f"UPDATE models SET {','.join(c + '=?' for c in cols)} WHERE id=?", (*vals, model_id))
        saved = self.get(int(model_id))  # type: ignore[arg-type]
        assert saved is not None
        return saved

    def delete(self, model_id: int) -> dict[str, Any] | None:
        row = self.get(model_id)
        self.db.execute("DELETE FROM models WHERE id=?", (model_id,))
        return row


def _number(tag: str) -> bool:
    """Plain digits 0-9 only ("²" counts as a digit for str.isdigit, but int() refuses it)."""
    return re.fullmatch(r"[0-9]+", tag) is not None


def _tag_order(tag: str) -> tuple[int, int, str]:
    """Numbers in number order (2 before 10), then other tags alphabetically."""
    return (0, int(tag), "") if _number(tag) else (1, 0, tag.lower())


def constants_of(m: dict[str, Any]) -> dict[str, Any]:
    """The model constants a library entry sets."""
    return {"model_tag": m["tag"], "model": m["name"], "kind": m["kind"], "shape": m["shape"], "chord": m["chord"],
            "span": m["span"], "pivot": m["pivot"], "area": m["area"], "ref_offset": m["ref_offset"]}
