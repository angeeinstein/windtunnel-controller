"""Formula provenance and export of stored data (Codex review on PR #1)."""

from pathlib import Path

import pytest

from windtunnel.channels import Channel, ChannelStore, St
from windtunnel.clock import US, now_us
from windtunnel.db import Database
from windtunnel.derive import Deriver
from windtunnel.export import FrameWriter, export_channels
from windtunnel.physics import BalanceCalibration
from windtunnel.sim.plant import Plant


def test_formulas_sharing_simulated_inputs_are_all_simulated(tmp_path: Path):
    store, db = ChannelStore(), Database(tmp_path / "wt.db")
    d = Deriver(store, db)
    d.bal_cal = BalanceCalibration.from_dict(Plant().exact_calibration())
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
    tap = db.define_channel("tap_p", "Pressure tap", "Pa", "scaled")
    t0 = 1_800_000_000 * US
    db.execute("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,0),(?,?,?,0),(?,?,?,0)",
               (cid, t0 + 10, 42.0, air, t0 + 10, 8.0, tap, t0 + 10, 3.5))
    db = Database(path)  # "restart": no live channels at all
    cols = export_channels(db, t0, t0 + US, include_raw=True)
    assert [c["key"] for c in cols] == ["airspeed", "tap_p", "pitot.sdp.dp"]  # scaled sensors too (Codex P2)
    fw = FrameWriter(db, cols, iso_time=False, decimal=".")
    assert fw.header()[-1] == "Differential pressure [Pa]"
    assert list(fw.rows(t0, t0 + US))[0][-3:] == ["8", "3.5", "42"]
    assert [c["key"] for c in export_channels(db, t0, t0 + US, include_raw=False)] == ["airspeed", "tap_p"]
    assert export_channels(db, t0 + US, t0 + 2 * US, include_raw=True) == []


def test_slow_channels_are_not_stale_between_samples(tmp_path: Path):
    """A HX711 at 10 Hz with avg=16 reports every 1.6 s; the node says so in its state (Codex P2)."""
    from windtunnel.nodes import max_age_ms

    assert max_age_ms(10 / 16, 100) > 1600 * 3
    assert max_age_ms(100, 100) < 500
    store, db = ChannelStore(), Database(tmp_path / "wt.db")
    d = Deriver(store, db)
    dp = store.define(Channel(d.sources["dp"], "dp", max_age_ms=max_age_ms(1, 100)))
    t = now_us()
    store.add(dp.key, [(t, 10.0, 0)])
    assert store.current("airspeed", t + 2_000_000) is not None, "airspeed must follow the 1 Hz source"


def test_node_channel_freshness_follows_reported_rates(tmp_path: Path):
    import asyncio
    import json

    from windtunnel.nodes import TEMPLATES, NodeHub, Session, config_hash

    db, store = Database(tmp_path / "wt.db"), ChannelStore()
    hub = NodeHub(db, store, "tok", lambda *a: None)
    cfg = TEMPLATES["balance"]["config"]
    hub.catalog_cache["sha256:c"] = [{"driver": "hx711", "channels": [{"name": "raw", "dir": "in", "unit": "counts",
                                                                       "nominal_rate_hz": 10}]}]
    db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
               ("wt-1", "Balance", "balance", "balance", json.dumps(cfg), config_hash(cfg), "sha256:c"))
    s = Session(ws=None, device_id="wt-1", hello={}, adopted=True)  # type: ignore[arg-type]
    hub.sessions["wt-1"] = s
    hub._define_channels("wt-1")
    assert store.channels["balance.lift_front.raw"].max_age_ms < 1000  # 10 Hz from the config
    state = {"t": "state", "components": {c["id"]: {"state": "ok", "rates": {"raw": 0.625}} for c in cfg["components"]}}
    asyncio.run(hub._dispatch(s, state))  # avg=16: one sample every 1.6 s
    assert store.channels["balance.lift_front.raw"].max_age_ms > 4800


def test_the_held_airspeed_is_computed_also_without_flow(tmp_path: Path):
    """Formulas of the flow have no value below 3 Pa, except the airspeed the fan controller holds
    and what it is made from: it needs one from rest (Codex P2)."""
    store, db = ChannelStore(), Database(tmp_path / "wt.db")
    d = Deriver(store, db)
    d.save_formula("v_half", "v_half", "Half", "m/s", "airspeed * 0.5", 2)
    d.save_formula("v_held", "v_held", "Held", "m/s", "v_half * 2", 2)
    store.add("airspeed", [(now_us(), 1.2, 0)])
    store.add("q", [(now_us(), 1.0, 0)])  # below 3 Pa
    d.frame()
    assert store.latest["v_held"][1] is None and store.latest["v_held"][2] == St.NOT_COMPUTABLE
    d.roles["airspeed"] = "v_held"
    d.frame()
    assert store.value("v_held") == pytest.approx(1.2) and store.value("v_half") == pytest.approx(0.6)


