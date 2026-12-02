"""Retention must free real space before deleting more (Codex P1 on PR #1)."""

import os
import random
import shutil
from collections import namedtuple
from pathlib import Path

from windtunnel.clock import US
from windtunnel.db import Database, SampleWriter, connect

Usage = namedtuple("Usage", "total used free")


def db_bytes(path: Path) -> int:
    return sum(os.path.getsize(str(path) + s) for s in ("", "-wal", "-shm") if os.path.exists(str(path) + s))


def test_retention_deletes_only_what_is_needed(tmp_path: Path, monkeypatch):
    path = tmp_path / "wt.db"
    Database(path).define_channel("pitot.sdp.dp", "dp", "Pa", "node")  # schema and channel 1
    conn = connect(path)
    rnd = random.Random(1)
    day0 = 1_800_000_000 * US
    rows = [(1, day0 + d * 86400 * US + i * 10_000_000, rnd.random(), 0) for d in range(5) for i in range(4000)]
    conn.execute("BEGIN")
    conn.executemany("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,?)", rows)
    conn.execute("COMMIT")
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    full = db_bytes(path)
    # A disk where the database is the only thing that matters: free space is below 10 %
    # now and is back above it once about one day of samples (20 %) is really freed.
    total = int(full / 0.85)

    def fake_usage(_p):
        used = db_bytes(path) + int(total * 0.07)
        return Usage(total, used, total - used)

    monkeypatch.setattr(shutil, "disk_usage", fake_usage)
    w = SampleWriter(path)
    w.retention(conn)
    days_left = conn.execute("SELECT COUNT(DISTINCT (t - ?) / ?) FROM samples", (day0, 86400 * US)).fetchone()[0]
    assert days_left >= 3, f"retention deleted too much: {days_left} of 5 days left"
    assert fake_usage(None).free / total >= 0.10


def test_retention_skips_protected_oldest_window(tmp_path: Path, monkeypatch):
    """A kept run on the oldest day must not stop retention of newer unprotected days (Codex P2)."""
    path = tmp_path / "wt.db"
    Database(path).define_channel("pitot.sdp.dp", "dp", "Pa", "node")
    conn = connect(path)
    day0 = 1_800_000_000 * US
    conn.execute("INSERT INTO runs(name,t0,t1,keep) VALUES('kept', ?, ?, 1)", (day0, day0 + 3600 * US))
    rows = [(1, day0 + 60 * US, 1.0, 0)] + [(1, day0 + d * 86400 * US + i * US, 1.0, 0) for d in (1, 2) for i in range(100)]
    conn.executemany("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,?)", rows)
    calls = {"n": 0}

    def tight(_p):
        calls["n"] += 1
        return Usage(1000, 950, 50) if calls["n"] == 1 else Usage(1000, 0, 1000)

    monkeypatch.setattr(shutil, "disk_usage", tight)
    SampleWriter(path).retention(conn)
    remaining = [r[0] for r in conn.execute("SELECT t FROM samples ORDER BY t")]
    assert day0 + 60 * US in remaining, "the kept run's sample must stay"
    assert not any(day0 + 86400 * US <= t < day0 + 2 * 86400 * US for t in remaining), "day 2 should be deleted"


def test_writer_stops_and_joins(tmp_path: Path):
    """join() must work: an attribute named _stop shadowed Thread._stop on Python 3.11/3.12 (Codex P2)."""
    path = tmp_path / "wt.db"
    Database(path)
    w = SampleWriter(path)
    w.start()
    w.stop()
    w.join(timeout=5)
    assert not w.is_alive()


def test_idle_compaction_keeps_each_seconds_own_status(tmp_path: Path):
    """A timeout at the start of the next second must not mark the previous mean as TIMEOUT (Codex P2)."""
    path = tmp_path / "wt.db"
    Database(path)
    w = SampleWriter(path)
    w.idle, w.compact = True, {1}
    w.put(1, 10 * US, 42.0, 0)
    w.put(1, 10 * US + 500_000, 44.0, 1)  # one simulated sample: the mean is simulated
    w.put(1, 11 * US, None, 2)            # timeout in the next second
    w.put(1, 12 * US, 7.0, 0)
    assert w.q.get_nowait() == (1, 10 * US + 250_000, 43.0, 1)  # between its samples (10 s and 10.5 s)
    assert w.q.get_nowait() == (1, 11 * US, None, 2)
    assert w.q.empty()


