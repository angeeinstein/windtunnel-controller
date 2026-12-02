"""CSV export (spec backend §14): legacy wide layout, one row per 100 ms frame (mean of the frame)."""

from __future__ import annotations

import csv
import io
import re
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

from .clock import US
from .db import Database

FRAME_US = 100_000
DERIVED_ORDER = ["airspeed", "control.setpoint", "fan.output", "q", "tair", "rho", "lift", "drag", "moment"]


def export_channels(db: Database, t0: int, t1: int, include_raw: bool) -> list[dict]:
    """Columns for t0..t1 from the stored channel metadata, so data of nodes that are offline now
    (or formulas that were removed since) is still exported: derived values in a fixed order,
    then formulas, then (optionally) the raw node values."""
    stored = {c["key"]: c for c in db.channels_with_data(t0, t1)}
    ordered = [stored[k] for k in DERIVED_ORDER if k in stored]
    formulas = sorted((c for c in stored.values() if c["kind"] == "formula"), key=lambda c: c["key"])
    raw = sorted((c for c in stored.values() if c["kind"] == "node"), key=lambda c: c["key"]) if include_raw else []
    return ordered + formulas + raw


def header_for(col: dict) -> str:
    label = col.get("label") or col["key"]
    return f"{label} [{col['unit']}]" if col.get("unit") else label


def file_name(t0: int, run_name: str | None) -> str:
    stamp = datetime.fromtimestamp(t0 / US).strftime("%Y-%m-%d_%H%M")
    slug = re.sub(r"[^a-z0-9]+", "-", (run_name or "").lower()).strip("-")[:40]
    return f"windtunnel_{stamp}{'_' + slug if slug else ''}.csv"


def _fmt(v: float | None, decimal: str) -> str:
    if v is None:
        return ""
    s = f"{v:.6g}"
    return s.replace(".", ",") if decimal == "," else s


class FrameWriter:
    def __init__(self, db: Database, columns: list[dict], iso_time: bool, decimal: str, run_name: str) -> None:
        self.db, self.columns, self.iso, self.decimal, self.run = db, columns, iso_time, decimal, run_name
        self.keys = [c["key"] for c in columns]
        self.sep = ";" if decimal == "," else ","

    def header(self) -> list[str]:
        return ["Timestamp", *(["Time"] if self.iso else []), "Run", "Sequence", "Step", *(header_for(c) for c in self.columns)]

    def rows(self, t0: int, t1: int, progress: Callable[[float], None] | None = None):
        seq_events = self.db.events(t0 - 86400 * US, t1, ["sequence.step"])
        prev = self.db.last_event("sequence.step", t0)
        seq_state = (prev or {}).get("data", {}) if prev else {}
        ei = 0
        while ei < len(seq_events) and seq_events[ei]["t"] <= t0:
            seq_state = seq_events[ei]["data"]
            ei += 1
        def state_at(frame: int) -> dict:
            """Sequence state for a frame: every step event up to the frame's start applies."""
            nonlocal ei, seq_state
            while ei < len(seq_events) and seq_events[ei]["t"] <= frame * FRAME_US:
                seq_state = seq_events[ei]["data"]
                ei += 1
            return seq_state

        frame = None
        acc: dict[str, list[float]] = {}
        span = max(1, t1 - t0)
        for key, t, v, st in self.db.samples(self.keys, t0, t1):
            f = t // FRAME_US
            if frame is None:
                frame = f
            if f != frame:
                yield self._row(frame, acc, state_at(frame))
                if progress:
                    progress(min(1.0, (t - t0) / span))
                frame, acc = f, {}
            if v is not None and st in (0, 1):
                acc.setdefault(key, []).append(v)
        if frame is not None:
            yield self._row(frame, acc, state_at(frame))

    def _row(self, frame: int, acc: dict[str, list[float]], seq: dict) -> list[str]:
        t = frame * FRAME_US + FRAME_US // 2
        stamp = f"{t / US:.2f}"
        cells = [stamp.replace(".", ",") if self.decimal == "," else stamp]
        if self.iso:
            cells.append(datetime.fromtimestamp(t / US, UTC).isoformat(timespec="milliseconds"))
        cells += [self.run, seq.get("sequence") or "", str(seq.get("step") or "")]
        for k in self.keys:
            vals = acc.get(k)
            cells.append(_fmt(sum(vals) / len(vals), self.decimal) if vals else "")
        return cells


def preview(fw: FrameWriter, t0: int, t1: int, n: int = 3) -> str:
    buf = io.StringIO()
    w = csv.writer(buf, delimiter=fw.sep, lineterminator="\n")
    w.writerow(fw.header())
    for i, row in enumerate(fw.rows(t0, t1)):
        if i >= n:
            break
        w.writerow(row)
    return buf.getvalue()


def free_path(path: Path) -> Path:
    """`path`, or with _2, _3 … before the extension if that file exists: an export never
    replaces an earlier one (two ranges can start in the same minute)."""
    candidate, n = path, 1
    while candidate.exists():
        n += 1
        candidate = path.with_name(f"{path.stem}_{n}{path.suffix}")
    return candidate


def write_csv(fw: FrameWriter, t0: int, t1: int, path: Path, progress: Callable[[float], None]) -> int:
    """Write to `path`, which must not exist yet (see free_path)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    rows = 0
    with open(path, "x", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh, delimiter=fw.sep, lineterminator="\n")
        w.writerow(fw.header())
        for row in fw.rows(t0, t1, progress):
            w.writerow(row)
            rows += 1
        fh.flush()
    return rows