def test_formulas_use_dependencies_from_the_same_frame(tmp_path: Path):
    """first = later + 1 after `later` was created: evaluated in dependency order (Codex P2)."""
    import pytest

    from windtunnel.formula import FormulaError

    store, db = ChannelStore(), Database(tmp_path / "wt.db")
    d = Deriver(store, db)
    d.save_formula("first", "first", "First", None, "q", 1)
    d.save_formula("later", "later", "Later", None, "q * 2", 1)
    d.save_formula("first", "first", "First", None, "later + 1", 1)
    for v in (100.0, 200.0):
        store.add("q", [(now_us(), v, 0)])
        d.frame()
    assert store.value("later") == 400 and store.value("first") == 401
    # Without q, both have no value in the same frame (not the older 401).
    store.add("q", [(now_us(), None, int(St.TIMEOUT))])
    d.frame()
    assert store.latest["first"][1] is None and store.latest["later"][1] is None
    # Longer cycles are refused too: later -> third -> first -> later.
    d.save_formula("third", "third", "Third", None, "first * 3", 1)
    with pytest.raises(FormulaError, match="Circular"):
        d.save_formula("later", "later", "Later", None, "third + q", 1)


def test_backward_clock_step_does_not_freeze_live_values(tmp_path: Path, monkeypatch):
    """Samples from before a backward clock step lie in the future and must not stay fresh (Codex P1)."""
    from windtunnel import channels as chmod

    store = ChannelStore()
    store.define(Channel("airspeed", "Airspeed", "m/s", kind="derived", max_age_ms=500))
    t = now_us()
    store.add("airspeed", [(t, 20.0, 0)])
    back = t - 3600 * US  # the clock went back by an hour
    monkeypatch.setattr(chmod, "now_us", lambda: back)
    assert store.current("airspeed", back) is None, "a future-dated sample is not live data"
    store.add("airspeed", [(back + 10, 2.0, 0)])
    assert store.current("airspeed", back + 20)[1] == 2.0

    # The backend notices the step itself (time set by hand or by NTP) and resets the live buffers.
    from windtunnel.app import Core
    from windtunnel.config import Settings

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    core.store.add("airspeed", [(now_us(), 20.0, 0)])
    core.check_clock()
    import time as _time

    wall = _time.time() - 3600
    monkeypatch.setattr(_time, "time", lambda: wall)
    core.check_clock()
    assert "airspeed" not in core.store.latest


def test_formula_keys_cannot_hide_constants_functions_or_channels(tmp_path: Path):
    import pytest

    from windtunnel.formula import FormulaError

    store, db = ChannelStore(), Database(tmp_path / "wt.db")
    d = Deriver(store, db)
    for key in ("area", "aoa", "p_amb", "pi", "sqrt", "airspeed", "lift", "1abc", "a b"):
        with pytest.raises(FormulaError):
            d.save_formula(key, key, "X", None, "1", 1)
    d.save_formula("my_cl", "my_cl", "My C_L", None, "lift / (q * area)", 3)  # an ordinary key still works


def test_live_samples_continue_after_a_clock_step(tmp_path: Path, monkeypatch):
    """A client's watermark from before a backward step must not hide new samples (Codex P2)."""
    from windtunnel.app import Core
    from windtunnel.config import Settings
    from windtunnel.ui_hub import Client

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    c = Client(ws=None, token=None)  # type: ignore[arg-type]
    c.subs = {"airspeed"}
    c.sent_t["airspeed"] = now_us() + 3600 * US  # sent before the clock went back an hour
    core.ui.clients.add(c)
    core.ui.clock_stepped()
    core.store.add("airspeed", [(now_us() + 1000, 2.0, 0)])
    import time as _time

    _time.sleep(0.01)
    assert core.ui._new_samples(c)["airspeed"][-1][1] == 2.0
    # Also without the step notice: a watermark ahead of now is rebased.
    c.sent_t["airspeed"] = now_us() + 3600 * US
    assert core.ui._new_samples(c) == {}
    core.store.add("airspeed", [(now_us() + 1000, 3.0, 0)])
    _time.sleep(0.01)
    assert core.ui._new_samples(c)["airspeed"][-1][1] == 3.0


