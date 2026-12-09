"""The force balance described by its geometry (D65): presets, measured loads, nominal values,
the transfer to the tunnel's axes, the weight calibration, and its API."""

import copy
import math
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from windtunnel import balance as b
from windtunnel.app import create_app
from windtunnel.channels import Channel
from windtunnel.config import Settings
from windtunnel.physics import G

# The datasheet's nominal matrix W = A · F (Rev. A): F in N, M in N·mm.
DATASHEET = [
    [0, 0, 0, 1, 0, 0],
    [0, 0, 0, 0, 1, 1],
    [1, 1, 1, 0, 0, 0],
    [0, 70.0, -70.0, 0, 21.5, 21.5],
    [80.8, -40.4, -40.4, -21.5, 0, 0],
    [0, 0, 0, 0, -91.5, 91.5],
]


def test_platform_balance_matrix_is_the_datasheets():
    a = b.nominal_matrix(b.preset("platform6"))
    for r, (row, want) in enumerate(zip(a, DATASHEET, strict=True)):
        unit = 1 if r < 3 else 1000  # N·mm → N·m
        assert row == pytest.approx([v / unit for v in want], abs=1e-12)


def test_what_each_balance_measures():
    assert b.measured_loads(b.preset("platform6")) == ["Fx", "Fy", "Fz", "Mx", "My", "Mz"]
    assert b.measured_loads(b.preset("floor3")) == ["Fx", "Fz", "My"]


def setup_dict(key: str = "floor3") -> dict:
    return copy.deepcopy(b.PRESETS[key]["setup"])


def test_a_setup_that_cannot_part_its_loads_is_refused_in_words():
    d = setup_dict()
    d["cells"][2]["point"] = [0, 5, 20]  # the drag cell off the centreline: it feels a yawing moment too
    with pytest.raises(b.BalanceError, match="cannot tell the yawing moment from the drag"):
        b.parse(d)
    d = setup_dict()
    d["cells"][1]["point"] = [-29.0, 0, 0]  # both lift cells in one place: lift and moment only together
    with pytest.raises(b.BalanceError, match="cannot tell the pitching moment from the drag and the lift"):
        b.parse(d)
    d = setup_dict()
    d["cells"][1]["id"] = "lift_front"
    with pytest.raises(b.BalanceError, match="Two cells are called lift_front"):
        b.parse(d)
    d = setup_dict()
    d["cells"][1]["channel"] = d["cells"][0]["channel"]
    with pytest.raises(b.BalanceError, match="a channel of its own"):
        b.parse(d)
    d = setup_dict()
    d["cells"][0]["capacity_kg"] = 0
    with pytest.raises(b.BalanceError, match="more than 0"):
        b.parse(d)
    d = setup_dict()
    d["cells"] = d["cells"] * 5
    with pytest.raises(b.BalanceError, match="1 to 12 load cells"):
        b.parse(d)


def test_the_floor_balance_transfer_is_the_old_2d_formula():
    """Loads about the rod (lift, drag, moment) put about O and back give D50's
    M_ref = M_rod + L·d·cos α + D·d·sin α."""
    s = b.preset("floor3")
    h = s.model_point[2] / 1000
    for lift, drag, m_rod, d, aoa in ((3.0, 0.4, -0.02, 0.005, 8.0), (-1.0, 0.2, 0.01, -0.01, -4.0), (2.0, 0.3, 0.0, 0.0, 0.0)):
        about_o = {"Fx": drag, "Fz": lift, "My": m_rod + h * drag}  # the drag acts h above O
        t = b.to_tunnel(about_o, s.mount, s.model_point, d, aoa)
        a = math.radians(aoa)
        assert t["Fz"] == pytest.approx(lift) and t["Fx"] == pytest.approx(drag)
        assert t["My"] == pytest.approx(m_rod + lift * d * math.cos(a) + drag * d * math.sin(a), abs=1e-12)


