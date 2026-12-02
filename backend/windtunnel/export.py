"""CSV export (spec backend §14): legacy wide layout, one row per 100 ms frame (mean of the frame)."""

from __future__ import annotations

import csv
import io
import re
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

from .channels import ChannelStore
from .clock import US
from .db import Database

FRAME_US = 100_000
DERIVED_ORDER = ["airspeed", "control.setpoint", "fan.output", "q", "tair", "rho", "lift", "drag", "moment"]


def export_channels(store: ChannelStore, db: Database, include_raw: bool) -> list[str]:
    keys = set(db.known_channel_keys())
    ordered = [k for k in DERIVED_ORDER if k in keys]
    formulas = sorted(k for k, c in store.channels.items() if c.kind == "formula" and k in keys)
    raw = sorted(k for k, c in store.channels.items() if c.kind == "node" and k in keys) if include_raw else []
    return ordered + formulas + raw


def header_for(store: ChannelStore, key: str) -> str:
    ch = store.channels.get(key)
    label = ch.label if ch else key
    unit = ch.unit if ch else ""
    return f"{label} [{unit}]" if unit else label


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
    def __init__(self, store: ChannelStore, db: Database, keys: list[str], iso_time: bool, decimal: str, run_name: str) -> None:
        self.store, self.db, self.keys, self.iso, self.decimal, self.run = store, db, keys, iso_time, decimal, run_name
        self.sep = ";" if decimal == "," else ","

    def header(self) -> list[str]:
        return ["Timestamp", *(["Time"] if self.iso else []), "Run", "Sequence", "Step", *(header_for(self.store, k) for k in self.keys)]

    def rows(self, t0: int, t1: int, progress: Callable[[float], None] | None = None):
        seq_events = self.db.events(t0 - 86400 * US, t1, ["sequence.step"])
        prev = self.db.last_event("sequence.step", t0)
        seq_state = (prev or {}).get("data", {}) if prev else {}
        ei = 0
        while ei < len(seq_events) and seq_events[ei]["t"] <= t0:
            seq_state = seq_events[ei]["data"]
            ei += 1
        frame = None
        acc: dict[str, list[float]] = {}
        span = max(1, t1 - t0)
        for key, t, v, st in self.db.samples(self.keys, t0, t1):
            f = t // FRAME_US
            if frame is None:
                frame = f
            if f != frame:
                while ei < len(seq_events) and seq_events[ei]["t"] <= frame * FRAME_US:
                    seq_state = seq_events[ei]["data"]
                    ei += 1
                yield self._row(frame, acc, seq_state)
                if progress:
                    progress(min(1.0, (t - t0) / span))
                frame, acc = f, {}
            if v is not None and st in (0, 1):
                acc.setdefault(key, []).append(v)
        if frame is not None:
            yield self._row(frame, acc, seq_state)

    def _row(self, frame: int, acc: dict[str, list[float]], seq: dict) -> list[str]:
        t = frame * FRAME_US + FRAME_US // 2
        cells = [f"{t / US:.2f}"]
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


def write_csv(fw: FrameWriter, t0: int, t1: int, path: Path, progress: Callable[[float], None]) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    rows = 0
    with open(path, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh, delimiter=fw.sep, lineterminator="\n")
        w.writerow(fw.header())
        for row in fw.rows(t0, t1, progress):
            w.writerow(row)
            rows += 1
        fh.flush()
    return rows
