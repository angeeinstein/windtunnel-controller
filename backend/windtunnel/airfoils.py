"""The airfoil library (D50): the models the institute has, each under the number written on it.
Choosing one sets the model constants (name, chord, span, rod position); runs keep a copy of the
constants they were recorded with, so changing an entry later does not change old runs."""

from __future__ import annotations

import re
from typing import Any

from .db import Database

FIELDS = ("tag", "name", "chord", "span", "pivot", "note")


class AirfoilError(ValueError):
    """A library change that cannot be made, in words for the person making it."""


class Airfoils:
    def __init__(self, db: Database) -> None:
        self.db = db

    def list(self) -> list[dict[str, Any]]:
        rows = [dict(r) for r in self.db.query("SELECT * FROM airfoils")]
        return sorted(rows, key=lambda r: _tag_order(r["tag"]))

    def get(self, airfoil_id: int) -> dict[str, Any] | None:
        rows = self.db.query("SELECT * FROM airfoils WHERE id=?", (airfoil_id,))
        return dict(rows[0]) if rows else None

    def by_tag(self, tag: str) -> dict[str, Any] | None:
        rows = self.db.query("SELECT * FROM airfoils WHERE tag=?", (tag,))
        return dict(rows[0]) if rows else None

    def next_tag(self) -> str:
        """The number to write on the next new airfoil: one more than the highest number so far."""
        nums = [int(r["tag"]) for r in self.list() if _number(r["tag"])]
        return str(max(nums, default=0) + 1)

    def save(self, airfoil_id: int | None, values: dict[str, Any]) -> dict[str, Any]:
        v = {k: values[k] for k in FIELDS}
        v["tag"] = str(v["tag"]).strip()
        v["name"] = str(v["name"]).strip()
        if not v["tag"]:
            raise AirfoilError("Give the airfoil a number (the one written on it).")
        if not v["name"]:
            raise AirfoilError("Give the airfoil a name, for example NACA 2412.")
        if not 0 <= v["pivot"] <= v["chord"]:
            raise AirfoilError("The rod must sit between the leading and the trailing edge (0 to the chord).")
        other = self.by_tag(v["tag"])
        if other and other["id"] != airfoil_id:
            raise AirfoilError(f"Number {v['tag']} is already used by {other['name']}. Choose another number.")
        if airfoil_id is None:
            airfoil_id = self.db.execute("INSERT INTO airfoils(tag,name,chord,span,pivot,note) VALUES(?,?,?,?,?,?)",
                                         tuple(v[k] for k in FIELDS)).lastrowid
        elif self.get(airfoil_id) is None:
            raise AirfoilError("This airfoil is no longer in the library.")
        else:
            self.db.execute("UPDATE airfoils SET tag=?,name=?,chord=?,span=?,pivot=?,note=? WHERE id=?",
                            (*(v[k] for k in FIELDS), airfoil_id))
        saved = self.get(int(airfoil_id))  # type: ignore[arg-type]
        assert saved is not None
        return saved

    def delete(self, airfoil_id: int) -> dict[str, Any] | None:
        row = self.get(airfoil_id)
        self.db.execute("DELETE FROM airfoils WHERE id=?", (airfoil_id,))
        return row


def _number(tag: str) -> bool:
    """Plain digits 0-9 only ("²" counts as a digit for str.isdigit, but int() refuses it)."""
    return re.fullmatch(r"[0-9]+", tag) is not None


def _tag_order(tag: str) -> tuple[int, int, str]:
    """Numbers in number order (2 before 10), then other tags alphabetically."""
    return (0, int(tag), "") if _number(tag) else (1, 0, tag.lower())


def constants_of(row: dict[str, Any]) -> dict[str, Any]:
    """The model constants an airfoil from the library sets."""
    return {"airfoil": row["tag"], "model": row["name"], "chord": row["chord"], "span": row["span"], "pivot": row["pivot"]}
