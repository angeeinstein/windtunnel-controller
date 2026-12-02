"""Formula provenance and export of stored data (Codex review on PR #1)."""

from pathlib import Path

from windtunnel.channels import Channel, ChannelStore, St
from windtunnel.clock import US, now_us
from windtunnel.db import Database
from windtunnel.derive import Deriver
from windtunnel.export import FrameWriter, export_channels


def test_formulas_sharing_simulated_inputs_are_all_simulated(tmp_path: Path):
    store, db = ChannelStore(), Database(tmp_path / "wt.db")
    d = Deriver(store, db)
    now = now_us()
    for key in d.sources["cells"].values():
        store.define(Channel(key, key))
        store.add(key, [(now, 1000.0, int(St.SIMULATED))])
    store.add("q", [(now, 100.0, int(St.SIMULATED))])
    d.frame()
    formulas = [k for k, c in store.channels.items() if c.kind == "formula"]
    assert len(formulas) >= 3
    for key in formulas:
        s = store.current(key)
        assert s is not None and s[2] == St.SIMULATED, f"{key} is recorded as {s}"


def test_export_uses_stored_channels_of_offline_nodes(tmp_path: Path):
    """After a restart the node is not connected, but its stored raw data is still exported."""
    path = tmp_path / "wt.db"
    db = Database(path)
    cid = db.define_channel("pitot.sdp.dp", "Differential pressure", "Pa", "node")
    air = db.define_channel("airspeed", "Airspeed", "m/s", "derived")
    t0 = 1_800_000_000 * US
    db.execute("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,0),(?,?,?,0)", (cid, t0 + 10, 42.0, air, t0 + 10, 8.0))
    db = Database(path)  # "restart": no live channels at all
    cols = export_channels(db, t0, t0 + US, include_raw=True)
    assert [c["key"] for c in cols] == ["airspeed", "pitot.sdp.dp"]
    fw = FrameWriter(db, cols, iso_time=False, decimal=".", run_name="")
    assert fw.header()[-1] == "Differential pressure [Pa]"
    assert list(fw.rows(t0, t0 + US))[0][-2:] == ["8", "42"]
    assert [c["key"] for c in export_channels(db, t0, t0 + US, include_raw=False)] == ["airspeed"]
    assert export_channels(db, t0 + US, t0 + 2 * US, include_raw=True) == []