def test_uncalibrated_balance_does_not_stop_formulas(tmp_path: Path):
    """Without a weight calibration there are no forces (no stand-in factors), but the rest goes on."""
    store, db = ChannelStore(), Database(tmp_path / "wt.db")
    d = Deriver(store, db)
    assert d.bal_cal is None
    now = now_us()
    for key in d.sources["cells"].values():
        store.define(Channel(key, key))
        store.add(key, [(now, 1000.0, 0)])
    store.add("q", [(now, 100.0, 0)])
    d.save_formula("double_q", "double_q", "2q", "Pa", "2 * q", 1)
    d.frame()
    assert store.latest["lift"][2] == St.NOT_COMPUTABLE
    assert store.value("double_q") == 200


def test_edited_formula_unit_reaches_the_export_header(tmp_path: Path):
    """Redefining a channel refreshes its stored metadata (Codex P2)."""
    from windtunnel.app import Core
    from windtunnel.config import Settings

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    core.deriver.save_formula("custom", "custom", "Force", "N", "2 * lift", 1)
    core.deriver.save_formula("custom", "custom", "Force", "mN", "2000 * lift", 1)
    row = core.db.query("SELECT label, unit FROM channels WHERE key='custom'")[0]
    assert (row["label"], row["unit"]) == ("Force", "mN")


def test_last_export_frame_gets_its_own_sequence_step(tmp_path: Path):
    """A step event at the start of the final frame applies to that frame (Codex P2)."""
    db = Database(tmp_path / "wt.db")
    cid = db.define_channel("airspeed", "Airspeed", "m/s", "derived")
    t0 = 1_800_000_000 * US
    db.execute("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,1,0),(?,?,2,0)", (cid, t0 + 10, cid, t0 + 100_010))
    db.event("sequence.step", {"sequence": "S", "step": 1}, t=t0)
    db.event("sequence.step", {"sequence": "S", "step": 2}, t=t0 + 100_000)
    fw = FrameWriter(db, export_channels(db, t0, t0 + US, False), iso_time=False, decimal=".")
    steps = [row[3] for row in fw.rows(t0, t0 + US)]
    assert steps == ["1", "2"]


def test_live_stream_sends_bursts_completely(tmp_path: Path):
    """500 samples between two frames: 400 now, the other 100 in the next frame (Codex P2)."""
    from windtunnel.app import Core
    from windtunnel.config import Settings
    from windtunnel.ui_hub import Client

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    c = Client(ws=None, token=None)  # type: ignore[arg-type]
    c.subs = {"airspeed"}
    t0 = now_us() - 2 * US
    c.sent_t["airspeed"] = t0
    core.store.add("airspeed", [(t0 + 1 + i * 1000, float(i), 0) for i in range(500)])
    first = core.ui._new_samples(c)["airspeed"]
    second = core.ui._new_samples(c)["airspeed"]
    assert [r[1] for r in first + second] == [float(i) for i in range(500)]
    assert core.ui._new_samples(c) == {}


def test_interrupted_program_is_closed_on_restart(tmp_path: Path):
    """After a crash during a program, later data is not attributed to it (Codex P2)."""
    from windtunnel.app import Core
    from windtunnel.config import Settings

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    core.runs.start("Program · Ramp", meta={"sequence": "Ramp"})
    core.db.event("sequence.step", {"sequence": "Ramp", "step": 2})
    # power loss: no clean stop. A new backend on the same database:
    core2 = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    assert core2.db.last_event("sequence.step", now_us() + US)["data"]["sequence"] is None
    assert core2.runs.open_run() is None


def test_program_cannot_exceed_a_lowered_limit(tmp_path: Path):
    import pytest

    from windtunnel.app import Core
    from windtunnel.config import Settings

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    seq = core.sequences.save(None, {"name": "R", "steps": [{"type": "ramp", "from": 0, "to": 15, "dur": 60}]})
    core.control.cfg.max_airspeed = 5
    with pytest.raises(ValueError, match="maximum airspeed"):
        core.sequences.start(seq["id"])
    # and a running ramp never asks for more than the limit
    core.sequences.active, core.sequences.idx, core.sequences.t_in = {"steps": seq["steps"], "name": "R", "end": "stop"}, 0, 0.0
    core.control.mode = "airspeed"
    core.sequences.tick(40.0)
    assert core.control.target == 5