def test_data_span_uses_index_seeks(tmp_path: Path):
    """The storage bounds must not scan the samples table (Codex P2)."""
    db = Database(tmp_path / "wt.db")
    a, b = db.define_channel("a", "A", "", "node"), db.define_channel("b", "B", "", "derived")
    db.execute("INSERT INTO samples(channel_id,t,v,st) VALUES(?,5,1,0),(?,9,1,0),(?,3,1,0),(?,7,1,0)", (a, a, b, b))
    assert db.data_span() == (3, 9)
    plan = " ".join(r[-1] for r in db.query(
        "EXPLAIN QUERY PLAN SELECT (SELECT MIN(t) FROM samples WHERE channel_id=c.id),"
        " (SELECT MAX(t) FROM samples WHERE channel_id=c.id) FROM channels c"))
    assert "SCAN samples" not in plan


def test_nan_is_a_sensor_error_everywhere():
    """NaN must not reach `latest` or the controller as a valid value (review: min(100, nan) = 100 %)."""
    from windtunnel.channels import Channel, ChannelStore, St
    from windtunnel.clock import now_us

    store = ChannelStore()
    store.define(Channel("airspeed", "Airspeed", "m/s", kind="derived"))
    seen = []
    store.subscribe(lambda ch, s: seen.extend(s))
    store.add("airspeed", [(now_us(), float("nan"), 0)])
    assert store.latest["airspeed"][1:] == (None, St.SENSOR_ERROR)
    assert seen[0][1:] == (None, St.SENSOR_ERROR) and store.value("airspeed") is None


def test_writer_survives_a_full_disk(tmp_path: Path, monkeypatch):
    """SQLITE_FULL must not kill the writer thread; the rows are counted and the error is shown."""
    import sqlite3
    import time as _t

    from windtunnel import db as dbmod

    path = tmp_path / "wt.db"
    Database(path).define_channel("a", "A", "", "node")
    real_connect = dbmod.connect

    def small(p):
        c = real_connect(p)
        c.execute("PRAGMA max_page_count=40")
        return c

    monkeypatch.setattr(dbmod, "connect", small)
    w = SampleWriter(path)
    w.start()
    for i in range(30_000):
        w.put(1, i * 1000, float(i), 0)
    deadline = _t.time() + 10
    while w.error is None and _t.time() < deadline:
        _t.sleep(0.05)
    assert w.is_alive() and w.error and w.dropped > 0
    w.stop()
    w.join(timeout=5)
    assert not w.is_alive()
    assert sqlite3  # imported for clarity of the failure mode


def test_writer_stops_even_with_a_full_queue(tmp_path: Path):
    path = tmp_path / "wt.db"
    Database(path)
    w = SampleWriter(path)
    w.q.maxsize = 5
    for i in range(5):
        w.q.put((1, i, 1.0, 0))
    w.start()
    w.stop()
    w.join(timeout=5)
    assert not w.is_alive()


def test_flush_makes_queued_samples_visible(tmp_path: Path):
    """An export right after a run must see its last samples (Codex P2)."""
    path = tmp_path / "wt.db"
    db = Database(path)
    cid = db.define_channel("airspeed", "Airspeed", "m/s", "derived")
    w = SampleWriter(path)
    w.start()
    w.put(cid, 1_800_000_000 * US, 7.0, 0)
    assert w.flush()
    assert db.query("SELECT v FROM samples WHERE channel_id=?", (cid,))[0][0] == 7.0
    w.stop()
    w.join(timeout=5)
    assert not w.flush()  # not running: answers at once


def test_retention_deletes_use_the_index(tmp_path: Path):
    db = Database(tmp_path / "wt.db")
    plan = " ".join(r[-1] for r in db.query(
        "EXPLAIN QUERY PLAN DELETE FROM samples WHERE channel_id=? AND t >= ? AND t < ? AND NOT (t BETWEEN ? AND ?)",
        (1, 0, 10, 3, 4)))
    assert "SCAN samples" not in plan


def test_open_window_is_written_when_recording_becomes_active(tmp_path: Path):
    """The idle mean must not land later inside a run and replace a real sample (Codex P2)."""
    path = tmp_path / "wt.db"
    Database(path)
    w = SampleWriter(path)
    w.idle, w.compact = True, {1}
    w.put(1, 10 * US, 0.0, 0)
    w.put(1, 10 * US + 100_000, 0.0, 0)
    w.idle = False  # a run starts in the same second
    assert w.q.get_nowait() == (1, 10 * US + 50_000, 0.0, 0)
    w.put(1, 10 * US + 500_000, 5.0, 0)
    assert w.q.get_nowait() == (1, 10 * US + 500_000, 5.0, 0)
    w.idle = True
    w.put(1, 20 * US, 1.0, 0)
    assert w.q.empty()  # nothing old left over to emit


