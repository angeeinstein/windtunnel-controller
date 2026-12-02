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
    Database(path)  # creates the schema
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