def test_the_datasheets_model_point_rule_and_the_inverted_mounting():
    w = dict(zip(b.LOADS, [1.5, -0.7, 4.0, 0.12, -0.08, 0.05], strict=True))
    L = 0.1
    up = b.to_tunnel(w, "upright", [0, 0, L * 1000], 0.0, 0.0)
    assert up["Mx"] == pytest.approx(w["Mx"] + L * w["Fy"]) and up["My"] == pytest.approx(w["My"] - L * w["Fx"])
    assert up["Mz"] == pytest.approx(w["Mz"])
    assert [up[k] for k in ("Fx", "Fy", "Fz")] == pytest.approx([w[k] for k in ("Fx", "Fy", "Fz")])
    # Platform down on the ceiling: turned 180° about x, y and z change sign (forces and moments).
    inv = b.to_tunnel(w, "inverted", [0, 0, 0], 0.0, 0.0)
    assert [inv[k] for k in b.LOADS] == pytest.approx([1.5, 0.7, -4.0, 0.12, 0.08, -0.05])
    # The model hangs L below the ceiling (the platform's z), and the transfer goes there.
    inv = b.to_tunnel(w, "inverted", [0, 0, L * 1000], 0.0, 0.0)
    assert inv["My"] == pytest.approx(-w["My"] + L * w["Fx"])  # the model point is at tunnel z = −L
    for mount in b.MOUNTS:  # and back
        t = b.to_tunnel(w, mount, [10, -20, 100], 0.01, 6.0)
        assert [b.from_tunnel(t, mount, [10, -20, 100], 0.01, 6.0)[k] for k in b.LOADS] == pytest.approx(list(w.values()))


def test_nominal_scale_and_invert():
    cell = b.preset("platform6").cells[0]
    assert cell.counts_at_capacity() == pytest.approx(1.0e-3 * 2 * 128 * 2**23)
    assert cell.scale() == pytest.approx(5 * G / (1.0e-3 * 2 * 128 * 2**23))
    cell.invert = True
    assert cell.scale() < 0
    cell.gain, cell.rated_mv_v = 64, 2.0
    assert cell.counts_at_capacity() == pytest.approx(2.0e-3 * 2 * 64 * 2**23)


def test_nominal_loads_from_the_cells():
    """5 kg on cell 1 alone (its rated load): Fz = 49 N, and the pitch it gives about O."""
    s = b.preset("platform6")
    conv = b.Converter(s, None)
    assert not conv.calibrated
    w = conv.about_o([s.cells[0].counts_at_capacity(), 0, 0, 0, 0, 0])
    assert w["Fz"] == pytest.approx(5 * G) and w["My"] == pytest.approx(0.0808 * 5 * G)
    assert w["Fx"] == w["Fy"] == w["Mx"] == w["Mz"] == 0


def test_known_loads():
    """A weight pushes down (−z with the platform up, +z with it down); behind O along x it turns
    the nose up (+My); a pull acts along its direction."""
    w = b.known_load("down", 1000, [50, 0, 0], "up")
    assert w["Fz"] == pytest.approx(-G) and w["My"] == pytest.approx(0.05 * G) and w["Fx"] == 0
    assert b.known_load("down", 1000, [50, 0, 0], "down")["Fz"] == pytest.approx(G)
    w = b.known_load("+y", 500, [-60, 0, 40], "up")
    assert w["Fy"] == pytest.approx(0.5 * G) and w["Mz"] == pytest.approx(-0.06 * 0.5 * G)
    assert w["Mx"] == pytest.approx(-0.04 * 0.5 * G)


def true_matrix(setup: b.Setup) -> list[list[float]]:
    """A 'real' balance: the nominal one with each cell a few per cent off and some crosstalk."""
    conv = b.Converter(setup, None)
    m = [[v * (1 + 0.03 * ((i + j) % 3 - 1)) for j, v in enumerate(row)] for i, row in enumerate(conv.matrix)]
    for row in m:
        row[0] += 0.02 * abs(max(row, key=abs))
    return m


def cases(setup: b.Setup, matrix, plan: list[dict], zero: float = 5000.0, standing: str | None = None) -> list[dict]:
    loads = b.measured_loads(setup)
    out = []
    for i, p in enumerate(plan):
        w = b.known_load(p["dir"], p["grams"], p["point"], standing or setup.standing())
        r = b.readings_for(matrix, [w[k] for k in loads])
        out.append({"raw": {c.id: zero + v + (3 if i % 2 else -3) for c, v in zip(setup.cells, r, strict=True)},
                    "grams": p["grams"], "dir": p["dir"], "point": p["point"]})
    return out


@pytest.mark.parametrize("key", ["platform6", "floor3"])
def test_the_fit_recovers_the_balance_from_the_suggested_plan(key):
    s = b.preset(key)
    loads = b.measured_loads(s)
    want = true_matrix(s)
    plan = b.plan(s)
    assert len(plan) >= (20 if key == "platform6" else len(s.cells) + 2)
    ids = [c.id for c in s.cells]
    for standing in ("up", "down"):
        matrix, residuals = b.fit(ids, loads, dict.fromkeys(ids, 5000.0), cases(s, want, plan, standing=standing), standing)
        for row, w in zip(matrix, want, strict=True):
            assert row == pytest.approx(w, rel=1e-3, abs=1e-9)
        assert max(abs(r) for res in residuals for r in res) < 1e-3  # the ±3 counts of noise
    cal = b.BalanceCalibration(inputs=ids, loads=loads, zero={}, matrix=matrix, made_with=s.channels())
    assert b.Converter(s, cal).calibrated