def test_input_errors_keep_their_status(tmp_path: Path):
    """A saturated load cell makes lift 'saturated', not just 'stale' (review finding)."""
    store, db = ChannelStore(), Database(tmp_path / "wt.db")
    d = Deriver(store, db)
    now = now_us()
    for key in d.sources["cells"].values():
        store.define(Channel(key, key, max_age_ms=1000))
        store.add(key, [(now, 1000.0, 0)])
    first = next(iter(d.sources["cells"].values()))
    store.add(first, [(now, 8388607.0, int(St.SATURATED))])
    store.add("q", [(now, 100.0, 0)])
    d.save_formula("lift_x2", "lift_x2", "2L", "N", "2 * lift", 1)
    d.frame()
    assert store.latest["lift"][2] == St.SATURATED
    assert store.latest["lift_x2"][2] == St.SATURATED


def test_program_ramp_respects_the_setpoint_ramp(tmp_path: Path):
    """A ramp step 15→25 from rest must not jump the controller setpoint to 15 (review finding)."""
    from windtunnel.app import Core
    from windtunnel.config import Settings

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    core.sequences.active, core.sequences.idx, core.sequences.t_in = {
        "steps": [{"type": "ramp", "from": 15, "to": 25, "dur": 60}], "name": "R", "end": "stop"}, 0, 0.0
    core.control.mode = "airspeed"
    core.control.ctl.sp = 0.0
    core.sequences.tick(0.1)
    assert core.control.target == pytest.approx(15.0, abs=0.1) and core.control.ctl.sp == 0.0
    core.control.ctl.step(core.control.target, 0.0, 0.05, 0.0)  # one controller tick of 50 ms
    assert 0 < core.control.ctl.sp <= core.control.cfg.ramp * 0.05 + 1e-9


def test_node_config_is_checked_on_the_server():
    from windtunnel.nodes import TEMPLATES, check_config
    from windtunnel.sim.nodes import CATALOG

    assert check_config(TEMPLATES["balance"]["config"], CATALOG) == []
    assert check_config({"components": [{"driver": "hx711"}]}, CATALOG)  # no id
    assert check_config({"batch_ms": "100", "components": []}, CATALOG)
    two = {"components": [{"id": "a", "driver": "hx711"}, {"id": "a", "driver": "hx711"}]}
    assert any("twice" in e for e in check_config(two, CATALOG))
    assert any("unknown driver" in e for e in check_config({"components": [{"id": "a", "driver": "nope"}]}, CATALOG))


def test_replaced_session_fails_its_pending_commands(tmp_path: Path):
    """A command waiting on a node that reconnects fails at once, not after its timeout."""
    import asyncio

    from windtunnel.nodes import NodeError, NodeHub, Session

    hub = NodeHub(Database(tmp_path / "wt.db"), ChannelStore(), "tok", lambda *a: None)

    async def main():
        s = Session(ws=None, device_id="wt-1", hello={}, adopted=True)  # type: ignore[arg-type]
        fut = asyncio.get_running_loop().create_future()
        s.pending[1] = fut
        hub._fail_pending(s)
        try:
            await fut
        except NodeError as e:
            return e.code

    assert asyncio.run(main()) == "offline"


def test_timestamp_uses_the_decimal_comma(tmp_path: Path):
    db = Database(tmp_path / "wt.db")
    cid = db.define_channel("airspeed", "Airspeed", "m/s", "derived")
    t0 = 1_800_000_000 * US
    db.execute("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,12.5,0)", (cid, t0 + 10))
    fw = FrameWriter(db, export_channels(db, t0, t0 + US, False), iso_time=False, decimal=",")
    row = next(iter(fw.rows(t0, t0 + US)))
    assert row[0] == "1800000000,05" and row[-1] == "12,5"


def test_component_ids_are_usable_in_formulas():
    """A '-' in a component id would read as minus in a formula: such ids are refused (Codex P2)."""
    from windtunnel.formula import Formula
    from windtunnel.nodes import check_config
    from windtunnel.sim.nodes import CATALOG

    assert check_config({"components": [{"id": "load-cell", "driver": "hx711"}]}, CATALOG)
    assert check_config({"components": [{"id": "load_cell", "driver": "hx711"}]}, CATALOG) == []
    assert Formula("balance.load_cell.raw / 20850").names == ["balance.load_cell.raw"]


