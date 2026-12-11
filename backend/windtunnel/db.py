"""SQLite storage (spec backend §7): schema, small synchronous accessors and the sample writer."""

from __future__ import annotations

import contextlib
import heapq
import json
import logging
import math
import queue
import shutil
import sqlite3
import threading
import time
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from .clock import US, now_us
from .sequence_lang import SAMPLES


def _sql(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


SCHEMA = [
    # version 1
    """
    CREATE TABLE channels (id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, label TEXT, unit TEXT,
        kind TEXT, meta TEXT, created INTEGER);
    CREATE TABLE samples (channel_id INTEGER NOT NULL, t INTEGER NOT NULL, v REAL, st INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (channel_id, t)) WITHOUT ROWID;
    CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
        t0 INTEGER NOT NULL, t1 INTEGER, meta TEXT NOT NULL DEFAULT '{}', keep INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX runs_t0 ON runs(t0);
    CREATE TABLE events (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}');
    CREATE INDEX events_t ON events(t);
    CREATE TABLE calibrations (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, created INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
    CREATE TABLE nodes (device_id TEXT PRIMARY KEY, name TEXT NOT NULL, alias TEXT NOT NULL, template TEXT,
        adopted_at INTEGER, config TEXT, config_hash TEXT, catalog_hash TEXT, last_seen INTEGER, fw TEXT, info TEXT);
    CREATE TABLE catalogs (hash TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE formulas (key TEXT PRIMARY KEY, label TEXT NOT NULL, unit TEXT NOT NULL DEFAULT '',
        expression TEXT NOT NULL, digits INTEGER NOT NULL DEFAULT 3);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sequences (id INTEGER PRIMARY KEY, name TEXT NOT NULL, definition TEXT NOT NULL);
    """,
    # version 2: the admin PIN is kept as it is (D46); its old hash goes, the first PIN is made again
    """
    DELETE FROM settings WHERE key = 'pin_hash';
    """,
    # version 3: the airfoil library (D50): the models the institute has, by the number written on them
    """
    CREATE TABLE airfoils (id INTEGER PRIMARY KEY, tag TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
        chord REAL NOT NULL, span REAL NOT NULL, pivot REAL NOT NULL, note TEXT NOT NULL DEFAULT '');
    """,
    # version 4: the airfoil library becomes the model library (D51): airfoils and other models,
    # with a section shape for drawings. Entries are kept; a NACA 4- or 5-digit name gives the shape.
    """
    ALTER TABLE airfoils RENAME TO models;
    ALTER TABLE models ADD COLUMN kind TEXT NOT NULL DEFAULT 'airfoil';
    ALTER TABLE models ADD COLUMN shape TEXT NOT NULL DEFAULT '{}';
    ALTER TABLE models ADD COLUMN area REAL NOT NULL DEFAULT 0;
    ALTER TABLE models ADD COLUMN ref_offset REAL NOT NULL DEFAULT 0;
    -- Only codes the drawings know: 4 digits, or 5 of the 210…250 families; thickness not 00.
    UPDATE models SET shape = json_object('kind', 'naca', 'code', substr(ltrim(substr(name, 5)), 1, 5))
        WHERE upper(name) GLOB 'NACA*' AND ltrim(substr(name, 5)) GLOB '[1-6][1-5]0[0-9][0-9]*' AND NOT ltrim(substr(name, 5)) GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]*' AND substr(ltrim(substr(name, 5)), 4, 2) <> '00';
    UPDATE models SET shape = json_object('kind', 'naca', 'code', substr(ltrim(substr(name, 5)), 1, 4))
        WHERE upper(name) GLOB 'NACA*' AND ltrim(substr(name, 5)) GLOB '[0-9][0-9][0-9][0-9]*' AND NOT ltrim(substr(name, 5)) GLOB '[0-9][0-9][0-9][0-9][0-9]*' AND substr(ltrim(substr(name, 5)), 3, 2) <> '00';
    UPDATE settings SET value = json_set(json_remove(value, '$.airfoil'), '$.model_tag', json_extract(value, '$.airfoil'))
        WHERE key = 'constants' AND json_type(value, '$.airfoil') IS NOT NULL;
    -- The model in the tunnel keeps its section: the library entry's, or for its own values, the
    -- one its name gives (before, drawings took the section from the name).
    UPDATE settings SET value = json_set(value, '$.shape', json((SELECT shape FROM models WHERE tag = json_extract(settings.value, '$.model_tag'))))
        WHERE key = 'constants' AND json_valid(value) AND json_type(value) = 'object'
          AND EXISTS (SELECT 1 FROM models WHERE tag = json_extract(settings.value, '$.model_tag'));
    UPDATE settings SET value = json_set(value, '$.shape', json_object('kind', 'naca', 'code', substr(ltrim(substr(json_extract(value, '$.model'), 5)), 1, 5)))
        WHERE key = 'constants' AND json_valid(value) AND json_type(value) = 'object' AND json_type(value, '$.shape') IS NULL
          AND upper(json_extract(value, '$.model')) GLOB 'NACA*' AND ltrim(substr(json_extract(value, '$.model'), 5)) GLOB '[1-6][1-5]0[0-9][0-9]*' AND NOT ltrim(substr(json_extract(value, '$.model'), 5)) GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]*' AND substr(ltrim(substr(json_extract(value, '$.model'), 5)), 4, 2) <> '00';
    UPDATE settings SET value = json_set(value, '$.shape', json_object('kind', 'naca', 'code', substr(ltrim(substr(json_extract(value, '$.model'), 5)), 1, 4)))
        WHERE key = 'constants' AND json_valid(value) AND json_type(value) = 'object' AND json_type(value, '$.shape') IS NULL
          AND upper(json_extract(value, '$.model')) GLOB 'NACA*' AND ltrim(substr(json_extract(value, '$.model'), 5)) GLOB '[0-9][0-9][0-9][0-9]*' AND NOT ltrim(substr(json_extract(value, '$.model'), 5)) GLOB '[0-9][0-9][0-9][0-9][0-9]*' AND substr(ltrim(substr(json_extract(value, '$.model'), 5)), 3, 2) <> '00';
    """,
    # version 5: channel setup (D60). Every channel has a look (name, key for formulas, digits,
    # colour): the formulas' labels and digits move there. The sensors chosen to measure the
    # ambient pressure and humidity (D59) become inputs of the air density, the measured model
    # angle a use of the tunnel. Calibrations and recorded values are not touched.
    """
    INSERT INTO settings(key, value) SELECT 'channel_looks', json_group_object(key, json_object('label', label, 'digits', digits))
        FROM formulas WHERE true HAVING count(*) > 0 ON CONFLICT(key) DO NOTHING;
    ALTER TABLE formulas DROP COLUMN label;
    ALTER TABLE formulas DROP COLUMN digits;
    INSERT INTO settings(key, value) SELECT 'sources', json_object('pressure', json_extract(value, '$.p_amb'), 'humidity', json_extract(value, '$.humidity'))
        FROM settings WHERE key = 'measured_by' AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'sources');
    UPDATE settings SET value = json_set(value, '$.pressure', (SELECT json_extract(value, '$.p_amb') FROM settings WHERE key = 'measured_by'),
                                         '$.humidity', (SELECT json_extract(value, '$.humidity') FROM settings WHERE key = 'measured_by'))
        WHERE key = 'sources' AND EXISTS (SELECT 1 FROM settings WHERE key = 'measured_by');
    INSERT INTO settings(key, value) SELECT 'roles', json_object('aoa', json_extract(value, '$.aoa'))
        FROM settings WHERE key = 'measured_by' ON CONFLICT(key) DO NOTHING;
    DELETE FROM settings WHERE key = 'measured_by';
    """,
    # version 6: sequences become programs (D63). The old lists of steps are removed (the owner
    # decided nothing from the test installs needs keeping); every database gets the samples. A
    # results table holds the rows the capture lines write (kept like measurements: never changed,
    # and kept when their sequence is deleted, with its name).
    """
    DROP TABLE sequences;
    CREATE TABLE sequences (id INTEGER PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL, updated INTEGER,
        last_run TEXT);
    DELETE FROM settings WHERE key = 'sequences_seeded';
    CREATE TABLE results (id INTEGER PRIMARY KEY, run_id INTEGER, sequence_id INTEGER, sequence TEXT NOT NULL,
        tbl TEXT NOT NULL, t INTEGER NOT NULL, row TEXT NOT NULL);
    CREATE INDEX results_run ON results(run_id, tbl);
    CREATE INDEX results_sequence ON results(sequence_id);
    """ + "".join(
        f"INSERT INTO sequences(name, code, updated) VALUES ({_sql(name)}, {_sql(code)}, "
        "CAST((julianday('now') - 2440587.5) * 86400000000 AS INTEGER));\n" for name, code in SAMPLES.items()),
    # version 7: runs and sequences get ids that are never used again (AUTOINCREMENT): results
    # name them, and a deleted run's or sequence's id must not come back for a new one. Every row
    # is copied as it is; the next id is after the highest any of them or any result ever had.
    """
    CREATE TABLE runs_new (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
        t0 INTEGER NOT NULL, t1 INTEGER, meta TEXT NOT NULL DEFAULT '{}', keep INTEGER NOT NULL DEFAULT 0);
    INSERT INTO runs_new(id, name, notes, t0, t1, meta, keep) SELECT id, name, notes, t0, t1, meta, keep FROM runs;
    DROP TABLE runs;
    ALTER TABLE runs_new RENAME TO runs;
    CREATE INDEX runs_t0 ON runs(t0);
    CREATE TABLE sequences_new (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code TEXT NOT NULL,
        updated INTEGER, last_run TEXT);
    INSERT INTO sequences_new(id, name, code, updated, last_run) SELECT id, name, code, updated, last_run FROM sequences;
    DROP TABLE sequences;
    ALTER TABLE sequences_new RENAME TO sequences;
    DELETE FROM sqlite_sequence WHERE name IN ('runs', 'sequences', 'runs_new', 'sequences_new');
    INSERT INTO sqlite_sequence(name, seq) VALUES
        ('runs', max(coalesce((SELECT max(id) FROM runs), 0), coalesce((SELECT max(run_id) FROM results), 0))),
        ('sequences', max(coalesce((SELECT max(id) FROM sequences), 0), coalesce((SELECT max(sequence_id) FROM results), 0)));
    """,
    # version 8: events by kind and time: the plots ask for the sequences' marks over any range,
    # and events are kept for good (nothing is changed, only looked up faster)
    """
    CREATE INDEX events_kind_t ON events(kind, t);
    """,
]


def connect(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None, timeout=10)
    # Incremental auto-vacuum (retention gives pages back) must be chosen before WAL mode and tables.
    conn.execute("PRAGMA auto_vacuum=INCREMENTAL")
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA journal_size_limit=67108864")  # the WAL shrinks back to 64 MB after checkpoints
    conn.execute("PRAGMA foreign_keys=ON")
    conn.row_factory = sqlite3.Row
    return conn


class SchemaTooNew(RuntimeError):
    pass


def backup_before_migration(conn: sqlite3.Connection, path: Path, version: int) -> Path | None:
    """A copy of the database before an update changes its layout (rare: only when SCHEMA grows),
    so a rollback to the older version can go back to it. Only the newest such copy is kept, and
    none is made when the disk would get too full (the update goes on; the log says so)."""
    folder = path.parent / "backups"
    size = sum(p.stat().st_size for p in (path, Path(f"{path}-wal")) if p.exists())
    free = shutil.disk_usage(path.parent).free
    if free < size * 1.2 + 1_000_000_000:
        log.warning("no copy of the database before the update: %d MB free, %d MB needed", free >> 20, size >> 20)
        return None
    folder.mkdir(exist_ok=True)
    stamp = datetime.now().strftime("%Y-%m-%d_%H%M")
    dest = folder / f"windtunnel_before-v{len(SCHEMA)}_was-v{version}_{stamp}.db"
    partial = dest.with_name(dest.name + ".partial")
    target = sqlite3.connect(partial)
    try:
        conn.backup(target)
    finally:
        target.close()
    partial.rename(dest)
    for old in folder.glob("windtunnel_before-*.db"):
        if old != dest:
            old.unlink()
    log.info("database copied to %s before its layout changes", dest)
    return dest


def migrate(conn: sqlite3.Connection, path: Path | None = None) -> None:
    version = conn.execute("PRAGMA user_version").fetchone()[0]
    if version > len(SCHEMA):
        # e.g. after a rollback over a database change: this code does not know the newer tables
        # and would write into them blindly. Nothing is changed; the newer version reads it again.
        hint = f" A copy from before that update is in {path.parent / 'backups'} (deployment guide, Rolling back)." if path else ""
        raise SchemaTooNew(f"The database was written by a newer version (database version {version}, this "
                           f"version knows up to {len(SCHEMA)}). Go back to the newer version: ./windtunnel update.{hint}")
    if path is not None and 0 < version < len(SCHEMA):
        backup_before_migration(conn, path, version)
    if version and conn.execute("PRAGMA auto_vacuum").fetchone()[0] != 2:
        # A database made without incremental auto-vacuum is converted once. VACUUM can only
        # change the setting outside WAL mode.
        conn.execute("PRAGMA journal_mode=DELETE")
        conn.execute("PRAGMA auto_vacuum=INCREMENTAL")
        conn.execute("VACUUM")
        conn.execute("PRAGMA journal_mode=WAL")
    for i, script in enumerate(SCHEMA[version:], start=version + 1):
        conn.executescript("BEGIN;" + script + f"PRAGMA user_version={i};COMMIT;")
    if version < len(SCHEMA):
        # Tables a step rebuilt leave free pages: they go back to the file system (retention
        # counts free pages as space it can use).
        conn.execute("PRAGMA incremental_vacuum").fetchall()


class Database:
    """Small synchronous accessors used from the event loop (all fast, single-row operations)."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.conn = connect(path)
        # A database made just now (not one with data from earlier starts): demo seeding uses it.
        self.created = self.conn.execute("PRAGMA user_version").fetchone()[0] == 0
        migrate(self.conn, path)
        # Calibrations, settings and runs are saved here: each commit goes to the disk, so a
        # zero saved just before the mains is switched off survives. The sample writer keeps
        # NORMAL (it writes many small batches; a few lost seconds of samples are acceptable).
        self.conn.execute("PRAGMA synchronous=FULL")
        self.lock = threading.Lock()
        self._readers = threading.local()  # per-thread read connections, see read()
        self._channel_ids: dict[str, int] = {r["key"]: r["id"] for r in self.conn.execute("SELECT id,key FROM channels")}

    def execute(self, sql: str, params: Iterable[Any] = ()) -> sqlite3.Cursor:
        with self.lock:
            return self.conn.execute(sql, tuple(params))

    def atomic(self, statements: list[tuple[str, Iterable[Any]]]) -> None:
        """Several statements as one transaction: all of them or none (e.g. on a power cut)."""
        with self.lock:
            self.conn.execute("BEGIN")
            try:
                for sql, params in statements:
                    self.conn.execute(sql, tuple(params))
            except BaseException:
                self.conn.execute("ROLLBACK")
                raise
            self.conn.execute("COMMIT")

    def query(self, sql: str, params: Iterable[Any] = ()) -> list[sqlite3.Row]:
        with self.lock:
            return self.conn.execute(sql, tuple(params)).fetchall()

    def read(self, sql: str, params: Iterable[Any] = ()) -> list[sqlite3.Row]:
        """A read on this thread's own connection, without the shared lock: for reads that can take
        long (history over a long range). In WAL mode readers never block the writers."""
        conn = getattr(self._readers, "conn", None)
        if conn is None:
            conn = self._readers.conn = connect(self.path)
        return conn.execute(sql, tuple(params)).fetchall()

    # --- settings -----------------------------------------------------------
    def get_setting(self, key: str, default: Any = None) -> Any:
        rows = self.query("SELECT value FROM settings WHERE key=?", (key,))
        return json.loads(rows[0]["value"]) if rows else default

    def set_setting(self, key: str, value: Any) -> None:
        self.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                     (key, json.dumps(value)))

    # --- channels -----------------------------------------------------------
    def has_samples(self, key: str) -> bool:
        """Whether anything is stored for this channel (one index seek)."""
        rows = self.read("SELECT EXISTS (SELECT 1 FROM samples s JOIN channels c ON c.id = s.channel_id WHERE c.key=?)",
                         (key,))
        return bool(rows[0][0])

    def channel_id(self, key: str, label: str = "", unit: str = "", kind: str = "", meta: dict | None = None) -> int:
        cid = self._channel_ids.get(key)
        if cid is not None:
            return cid
        with self.lock:
            self.conn.execute("INSERT OR IGNORE INTO channels(key,label,unit,kind,meta,created) VALUES(?,?,?,?,?,?)",
                              (key, label, unit, kind, json.dumps(meta or {}), now_us()))
            cid = self.conn.execute("SELECT id FROM channels WHERE key=?", (key,)).fetchone()[0]
        self._channel_ids[key] = cid
        return cid

    def define_channel(self, key: str, label: str, unit: str, kind: str, meta: dict | None = None) -> int:
        """Store or refresh a channel's metadata. The export labels stored data from it, also for
        channels whose source (a node, a formula) is gone now."""
        with self.lock:
            self.conn.execute(
                "INSERT INTO channels(key,label,unit,kind,meta,created) VALUES(?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE"
                " SET label=excluded.label, unit=excluded.unit, kind=excluded.kind, meta=excluded.meta",
                (key, label, unit, kind, json.dumps(meta or {}), now_us()))
            cid = self.conn.execute("SELECT id FROM channels WHERE key=?", (key,)).fetchone()[0]
        self._channel_ids[key] = cid
        return cid

    def channels_with_data(self, t0: int, t1: int) -> list[dict]:
        """Stored channels that have samples between t0 and t1 (one index seek per channel)."""
        rows = self.read("SELECT key,label,unit,kind FROM channels c WHERE EXISTS"
                          " (SELECT 1 FROM samples s WHERE s.channel_id=c.id AND s.t BETWEEN ? AND ?)", (t0, t1))
        return [dict(r) for r in rows]

    # --- events ---------------------------------------------------------------
    def event(self, kind: str, data: dict | None = None, t: int | None = None) -> None:
        self.execute("INSERT INTO events(t,kind,data) VALUES(?,?,?)", (t or now_us(), kind, json.dumps(data or {})))

    def events(self, t0: int, t1: int, kinds: list[str] | None = None) -> list[dict]:
        if kinds:
            marks = ",".join("?" * len(kinds))
            rows = self.query(f"SELECT t,kind,data FROM events WHERE t BETWEEN ? AND ? AND kind IN ({marks}) ORDER BY t",
                              (t0, t1, *kinds))
        else:
            rows = self.query("SELECT t,kind,data FROM events WHERE t BETWEEN ? AND ? ORDER BY t", (t0, t1))
        return [{"t": r["t"], "kind": r["kind"], "data": json.loads(r["data"])} for r in rows]

    def latest_events(self, kind: str, t0: int, t1: int, limit: int) -> list[dict]:
        """The newest `limit` events of one kind in [t0, t1], oldest first (an index seek, on this
        thread's own read connection: no wait for the writers however long the range)."""
        rows = self.read("SELECT t,kind,data FROM events WHERE kind=? AND t BETWEEN ? AND ? ORDER BY t DESC LIMIT ?",
                         (kind, t0, t1, limit))
        return [{"t": r["t"], "kind": r["kind"], "data": json.loads(r["data"])} for r in reversed(rows)]

    def last_event(self, kind: str, before: int) -> dict | None:
        rows = self.query("SELECT t,kind,data FROM events WHERE kind=? AND t<=? ORDER BY t DESC LIMIT 1", (kind, before))
        return {"t": rows[0]["t"], "kind": rows[0]["kind"], "data": json.loads(rows[0]["data"])} if rows else None

    # --- samples (read side) --------------------------------------------------
    def history(self, key: str, t0: int, t1: int, points: int) -> list[tuple[int, float | None, float | None, float | None]]:
        """min/mean/max per time bucket from the database."""
        cid = self._channel_ids.get(key)
        if cid is None or t1 <= t0:
            return []
        bucket = max(1, (t1 - t0) // max(1, points))
        rows = self.read(
            "SELECT (t / ?) * ? AS b, MIN(v), AVG(v), MAX(v) FROM samples WHERE channel_id=? AND t BETWEEN ? AND ? "
            "AND st IN (0,1) GROUP BY b ORDER BY b", (bucket, bucket, cid, t0, t1))
        return [(r[0] + bucket // 2, r[1], r[2], r[3]) for r in rows]

    def stats(self, key: str, t0: int, t1: int) -> dict:
        """Count, mean, standard deviation, min and max of the stored valid values in [t0, t1]."""
        cid = self._channel_ids.get(key)
        if cid is None:
            return {"n": 0, "mean": None, "sd": None, "min": None, "max": None}
        where = "FROM samples WHERE channel_id=? AND t BETWEEN ? AND ? AND st IN (0,1) AND v IS NOT NULL"
        # Shifted by one value of the range: "mean of squares minus square of the mean" then works
        # on the spread only, not on a large offset (raw load-cell counts), and stays one pass.
        first = self.read(f"SELECT v {where} LIMIT 1", (cid, t0, t1))
        if not first:
            return {"n": 0, "mean": None, "sd": None, "min": None, "max": None}
        k = float(first[0][0])
        n, d1, d2, mn, mx = self.read(f"SELECT COUNT(v), AVG(v-?), AVG((v-?)*(v-?)), MIN(v), MAX(v) {where}",
                                      (k, k, k, cid, t0, t1))[0]
        return {"n": n, "mean": k + d1, "sd": math.sqrt(max(0.0, d2 - d1 * d1)), "min": mn, "max": mx}

    def count_samples(self, keys: list[str], t0: int, t1: int, cap: int) -> tuple[int, bool]:
        """Stored samples of these channels in [t0, t1], counted up to `cap` in all."""
        total = 0
        for key in keys:
            cid = self._channel_ids.get(key)
            if cid is None:
                continue
            left = cap - total
            total += self.read("SELECT COUNT(*) FROM (SELECT 1 FROM samples WHERE channel_id=? AND t BETWEEN ? AND ? "
                               "LIMIT ?)", (cid, t0, t1, left + 1))[0][0]
            if total > cap:
                return cap, True
        return total, False

    def samples(self, keys: list[str], t0: int, t1: int) -> Iterable[tuple[str, int, float | None, int]]:
        ids = {self._channel_ids[k]: k for k in keys if k in self._channel_ids}
        if not ids:
            return []
        # A dedicated read connection so long exports never hold the shared lock. One cursor per
        # channel reads in primary-key order (channel_id, t), and the streams are merged by time:
        # ORDER BY t over several channels would first sort the whole range in a temporary table
        # (for "everything", about the size of the database).
        conn = connect(self.path)
        try:
            streams = [conn.execute("SELECT t,v,st FROM samples WHERE channel_id=? AND t BETWEEN ? AND ? ORDER BY t",
                                    (cid, t0, t1)) for cid in ids]
            def tagged(i: int, cur: sqlite3.Cursor) -> Iterable[tuple[int, int, float | None, int]]:
                for t, v, st in cur:
                    yield t, i, v, st

            keys = list(ids.values())
            for t, i, v, st in heapq.merge(*(tagged(i, cur) for i, cur in enumerate(streams))):
                yield keys[i], t, v, st
        finally:
            conn.close()

    def data_span(self) -> tuple[int | None, int | None]:
        """First and last sample time. Per channel, so each end is an index seek on (channel_id, t):
        MIN/MAX over the whole table would scan it while holding the lock."""
        rows = self.read("SELECT (SELECT MIN(t) FROM samples WHERE channel_id=c.id),"
                          " (SELECT MAX(t) FROM samples WHERE channel_id=c.id) FROM channels c")
        firsts = [r[0] for r in rows if r[0] is not None]
        lasts = [r[1] for r in rows if r[1] is not None]
        return (min(firsts) if firsts else None, max(lasts) if lasts else None)

    def size_bytes(self) -> int:
        total = 0
        for suffix in ("", "-wal", "-shm"):
            p = Path(str(self.path) + suffix)
            if p.exists():
                total += p.stat().st_size
        return total


@dataclass
class _Window:
    """Accumulates one second of a compacted channel."""

    total: float = 0.0
    n: int = 0
    simulated: bool = False
    bad: int | None = None  # status of the last invalid sample
    t_first: int = 0  # first and last sample time: the mean is stored between them, never later
    t_last: int = 0


SLICE_US = 600 * US  # retention deletes in 10-minute slices
log = logging.getLogger("windtunnel.db")


class SampleWriter(threading.Thread):
    """Writes queued samples in batches (every 0.5 s) on its own connection.

    Idle compaction (D43): channels in `compact` are averaged to 1 s means while `idle` is true.
    Retention: when the disk has less than `min_free` free, the oldest day of samples is deleted.
    """

    def __init__(self, path: Path, min_free: float = 0.10) -> None:
        super().__init__(name="sample-writer", daemon=True)
        self.path = path
        # samples, a flush barrier (threading.Event) or the stop sentinel (None)
        self.q: queue.Queue[tuple[int, int, float | None, int] | threading.Event | None] = queue.Queue(maxsize=500_000)
        self._idle = False
        self.compact: set[int] = set()
        self.min_free = min_free
        self.dropped = 0
        self.error: str | None = None
        self.closing = False
        self._acc: dict[int, _Window] = {}
        self._acc_sec: dict[int, int] = {}
        self.last_retention = -math.inf  # the first check runs at once (monotonic starts near 0 at boot)

    def put(self, cid: int, t: int, v: float | None, st: int) -> None:
        if self.idle and cid in self.compact:
            sec = t // US
            prev = self._acc_sec.get(cid)
            if prev is not None and prev != sec:
                self._emit_window(cid)
            self._acc_sec[cid] = sec
            w = self._acc.setdefault(cid, _Window(t_first=t))
            w.t_last = t
            if v is not None and st in (0, 1):  # ok or simulated: part of the mean
                w.total += v
                w.n += 1
                w.simulated |= st == 1
            else:
                w.bad = st
            return
        self._enqueue((cid, t, v, st))

    @property
    def idle(self) -> bool:
        return self._idle

    @idle.setter
    def idle(self, value: bool) -> None:
        """Idle compaction on or off. Going active, the open one-second windows are written at
        once: later they could land inside the new run and replace real samples."""
        if self._idle and not value:
            for cid in list(self._acc):
                self._emit_window(cid)
            self._acc_sec.clear()
        self._idle = value

    def _emit_window(self, cid: int) -> None:
        """One second of a compacted channel: the mean of its valid samples, with their status
        (simulated if any was); without a valid sample, no value with the window's own status.
        Stored at the middle of its samples, so never after the last of them."""
        w = self._acc.pop(cid, None)
        if w is None:
            return
        t = (w.t_first + w.t_last) // 2
        if w.n:
            self._enqueue((cid, t, w.total / w.n, 1 if w.simulated else 0))
        elif w.bad is not None:
            self._enqueue((cid, t, None, w.bad))

    def _enqueue(self, item: tuple[int, int, float | None, int]) -> None:
        try:
            self.q.put_nowait(item)
        except queue.Full:
            self.dropped += 1

    def flush(self, timeout: float = 5.0) -> bool:
        """Wait until everything queued so far is committed (before an export reads the range).
        False if the writer did not get there in time or is not running."""
        if not self.is_alive():
            return False
        done = threading.Event()
        try:
            self.q.put(done, timeout=timeout)
        except queue.Full:
            return False
        return done.wait(timeout)

    def stop(self) -> None:
        self.closing = True  # also ends the loop if the queue is full and the sentinel does not fit
        with contextlib.suppress(queue.Full):
            self.q.put(None, timeout=1)

    def run(self) -> None:
        conn = connect(self.path)
        batch: list[tuple[int, int, float | None, int]] = []
        last = time.monotonic()
        while True:
            try:
                item = self.q.get(timeout=0.2)
            except queue.Empty:
                item = None if self.closing else ()
            if item is None:
                self._flush(conn, batch)
                break
            if isinstance(item, threading.Event):  # flush barrier, see flush()
                self._flush(conn, batch)
                batch = []
                last = time.monotonic()
                item.set()
                continue
            if item:
                batch.append(item)
            if batch and (time.monotonic() - last > 0.5 or len(batch) > 20_000):
                self._flush(conn, batch)
                batch = []
                last = time.monotonic()
            if time.monotonic() - self.last_retention > 3600:
                self.last_retention = time.monotonic()
                try:
                    self.retention(conn)
                except (sqlite3.Error, OSError) as e:  # keep recording; try again in an hour
                    self.error = f"retention: {e}"
                    log.error("retention failed: %s", e)
        conn.close()

    def _flush(self, conn: sqlite3.Connection, batch: list) -> None:
        """Write a batch. A failure (disk full, I/O error) loses that batch but never the thread:
        the rows are counted as dropped and the error is shown on the System screen."""
        if not batch:
            return
        try:
            conn.execute("BEGIN")
            conn.executemany("INSERT OR REPLACE INTO samples(channel_id,t,v,st) VALUES(?,?,?,?)", batch)
            conn.execute("COMMIT")
            self.error = None
        except sqlite3.Error as e:
            if conn.in_transaction:  # SQLite may already have rolled back by itself (SQLITE_FULL)
                conn.execute("ROLLBACK")
            self.dropped += len(batch)
            self.error = str(e)
            log.error("could not store %d samples: %s", len(batch), e)

    @staticmethod
    def reusable_bytes(conn: sqlite3.Connection) -> int:
        """Pages SQLite has free inside the file: new samples reuse them before the file grows."""
        return conn.execute("PRAGMA freelist_count").fetchone()[0] * conn.execute("PRAGMA page_size").fetchone()[0]

    @staticmethod
    def release_space(conn: sqlite3.Connection) -> bool:
        """Give freed pages back to the file system, in small steps: each step is a short write
        transaction, so the event loop's own writes (events, settings) never wait long.
        False if a reader (an export) kept the WAL from being truncated."""
        free = conn.execute("PRAGMA freelist_count").fetchone()[0]
        while free > 0:
            conn.execute("PRAGMA incremental_vacuum(2048)").fetchall()  # 8 MB with 4 KiB pages
            left = conn.execute("PRAGMA freelist_count").fetchone()[0]
            if left >= free:  # no progress (should not happen with incremental auto-vacuum)
                break
            free = left
        # TRUNCATE gives the WAL's space back, but waits for readers while holding the write lock:
        # wait at most 200 ms, then leave it for the next try.
        conn.execute("PRAGMA busy_timeout=200")
        try:
            busy = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]
        finally:
            conn.execute("PRAGMA busy_timeout=10000")
        return not busy

    def retention(self, conn: sqlite3.Connection) -> int:
        """Delete the oldest day of samples while free space (disk + reusable pages) is below min_free."""
        deleted = 0
        for _ in range(50):
            du = shutil.disk_usage(self.path.parent)
            if (du.free + self.reusable_bytes(conn)) / du.total >= self.min_free:
                break
            protected = conn.execute("SELECT t0, COALESCE(t1, ?) FROM runs WHERE keep=1", (now_us(),)).fetchall()
            not_kept = "".join(" AND NOT (t BETWEEN ? AND ?)" for _ in protected)
            kept_args = [x for p in protected for x in p]
            # The oldest sample that may be deleted: protected runs never block retention.
            # Oldest unprotected sample, per channel (index seeks, not a scan of the table).
            row = conn.execute("SELECT MIN(f) FROM (SELECT (SELECT t FROM samples WHERE channel_id=c.id" + not_kept
                               + " ORDER BY t LIMIT 1) AS f FROM channels c)", kept_args).fetchone()
            if not row or row[0] is None:
                break
            cutoff = row[0] + 86400 * US
            # One day, per channel and in 10-minute slices: each DELETE is an index range on
            # (channel_id, t) and its own short transaction (a whole day of 100 Hz data in one
            # DELETE holds the write lock for many seconds).
            n = 0
            channel_ids = [r[0] for r in conn.execute("SELECT id FROM channels")]
            for start in range(row[0], cutoff, SLICE_US):
                for cid in channel_ids:
                    n += conn.execute("DELETE FROM samples WHERE channel_id=? AND t >= ? AND t < ?" + not_kept,
                                      (cid, start, min(start + SLICE_US, cutoff), *kept_args)).rowcount
            deleted += n
            conn.execute("INSERT INTO events(t,kind,data) VALUES(?,?,?)",
                         (now_us(), "recorder.retention", json.dumps({"deleted": n, "before": cutoff})))
            if n == 0:
                break
            if not self.release_space(conn):
                # An export is reading: the space is not back yet. Do not delete more on a wrong
                # reading of the free space; try again in a minute.
                self.last_retention = time.monotonic() - 3600 + 60
                break
        return deleted