def test_starting_a_run_or_the_fan_ends_compaction_at_once(tmp_path: Path):
    """The first second of a run is recorded at full rate (Codex P2)."""
    from windtunnel.app import Core
    from windtunnel.config import Settings

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    core.writer.idle = True
    core.runs.start("r")
    assert core.writer.idle is False
    core.runs.end()
    core.writer.idle = True
    core.control.start("manual")
    assert core.writer.idle is False
    core.control.stop()


def test_every_channel_is_compacted_while_idle(tmp_path: Path):
    """The 10 Hz channels (fan output, setpoint, forces, coefficients, formulas) also wrote about
    8 MB per hour while nothing ran."""
    from windtunnel.app import Core
    from windtunnel.config import Settings

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    ids = {key: core.db.channel_id(key, ch.label, ch.unit, ch.kind, ch.meta()) for key, ch in core.store.channels.items()}
    for key in ("fan.output", "control.setpoint", "lift", "cl", "airspeed"):
        assert ids[key] in core.writer.compact, key


def test_history_does_not_take_the_shared_lock(tmp_path: Path):
    """Long history reads must not block the event loop's database use (Codex P2)."""
    import threading

    db = Database(tmp_path / "wt.db")
    cid = db.define_channel("airspeed", "Airspeed", "m/s", "derived")
    db.execute("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,1,0)", (cid, 5))
    result: list = []
    with db.lock:  # as if the event loop were using the shared connection right now
        th = threading.Thread(target=lambda: result.append((db.history("airspeed", 0, 10, 10), db.data_span())))
        th.start()
        th.join(timeout=5)
    assert result and result[0][0][0][2] == 1.0 and result[0][1] == (5, 5)


def test_ring_snapshot_is_consistent_while_samples_arrive():
    """History reads the live buffer from a worker thread while the event loop pushes."""
    import threading

    from windtunnel.channels import Ring

    r = Ring(2000)
    stop = threading.Event()

    def pusher() -> None:
        t = 0
        while not stop.is_set():
            t += 1
            r.push(t, float(t), 0)

    th = threading.Thread(target=pusher)
    th.start()
    try:
        for _ in range(100):
            for ts in ([x[0] for x in r.snapshot().iter_range(0, 1 << 60)], [x[0] for x in r.range_copy(0, 1 << 60)]):
                assert all(b == a + 1 for a, b in zip(ts, ts[1:], strict=False))
    finally:
        stop.set()
        th.join()


def test_older_code_refuses_a_newer_database(tmp_path):
    import sqlite3

    import pytest

    from windtunnel.db import SCHEMA, Database, SchemaTooNew

    Database(tmp_path / "w.db").conn.close()
    conn = sqlite3.connect(tmp_path / "w.db")
    conn.execute(f"PRAGMA user_version={len(SCHEMA) + 1}")
    conn.close()
    with pytest.raises(SchemaTooNew, match="newer version"):
        Database(tmp_path / "w.db")


def test_samples_of_several_channels_come_merged_by_time(tmp_path):
    from windtunnel.db import Database

    db = Database(tmp_path / "w.db")
    a = db.define_channel("a", "A", "", "node")
    b = db.define_channel("b", "B", "", "node")
    db.conn.executemany("INSERT INTO samples VALUES(?,?,?,0)",
                        [(a, t, 1.0) for t in range(0, 100, 3)] + [(b, t, 2.0) for t in range(0, 100, 5)])
    rows = list(db.samples(["a", "b"], 10, 60))
    assert len(rows) == 17 + 11
    assert all(x[1] <= y[1] for x, y in zip(rows, rows[1:], strict=False))
    assert all((key == "a") == (v == 1.0) for key, _t, v, _st in rows)


def test_the_database_is_copied_before_its_layout_changes(tmp_path):
    """Rolling back over a database change needs the old layout: the update copies it first."""
    import sqlite3

    from windtunnel.db import SCHEMA, Database

    conn = sqlite3.connect(tmp_path / "windtunnel.db")
    conn.executescript(SCHEMA[0] + "PRAGMA user_version=1;")
    conn.execute("INSERT INTO runs(name,t0) VALUES('kept run', 1)")
    conn.commit()
    conn.close()
    Database(tmp_path / "windtunnel.db")
    copies = list((tmp_path / "backups").glob("windtunnel_before-*.db"))
    assert len(copies) == 1 and "was-v1" in copies[0].name
    old = sqlite3.connect(copies[0])
    assert old.execute("PRAGMA user_version").fetchone()[0] == 1
    assert old.execute("SELECT name FROM runs").fetchone()[0] == "kept run"
    # a database already at the current layout is not copied again
    Database(tmp_path / "windtunnel.db")
    assert len(list((tmp_path / "backups").glob("*.db"))) == 1