def test_the_fit_says_what_is_missing():
    s = b.preset("platform6")
    loads, ids = b.measured_loads(s), [c.id for c in s.cells]
    zero = dict.fromkeys(ids, 5000.0)
    m = true_matrix(s)
    plan = b.plan(s)

    def fit(p, pts=None):
        return b.fit(ids, loads, zero, pts or cases(s, m, p), s.standing())

    with pytest.raises(b.BalanceError, match="Nothing in these load cases gives a side force. Add a pull along y"):
        fit([p for p in plan if p["dir"] not in ("+y", "-y")])
    with pytest.raises(b.BalanceError, match="cannot tell the yawing moment .* pull along y at a different x"):
        fit([p for p in plan if p["dir"] not in ("+y", "-y") or p["point"][0] == -60])
    with pytest.raises(b.BalanceError, match="at least 8 load cases in all \\(now 7\\)"):
        fit(plan[:7])
    pts = cases(s, m, plan)
    for p in pts:
        p["raw"]["c5"] = 5000.0 + 20
    with pytest.raises(b.BalanceError, match="'c5' hardly changed"):
        fit(plan, pts)
    floor = b.preset("floor3")
    one_place = [p for p in b.plan(floor) if p["dir"] != "down" or p["point"][0] < 0] * 2
    with pytest.raises(b.BalanceError, match="pitching moment .* weights at places farther apart"):
        b.fit([c.id for c in floor.cells], ["Fx", "Fz", "My"], dict.fromkeys(["lift_front", "lift_rear", "drag"], 5000.0),
              cases(floor, true_matrix(floor), one_place), "up")


def test_a_calibration_is_used_only_with_the_cells_it_was_made_with():
    s = b.preset("floor3")
    loads, ids = b.measured_loads(s), [c.id for c in s.cells]
    cal = b.BalanceCalibration(inputs=ids, loads=loads, zero={}, matrix=true_matrix(s), made_with=s.channels())
    assert b.Converter(s, cal).calibrated
    s.cells[2].channel = "other.drag.raw"
    assert not b.Converter(s, cal).calibrated
    with pytest.raises(ValueError):  # the 3 × 3 form from before D65
        b.BalanceCalibration.from_dict({"inputs": ids, "zero": {}, "matrix": [[1, 2, 3]] * 3})


# --- the API -------------------------------------------------------------------------------------
@pytest.fixture()
def client(tmp_path: Path):
    with TestClient(create_app(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)) as c:
        c.post("/api/auth/unlock", json={"pin": "1234"})
        yield c


def define_cells(core, setup: dict) -> None:
    for cell in setup["cells"]:
        core.store.define(Channel(cell["channel"], cell["channel"], "counts", kind="node", max_age_ms=5000))


def test_balance_api(client):
    core = client.app.state.core
    st = client.get("/api/balance").json()
    assert st["setup"]["preset"] == "floor3" and st["loads"] == ["Fx", "Fz", "My"]
    assert st["channels"] == {"Fx": "drag", "Fz": "lift", "My": "moment"}
    assert st["state"] == "calibrated" and st["calibration_mismatch"] is False  # the demo's in memory
    assert [p["key"] for p in st["presets"]] == ["platform6", "floor3", "custom"] and len(st["plan"]) == 6
    assert {"dir", "point", "grams", "text"} <= set(st["plan"][0])
    six = setup_dict("platform6")
    client.post("/api/auth/lock")
    assert client.put("/api/balance", json={"setup": six}).status_code == 403
    client.post("/api/auth/unlock", json={"pin": "1234"})
    r = client.put("/api/balance", json={"setup": six})
    assert r.status_code == 400 and r.json()["error"] == {
        "code": "invalid_balance", "message": "Cell 1 (Fz, upstream): balance6.c1.raw is not a sensor channel (of a node, or scaled)."}
    define_cells(core, six)
    bad = copy.deepcopy(six)
    bad["cells"][5]["point"] = [-91.5, 0, -21.5]  # both y cells at one x: no yaw
    r = client.put("/api/balance", json={"setup": bad})
    assert r.status_code == 400 and "cannot tell the yawing moment from the side force" in r.json()["error"]["message"]
    bad["cells"][5]["dir"] = "y"
    assert client.put("/api/balance", json={"setup": bad}).status_code == 422
    # Six loads: side, roll and yaw appear; the demo calibration was for the floor balance: nominal.
    st = client.put("/api/balance", json={"setup": six}).json()
    assert st["loads"] == list(b.LOADS) and st["state"] == "nominal" and len(st["plan"]) == 20
    assert {"side", "roll", "yaw", "lift", "drag", "moment"} <= set(core.store.channels)
    assert "nominal" in core.store.channels["lift"].description
    assert client.get("/api/calibrations").json()["balance_state"] == "nominal"
    # A cell without a channel: no loads at all.
    none = copy.deepcopy(six)
    none["cells"][0]["channel"] = None
    assert client.put("/api/balance", json={"setup": none}).json()["state"] == "none"
    # Back to the floor balance: only lift, drag and moment; its calibration is used again.
    define_cells(core, setup_dict())
    st = client.put("/api/balance", json={"setup": setup_dict()}).json()
    assert st["state"] == "calibrated" and not {"side", "roll", "yaw"} & set(core.store.channels)
    assert client.get("/api/setup").json()["balance_state"] == "calibrated"
    # Not while a sequence runs (the force channels change).
    core.sequences.active = object()
    try:
        r = client.put("/api/balance", json={"setup": six})
        assert r.status_code == 409 and r.json()["error"]["code"] == "running"
    finally:
        core.sequences.active = None


