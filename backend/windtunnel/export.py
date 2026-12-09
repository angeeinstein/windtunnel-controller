"""CSV export (spec backend §14), in two layouts (D43):

* frames: the legacy wide layout, one row per 100 ms frame (the mean of the frame), one
  column per channel;
* samples: every stored sample at its full rate, one row per sample (time, channel, value,
  status), for 100–500 Hz data that the frames would average away.
"""

from __future__ import annotations

import csv
import io
import re
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

from .channels import St
from .clock import US
from .db import Database

FRAME_US = 100_000
DERIVED_ORDER = ["airspeed", "control.setpoint", "fan.output", "q", "tair", "rho", "lift", "drag", "moment", "side", "roll", "yaw"]


def export_channels(db: Database, t0: int, t1: int, include_raw: bool) -> list[dict]:
    """Columns for t0..t1 from the stored channel metadata, so data of nodes that are offline now
    (or formulas that were removed since) is still exported: derived values in a fixed order,
    then scaled sensors and formulas (D60: measured values in physical units, always), then
    (optionally) the raw node values."""
    stored = {c["key"]: c for c in db.channels_with_data(t0, t1)}
    # the built-in values in their order; a channel people made under such a key (a formula called
    # "yaw" from before D65) comes with the others of its kind, once
    ordered = [stored[k] for k in DERIVED_ORDER if k in stored and stored[k]["kind"] not in ("scaled", "formula", "node")]

    def of(kind: str) -> list[dict]:
        return sorted((c for c in stored.values() if c["kind"] == kind), key=lambda c: c["key"])

    return ordered + of("scaled") + of("formula") + (of("node") if include_raw else [])


def header_for(col: dict) -> str:
    label = col.get("label") or col["key"]
    return f"{label} [{col['unit']}]" if col.get("unit") else label


def file_name(t0: int, run_name: str | None, layout: str = "frames") -> str:
    stamp = datetime.fromtimestamp(t0 / US).strftime("%Y-%m-%d_%H%M")
    slug = re.sub(r"[^a-z0-9]+", "-", (run_name or "").lower()).strip("-")[:40]
    return f"windtunnel_{stamp}{'_' + slug if slug else ''}{'_samples' if layout == 'samples' else ''}.csv"


def _fmt(v: float | None, decimal: str, exact: bool = False) -> str:
    """6 significant digits for the frame means; `exact`: the shortest text that reads back as
    the same number (every-sample layout: raw 24-bit counts like 6000001 must not round)."""
    if v is None:
        return ""
    if exact:
        s = repr(float(v))
        s = s.removesuffix(".0")
    else:
        s = f"{v:.6g}"
    return s.replace(".", ",") if decimal == "," else s


class _Writer:
    """What both layouts share: columns, number format, the run and the program (sequence) state."""

    def __init__(self, db: Database, columns: list[dict], iso_time: bool, decimal: str, run_name: str = "") -> None:
        self.db, self.columns, self.iso, self.decimal, self.run = db, columns, iso_time, decimal, run_name
        self.keys = [c["key"] for c in columns]
        self.sep = ";" if decimal == "," else ","

    def _stamp(self, t: int, digits: int) -> list[str]:
        stamp = f"{t / US:.{digits}f}"
        cells = [stamp.replace(".", ",") if self.decimal == "," else stamp]
        if self.iso:
            cells.append(datetime.fromtimestamp(t / US, UTC).isoformat(timespec="microseconds" if digits > 3 else "milliseconds"))
        return cells

    def _run(self, t0: int, t1: int) -> Callable[[int], str]:
        """The name of the run a time belongs to ("" between runs); called with times that never
        go backwards. An export of one run names that run on every row. Runs may overlap (a
        selection saved inside a run): a time belongs to the innermost one, the latest to start."""
        if self.run:
            return lambda _t: self.run
        runs = [(int(a), int(b), str(n)) for a, b, n in self.db.read(
            "SELECT t0, COALESCE(t1, ?), name FROM runs WHERE t0 <= ? AND COALESCE(t1, ?) >= ? ORDER BY t0, id",
            (t1, t1, t1, t0))]
        state: dict = {"i": 0, "open": []}

        def at(t: int) -> str:
            while state["i"] < len(runs) and runs[state["i"]][0] <= t:
                state["open"].append(runs[state["i"]])  # started by t, in order of their start
                state["i"] += 1
            state["open"] = [r for r in state["open"] if r[1] >= t]
            return state["open"][-1][2] if state["open"] else ""

        return at

    def _sequence(self, t0: int, t1: int) -> Callable[[int], dict]:
        """The program state at a time; called with times that never go backwards."""
        seq_events = self.db.events(t0 - 86400 * US, t1, ["sequence.step"])
        prev = self.db.last_event("sequence.step", t0)
        state = {"s": (prev or {}).get("data", {}) if prev else {}, "i": 0}
        while state["i"] < len(seq_events) and seq_events[state["i"]]["t"] <= t0:
            state["s"] = seq_events[state["i"]]["data"]
            state["i"] += 1

        def at(t: int) -> dict:
            while state["i"] < len(seq_events) and seq_events[state["i"]]["t"] <= t:
                state["s"] = seq_events[state["i"]]["data"]
                state["i"] += 1
            return state["s"]

        return at