def test_paused_program_ends_when_leaving_airspeed_mode(tmp_path: Path):
    """Pause, then switch to fan power: the program and its run end (Codex P2)."""
    from windtunnel.app import Core
    from windtunnel.config import Settings

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    core.store.add("airspeed", [(now_us(), 0.0, 0)])
    seq = core.sequences.save(None, {"name": "P", "steps": [{"type": "hold", "v": 5, "dur": 60}]})
    core.sequences.start(seq["id"])
    core.sequences.pause(True)
    core.control.set_mode("manual")
    core.sequences.tick(0.1)
    assert core.sequences.active is None and core.runs.open_run() is None


def test_a_slow_screen_does_not_hold_up_the_others(tmp_path: Path):
    """One blocked WebSocket must not stop live frames to the other screens (Codex P2)."""
    import asyncio

    from windtunnel import ui_hub
    from windtunnel.app import Core
    from windtunnel.config import Settings
    from windtunnel.ui_hub import Client

    class Ws:
        def __init__(self, block: bool) -> None:
            self.block, self.sent = block, []

        async def send_text(self, text: str) -> None:
            if self.block:
                await asyncio.sleep(3600)
            self.sent.append(text)

        async def close(self, code: int = 1000) -> None:
            pass

    async def main():
        ui_hub.SEND_TIMEOUT_S = 0.2
        core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
        slow, fast = Client(ws=Ws(True), token=None), Client(ws=Ws(False), token=None)  # type: ignore[arg-type]
        core.ui.clients.update({slow, fast})
        await asyncio.wait_for(core.ui._send_frame(), 2)
        return fast.ws.sent, slow in core.ui.clients

    sent, slow_kept = asyncio.run(main())
    ui_hub.SEND_TIMEOUT_S = 1.0
    assert len(sent) == 1 and not slow_kept


def test_unit_of_a_recorded_formula_cannot_change(tmp_path: Path):
    """Recorded values keep their unit: a unit change needs a new key (Codex P2)."""
    import pytest

    from windtunnel.app import Core
    from windtunnel.config import Settings
    from windtunnel.formula import FormulaError

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    core.deriver.save_formula("force", "force", "Force", "N", "1 * lift", 1)
    core.deriver.save_formula("force", "force", "Force", "mN", "1000 * lift", 1)  # nothing recorded yet: allowed
    cid = core.db.channel_id("force")
    core.db.execute("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,1000,0)", (cid, 5))
    with pytest.raises(FormulaError, match="make a new channel"):
        core.deriver.save_formula("force", "force", "Force", "N", "1 * lift", 1)
    core.deriver.save_formula("force", "force", "Force (balance)", "mN", "1000 * lift", 1)  # same unit: fine


def test_the_file_system_of_a_mountpoint_itself_is_found(monkeypatch, tmp_path):
    """A USB export writes straight into the stick's mountpoint: fs_type gets the mountpoint itself,
    which must give the stick's file system, not the one around it (Codex P2)."""
    from pathlib import Path

    from windtunnel import export

    mounts = tmp_path / "mounts"
    mounts.write_text("/dev/nvme0n1p2 / ext4 rw 0 0\n/dev/sda1 /run/windtunnel/usb/STICK vfat rw 0 0\n")
    real = Path.read_text
    monkeypatch.setattr(Path, "read_text", lambda self, *a, **k: real(mounts) if str(self) == "/proc/mounts" else real(self, *a, **k))
    assert export.fs_type(Path("/run/windtunnel/usb/STICK")) == "vfat"
    assert export.fs_type(Path("/run/windtunnel/usb/STICK/data")) == "vfat"
    assert export.fs_type(Path("/run/windtunnel/usb")) == "ext4"


def test_channels_without_a_colour_of_their_own_get_different_ones():
    """Formulas and raw node values are plotted together: each gets its own colour from the palette
    (they were all one grey), and keeps it when it is defined again (a formula edited)."""
    from windtunnel.channels import PALETTE, Channel, ChannelStore

    store = ChannelStore()
    first = [store.define(Channel(k, k, color="auto")).color for k in ("cl", "cd", "cm", "ld")]
    assert len(set(first)) == 4 and set(first) <= set(PALETTE)
    assert store.define(Channel("cd", "C_D edited", color="auto")).color == first[1]
    more = [store.define(Channel(f"n{i}", "n", color="auto")).color for i in range(4)]
    assert set(first) | set(more) == set(PALETTE)  # all five used before any is used twice
    assert store.define(Channel("q", "q", color="--q")).color == "--q"