def feed(core, setup: b.Setup, loads: dict | None, seconds: float = 4.0) -> None:
    """Readings of the simulated balance (its plant) for the next `seconds`, at 10 Hz."""
    w = dict.fromkeys(b.LOADS, 0.0) | (loads or {})
    keys, matrix = core.plant.true_matrix(setup)
    r = b.readings_for(matrix, [w[k] for k in keys])
    for c, v in zip(setup.cells, r, strict=True):
        last = core.store.latest.get(c.channel)
        t0 = max(time.time_ns() // 1000, last[0] + 100_000 if last else 0)  # after what was fed before
        core.store.add(c.channel, [(t0 + i * 100_000, core.plant.offset(c.channel) + v, 0) for i in range(int(seconds * 10))])


def test_tare_capture_and_calibration_through_the_api(client):
    core = client.app.state.core
    six = setup_dict("platform6")
    define_cells(core, six)
    assert client.put("/api/balance", json={"setup": six}).status_code == 200
    s = core.deriver.balance
    feed(core, s, None, 2.2)
    r = client.post("/api/calibration/tare-balance")
    assert r.status_code == 200 and r.json()["zero"]["c1"] == pytest.approx(core.plant.offset("balance6.c1.raw"))
    assert core.db.get_setting("balance_zero")["balance6.c1.raw"] == pytest.approx(core.plant.offset("balance6.c1.raw"))
    feed(core, s, b.known_load("down", 1000, [80, 0, 0], "down"))
    r = client.post("/api/calibration/capture", json={"kind": "balance", "seconds": 1,
                                                       "load": {"grams": 1000, "dir": "down", "point": [80, 0, 0]}})
    assert r.status_code == 200, r.text
    sensors = r.json()["sensors"]
    assert set(r.json()["raw"]) == {"c1", "c2", "c3", "c4", "c5", "c6"}
    _, matrix = core.plant.true_matrix(s)
    zero = {c.id: core.plant.offset(c.channel) for c in s.cells}
    pts = cases(s, matrix, b.plan(s), zero=0.0)
    for p in pts:
        p["raw"] = {k: v + zero[k] for k, v in p["raw"].items()}
    body = {"zero": zero, "standing": "down", "points": pts, "sensors": sensors}
    client.post("/api/auth/lock")
    assert client.post("/api/calibrations/balance", json=body).status_code == 403
    client.post("/api/auth/unlock", json={"pin": "1234"})
    r2 = client.post("/api/calibrations/balance", json=body)
    assert r2.status_code == 200 and r2.json()["ok"] and r2.json()["loads"] == list(b.LOADS)
    assert max(r2.json()["worst"].values()) < 0.01
    assert client.get("/api/balance").json()["state"] == "nominal"  # a dry run saves nothing
    r2 = client.post("/api/calibrations/balance", json={**body, "save": True, "note": "test"})
    saved = client.get("/api/calibrations").json()
    assert saved["balance_state"] == "calibrated" and saved["balance"]["method"] == "20 known loads, test"
    assert saved["balance"]["loads"] == list(b.LOADS) and saved["balance"]["made_with"]["c1"] == "balance6.c1.raw"
    r = client.post("/api/calibrations/balance", json={**body, "points": pts[:7]})
    assert r.status_code == 400 and "at least 8 load cases" in r.json()["error"]["message"]
    r = client.post("/api/calibrations/balance", json={**body, "sensors": '{"c1": "x"}'})
    assert r.status_code == 409 and r.json()["error"]["code"] == "sensors_changed"
    # Another channel for a cell: the calibration is kept, but not used.
    core.store.define(Channel("spare.cell.raw", "spare", "counts", kind="node", max_age_ms=5000))
    six["cells"][3]["channel"] = "spare.cell.raw"
    st = client.put("/api/balance", json={"setup": six}).json()
    assert st["state"] == "nominal" and st["calibration_mismatch"] is True
    assert client.get("/api/setup").json()["recalibrate"]["balance"] is True
    # Each balance keeps its own calibration: the floor balance's (the demo's), and this one again.
    define_cells(core, setup_dict())
    assert client.put("/api/balance", json={"setup": setup_dict()}).json()["state"] == "calibrated"
    six["cells"][3]["channel"] = "balance6.c4.raw"
    st = client.put("/api/balance", json={"setup": six}).json()
    assert st["state"] == "calibrated" and client.get("/api/calibrations").json()["balance"]["method"] == "20 known loads, test"


def test_the_force_channels_from_the_cells(client):
    """Live readings → loads in the tunnel's axes at the model: the floor balance with its
    simulated (exact) calibration, then the platform balance nominal, inverted."""
    core = client.app.state.core
    core.deriver.set_constants({"aoa": 0.0})
    assert core.deriver.constant_env()["ref_offset"] == 0.0  # the rod at the quarter chord
    floor = core.deriver.balance
    define_cells(core, floor.to_dict())
    feed(core, floor, b.from_tunnel({"Fz": 2.0, "Fx": 0.3, "My": -0.01}, floor.mount, floor.model_point, 0.0, 0.0), 0.2)
    core.deriver.frame()
    assert [core.store.value(k) for k in ("lift", "drag", "moment")] == pytest.approx([2.0, 0.3, -0.01], abs=1e-6)
    six = setup_dict("platform6")
    define_cells(core, six)
    client.put("/api/balance", json={"setup": six})
    s = core.deriver.balance
    t = {"Fx": 0.4, "Fy": -0.2, "Fz": 3.0, "Mx": 0.01, "My": -0.02, "Mz": 0.005}
    feed(core, s, b.from_tunnel(t, s.mount, s.model_point, 0.0, 0.0), 0.2)
    core.deriver.frame()
    got = {k: core.store.value(b.CHANNEL_OF[k]) for k in b.LOADS}
    # Nominal: from the geometry and rated output (each simulated cell is a few per cent off it).
    r = [core.store.value(c.channel) - core.plant.offset(c.channel) for c in s.cells]
    want = b.to_tunnel(b.Converter(s, None).about_o(r), s.mount, s.model_point, 0.0, 0.0)
    assert [got[k] for k in b.LOADS] == pytest.approx([want[k] for k in b.LOADS], abs=1e-9)
    assert got["Fz"] == pytest.approx(3.0, rel=0.06) and got["Fx"] == pytest.approx(0.4, rel=0.06)


def test_old_calibrations_are_removed_once_and_old_cells_kept(tmp_path):
    """A balance calibration from before D65 is deleted at the start, with an event; the cells
    chosen on the Channels screen then become the floor balance's setup. Runs are not touched."""
    import json

    from windtunnel.db import Database

    db = Database(tmp_path / "windtunnel.db")
    db.execute("INSERT INTO calibrations(kind,created,active,data) VALUES('balance',1,1,?)",
               (json.dumps({"inputs": ["lift_front", "lift_rear", "drag"], "zero": {}, "matrix": [[1, 0, 0]] * 3}),))
    db.set_setting("sources", {"dp": "pitot.sdp.dp", "cells": {"lift_front": "a.x.raw", "lift_rear": "a.y.raw",
                                                               "drag": "a.z.raw"}})
    with TestClient(create_app(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)) as c:
        st = c.get("/api/balance").json()
        assert [x["channel"] for x in st["setup"]["cells"]] == ["a.x.raw", "a.y.raw", "a.z.raw"]
        assert "cells" not in c.get("/api/setup").json()["sources"]
    db = Database(tmp_path / "windtunnel.db")
    assert not db.query("SELECT 1 FROM calibrations WHERE kind='balance'")
    assert db.query("SELECT data FROM events WHERE kind='calibration.removed'")
    assert "cells" not in db.get_setting("sources")