class FrameWriter(_Writer):
    """One row per 100 ms frame, one column per channel."""

    layout = "frames"

    def header(self) -> list[str]:
        names = [header_for(c) for c in self.columns]
        # two channels with the same label and unit get their key added, so each column is still unique
        names = [f"{n} ({c['key']})" if names.count(n) > 1 else n for n, c in zip(names, self.columns, strict=True)]
        return ["Timestamp", *(["Time"] if self.iso else []), "Run", "Sequence", "Step", *names]

    def rows(self, t0: int, t1: int, progress: Callable[[float], None] | None = None):
        seq_at, run_at = self._sequence(t0, t1), self._run(t0, t1)

        def state_at(frame: int) -> dict:
            """Sequence state for a frame: every step event up to the frame's start applies."""
            return seq_at(frame * FRAME_US)

        def run_of(frame: int) -> str:
            return run_at(frame * FRAME_US + FRAME_US // 2)

        frame = None
        acc: dict[str, list[float]] = {}
        span = max(1, t1 - t0)
        for key, t, v, st in self.db.samples(self.keys, t0, t1):
            f = t // FRAME_US
            if frame is None:
                frame = f
            if f != frame:
                yield self._row(frame, acc, state_at(frame), run_of(frame))
                if progress:
                    progress(min(1.0, (t - t0) / span))
                frame, acc = f, {}
            if v is not None and st in (0, 1):
                acc.setdefault(key, []).append(v)
        if frame is not None:
            yield self._row(frame, acc, state_at(frame), run_of(frame))

    def _row(self, frame: int, acc: dict[str, list[float]], seq: dict, run: str) -> list[str]:
        t = frame * FRAME_US + FRAME_US // 2
        cells = self._stamp(t, 2)
        cells += [run, seq.get("sequence") or "", str(seq.get("step") or "")]
        for k in self.keys:
            vals = acc.get(k)
            cells.append(_fmt(sum(vals) / len(vals), self.decimal) if vals else "")
        return cells


STATUS = {int(st): st.name.lower().replace("_", " ") for st in St}  # 3 → "sensor error"


class SampleWriter(_Writer):
    """Every stored sample at its own time, one row each: nothing is averaged."""

    layout = "samples"

    def header(self) -> list[str]:
        return ["Timestamp", *(["Time"] if self.iso else []), "Run", "Sequence", "Step", "Channel", "Key", "Unit",
                "Value", "Status"]

    def rows(self, t0: int, t1: int, progress: Callable[[float], None] | None = None):
        seq_at, run_at = self._sequence(t0, t1), self._run(t0, t1)
        cols = {c["key"]: c for c in self.columns}
        span = max(1, t1 - t0)
        for n, (key, t, v, st) in enumerate(self.db.samples(self.keys, t0, t1), start=1):
            seq = seq_at(t)
            col = cols[key]
            yield [*self._stamp(t, 6), run_at(t), seq.get("sequence") or "", str(seq.get("step") or ""),
                   col.get("label") or key, key, col.get("unit") or "", _fmt(v, self.decimal, exact=True), STATUS.get(st, str(st))]
            if progress and n % 2000 == 0:
                progress(min(1.0, (t - t0) / span))

    def count(self, t0: int, t1: int, cap: int = 2_000_000) -> tuple[int, bool]:
        """Rows the export will have, counted up to `cap` (and whether the cap was reached)."""
        return self.db.count_samples(self.keys, t0, t1, cap)


Writer = FrameWriter | SampleWriter


def make_writer(layout: str, db: Database, columns: list[dict], iso_time: bool, decimal: str, run_name: str = "") -> Writer:
    """`run_name`: the run being exported (every row names it); empty for a time range, where each
    row names the run it falls in."""
    cls = SampleWriter if layout == "samples" else FrameWriter
    return cls(db, columns, iso_time, decimal, run_name)


def preview(fw: Writer, t0: int, t1: int, n: int = 3) -> str:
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


FAT32_MAX = 4 * 1024**3 - 1  # the largest file a FAT32 stick can hold


class ExportTooLarge(ValueError):
    """The file would not fit the stick's file system."""


def fs_type(path: Path) -> str:
    """The file system type of the mount `path` is on (from /proc/mounts), or ""."""
    best, kind = "", ""
    try:
        for line in Path("/proc/mounts").read_text().splitlines():
            parts = line.split()
            if len(parts) >= 3:
                mnt = parts[1].replace("\\040", " ")
                inside = str(path) == mnt or str(path).startswith(mnt.rstrip("/") + "/")  # the mountpoint itself too
                if inside and len(mnt) >= len(best):
                    best, kind = mnt, parts[2]
    except OSError:
        pass
    return kind


def write_csv(fw: Writer, t0: int, t1: int, path: Path, progress: Callable[[float], None], max_bytes: int | None = None) -> int:
    """Write to `path`, which must not exist yet (see free_path). With max_bytes (a FAT32 stick
    takes files up to 4 GiB) the file is removed and ExportTooLarge raised when it would grow
    past it, rather than failing at the limit after a long write."""
    path.parent.mkdir(parents=True, exist_ok=True)
    rows = 0
    try:
        with open(path, "x", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh, delimiter=fw.sep, lineterminator="\n")
            w.writerow(fw.header())
            for row in fw.rows(t0, t1, progress):
                w.writerow(row)
                rows += 1
                if max_bytes is not None and rows % 10_000 == 0 and fh.tell() > max_bytes - 50_000_000:
                    raise ExportTooLarge("The export is larger than 4 GB, the most a FAT32 stick can hold in one file. "
                                         "Export a shorter time range, or use a stick formatted as exFAT.")
            fh.flush()
    except ExportTooLarge:
        path.unlink(missing_ok=True)
        raise
    return rows
