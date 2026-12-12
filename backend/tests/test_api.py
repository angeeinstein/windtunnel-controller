"""API tests without simulated nodes (TestClient) plus one node-protocol handshake over the real endpoint."""

import asyncio
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from windtunnel.app import create_app
from windtunnel.config import Settings
from windtunnel.provision import make_provisioning_image


@pytest.fixture()
def client(tmp_path: Path):
    s = Settings(mode="dev", data_dir=tmp_path, port=8765)
    app = create_app(s, start_sim=False)
    with TestClient(app) as c:
        yield c


def test_snapshot_and_channels(client):
    st = client.get("/api/state").json()
    assert st["t"] == "snapshot" and st["simulated"] is True
    keys = {c["key"] for c in st["channels"]}
    assert {"airspeed", "lift", "cl", "fan.output"} <= keys
    assert st["control"]["mode"] == "stopped"


def test_start_airspeed_requires_reading(client):
    r = client.post("/api/control/start", json={"mode": "airspeed"})
    assert r.status_code == 409 and r.json()["error"]["code"] == "cannot_start"
    r = client.post("/api/control/start", json={"mode": "manual"})
    assert r.status_code == 200 and r.json()["mode"] == "manual"
    assert client.post("/api/control/stop").json()["mode"] == "stopped"


def test_admin_pin_flow(client):
    assert client.put("/api/control/settings", json={"kp": 2}).status_code == 403
    for _ in range(10):  # no lockout after wrong PINs (D48)
        assert client.post("/api/auth/unlock", json={"pin": "9999"}).status_code == 401
    r = client.post("/api/auth/unlock", json={"pin": "1234"})
    assert r.status_code == 200 and r.json()["remaining"] > 500
    assert client.put("/api/control/settings", json={"kp": 2}).json()["kp"] == 2
    client.post("/api/auth/lock")
    assert client.put("/api/control/settings", json={"kp": 3}).status_code == 403


def test_pin_is_kept_plain_and_the_dialog_learns_only_its_length(client):
    # A demo starts with the demo PIN, which the dialog may show.
    assert client.get("/api/state").json()["pin"] == {"length": 4, "demo_pin": "1234"}
    client.post("/api/auth/unlock", json={"pin": "1234"})
    assert client.put("/api/auth/pin", json={"pin": "0815"}).status_code == 200  # leading zero kept
    client.post("/api/auth/lock")
    core = client.app.state.core
    assert core.db.get_setting("admin_pin") == "0815"  # what ./windtunnel info reads
    assert client.get("/api/state").json()["pin"] == {"length": 4, "demo_pin": None}
    assert client.post("/api/auth/unlock", json={"pin": "1234"}).status_code == 401
    assert client.post("/api/auth/unlock", json={"pin": "0815"}).status_code == 200


def test_first_pin_on_the_tunnel_is_four_random_digits_and_the_old_hash_goes(tmp_path):
    import sqlite3

    from windtunnel.app import Core
    from windtunnel.db import SCHEMA

    # A database from before D46: schema version 1 with a hashed PIN.
    conn = sqlite3.connect(tmp_path / "windtunnel.db")
    conn.executescript(SCHEMA[0] + "PRAGMA user_version=1;")
    conn.execute("INSERT INTO settings VALUES ('pin_hash', '{\"salt\": \"00\", \"hash\": \"00\"}')")
    conn.commit()
    conn.close()
    core = Core(Settings(mode="hardware", data_dir=tmp_path), start_sim=False)
    pin = core.db.get_setting("admin_pin")
    assert isinstance(pin, str) and len(pin) == 4 and pin.isdigit()
    assert core.db.get_setting("pin_hash") is None
    assert core.auth.info(simulated=False) == {"length": 4, "demo_pin": None}


def test_runs(client):
    run = client.post("/api/runs", json={"name": "Test run"}).json()
    assert run["t1"] is None
    client.post("/api/runs/end")
    runs = client.get("/api/runs").json()
    assert runs[0]["t1"] is not None


def test_formula_test_and_constants(client):
    assert client.post("/api/formulas/test", json={"expression": "lift / (q * area)"}).json()["ok"] is True
    r = client.post("/api/formulas/test", json={"expression": "import os"}).json()
    assert r["ok"] is False
    r = client.post("/api/formulas/test", json={"expression": "sqrt()"})  # an answer, not a crash (Codex P2)
    assert r.status_code == 200 and r.json()["ok"] is False and "sqrt() takes 1 value" in r.json()["error"]
    c = client.patch("/api/constants", json={"aoa": 6.5}).json()
    assert c["aoa"] == 6.5 and abs(c["area"] - 0.02) < 1e-9


def test_node_handshake_and_adoption(client):
    token = client.app.state.core.node_token
    # A node first asks whether this is a wind tunnel server (no PIN, no redirect).
    assert client.get("/api/nodes/probe", follow_redirects=False).json() == {"service": "windtunnel", "proto": 1}
    with client.websocket_connect("/api/nodes/ws") as ws:
        ws.send_text(json.dumps({"t": "hello", "proto": 1, "device_id": "wt-0123456789ab", "token": token,
                                 "fw": {"version": "1.0.0"}, "catalog_hash": "sha256:x", "config_hash": ""}))
        w = json.loads(ws.receive_text())
        assert w["t"] == "welcome" and w["adopted"] is False and w["need_catalog"] is True
        nodes = client.get("/api/nodes").json()["nodes"]
        assert any(n["device_id"] == "wt-0123456789ab" and not n["adopted"] for n in nodes)
    with client.websocket_connect("/api/nodes/ws") as ws:
        ws.send_text(json.dumps({"t": "hello", "device_id": "wt-0123456789ab", "token": "wrong"}))
        with pytest.raises(Exception):  # noqa: B017 - closed with 4401
            ws.receive_text()


def test_nan_targets_are_refused(client):
    """min(limit, nan) is the limit: a NaN target must never reach the controller."""
    with client.websocket_connect("/api/ui/ws") as ws:
        json.loads(ws.receive_text())
        ws.send_text('{"t":"target","axis":"fan","value":NaN}')
        ws.send_text('{"t":"target","axis":"airspeed","value":"nan"}')
        ws.send_text('{"t":"target","axis":"fan","value":null}')
        ws.send_text('{"t":"target","axis":"fan","value":12}')  # the socket is still served
        for _ in range(30):
            if json.loads(ws.receive_text()).get("control", {}).get("manual") == 12:
                break
    control = client.get("/api/state").json()["control"]
    assert control["manual"] == 12 and control["target"] < 30
    r = client.put("/api/control/target", content='{"fan": NaN}', headers={"content-type": "application/json"})
    assert r.status_code == 422
    r = client.patch("/api/constants", content='{"aoa": Infinity}', headers={"content-type": "application/json"})
    assert r.status_code == 422


def test_malformed_node_messages_do_not_break_the_api(client):
    core = client.app.state.core
    token = core.node_token
    known = "sha256:" + "a" * 64
    core.hub.catalog_cache[known] = [{"driver": "sim", "channels": [{"name": "value"}]}]
    with client.websocket_connect("/api/nodes/ws") as ws:
        # no fw, a wrong type for the hashes, then junk, a hostile catalogue and a NaN event
        ws.send_text(json.dumps({"t": "hello", "device_id": "wt-00000000000a", "token": token, "catalog_hash": known,
                                 "config_hash": 5}))
        assert json.loads(ws.receive_text())["t"] == "welcome"
        ws.send_text("[1, 2]")
        ws.send_text(json.dumps({"t": "event", "kind": "catalog", "data": {"drivers": [{"title": "x"}]}}))
        ws.send_text('{"t":"event","kind":"component.error","data":{"v":NaN,"device_id":"wt-ffffffffffff"}}')
        ws.send_text(json.dumps({"t": "event", "kind": "config.applied", "data": "x"}))
        assert client.get("/api/nodes").status_code == 200
        assert client.get("/api/state").status_code == 200
        with client.websocket_connect("/api/ui/ws") as ui:
            assert json.loads(ui.receive_text())["t"] == "snapshot"
    assert core.hub.catalog_cache[known] == [{"driver": "sim", "channels": [{"name": "value"}]}]
    # a new node is listed only while it is connected
    assert all(n["device_id"] != "wt-00000000000a" for n in client.get("/api/nodes").json()["nodes"])


def test_huge_ids_and_times_are_refused(client):
    assert client.get("/api/history", params={"ch": "airspeed", "t0": 0, "t1": 10**20}).status_code == 422
    assert client.patch(f"/api/runs/{10**20}", json={"name": "x"}).status_code == 422


def test_ui_ws_snapshot_and_stop(client):
    client.post("/api/control/start", json={"mode": "manual"})
    with client.websocket_connect("/api/ui/ws") as ws:
        snap = json.loads(ws.receive_text())
        assert snap["t"] == "snapshot"
        ws.send_text(json.dumps({"t": "stop"}))
        msg = json.loads(ws.receive_text())
        assert msg["t"] in ("state", "event")
    assert client.get("/api/state").json()["control"]["mode"] == "stopped"


def test_provisioning_image(tmp_path: Path):
    out = make_provisioning_image(tmp_path / "p.bin", ssid="windtunnel", psk="secretpass", server="10.42.0.1",
                                  token="abc", name="Pitot")
    assert out.stat().st_size == 0x6000


def test_config_hash_matches_firmware_reference():
    """Same canonical form as firmware/test_host/config_hash.py (whole floats as ints, sorted keys)."""
    import hashlib
    import json as _json

    from windtunnel.nodes import TEMPLATES, config_hash
    cfg = {"b": 1.0, "a": [2.5, 3.0], "name": "Kraftwaage ü"}
    text = '{"a":[2.5,3],"b":1,"name":"Kraftwaage ü"}'
    assert config_hash(cfg) == "sha256:" + hashlib.sha256(text.encode()).hexdigest()
    # Templates must only use drivers/params the firmware catalogue knows.
    cat = {d["driver"]: d for d in _json.loads((Path(__file__).parents[1] / "windtunnel/sim/catalog.json").read_text())}
    for tpl in TEMPLATES.values():
        for comp in tpl["config"]["components"]:
            d = cat[comp["driver"]]
            names = {p["name"]: p for p in d["params"]}
            for k, v in comp.get("params", {}).items():
                assert k in names, (comp["id"], k)
                if names[k]["type"] == "enum":
                    assert v in names[k]["values"], (comp["id"], k, v)
            assert set(comp.get("pins", {})) <= {p["name"] for p in d["pins"]}


def test_usb_list_is_normalised_from_agent_shape(client):
    """The simulated agent answers like the real one; the API offers the stick for export (Codex P1)."""
    devs = client.get("/api/usb").json()["devices"]
    assert devs and devs[0]["present"] is True and devs[0]["device"] == "/dev/sda1"
    assert devs[0]["size"] == "28.8 GB" and devs[0]["label"] == "DEMO-STICK"


def test_export_to_stick_uses_agent_mountpoint(client, tmp_path):
    import time as _t
    client.post("/api/runs", json={"name": "r"})
    _t.sleep(0.3)
    client.post("/api/runs/end")
    job = client.post("/api/export", json={"everything": True, "device": "/dev/sda1"}).json()
    for _ in range(50):
        j = client.get(f"/api/jobs/{job['id']}").json()
        if j["state"] != "running":
            break
        _t.sleep(0.1)
    assert j["state"] == "done", j
    assert client.get("/api/usb").json()["devices"][0]["mounted"] is True


def test_ota_sends_a_path_the_node_resolves(client):
    """The kiosk browser talks to localhost; the node must not get that host (Codex P2)."""
    c = client.app.state.core
    sent: list[dict] = []
    fw_version = "9.9.9"

    class S:
        def __init__(self, version: str, ota: str) -> None:
            self.hello = {"fw": {"version": version}, "hw": {"chip": "esp32"}}
            self.state = {"ota": ota}

    async def fake_command(did, op, args=None, timeout=None):
        sent.append(args)
        c.hub.sessions[did] = S(fw_version, "valid")  # it restarted and connected again
        return {}

    c.hub.sessions["n1"] = S("1.0.0", "valid")

    c.hub.command = fake_command
    c.firmware_info = lambda: {"version": fw_version, "chips": {"esp32": {"app": "esp32-firmware.bin", "sha256": "ab", "size": 10}}}
    client.post("/api/auth/unlock", json={"pin": "1234"})
    job = client.post("/api/nodes/ota", json={"ids": ["n1"]}, headers={"host": "localhost"}).json()
    import time as _t
    for _ in range(50):
        j = client.get(f"/api/jobs/{job['id']}").json()
        if j["state"] != "running":
            break
        _t.sleep(0.1)
    assert j["state"] == "done", j
    assert sent[0]["url"] == "/firmware/9.9.9/esp32-firmware.bin"


def test_an_update_that_rolls_back_fails_the_job(client):
    """The node's new image confirms itself only after 45 s with the server; until then the
    bootloader may roll it back, and the job must not report success before (hardware review)."""
    c = client.app.state.core

    class S:
        def __init__(self, version: str, ota: str) -> None:
            self.hello = {"fw": {"version": version}, "hw": {"chip": "esp32"}}
            self.state = {"ota": ota}

    async def fake_command(did, op, args=None, timeout=None):
        c.hub.sessions[did] = S("9.9.9", "pending_verify")  # restarted with the new image

        async def roll_back():
            await asyncio.sleep(1.5)
            c.hub.sessions[did] = S("1.0.0", "valid")  # the bootloader went back to the old one
        asyncio.get_running_loop().create_task(roll_back())
        return {}

    c.hub.sessions["n1"] = S("1.0.0", "valid")
    c.hub.command = fake_command
    c.firmware_info = lambda: {"version": "9.9.9", "chips": {"esp32": {"app": "esp32-firmware.bin", "sha256": "ab", "size": 10}}}
    client.post("/api/auth/unlock", json={"pin": "1234"})
    job = client.post("/api/nodes/ota", json={"ids": ["n1"]}).json()
    import time as _t
    for _ in range(80):
        j = client.get(f"/api/jobs/{job['id']}").json()
        if j["state"] != "running":
            break
        _t.sleep(0.1)
    assert j["state"] == "failed", j
    assert "went back to 1.0.0" in str(j), j


def test_fan_cannot_start_while_zeroing(client):
    """Still-air readings (zero, tare) hold the fan off for the whole window (Codex P2)."""
    c = client.app.state.core
    c.control.hold = "Zeroing the airspeed"
    r = client.post("/api/control/start", json={"mode": "manual"})
    assert r.status_code == 409 and "Zeroing" in r.json()["error"]["message"]
    assert client.get("/api/state").json()["control"]["hold"] == "Zeroing the airspeed"
    assert client.post("/api/calibration/zero-airspeed").json()["error"]["code"] == "busy"
    c.control.hold = None
    assert client.post("/api/control/start", json={"mode": "manual"}).status_code == 200
    client.post("/api/control/stop")


def test_network_hides_the_ap_passphrase_without_admin(client):
    """The agent's ap.get includes the passphrase; only the admin may see it (Codex P1)."""
    net = client.get("/api/system/network").json()
    assert "psk" not in net["ap"] and net["ap"]["address"] == "10.42.0.1" and net["bench"] is None
    assert net["saved"] == [{"ssid": "Phone hotspot", "active": False}]
    assert net["uplink"]["state"] in ("none", "connected", "internet")
    assert net["adapters"] == ["wlan1"]  # the USB Wi-Fi stick
    assert client.get("/api/system/uplink/scan").status_code == 403  # a scan needs the admin too
    client.post("/api/auth/unlock", json={"pin": "1234"})
    assert client.get("/api/system/network").json()["ap"]["psk"] == "demo-passphrase"
    scan = client.get("/api/system/uplink/scan").json()
    assert scan["adapters"] == ["wlan1"] and scan["visible"][0]["ssid"] == "Phone hotspot"


def test_ap_change_reports_the_agents_revert_time(client):
    client.post("/api/auth/unlock", json={"pin": "1234"})
    r = client.put("/api/system/ap", json={"ssid": "wt2", "psk": "new-passphrase", "channel": 6}).json()
    assert r == {"changed": True, "revert_in": 180}
    assert client.get("/api/system/network").json()["ap"]["pending"]["revert_in"] > 170
    second = client.put("/api/system/ap", json={"ssid": "wt3", "psk": "new-passphrase", "channel": 6})
    assert second.status_code == 409 and second.json()["error"]["code"] == "busy"  # nodes are not told
    assert client.post("/api/system/ap/confirm").json() == {"confirmed": True}
    assert client.get("/api/system/network").json()["ap"]["pending"] is None


def test_bench_test_shows_the_nodes_network_and_keeps_the_ap_away_from_them(tmp_path: Path):
    """A bench test (config.toml [nodes]): the nodes are on the owner's Wi-Fi. Changing the
    (simulated) access point would send its credentials and 10.42.0.1 to them, so it is refused."""
    from windtunnel.config import NodeNetConfig
    s = Settings(mode="dev", data_dir=tmp_path, port=8765,
                 nodes=NodeNetConfig(wifi_ssid="HomeWiFi", server="192.168.1.50"))
    with TestClient(create_app(s, start_sim=False)) as client:
        assert client.get("/api/system/network").json()["bench"] == {"ssid": "HomeWiFi", "server": "192.168.1.50"}
        assert client.get("/api/nodes").json()["network"] == {"ssid": "HomeWiFi", "bench": True}
        client.post("/api/auth/unlock", json={"pin": "1234"})
        r = client.put("/api/system/ap", json={"ssid": "wt2", "psk": "new-passphrase", "channel": 6})
        assert r.status_code == 409 and r.json()["error"]["code"] == "bench_network"
        assert "HomeWiFi" in r.json()["error"]["message"]


def test_node_console_streams_and_stops(client):
    """After a flash on the Pi, the dialog reads the node's console as a job (simulated agent
    here); it can be stopped, and the job log says how many lines it has in all."""
    import time as _t

    assert client.post("/api/nodes/console", json={"port": "/dev/ttyUSB0"}).status_code == 403
    client.post("/api/auth/unlock", json={"pin": "1234"})
    job = client.post("/api/nodes/console", json={"port": "/dev/ttyUSB0"}).json()
    assert job["kind"] == "console" and job["lines"] == 0
    for _ in range(50):
        j = client.get(f"/api/jobs/{job['id']}").json()
        if any("got IP" in line for line in j["log"]):
            break
        _t.sleep(0.1)
    assert any("connecting to WiFi 'windtunnel'" in line for line in j["log"]), j
    assert j["lines"] == len(j["log"])
    client.post("/api/auth/lock")
    assert client.post("/api/nodes/console/stop").json() == {"stopped": True}  # no PIN needed to stop
    for _ in range(50):
        j = client.get(f"/api/jobs/{job['id']}").json()
        if j["state"] != "running":
            break
        _t.sleep(0.1)
    assert j["state"] == "done", j
    assert client.app.state.core.console_job is None


def test_a_console_stop_during_its_start_ends_it(client):
    """The dialog closes while the agent is still starting the reading: the stop waits for it
    and ends it, so no reading is left holding the port and the agent's one job (Codex P2)."""
    import time as _t

    c = client.app.state.core
    calls: list = []

    async def fake_call(action, args=None, timeout=30.0):
        calls.append((action, args))
        if action == "serial.monitor":
            await asyncio.sleep(0.5)  # the agent starts the job
            return {"job": "m1"}
        if action == "job.status":
            return {"state": "done" if ("job.stop", {"job": "m1"}) in calls else "running", "exit": 0, "log_tail": ""}
        if action == "job.log":
            return {"text": "", "offset": 0}
        return {}

    c.agent.call = fake_call
    client.post("/api/auth/unlock", json={"pin": "1234"})
    job = client.post("/api/nodes/console", json={"port": "/dev/ttyACM0", "restart": True}).json()
    _t.sleep(0.1)
    assert client.post("/api/nodes/console/stop").json() == {"stopped": True}
    assert ("job.stop", {"job": "m1"}) in calls, calls
    assert ("serial.monitor", {"port": "/dev/ttyACM0", "seconds": 120, "restart": True}) in calls
    for _ in range(50):
        if client.get(f"/api/jobs/{job['id']}").json()["state"] != "running":
            break
        _t.sleep(0.1)
    assert c.console_job is None


def test_overlapping_console_stops_wait_for_the_reading_to_end(client):
    """Two restarts at once: the second stop waits until the first has ended the reading, so the
    new start does not find the agent busy (Codex P2)."""
    c = client.app.state.core
    ended = {"m1": False}

    async def fake_call(action, args=None, timeout=30.0):
        if action == "job.stop":
            async def end() -> None:
                await asyncio.sleep(0.6)
                ended[args["job"]] = True
            asyncio.get_running_loop().create_task(end())
            return {"stopping": True}
        if action == "job.status":
            return {"state": "done" if ended.get(args["job"]) else "running", "exit": 0}
        return {}

    c.agent.call = fake_call
    c.console_job = "m1"

    async def both() -> list:
        order: list = []

        async def stop(tag: str) -> None:
            await c.stop_console()
            order.append((tag, ended["m1"]))

        await asyncio.gather(stop("first"), stop("second"))
        return order

    order = client.portal.call(both)
    assert order == [("first", True), ("second", True)], order


def test_two_console_starts_at_once_replace_each_other(client):
    """Two restarts at once: each new reading ends the one before it in the same step, so the
    agent (one job at a time) never sees two (Codex P2)."""
    import time as _t

    from windtunnel.system import AgentError

    c = client.app.state.core
    running: set = set()
    refused: list = []
    n = {"i": 0}

    async def fake_call(action, args=None, timeout=30.0):
        if action == "serial.monitor":
            await asyncio.sleep(0.2)
            if running:
                refused.append(args)
                raise AgentError("busy")
            n["i"] += 1
            running.add(f"m{n['i']}")
            return {"job": f"m{n['i']}"}
        if action == "job.stop":
            running.discard(args["job"])
            return {"stopping": True}
        if action == "job.status":
            return {"state": "running" if args["job"] in running else "done", "exit": 0}
        if action == "job.log":
            return {"text": "", "offset": 0}
        return {}

    c.agent.call = fake_call
    client.post("/api/auth/unlock", json={"pin": "1234"})
    a = client.post("/api/nodes/console", json={"port": "/dev/ttyUSB0", "restart": True}).json()
    b = client.post("/api/nodes/console", json={"port": "/dev/ttyUSB0", "restart": True}).json()
    for _ in range(50):
        if c.console_job and len(running) == 1 and n["i"] == 2:
            break
        _t.sleep(0.1)
    assert not refused, refused
    assert n["i"] == 2 and running == {c.console_job}, (running, c.console_job)
    client.post("/api/nodes/console/stop")
    assert not running and a["id"] != b["id"]


def test_update_check_has_the_agents_shape(client):
    client.post("/api/auth/unlock", json={"pin": "1234"})
    r = client.post("/api/system/update/check").json()
    assert set(r) >= {"behind", "commits", "branch", "commit", "fetch_error"}


def test_constants_and_controller_changes_reach_other_screens(client):
    """Every connected screen gets the new constants and controller settings (Codex P2)."""
    with client.websocket_connect("/api/ui/ws") as ws:
        assert json.loads(ws.receive_text())["t"] == "snapshot"
        client.patch("/api/constants", json={"chord": 0.2})
        client.post("/api/auth/unlock", json={"pin": "1234"})
        client.put("/api/control/settings", json={"kp": 2.5})
        seen = {}
        for _ in range(200):
            m = json.loads(ws.receive_text())
            if m["t"] == "event" and m["kind"] in ("constants.changed", "controller.changed"):
                seen[m["kind"]] = m["data"]
                if len(seen) == 2:
                    break
    assert seen["constants.changed"]["chord"] == 0.2 and "area" in seen["constants.changed"]
    assert seen["controller.changed"]["kp"] == 2.5


def test_model_library_sets_the_model(client):
    lib = client.get("/api/models").json()
    assert [m["tag"] for m in lib["models"]] == ["1", "2", "3", "4", "12"] and lib["next_tag"] == "13"  # demo entries
    new = {"tag": "5", "kind": "airfoil", "name": "Clark Y", "chord": 0.14, "span": 0.2, "pivot": 0.035,
           "shape": {"kind": "points", "name": "CLARK Y", "points": [[1, 0], [0.5, 0.06], [0.2, 0.06], [0, 0], [0.2, -0.03],
                                                                     [0.5, -0.02], [0.8, -0.006], [1, 0]]},
           "note": "printed 2026"}
    assert client.post("/api/models", json=new).status_code == 200
    r = client.post("/api/models", json={**new, "name": "Other"})
    assert r.status_code == 400 and "already used by Clark Y" in r.json()["error"]["message"]
    r = client.post("/api/models", json={**new, "tag": "6", "pivot": 0.2})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_model"
    r = client.post("/api/models", json={**new, "tag": "6", "shape": {"kind": "points", "points": [[0, 0], [1, 0]]}})
    assert r.status_code == 400 and "8 to 400 points" in r.json()["error"]["message"]
    r = client.post("/api/models", json={**new, "tag": "6", "shape": {"kind": "naca", "code": "1"}})
    assert r.status_code == 400
    r = client.post("/api/models", json={**new, "tag": "6", "shape": {"kind": "points", "points": new["shape"]["points"]}})
    six = next(m for m in r.json()["models"] if m["tag"] == "6")
    assert r.status_code == 200 and six["shape"]["name"] == ""  # not "None"
    client.delete(f"/api/models/{six['id']}")
    c = client.patch("/api/constants", json={"model_tag": "5"}).json()
    assert (c["model"], c["chord"], c["pivot"], c["model_tag"], c["kind"]) == ("Clark Y", 0.14, 0.035, "5", "airfoil")
    assert c["shape"]["kind"] == "points" and len(c["shape"]["points"]) == 8
    assert abs(c["area"] - 0.028) < 1e-12 and abs(c["ref_offset"] - 0.0) < 1e-12  # rod at c/4
    # The library model in the tunnel is measured again: the model follows.
    mid = next(m["id"] for m in client.get("/api/models").json()["models"] if m["tag"] == "5")
    client.put(f"/api/models/{mid}", json={**new, "tag": "15", "chord": 0.141})
    c = client.get("/api/constants").json()
    assert (c["model_tag"], c["chord"]) == ("15", 0.141)
    # Own values make it a model of its own; deleting the entry keeps the values.
    assert client.patch("/api/constants", json={"chord": 0.15}).json()["model_tag"] == ""
    client.patch("/api/constants", json={"model_tag": "15"})
    client.delete(f"/api/models/{mid}")
    c = client.get("/api/constants").json()
    assert (c["model_tag"], c["model"], c["chord"]) == ("", "Clark Y", 0.141)
    assert client.patch("/api/constants", json={"model_tag": "99"}).status_code == 404
    assert client.patch("/api/constants", json={"pivot": 0.5}).status_code == 400
    assert client.patch("/api/constants", json={"aoa": 3}).status_code == 200  # only lengths are checked
    # A kind needs its dimensions: an airfoil becoming another model without an area is refused.
    r = client.patch("/api/constants", json={"kind": "other"})
    assert r.status_code == 400 and "reference area" in r.json()["error"]["message"]
    c = client.patch("/api/constants", json={"kind": "other", "area": 0.05, "chord": 0.1, "ref_offset": -0.01}).json()
    assert (c["span"], c["pivot"], c["shape"], c["area"], c["ref_offset"]) == (0.0, 0.0, {}, 0.05, -0.01)
    assert client.patch("/api/constants", json={"kind": "airfoil"}).status_code == 400  # no span
    # A different model mounted asks for a tare; a rename or adding it to the library does not.
    assert c["tare_needed"] is True
    client.app.state.core.deriver.set_tare_needed(False)
    assert client.patch("/api/constants", json={"model": "Renamed"}).json()["tare_needed"] is False
    assert client.patch("/api/constants", json={"chord": 0.12}).json()["tare_needed"] is True
    client.app.state.core.deriver.set_tare_needed(False)
    # Runs keep the reference values the formulas used.
    run = client.post("/api/runs", json={"name": "ref"}).json()
    assert run["meta"]["constants"]["area"] == 0.05
    # Another model: reference area, length and point as entered; the formulas use them.
    c = client.patch("/api/constants", json={"model_tag": "12"}).json()
    assert (c["kind"], c["area"], c["chord"], c["ref_offset"]) == ("other", 0.045, 0.08, 0.015)
    f = client.post("/api/formulas/test", json={"expression": "area / chord * 1000 + ref_offset"}).json()
    assert f["ok"] and abs(f["value"] - 562.515) < 1e-9 and f["unit"] == "m"
    # An area and a length do not add up (D60).
    f = client.post("/api/formulas/test", json={"expression": "area + ref_offset"}).json()
    assert not f["ok"] and f["error"] == "cannot add m² and m"
    # A number with a character str.isdigit takes for a digit ("²") must not break the library.
    assert client.post("/api/models", json={**new, "tag": "²"}).status_code == 200
    assert client.get("/api/models").status_code == 200


def test_airfoils_become_models_on_upgrade(tmp_path):
    """Entries of the airfoil library (database version 3) are kept as airfoil models; a NACA name
    gives the shape; the chosen airfoil stays the model in the tunnel (D51)."""
    import json as _json
    import sqlite3

    from windtunnel.db import SCHEMA, Database

    path = tmp_path / "windtunnel.db"
    conn = sqlite3.connect(path)
    for i, script in enumerate(SCHEMA[:3], start=1):
        conn.executescript("BEGIN;" + script + f"PRAGMA user_version={i};COMMIT;")
    conn.executemany("INSERT INTO airfoils(tag,name,chord,span,pivot,note) VALUES(?,?,?,?,?,?)",
                     [("1", "NACA 2412", 0.12, 0.2, 0.03, "mine"), ("2", "naca23015 rough", 0.1, 0.2, 0.025, ""),
                      ("3", "Clark Y", 0.1, 0.2, 0.03, ""), ("4", "NACA 123456", 0.1, 0.2, 0.03, ""),
                      ("5", "NACA 23112", 0.1, 0.2, 0.03, ""), ("6", "NACA 0000", 0.1, 0.2, 0.03, "")])
    conn.execute("INSERT INTO settings(key,value) VALUES('constants',?)", (_json.dumps({"airfoil": "1", "aoa": 5.0}),))
    conn.commit()
    conn.close()
    db = Database(path)
    rows = {r["tag"]: dict(r) for r in db.query("SELECT * FROM models")}
    assert rows["1"]["name"] == "NACA 2412" and rows["1"]["note"] == "mine" and rows["1"]["kind"] == "airfoil"
    assert _json.loads(rows["1"]["shape"]) == {"kind": "naca", "code": "2412"}
    assert _json.loads(rows["2"]["shape"]) == {"kind": "naca", "code": "23015"}
    # No section a drawing cannot make (it could not be saved again): a reflexed 5-digit, thickness 00.
    assert all(_json.loads(rows[t]["shape"]) == {} for t in ("3", "4", "5", "6"))
    assert db.get_setting("constants") == {"model_tag": "1", "aoa": 5.0, "shape": {"kind": "naca", "code": "2412"}}


def test_own_model_keeps_its_section_on_upgrade(tmp_path):
    """A model with its own values (no library number) gets the section its NACA name gives."""
    import json as _json
    import sqlite3

    from windtunnel.db import SCHEMA, Database

    path = tmp_path / "windtunnel.db"
    conn = sqlite3.connect(path)
    for i, script in enumerate(SCHEMA[:3], start=1):
        conn.executescript("BEGIN;" + script + f"PRAGMA user_version={i};COMMIT;")
    conn.execute("INSERT INTO settings(key,value) VALUES('constants',?)", (_json.dumps({"model": "NACA 4415", "airfoil": ""}),))
    conn.commit()
    conn.close()
    assert Database(path).get_setting("constants") == {"model": "NACA 4415", "model_tag": "", "shape": {"kind": "naca", "code": "4415"}}


def test_demo_start_never_calibrates_a_real_balance(tmp_path):
    """A demo start on the tunnel's own database must not save the simulated balance's calibration
    nor add demo airfoils (backend review)."""
    from windtunnel.db import Database

    Database(tmp_path / "windtunnel.db").set_setting("constants", {"chord": 0.12})  # an existing tunnel database
    with TestClient(create_app(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)) as c:
        assert c.get("/api/calibrations").json()["balance"] is not None  # the demo uses it in memory
        assert c.get("/api/models").json()["models"] == []
    db = Database(tmp_path / "windtunnel.db")
    assert not db.query("SELECT 1 FROM calibrations WHERE kind='balance'")
    assert db.get_setting("balance_zero") is None  # its zero is in memory too


def test_exports_never_overwrite_each_other(tmp_path):
    from windtunnel.export import free_path

    p = tmp_path / "windtunnel_2027-01-15_0800.csv"
    assert free_path(p) == p
    p.write_text("first")
    assert free_path(p).name == "windtunnel_2027-01-15_0800_2.csv"
    free_path(p).write_text("second")
    assert free_path(p).name == "windtunnel_2027-01-15_0800_3.csv"
    assert p.read_text() == "first"


def test_formula_changes_reach_other_screens(client):
    """Every screen reloads channel metadata when a formula is saved or deleted (Codex P2)."""
    client.post("/api/auth/unlock", json={"pin": "1234"})
    with client.websocket_connect("/api/ui/ws") as ws:
        assert json.loads(ws.receive_text())["t"] == "snapshot"
        r = client.post("/api/formulas", json={"name": "custom", "label": "Force", "unit": "mN", "expression": "2 * lift", "digits": 1})
        assert r.status_code == 200 and r.json()["key"] == "custom", r.json()
        client.delete("/api/formulas/custom")
        keys = []
        for _ in range(300):
            m = json.loads(ws.receive_text())
            if m["t"] == "event" and m["kind"] == "channels.changed":
                keys.append(m["data"]["key"])
                if len(keys) >= 2:
                    break
    assert keys == ["custom", "custom"]


def test_zero_is_refused_with_reverse_flow(client):
    """With reversed tubing, -10 m/s is flow too (Codex P2)."""
    from windtunnel.clock import now_us

    c = client.app.state.core
    c.store.add("airspeed", [(now_us(), -10.0, 0)])
    r = client.post("/api/calibration/zero-airspeed")
    assert r.status_code == 409 and r.json()["error"]["code"] == "flow"


def test_history_serves_as_many_channels_as_live_subscriptions(client):
    from windtunnel.channels import Channel
    from windtunnel.ui_hub import MAX_SUBSCRIPTIONS

    keys = [f"x{i}" for i in range(40)]
    c = client.app.state.core
    for k in keys:
        c.store.define(Channel(k, k))
    r = client.get("/api/history", params={"ch": ",".join(keys), "t0": 0, "t1": 10, "points": 10}).json()
    assert len(r["series"]) == MAX_SUBSCRIPTIONS



def test_provisioning_image_is_private(tmp_path: Path):
    """The image holds the AP passphrase and the node token: never served, owner-only (review finding)."""
    from windtunnel.app import Core

    core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
    prov = core.prov_path("job1")
    assert core.settings.firmware_dir not in prov.parents and prov != core.prov_path("job2")
    make_provisioning_image(prov, ssid="windtunnel", psk="secretpass", server="10.42.0.1", token="t" * 32)
    assert prov.stat().st_mode & 0o777 == 0o600
    assert prov.parent.stat().st_mode & 0o777 == 0o700


def test_job_following_survives_an_agent_restart(monkeypatch):
    """An update that restarts the agent must not be reported as failed (review finding)."""
    import asyncio

    from windtunnel import system as sysmod
    from windtunnel.system import AgentError, follow_agent_job

    calls = {"n": 0}

    class FlakyAgent:
        async def call(self, action, args=None, timeout=30.0):
            calls["n"] += 1
            if calls["n"] <= 3:
                raise AgentError("The system agent is not running")
            if action == "job.log":
                return {"text": "PLAY RECAP ok\n", "offset": 14, "state": "done"}
            return {"state": "done", "exit": 0}

    real_sleep = asyncio.sleep
    monkeypatch.setattr(sysmod.asyncio, "sleep", lambda s: real_sleep(0))
    lines: list = []
    assert asyncio.run(follow_agent_job(FlakyAgent(), "j1", lines.append, poll=0)) == 0
    assert lines == ["PLAY RECAP ok"]


def test_snapshot_carries_version_and_jobs(client):
    with client.websocket_connect("/api/ui/ws") as ws:
        snap = json.loads(ws.receive_text())
    assert "backend" in snap["version"] and snap["jobs"] == []


def test_firmware_follows_the_pinned_version(tmp_path: Path):
    """After a rollback to a commit pinning 1.0.0, OTA and flashing use 1.0.0 (review finding)."""
    from windtunnel.app import Core

    fw = tmp_path / "firmware"
    for ver in ("1.0.0", "1.1.0"):
        (fw / ver).mkdir(parents=True)
        (fw / ver / "esp32-firmware.bin").write_bytes(ver.encode())
        (fw / ver / "manifest.json").write_text(json.dumps({"version": ver, "chips": {"esp32": {
            "images": [{"role": "bootloader", "file": "esp32-firmware.bin", "offset": "0x1000"},
                       {"role": "partition-table", "file": "esp32-firmware.bin", "offset": "0x8000"},
                       {"role": "app", "file": "esp32-firmware.bin", "offset": "0x20000"}],
            "app": {"file": "esp32-firmware.bin", "size": 5, "sha256": "ab"},
            "partitions": [{"label": "prov", "offset": "0x3a0000"}]}}}))
    newest = Core(Settings(mode="hardware", data_dir=tmp_path, firmware_dir=fw), start_sim=False).firmware_info()
    pinned = Core(Settings(mode="hardware", data_dir=tmp_path, firmware_dir=fw, firmware_version="1.0.0"),
                  start_sim=False).firmware_info()
    missing = Core(Settings(mode="hardware", data_dir=tmp_path, firmware_dir=fw, firmware_version="2.0.0"),
                   start_sim=False).firmware_info()
    assert newest["version"] == "1.1.0" and pinned["version"] == "1.0.0" and missing == {}


def test_flashing_detects_the_chip_and_flashes_its_build(client, tmp_path: Path):
    """An ESP32-S3 gets the esp32s3 build at its own offsets; a chip without a build (an H2 has
    no Wi-Fi) is refused in plain words, before anything is written."""
    import time as _t

    c = client.app.state.core
    d = tmp_path / "fw" / "1.2.0"
    d.mkdir(parents=True)
    chips = {}
    for chip, boot in (("esp32", "0x1000"), ("esp32s3", "0x0")):
        for part in ("bootloader", "partitions", "firmware"):
            (d / f"{chip}-{part}.bin").write_bytes(b"x")
        chips[chip] = {"images": [{"role": "bootloader", "file": f"{chip}-bootloader.bin", "offset": boot},
                                  {"role": "partition-table", "file": f"{chip}-partitions.bin", "offset": "0x8000"},
                                  {"role": "app", "file": f"{chip}-firmware.bin", "offset": "0x20000"}],
                       "app": {"file": f"{chip}-firmware.bin", "size": 1, "sha256": "ab"},
                       "partitions": [{"label": "prov", "offset": "0x3a0000"}]}
    (d / "manifest.json").write_text(json.dumps({"version": "1.2.0", "chips": chips}))
    c.settings.firmware_dir = tmp_path / "fw"
    c._fw_cache = (0.0, {})
    calls: list = []
    detected = {"chip": "esp32s3", "name": "ESP32-S3"}

    async def fake_call(action, args=None, timeout=30.0):
        calls.append((action, args))
        if action == "serial.detect":
            return detected
        if action == "serial.flash":
            return {"job": "j1"}
        if action == "job.status":
            return {"state": "done", "exit_code": 0, "log_tail": ""}
        if action == "job.log":
            return {"text": "", "offset": 0}
        return {}

    c.agent.call = fake_call
    c.flash_images = lambda fw, chip, name, prov: [{"offset": i["offset"], "path": i["file"]} for i in fw["chips"][chip]["images"]]
    client.post("/api/auth/unlock", json={"pin": "1234"})

    def run() -> dict:
        job = client.post("/api/nodes/flash", json={"port": "/dev/ttyACM0", "name": "Test"}).json()
        for _ in range(50):
            j = client.get(f"/api/jobs/{job['id']}").json()
            if j["state"] != "running":
                return j
            _t.sleep(0.1)
        return j

    j = run()
    flash = [a for n, a in calls if n == "serial.flash"]
    assert flash and flash[0]["chip"] == "esp32s3", (j, calls)
    assert [i["offset"] for i in flash[0]["images"]] == [0x0, 0x8000, 0x20000]
    calls.clear()
    detected = {"chip": "esp32h2", "name": "ESP32-H2"}
    j = run()
    assert j["state"] == "failed" and "ESP32-H2 is not supported. It has no Wi-Fi" in str(j), j
    assert not [n for n, _ in calls if n == "serial.flash"]
    assert client.get("/api/nodes").json()["firmware"]["chips"] == ["esp32", "esp32s3"]


def test_ap_unchanged_does_not_disturb_the_nodes(client):
    c = client.app.state.core
    staged: list = []

    async def fake_wifi(*a, **k):
        staged.append(a)

    c.nodes_wifi = fake_wifi
    client.post("/api/auth/unlock", json={"pin": "1234"})
    ap = c.agent.ap
    r = client.put("/api/system/ap", json={"ssid": ap["ssid"], "psk": ap["psk"], "channel": ap["channel"]}).json()
    assert r == {"changed": False} and staged == []
    # No passphrase given: the current one is kept, so only the channel changes; the nodes are
    # told the whole network, with the passphrase they have.
    r = client.put("/api/system/ap", json={"ssid": ap["ssid"], "channel": 11}).json()
    assert r["changed"] and staged == [(ap["ssid"], "demo-passphrase")]
    assert c.agent.ap["psk"] == "demo-passphrase" and c.agent.ap["channel"] == 11
    assert client.put("/api/system/ap", json={"ssid": ap["ssid"], "psk": "short", "channel": 6}).status_code == 422


def test_node_restore_survives_a_backend_restart(tmp_path: Path):
    """The plan to give the nodes the old network back is stored, not only in memory (Codex P2)."""
    import asyncio
    import time as _t

    from windtunnel.app import Core

    async def main():
        core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
        core.schedule_node_restore("windtunnel", "oldpassphrase", _t.time() + 180)
        core.ap_restore_task.cancel()  # the backend stops here
        core2 = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
        got: list = []

        async def fake_wifi(ssid, psk):
            got.append((ssid, psk))

        core2.nodes_wifi = fake_wifi
        pending = core2.db.get_setting("ap_rollback")
        assert pending["ssid"] == "windtunnel"
        core2.schedule_node_restore(pending["ssid"], pending["psk"], _t.time() + 15)  # due now
        await asyncio.sleep(0.05)
        assert got == [("windtunnel", "oldpassphrase")] and core2.db.get_setting("ap_rollback") is None
        core2.schedule_node_restore("a", "b", _t.time() + 180)
        core2.cancel_node_restore()
        assert core2.db.get_setting("ap_rollback") is None

    asyncio.run(main())


def test_offline_node_config_is_checked_and_reported_as_saved(client):
    from windtunnel.nodes import TEMPLATES, config_hash
    from windtunnel.sim.nodes import CATALOG, CATALOG_HASH

    c = client.app.state.core
    cfg = TEMPLATES["pitot"]["config"]
    c.hub.catalog_cache[CATALOG_HASH] = CATALOG
    c.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                 ("wt-7", "Pitot", "pitot", "pitot", json.dumps(cfg), config_hash(cfg), CATALOG_HASH))
    client.post("/api/auth/unlock", json={"pin": "1234"})
    bad = client.put("/api/nodes/wt-7/config", json={"config": {"components": [{"driver": "sdp8xx"}]}})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "invalid_config"
    ok = client.put("/api/nodes/wt-7/config", json={"config": cfg}).json()
    assert ok == {"ok": True, "applied": False}
    assert client.get("/api/nodes").status_code == 200
    assert client.delete("/api/nodes/wt-7").status_code == 200
    assert not any(n["device_id"] == "wt-7" for n in client.get("/api/nodes").json()["nodes"])


def test_update_and_repair_wait_for_the_fan_to_stop(client):
    client.post("/api/auth/unlock", json={"pin": "1234"})
    client.post("/api/control/start", json={"mode": "manual"})
    for path in ("/api/system/update/install", "/api/system/repair", "/api/system/rollback"):
        r = client.post(path)
        assert r.status_code == 409 and r.json()["error"]["code"] == "tunnel_running"
    client.post("/api/control/stop")
    assert client.post("/api/system/repair").status_code == 200


def test_exact_stats_over_stored_samples(client):
    """The plots hold bucket means for older data; /api/stats gives the samples' real spread."""
    core = client.app.state.core
    from windtunnel.channels import Channel

    core.store.define(Channel("test.v", "Test", "m/s", 2, "derived", "Test"))
    t0 = 1_700_000_000_000_000
    rows = [(t0 + i * 10_000, (1.0 if i % 2 else -1.0), 0) for i in range(1000)]  # mean 0, sd 1
    cid = core.db.define_channel("test.v", "Test", "m/s", "derived")
    core.db.conn.executemany("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,?)", [(cid, *r) for r in rows])
    st = client.get("/api/stats", params={"ch": "test.v", "t0": t0, "t1": t0 + 10_000_000}).json()["stats"]["test.v"]
    assert st["n"] == 1000 and abs(st["mean"]) < 1e-9 and abs(st["sd"] - 1.0) < 1e-9
    assert st["min"] == -1.0 and st["max"] == 1.0
    # a small spread on a large offset (raw 24-bit load-cell counts) keeps its precision
    cid = core.db.define_channel("test.raw", "Raw", "", "node")
    core.db.conn.executemany("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,?)",
                             [(cid, t0 + i * 10_000, 8_000_000.0 + (1 if i % 2 else -1), 0) for i in range(1000)])
    st = client.get("/api/stats", params={"ch": "test.raw", "t0": t0, "t1": t0 + 10_000_000}).json()["stats"]["test.raw"]
    assert st["mean"] == 8_000_000.0 and abs(st["sd"] - 1.0) < 1e-9


def test_two_nodes_adopted_at_once_get_different_aliases(tmp_path):
    """Both adoptions wait for their node's config reply; they must not both take "pitot"."""
    import asyncio
    from types import SimpleNamespace

    from windtunnel.app import Core

    core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
    hub = core.hub
    for did in ("wt-00000000000b", "wt-00000000000c"):
        hub.sessions[did] = SimpleNamespace(hello={"fw": {"version": "1.0.1"}, "catalog_hash": None}, adopted=False, state={})

    async def slow_command(device_id, op, args=None, timeout=10.0):
        await asyncio.sleep(0.01)

    hub.command = slow_command  # type: ignore[method-assign]

    async def both():
        return await asyncio.gather(hub.adopt("wt-00000000000b", "Pitot 1", "pitot"),
                                    hub.adopt("wt-00000000000c", "Pitot 2", "pitot"))

    a, b = asyncio.run(both())
    assert a["alias"] != b["alias"]


def test_node_samples_a_few_seconds_ahead_are_retimed_not_dropped(tmp_path):
    """The Pi's clock stepped back a few seconds: the nodes are ahead until they sync again. Their
    samples are re-timed to the receive time, not dropped as "from the future"."""
    from types import SimpleNamespace

    from windtunnel.app import Core
    from windtunnel.clock import now_us
    from windtunnel.sim.nodes import CATALOG, CATALOG_HASH

    core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
    hub = core.hub
    did = "wt-00000000000d"
    hub.catalog_cache[CATALOG_HASH] = CATALOG
    hub.ensure_adopted(did, "Pitot", "pitot")
    core.db.execute("UPDATE nodes SET catalog_hash=? WHERE device_id=?", (CATALOG_HASH, did))
    hub._define_channels(did)
    from collections import deque

    sess = SimpleNamespace(device_id=did, adopted=True, state={}, last_seq=None, drops=0, lags=deque(maxlen=4), shift_us=0)
    key = f"{hub.alias_of(did)}.sdp.dp"
    for ahead_s in (0.5, 3.0):
        hub._ingest(sess, {"t": "data", "t0": now_us() + int(ahead_s * 1e6),
                           "ch": {"sdp.dp": {"dt": [0, 10_000], "v": [1.0, 2.0], "st": [0, 0]}}})
    assert sess.drops == 0
    assert len(core.store.range(key, 0, now_us() + 10**7)) == 4
    # A broken dt that dates a sample long before its batch would overwrite stored samples:
    # dropped and counted, the rest of the batch is kept.
    hub._ingest(sess, {"t": "data", "t0": now_us(),
                       "ch": {"sdp.dp": {"dt": [-3_600_000_000, 0], "v": [9.0, 3.0], "st": [0, 0]}}})
    assert sess.drops == 1
    assert len(core.store.range(key, 0, now_us() + 10**7)) == 5


def test_a_node_clock_behind_the_pi_is_shifted_so_its_values_stay_current(tmp_path):
    """The Pi's clock stepped forward (internet time after running on its RTC): a node two seconds
    behind until its next time sync (10 min) must not make its channels stale (hardware review)."""
    from collections import deque
    from types import SimpleNamespace

    from windtunnel.app import Core
    from windtunnel.clock import now_us
    from windtunnel.sim.nodes import CATALOG, CATALOG_HASH

    core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
    hub = core.hub
    did = "wt-00000000000e"
    hub.catalog_cache[CATALOG_HASH] = CATALOG
    hub.ensure_adopted(did, "Pitot", "pitot")
    core.db.execute("UPDATE nodes SET catalog_hash=? WHERE device_id=?", (CATALOG_HASH, did))
    hub._define_channels(did)
    key = f"{hub.alias_of(did)}.sdp.dp"
    # In sync (normal Wi-Fi latency): nothing is shifted, also not samples stamped well before the
    # batch was sent (an HX711 average: the middle of its window minus the filter delay; Codex P2).
    sess = SimpleNamespace(device_id=did, adopted=True, state={}, last_seq=None, drops=0, lags=deque(maxlen=4), shift_us=0)
    for _ in range(3):
        hub._clock_offset(sess, now_us() - 8_000)
    t0 = now_us() - 450_000
    hub._ingest(sess, {"t": "data", "t0": t0, "ch": {"sdp.dp": {"dt": [0, 100_000], "v": [1.0, 2.0], "st": [0, 0]}}})
    assert sess.shift_us == 0
    assert core.store.latest[key][0] == t0 + 100_000  # stored at its own time, not moved
    # Its state messages carry its clock, 2 s behind: its samples are shifted and stay fresh.
    sess = SimpleNamespace(device_id=did, adopted=True, state={}, last_seq=None, drops=0, lags=deque(maxlen=4), shift_us=0)
    for _ in range(3):
        hub._clock_offset(sess, now_us() - 2_000_000 - 5_000)
    assert abs(sess.shift_us - 2_000_000) < 50_000
    hub._ingest(sess, {"t": "data", "t0": now_us() - 2_000_000 - 20_000,
                       "ch": {"sdp.dp": {"dt": [0, 10_000, 20_000], "v": [1.0, 2.0, 3.0], "st": [0, 0, 0]}}})
    assert core.store.current(key) is not None  # fresh, not stale


def test_a_clock_step_moves_the_node_offsets_at_once(tmp_path):
    """A clock step on either side moves a node's offset at once, not after the 20 s window: the
    pitot node's airspeed would otherwise count as stale and stop the fan (fresh-context review)."""
    from collections import deque
    from types import SimpleNamespace

    from windtunnel.app import Core
    from windtunnel.clock import now_us

    core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
    hub = core.hub
    sess = SimpleNamespace(device_id="wt-00000000000f", lags=deque(maxlen=4), shift_us=0, sync_offset=None)
    for _ in range(4):
        hub._clock_offset(sess, now_us() - 8_000)
    assert sess.shift_us == 0
    hub.sessions = {sess.device_id: sess}
    hub.pi_clock_stepped(2_000_000)  # chrony stepped the Pi 2 s forward
    assert abs(sess.shift_us - 2_000_000) < 20_000
    hub._move_lags(sess, -2_000_000)  # the node's own time sync followed
    assert sess.shift_us == 0


def test_the_fan_cannot_start_while_an_update_runs(client):
    """The update restarts the backend, which would stop the fan again at once."""
    import asyncio
    import threading
    import time

    core = client.app.state.core
    gate = threading.Event()  # holds the (simulated) repair job until the test lets it finish
    real_call = core.agent.call

    async def slow_call(action, args=None, timeout=30.0):
        if action == "apply":
            await asyncio.to_thread(gate.wait, 5)
        return await real_call(action, args, timeout)

    core.agent.call = slow_call
    client.post("/api/auth/unlock", json={"pin": "1234"})
    assert client.post("/api/system/repair").status_code == 200
    for _ in range(100):
        if core.control.hold:
            break
        time.sleep(0.02)
    r = client.post("/api/control/start", json={"mode": "manual"})
    assert r.status_code == 409 and "Repair" in r.json()["error"]["message"]
    gate.set()
    for _ in range(200):
        if not core.control.hold:
            break
        time.sleep(0.02)
    assert core.control.hold is None


def test_export_download_streams_frames_and_every_sample(client):
    """Download to this device (no USB stick, nothing stored on the Pi) in both layouts (D43)."""
    core = client.app.state.core
    cid = core.db.define_channel("pitot.sdp.dp", "Pitot Δp", "Pa", "node")
    t0 = 1_700_000_000_000_000
    rows = [(cid, t0 + i * 2_000, float(i), 0) for i in range(500)]  # 500 Hz for 1 s
    core.db.conn.executemany("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,?)", rows)
    q = {"t0": t0, "t1": t0 + 999_000, "include_raw": True}
    frames = client.get("/api/export/download", params=q)
    assert frames.status_code == 200 and "attachment" in frames.headers["content-disposition"]
    assert len(frames.text.strip().splitlines()) == 1 + 10  # header + ten 100 ms frames
    samples = client.get("/api/export/download", params={**q, "layout": "samples"})
    lines = samples.text.strip().splitlines()
    assert lines[0].split(",")[-5:] == ["Channel", "Key", "Unit", "Value", "Status"]
    assert len(lines) == 1 + 500 and lines[1].endswith("Pitot Δp,pitot.sdp.dp,Pa,0,ok")
    assert "_samples.csv" in samples.headers["content-disposition"]
    prev = client.post("/api/export/preview", json={**q, "layout": "samples"}).json()
    assert prev["rows"] == 500 and prev["more"] is False
    # an export to the Pi's own disk is never made: POST /export needs a stick
    assert client.post("/api/export", json=q).status_code == 400


def test_export_names_the_run_of_every_row(client):
    """A range over two runs and the time between them: each row names its own run."""
    core = client.app.state.core
    cid = core.db.define_channel("test.r", "R", "", "node")
    t0 = 1_700_000_000_000_000
    core.db.conn.executemany("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,?)",
                             [(cid, t0 + i * 100_000, float(i), 0) for i in range(30)])  # 3 s at 10 Hz
    core.db.conn.executemany("INSERT INTO runs(name, t0, t1) VALUES(?,?,?)",
                             [("First", t0, t0 + 950_000), ("Second", t0 + 2_000_000, t0 + 2_950_000)])
    q = {"t0": t0, "t1": t0 + 3_000_000, "include_raw": True}
    for layout in ("frames", "samples"):
        header, *lines = client.get("/api/export/download", params={**q, "layout": layout}).text.strip().splitlines()
        col = header.split(",").index("Run")
        runs = [line.split(",")[col] for line in lines]
        assert runs[:10] == ["First"] * 10 and runs[10:20] == [""] * 10 and runs[20:] == ["Second"] * 10, layout
    # A run saved inside another (overlapping): a range names the inner one where it applies,
    # and exporting the inner run names it on every row, not the run around it.
    core.db.conn.execute("INSERT INTO runs(name, t0, t1) VALUES(?,?,?)", ("Inner", t0 + 300_000, t0 + 550_000))
    inner = core.db.read("SELECT id FROM runs WHERE name='Inner'")[0][0]
    header, *lines = client.get("/api/export/download", params={**q, "layout": "frames"}).text.strip().splitlines()
    col = header.split(",").index("Run")
    runs = [line.split(",")[col] for line in lines]
    assert runs[:10] == ["First"] * 3 + ["Inner"] * 3 + ["First"] * 4
    header, *lines = client.get("/api/export/download", params={"run_id": inner, "include_raw": True}).text.strip().splitlines()
    assert {line.split(",")[header.split(",").index("Run")] for line in lines} == {"Inner"}


def test_every_sample_export_keeps_full_precision(client):
    """Raw 24-bit counts must not be rounded to 6 digits (6000001 is not 6e+06)."""
    core = client.app.state.core
    cid = core.db.define_channel("wing.hx.raw", "Wing raw", "", "node")
    t0 = 1_700_000_000_000_000
    vals = [6000001.0, 6000002.0, 0.1, -12.345678901, 1e-7]
    core.db.conn.executemany("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,?)",
                             [(cid, t0 + i * 1_000, v, 0) for i, v in enumerate(vals)])
    q = {"t0": t0, "t1": t0 + 10_000, "include_raw": True, "layout": "samples"}
    cells = [line.split(",")[-2] for line in client.get("/api/export/download", params=q).text.strip().splitlines()[1:]]
    assert cells == ["6000001", "6000002", "0.1", "-12.345678901", "1e-07"]
    assert [float(c) for c in cells] == vals


def test_an_update_still_running_after_a_restart_is_followed_again(tmp_path):
    """An update restarts the backend near its end. The new backend finds the agent's job still
    running, follows it to the end (log and result reach the screens), holds the fan meanwhile,
    and then says how it ended (last_job) and checks for updates again."""
    import asyncio

    from windtunnel.app import Core

    async def main() -> None:
        core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
        core.agent._job("update", "Update", ["$ windtunnel update", "TASK [app]", "✓ Done"])
        await core.resume_system_job()
        job = next(j for j in core.jobs.jobs.values() if j.kind == "update.install")
        assert core.control.hold and core.flags["last_job"] is None
        for _ in range(100):
            await asyncio.sleep(0.1)
            if job.state != "running":
                break
        assert job.state == "done" and "TASK [app]" in job.log
        assert core.control.hold is None
        assert core.flags["last_job"]["state"] == "done" and core.flags["last_job"]["title"] == "Install update"
        jid = core.flags["last_job"]["agent_job"]
        assert jid
        for _ in range(50):  # the check runs in the background, after the job is reported done
            if core.flags["update"]:
                break
            await asyncio.sleep(0.05)
        assert core.flags["update"]["behind"] == 0  # checked again: up to date
        # a later restart finds it finished: only how it ended is kept
        core2 = Core(Settings(mode="dev", data_dir=tmp_path / "b", port=8765), start_sim=False)
        core2.agent = core.agent
        core.agent.simulates = lambda group: False
        core2.hold_until_resumed()
        check = core.agent.call

        async def slow_check(action: str, args: dict | None = None, timeout: float = 30.0):
            if action == "update.check":  # the fan is free while the (slow) check runs
                assert core2.control.hold is None
            return await check(action, args, timeout)

        core.agent.call = slow_check
        await core2.resume_system_job()
        # ended just before: picked up with its whole log (so a failure can be read), and how it ended
        job2 = next(j for j in core2.jobs.jobs.values() if j.kind == "update.install")
        for _ in range(50):
            if job2.state != "running" and core2.flags["update"]:
                break
            await asyncio.sleep(0.05)
        assert job2.state == "done" and "TASK [app]" in job2.log and core2.control.hold is None
        assert core2.flags["last_job"]["agent_job"] == jid  # the same id: a dismissal on a screen still applies
        assert core2.flags["last_job"]["finished"] <= core.flags["last_job"]["finished"] + 1  # when it really ended
        assert core2.flags["update"]["behind"] == 0  # an update that ended just before: checked again too
        # long ago: only how it ended, no job
        core3 = Core(Settings(mode="dev", data_dir=tmp_path / "c", port=8765), start_sim=False)
        core3.agent = core.agent
        core.agent.jobs[jid]["created"] -= 7 * 3600
        await core3.resume_system_job()
        assert not core3.jobs.jobs and core3.flags["last_job"]["agent_job"] == jid

    asyncio.run(main())


def test_a_finished_job_s_long_log_is_read_to_its_end():
    """The agent sends a log in chunks; a job already over is read to the last line, where the
    error usually is."""
    import asyncio

    from windtunnel.system import follow_agent_job

    text = "".join(f"line {i}\n" for i in range(100)) + "Error: the last line\n"

    class Agent:
        async def call(self, action: str, args: dict) -> dict:
            if action == "job.log":
                start = args["offset"]
                chunk = text[start:start + 64]  # small chunks, as LOG_CHUNK is for big logs
                return {"text": chunk, "offset": start + len(chunk)}
            return {"state": "failed", "exit": 2}

    lines: list[str] = []
    code = asyncio.run(follow_agent_job(Agent(), "j", lines.append, poll=0))
    assert code == 2 and lines[-1] == "Error: the last line" and len(lines) == 101


def test_the_fan_waits_at_startup_until_a_running_update_is_known(tmp_path):
    """The agent may answer late after a restart: the fan cannot start before the backend knows
    whether an update still runs (else it could start in the middle of one)."""
    import asyncio

    from windtunnel.app import Core

    async def main() -> None:
        core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
        core.agent.simulates = lambda group: False  # as with the real agent
        core.hold_until_resumed()
        with pytest.raises(ValueError, match="update still running"):
            core.control.start("manual")
        await core.resume_system_job()  # no job: the fan is free again
        assert core.control.hold is None
        # an update still running: its own hold takes over, no gap in between
        core.hold_until_resumed()
        core.agent._job("update", "Update", ["$ windtunnel update", "✓ Done"])
        await core.resume_system_job()
        assert core.control.hold and "Install update" in core.control.hold

    asyncio.run(main())


def test_zeroing_and_repair_do_not_clear_each_others_hold(client):
    core = client.app.state.core
    client.post("/api/auth/unlock", json={"pin": "1234"})
    core.control.hold = "Zeroing the airspeed"
    r = client.post("/api/system/repair")
    assert r.status_code == 409 and r.json()["error"]["code"] == "busy"
    core.control.hold = None


def test_export_range_must_not_end_before_it_starts(client):
    assert client.get("/api/export/download", params={"t0": 2_000_000, "t1": 1_000_000}).status_code == 400


def test_after_mains_off_an_open_run_ends_at_the_last_sample_and_a_clock_before_it_is_wrong(tmp_path):
    """Mains switched off at the end of a session (hardware review): the open run must not span the
    downtime; a clock that comes back earlier than the stored data is reported as wrong."""
    from windtunnel.app import Core
    from windtunnel.clock import US, now_us
    from windtunnel.db import Database

    db = Database(tmp_path / "windtunnel.db")
    cid = db.define_channel("airspeed", "Airspeed", "m/s", "derived")
    last = now_us() - 3600 * US  # recording stopped an hour ago
    db.execute("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,0)", (cid, last, 5.0))
    db.execute("INSERT INTO runs(name,t0) VALUES('lecture',?)", (last - 600 * US,))
    core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
    run = core.db.query("SELECT t1 FROM runs")[0]
    assert run["t1"] == last and core.clock_ok()
    # The same database with a stored sample from tomorrow: the clock is behind it.
    db.execute("INSERT INTO samples(channel_id,t,v,st) VALUES(?,?,?,0)", (cid, now_us() + 86_400 * US, 5.0))
    assert not Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False).clock_ok()


def test_a_template_for_another_chip_comes_as_a_draft_without_pins(tmp_path):
    """The tunnel's templates use pins of a classic ESP32 (WROOM-32). On an ESP32-S3 the node
    starts empty and the template's components come back without pins, for Configure; the node
    keeps the template's alias, so its channels are pitot.sdp.dp as the airspeed expects."""
    import asyncio
    from types import SimpleNamespace

    from windtunnel.app import Core

    core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
    hub = core.hub
    did = "wt-0000000000s3"
    hub.sessions[did] = SimpleNamespace(hello={"fw": {"version": "1.0.5"}, "hw": {"chip": "esp32s3"}}, adopted=False, state={},
                                      ws=SimpleNamespace(client=None), ota=None, config_error=None, config_warnings=[], drops=0, shift_us=0)
    sent: list = []

    async def command(device_id, op, args=None, timeout=5.0):
        sent.append((op, args))
        return {}

    hub.command = command
    res = asyncio.run(hub.adopt(did, "Pitot", "pitot"))
    assert sent == [("config.set", {"config": {"schema": 1, "batch_ms": 100, "components": [], "name": "Pitot"}})]
    assert [(d["id"], d["driver"], d["pins"]) for d in res["draft"]] == [("i2c0", "i2c_bus", {}), ("sdp", "sdp8xx", {})]
    assert res["draft"][1]["uses"] == {"bus": "i2c0"} and res["draft"][1]["params"]["address"] == 38
    row = hub.node_rows()[did]
    assert (res["alias"], row["alias"], row["template"]) == ("pitot", "pitot", "pitot")
    # Kept until a configuration is sent: closing Configure does not lose it.
    summ = next(n for n in hub.summary() if n["device_id"] == did)
    assert summ["draft"]["title"] == "Pitot node" and summ["draft"]["components"] == res["draft"]
    comps = [{**res["draft"][0], "pins": {"sda": 8, "scl": 9}}, res["draft"][1]]
    asyncio.run(hub.set_config(did, {"schema": 1, "batch_ms": 100, "components": comps}))
    assert next(n for n in hub.summary() if n["device_id"] == did)["draft"] is None
    # On the chip it was made for, it is applied as it is.
    did2 = "wt-00000000esp1"
    hub.sessions[did2] = SimpleNamespace(hello={"fw": {"version": "1.0.5"}, "hw": {"chip": "esp32"}}, adopted=False, state={})
    res2 = asyncio.run(hub.adopt(did2, "Balance", "balance"))
    assert res2["draft"] is None and len(sent[-1][1]["config"]["components"]) == 3


def test_a_nodes_configuration_is_saved_as_a_template_and_deleted(client):
    """Configure → Save as template: the components with the node's chip and its alias without
    the number; a second save under the same name asks first; only saved ones can be deleted."""
    c = client.app.state.core
    comps = [{"id": "aoa", "driver": "servo_pwm", "pins": {"signal": 4}, "params": {"min_us": 1000}}]
    c.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,info) VALUES(?,?,?,?,?,?,?)",
                 ("wt-abc", "Servo 2", "aoa2", "empty", json.dumps({"schema": 1, "batch_ms": 100, "components": comps}),
                  "", json.dumps({"hw": {"chip": "esp32s3"}})))
    body = {"device_id": "wt-abc", "title": "AoA servo (S3)", "components": comps}
    assert client.post("/api/node-templates", json=body).status_code == 403
    client.post("/api/auth/unlock", json={"pin": "1234"})
    assert client.post("/api/node-templates", json=body).json() == {"key": "my-aoa-servo-s3"}
    tpl = client.get("/api/nodes").json()["templates"]["my-aoa-servo-s3"]
    assert tpl == {"title": "AoA servo (S3)", "chips": ["esp32s3"], "user": True}
    saved = c.db.get_setting("node_templates")["my-aoa-servo-s3"]
    assert saved["alias"] == "aoa" and saved["config"]["components"] == comps
    again = client.post("/api/node-templates", json=body)
    assert again.status_code == 409 and again.json()["error"]["code"] == "exists"
    assert client.post("/api/node-templates", json={**body, "replace": True}).status_code == 200
    bad = client.post("/api/node-templates", json={**body, "title": "Bad", "components": [comps[0], comps[0]]})
    assert bad.status_code == 400 and "used twice" in bad.json()["error"]["message"]
    assert client.delete("/api/node-templates/pitot").status_code == 400  # built in
    assert client.delete("/api/node-templates/my-aoa-servo-s3").json() == {"deleted": "my-aoa-servo-s3"}
    assert "my-aoa-servo-s3" not in client.get("/api/nodes").json()["templates"]


def test_a_nodes_hardware_report_is_cleaned_before_use():
    """hw comes from the device (a device that is not our firmware may send anything): only a
    known chip name and a well-formed pin list get through; anything else is None, so the node
    list, the adopt check and the setup screen cannot fail on it (fresh-context review)."""
    from windtunnel.nodes import _clean_hello

    # the shape of hw.pins (firmware board::pin_map_json)
    PINS_EXAMPLE = {"input": [4, 34], "output": [4], "io": [4], "analog": [34], "notes": [{"pins": [4], "text": "is a strapping pin"}]}

    good = _clean_hello({"fw": {}, "hw": {"chip": "esp32s3", "pins": PINS_EXAMPLE, "board": "x"}})["hw"]
    assert good == {"chip": "esp32s3", "pins": PINS_EXAMPLE}
    for hw in ("esp32", {"chip": 5}, {"chip": "esp8266"}, {"chip": "esp32; x"}, None, []):
        assert _clean_hello({"fw": {}, "hw": hw})["hw"] == {"chip": None, "pins": None}, hw
    for pins in ({"input": [1]}, {**PINS_EXAMPLE, "io": [64]}, {**PINS_EXAMPLE, "analog": [True]},
                 {**PINS_EXAMPLE, "notes": [{"pins": [1], "text": 3}]}, "x"):
        assert _clean_hello({"fw": {}, "hw": {"chip": "esp32", "pins": pins}})["hw"]["pins"] is None, pins


def test_a_demo_uses_the_real_agent_for_updates_and_simulates_what_the_machine_lacks(tmp_path):
    """In a demo the real agent does updates, repair and rollback (and their jobs); USB sticks, the
    access point, the uplink, the clock and power are simulated, flashing too unless real nodes
    are tried. Before, one switch made either everything real (then "insert a stick" was refused)
    or everything simulated (then updates did nothing)."""
    import asyncio

    from windtunnel.system import DemoAgent, SimulatedAgent

    class Real:
        def __init__(self) -> None:
            self.calls: list[str] = []

        def simulates(self, group: str) -> bool:
            return False

        async def call(self, action, args=None, timeout=30.0):
            self.calls.append(action)
            return {"jobs": [{"job": "real-1"}]} if action == "job.list" else {"job": "real-1"}

    async def main() -> None:
        real, sim = Real(), SimulatedAgent(tmp_path)
        agent = DemoAgent(real, sim, ["usb", "ap", "uplink", "time", "system", "serial"])  # type: ignore[arg-type]
        await agent.call("update.install")
        await agent.call("job.status", {"job": "real-1"})
        await agent.call("usb.simulate_insert")
        await agent.call("ap.get")
        flash = await agent.call("serial.flash", {"port": "/dev/ttyUSB0", "chip": "esp32", "images": []})
        await agent.call("job.status", {"job": flash["job"]})  # the simulated job, from the simulated agent
        listed = await agent.call("job.list")
        assert real.calls == ["update.install", "job.status", "job.list"]
        assert {j["job"] for j in listed["jobs"]} == {"real-1", flash["job"]}
        assert agent.simulates("usb") and not agent.simulates("update")
        real_nodes = DemoAgent(real, sim, ["usb", "ap", "uplink", "time", "system"])  # type: ignore[arg-type]
        await real_nodes.call("serial.list")
        assert real.calls[-1] == "serial.list"

    asyncio.run(main())


def test_a_browser_gets_the_chips_images_to_flash_a_node_itself(client, tmp_path: Path):
    """Flashing from a laptop (Web Serial, D54): the browser found an ESP32-C3 and gets the C3 build,
    the settings area cleared, and a fresh provisioning image; with the admin PIN only, since that
    image holds the network passphrase and the node token. A chip without a build is refused."""
    import base64

    c = client.app.state.core
    d = tmp_path / "fw" / "1.2.0"
    d.mkdir(parents=True)
    chips = {}
    for chip, boot in (("esp32", "0x1000"), ("esp32c3", "0x0")):
        for part in ("bootloader", "partitions", "firmware"):
            (d / f"{chip}-{part}.bin").write_bytes(f"{chip}-{part}".encode())
        chips[chip] = {"images": [{"role": "bootloader", "file": f"{chip}-bootloader.bin", "offset": boot},
                                  {"role": "partition-table", "file": f"{chip}-partitions.bin", "offset": "0x8000"},
                                  {"role": "app", "file": f"{chip}-firmware.bin", "offset": "0x20000"}],
                       "app": {"file": f"{chip}-firmware.bin", "size": 1, "sha256": "ab"},
                       "partitions": [{"label": "prov", "offset": "0x3a0000"}]}
    (d / "manifest.json").write_text(json.dumps({"version": "1.2.0", "chips": chips}))
    c.settings.firmware_dir = tmp_path / "fw"
    c._fw_cache = (0.0, {})
    assert client.post("/api/nodes/flash-images", json={"chip": "esp32c3"}).status_code == 403  # locked
    client.post("/api/auth/unlock", json={"pin": "1234"})
    r = client.post("/api/nodes/flash-images", json={"chip": "esp32c3", "name": "Bench"}).json()
    got = {i["offset"]: base64.b64decode(i["data"]) for i in r["images"]}
    assert got[0x0] == b"esp32c3-bootloader" and got[0x20000] == b"esp32c3-firmware"
    assert got[0x9000] == b"\xff" * 0x6000  # the node's settings area, cleared
    assert len(got[0x3A0000]) == 0x6000 and b"windtunnel" in got[0x3A0000]  # provisioning: the network
    assert not list((c.settings.data_dir / "provisioning").glob("*"))  # not left on the disk
    bad = client.post("/api/nodes/flash-images", json={"chip": "esp32h2"})
    assert bad.status_code == 409 and "ESP32-H2" in bad.json()["error"]["message"]
    assert client.post("/api/nodes/flash-images", json={"chip": "esp32; x"}).status_code == 422


def test_the_backend_serves_http_and_https_together_and_stops_both(tmp_path: Path):
    """D54: the same app on HTTP and HTTPS in one process; the app starts once, before HTTPS takes
    requests, and a stop of the main server (SIGTERM from systemd) stops the HTTPS one too."""
    import asyncio
    import socket
    import ssl
    import subprocess

    import httpx

    from windtunnel.app import create_app
    from windtunnel.cli import make_servers, run_servers

    cert, key = tmp_path / "cert.pem", tmp_path / "key.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
                    "-keyout", str(key), "-out", str(cert), "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
                   check=True, capture_output=True)

    def free_port() -> int:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]

    settings = Settings(mode="dev", data_dir=tmp_path / "d", host="127.0.0.1", port=free_port(), https_port=free_port(),
                        tls_cert=cert, tls_key=key)
    main_server, https_server = make_servers(settings, create_app(settings), log_level="warning")
    assert https_server is not None

    async def main() -> None:
        task = asyncio.create_task(run_servers(main_server, https_server))
        ctx = ssl.create_default_context(cafile=str(cert))
        async with httpx.AsyncClient(verify=ctx, trust_env=False) as client:
            for _ in range(100):
                try:
                    r1 = await client.get(f"http://127.0.0.1:{settings.port}/api/system")
                    r2 = await client.get(f"https://localhost:{settings.https_port}/api/system")
                    break
                except httpx.TransportError:
                    await asyncio.sleep(0.1)
            else:
                raise AssertionError("the servers did not come up")
        assert r1.status_code == r2.status_code == 200 and r2.json()["https_port"] == settings.https_port
        assert main_server.config.app.state.core.https_up  # type: ignore[attr-defined]
        main_server.handle_exit(15, None)  # what SIGTERM does
        assert https_server.should_exit
        main_server._captured_signals.clear()  # uvicorn would send it to this process again at the end
        await asyncio.wait_for(task, 15)

    asyncio.run(main())


def test_https_that_cannot_start_leaves_http_running(tmp_path: Path):
    """Port 443 taken (another web server on a laptop) or a bad key: HTTPS fails on its own, logged,
    and HTTP with the touchscreen keeps running; the screens get no https:// link (review)."""
    import asyncio
    import socket

    import httpx

    from windtunnel.app import create_app
    from windtunnel.cli import make_servers, run_servers

    cert, key = tmp_path / "cert.pem", tmp_path / "key.pem"
    cert.write_text("not a certificate")
    key.write_text("not a key")
    with socket.socket() as taken, socket.socket() as free:
        taken.bind(("127.0.0.1", 0))
        taken.listen()
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
        free.close()
        for bad_tls in (True, False):
            if not bad_tls:  # a good certificate, but the port is taken
                import subprocess
                subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
                                "-days", "1", "-keyout", str(key), "-out", str(cert), "-subj", "/CN=localhost"],
                               check=True, capture_output=True)
            settings = Settings(mode="dev", data_dir=tmp_path / f"d{bad_tls}", host="127.0.0.1", port=port,
                                https_port=taken.getsockname()[1], tls_cert=cert, tls_key=key)
            main_server, https_server = make_servers(settings, create_app(settings), log_level="critical")

            async def main() -> None:
                task = asyncio.create_task(run_servers(main_server, https_server))  # noqa: B023
                async with httpx.AsyncClient(trust_env=False) as client:
                    for _ in range(100):
                        await asyncio.sleep(0.1)
                        try:
                            r = await client.get(f"http://127.0.0.1:{port}/api/system")  # noqa: B023
                        except httpx.TransportError:
                            continue
                        if main_server.companion_task and main_server.companion_task.done():  # noqa: B023
                            break
                    else:
                        raise AssertionError("HTTPS neither failed nor HTTP answered")
                assert not task.done() and r.status_code == 200 and r.json()["https_port"] is None
                main_server.should_exit = True  # noqa: B023
                await asyncio.wait_for(task, 15)

            asyncio.run(main())


def test_the_air_density_takes_its_inputs_from_chosen_channels(client):
    """Channel setup (D60): a pressure channel (any pressure unit) and a humidity channel in %
    replace the typed-in pressure and dry air while they report plausible values; wrong units,
    output echoes and computed channels are refused; without the PIN nothing can be chosen."""
    from windtunnel.channels import Channel, now_us
    from windtunnel.physics import air_density

    c = client.app.state.core
    for key, unit in (("room.env.pressure", "hPa"), ("room.env.humidity", "%"), ("room.env.temp", "°C"),
                      ("model.rod.angle", "°"), ("light.strip.duty_cmd", "%")):
        c.store.define(Channel(key, key, unit, kind="node", max_age_ms=5000))
    t = now_us()
    c.store.add("room.env.pressure", [(t, 1003.0, 0)])
    c.store.add("room.env.humidity", [(t, 60.0, 0)])
    put = lambda what, key: client.put(f"/api/setup/sources/{what}", json={"key": key})  # noqa: E731
    assert put("pressure", "room.env.pressure").status_code == 403
    client.post("/api/auth/unlock", json={"pin": "1234"})
    assert c.deriver.ambient() == (975.0, None)  # typed in, dry air
    r = put("pressure", "room.env.pressure")
    assert r.status_code == 200 and r.json()["sources"]["pressure"] == "room.env.pressure"
    put("humidity", "room.env.humidity")
    assert c.deriver.ambient() == (1003.0, 60.0)
    assert c.deriver.constant_env()["p_amb"] == 1003.0  # formulas use the measured pressure too
    # A ratio from a value in %: "no unit" chosen stays no unit; not given, the unit is worked out (Codex P2).
    f = lambda name, unit: client.post("/api/formulas", json={  # noqa: E731
        "name": name, "label": name, "unit": unit, "expression": "room.env.humidity / 100", "digits": 3})
    rows = {r["key"]: r for r in f("rh_ratio", "").json()["formulas"]}
    assert rows["rh_ratio"]["unit"] == ""
    rows = {r["key"]: r for r in f("rh_auto", None).json()["formulas"]}
    assert rows["rh_auto"]["unit"] == "%"
    assert air_density(*c.deriver.ambient()[:1], 20, c.deriver.ambient()[1]) < air_density(1003.0, 20)
    bad = put("pressure", "room.env.temp")
    assert bad.status_code == 400 and "needs a channel in hPa" in bad.json()["error"]["message"]
    assert put("pressure", "airspeed").status_code == 400  # computed, not a sensor
    assert put("wind", None).status_code == 400
    # A run keeps the air the density used, beside the typed-in pressure (and, D62, the
    # temperature: typed in here, as no sensor is chosen for it).
    assert c.deriver.run_constants()["air"] == {"p_amb": 1003.0, "t_air": 20.0, "humidity": 60.0}
    assert c.deriver.run_constants()["p_amb"] == 975.0
    # A garbled reading is not used: the typed-in pressure instead (it would make the density 0).
    c.store.add("room.env.pressure", [(t + 1, 0.0, 0)])
    assert c.deriver.ambient()[0] == 975.0
    # The measured model angle is a use of the tunnel; an output's echo cannot be it.
    role = lambda r, key: client.put(f"/api/setup/roles/{r}", json={"key": key})  # noqa: E731
    assert role("aoa", "model.rod.angle").status_code == 200
    assert role("aoa", "light.strip.duty_cmd").status_code == 400
    assert role("airspeed", None).status_code == 400  # the controller always has one
    # A sensor that stops reporting: the typed-in pressure and dry air again.
    c.store.latest["room.env.pressure"] = (t - 60_000_000, 1003.0, 0)
    c.store.latest["room.env.humidity"] = (t - 60_000_000, 60.0, 0)
    assert c.deriver.ambient() == (975.0, None)
    setup = client.get("/api/state").json()["setup"]
    assert setup["sources"]["pressure"] == "room.env.pressure" and setup["roles"]["aoa"] == "model.rod.angle"
    assert c.db.get_setting("roles")["aoa"] == "model.rod.angle"


def test_a_scaled_sensor_can_feed_the_airspeed_and_the_controller_follows_its_role(client):
    """D60: a voltage scaled to Pa ((U − U0) · k) becomes the pitot pressure; the airspeed follows;
    the fan controller holds the channel chosen as its airspeed."""
    from windtunnel.channels import Channel, now_us
    from windtunnel.formula import FormulaError

    c = client.app.state.core
    c.store.define(Channel("tap.ads.mv", "tap", "mV", kind="node", max_age_ms=5000))
    client.post("/api/auth/unlock", json={"pin": "1234"})
    body = {"name": "tap_p", "label": "Pressure tap", "input": "tap.ads.mv", "x0": 500.0, "k": 0.75, "unit": "Pa"}
    r = client.post("/api/setup/scaled", json=body)
    assert r.status_code == 200, r.json()
    key = r.json()["key"]
    c.store.add("tap.ads.mv", [(now_us(), 633.33, 0)])
    assert abs(c.store.value(key) - 100.0) < 0.01  # (633.33 − 500) · 0.75 Pa
    assert client.put("/api/setup/sources/dp", json={"key": key}).status_code == 200
    c.store.add("tap.ads.mv", [(now_us(), 633.33, 0)])
    q = c.deriver.air_cal.dp(99.9975)  # the pitot calibration applies to whichever sensor it is
    assert abs(c.store.value("q") - q) < 1e-6 and abs(c.store.value("airspeed") - (2 * q / c.store.value("rho")) ** 0.5) < 1e-6
    # In use: it cannot be deleted; a zero is taken from its last readings.
    assert client.delete(f"/api/setup/scaled/{key}").status_code == 400
    # Its zero is the airspeed's zero while it gives the pitot pressure (Codex P2).
    assert client.post(f"/api/setup/scaled/{key}/zero").json()["error"]["code"] == "pitot_zero"
    with pytest.raises(FormulaError, match="Zero airspeed"):
        c.deriver.zero_scaled(key)
    # While the controller holds an airspeed made from it, it cannot change (review finding).
    c.control.mode = "airspeed"
    try:
        assert client.post(f"/api/setup/scaled/{key}/zero").status_code == 409  # the fan is running
        assert client.put(f"/api/setup/scaled/{key}", json={**body, "x0": 0.0}).status_code == 400
        assert client.put("/api/setup/sources/dp", json={"key": "pitot.sdp.dp"}).status_code == 400
    finally:
        c.control.mode = "stopped"
    # Its unit must still fit the pitot pressure; the controller's own setpoint is no airspeed.
    assert "needs a channel in Pa" in client.put(f"/api/setup/scaled/{key}", json={**body, "unit": "mV"}).json()["error"]["message"]
    assert client.put("/api/setup/roles/airspeed", json={"key": "control.setpoint"}).status_code == 400
    # A calibration made with another pitot sensor asks to calibrate again.
    assert client.get("/api/setup").json()["recalibrate"]["airspeed"] is True
    # A formula in m/s can be the airspeed the controller holds.
    r = client.post("/api/formulas", json={"name": "v_alt", "label": "Airspeed 2", "unit": None, "expression": "sqrt(2 * q / rho)", "digits": 2})
    assert r.status_code == 200 and r.json()["key"] == "v_alt"
    assert [f for f in r.json()["formulas"] if f["key"] == "v_alt"][0]["unit"] == "m/s"  # worked out
    assert client.put("/api/setup/roles/airspeed", json={"key": "v_alt"}).status_code == 200
    assert c.control.airspeed_key() == "v_alt"
    assert client.put("/api/setup/roles/airspeed", json={"key": "q"}).status_code == 400  # Pa is not a speed
    # A formula's composed unit means the same to the formulas that use it (Codex P2).
    r = client.post("/api/formulas", json={"name": "v2", "label": "v²", "unit": None, "expression": "q / (0.5 * rho)", "digits": 1})
    assert [f for f in r.json()["formulas"] if f["key"] == "v2"][0]["unit"] == "m^2·s^-2"
    assert client.post("/api/formulas/test", json={"expression": "sqrt(v2)"}).json()["unit"] == "m/s"
    # Parts of plain numbers count as the number they give (Codex P2).
    t = lambda e: client.post("/api/formulas/test", json={"expression": e}).json()  # noqa: E731
    assert t("(q / rho) ^ (1/2)")["unit"] == "m/s" and t("q + (2 * 3)")["unit"] == "Pa"
    assert t("q * sqrt(4)")["unit"] == "Pa" and t("(2 + 3) * q")["unit"] == "Pa"
    assert t("degrees(pi / 2) * 2")["unit"] == "°" and t("degrees(pi / 2) + 1")["unit"] == "°"  # (Codex P2)
    # A plain number as a bound is in the value's unit (Codex P2); different quantities still are not.
    assert t("sqrt(2 * max(q, 0) / rho)")["unit"] == "m/s" and t("min(airspeed, 30)")["unit"] == "m/s"
    assert t("max(1, 2)")["unit"] == "" and not t("max(q, airspeed)")["ok"]
    r = client.post("/api/formulas/test", json={"expression": "q * (-1) ^ 0.5"})  # no real value: no crash (Codex P2)
    assert r.status_code == 200 and r.json()["unit"] == "Pa"
    # A ratio of different scales (hPa / Pa) is saved in the unit worked out (Codex P2).
    assert t("p_amb / q")["unit"] == "100 1"
    r = client.post("/api/formulas", json={"name": "pq", "label": "pq", "unit": None, "expression": "p_amb / q", "digits": 1})
    assert r.status_code == 200, r.json()
    assert t("pq * 2")["unit"] == "100 1"
    assert t("(p_amb / q) ^ 0.5")["unit"] == t("sqrt(p_amb / q)")["unit"] == "10 1"  # (Codex P2)
    assert t("(p_amb / q) ^ 2")["unit"] == "10000 1" and t("(p_amb / q) ^ (q / q)")["unit"] is None
    # Fractional powers stay exact through a saved formula (Codex P2).
    r = client.post("/api/formulas", json={"name": "qroot", "label": "qroot", "unit": None, "expression": "q ^ (1/3)", "digits": 1})
    assert r.status_code == 200, r.json()
    assert [f for f in r.json()["formulas"] if f["key"] == "qroot"][0]["unit"] == "kg^1/3·m^-1/3·s^-2/3"
    assert t("qroot ^ 3")["unit"] == "Pa"
    for e in ("p_amb ^ 200", "q ^ 1e999"):  # an answer, not a crash (Codex P2)
        r = client.post("/api/formulas/test", json={"expression": e})
        assert r.status_code == 200 and r.json()["ok"] is False, r.json()
    # A long worked-out unit can be saved as it is sent by the editor (Codex P2).
    long_unit = t("q * rho * tap.ads.mv")["unit"]
    assert len(long_unit) > 20
    r = client.post("/api/formulas", json={"name": "qrv", "label": "qrv", "unit": long_unit, "expression": "q * rho * tap.ads.mv", "digits": 1})
    assert r.status_code == 200, r.json()
    # A speed in km/h is not taken as the controller's m/s (Codex P1): refused, and converted anyway.
    r = client.post("/api/formulas", json={"name": "v_kmh", "label": "km/h", "unit": "km/h", "expression": "v_alt * 3.6", "digits": 1})
    assert r.status_code == 200, r.json()
    assert client.put("/api/setup/roles/airspeed", json={"key": "v_kmh"}).status_code == 400
    c.deriver.roles["airspeed"] = "v_kmh"
    c.store.add("v_kmh", [(now_us(), 36.0, 0)])
    assert abs(c.control.airspeed_now() - 10.0) < 1e-9
    c.deriver.roles["airspeed"] = "v_alt"
    assert client.delete("/api/formulas/v_alt").status_code == 400  # the controller uses it
    # Holding v_alt (sqrt(2 q / rho)): no pressure sensor can be chosen for the density, also
    # where there was none before (Codex P1).
    c.store.define(Channel("room.env.pressure", "Room pressure", "hPa", kind="node", max_age_ms=5000))
    assert c.deriver.sources["pressure"] is None
    c.control.mode = "airspeed"
    try:
        assert client.put("/api/setup/sources/pressure", json={"key": "room.env.pressure"}).status_code == 400
    finally:
        c.control.mode = "stopped"
    assert client.put("/api/setup/sources/pressure", json={"key": "room.env.pressure"}).status_code == 200
    # A calibration remembers the scaled sensor's input and scaling: another zero or input asks to
    # calibrate again (Codex P2).
    c.deriver.save_calibration("airspeed", {"calibrated": "test"}, fitted=True)
    assert client.get("/api/setup").json()["recalibrate"]["airspeed"] is False
    assert client.put(f"/api/setup/scaled/{key}", json={**body, "x0": 510.0}).status_code == 200
    assert client.get("/api/setup").json()["recalibrate"]["airspeed"] is True
    # A zero keeps the sensor the curve was made with, and so the warning (Codex P2).
    from dataclasses import asdict

    c.deriver.save_calibration("airspeed", {**asdict(c.deriver.air_cal), "zero_offset": 1.0}, fitted=False)
    assert client.get("/api/setup").json()["recalibrate"]["airspeed"] is True
    c.deriver.save_calibration("airspeed", {"calibrated": "test"}, fitted=True)
    c.store.define(Channel("tap2.ads.mv", "tap 2", "mV", kind="node", max_age_ms=5000))
    assert client.put(f"/api/setup/scaled/{key}", json={**body, "input": "tap2.ads.mv"}).status_code == 200
    assert client.get("/api/setup").json()["recalibrate"]["airspeed"] is True
    # Holding an airspeed made from the lift, the balance cells cannot change (Codex P1).
    r = client.post("/api/formulas", json={"name": "v_lift", "label": "From lift", "unit": "m/s",
                                           "expression": "sqrt(abs(lift) / (rho * area))", "digits": 2})
    assert r.status_code == 200, r.json()
    assert client.put("/api/setup/roles/airspeed", json={"key": "v_lift"}).status_code == 200
    setup = c.deriver.balance.to_dict()
    for cell in setup["cells"]:
        c.store.define(Channel(cell["channel"], cell["channel"], "", kind="node", max_age_ms=5000))
    setup["cells"][0]["channel"], setup["cells"][1]["channel"] = setup["cells"][1]["channel"], setup["cells"][0]["channel"]
    c.control.mode = "airspeed"
    try:
        r = client.put("/api/balance", json={"setup": setup})
        assert r.status_code == 409 and r.json()["error"]["code"] == "holding"
    finally:
        c.control.mode = "stopped"
    assert client.put("/api/balance", json={"setup": setup}).status_code == 200
    # Holding an airspeed made from p_amb, the scaled sensor that measures it cannot change (Codex P1).
    pbody = {"name": "p_room", "label": "Room pressure", "input": "room.env.pressure", "x0": 0.0, "k": 1.0, "unit": "hPa"}
    pkey = client.post("/api/setup/scaled", json=pbody).json()["key"]
    assert client.put("/api/setup/sources/pressure", json={"key": pkey}).status_code == 200
    r = client.post("/api/formulas", json={"name": "v_p", "label": "Corrected", "unit": "m/s",
                                           "expression": "v_alt * p_amb / (p_amb + 100)", "digits": 2})
    assert r.status_code == 200, r.json()
    assert client.put("/api/setup/roles/airspeed", json={"key": "v_p"}).status_code == 200
    c.control.mode = "airspeed"
    try:
        assert client.put(f"/api/setup/scaled/{pkey}", json={**pbody, "k": 1.01}).status_code == 400
    finally:
        c.control.mode = "stopped"
    assert client.put(f"/api/setup/scaled/{pkey}", json={**pbody, "k": 1.01}).status_code == 200
    # An airspeed curve is fitted only to points of the pitot sensor chosen now (Codex P2).
    z = c.deriver.air_cal.zero_offset
    pts = [[z + x, x * 10] for x in (10, 20, 30)]
    # Three points at least, as the calibration dialog asks: two always fit the curve exactly.
    r = client.post("/api/calibrations", json={"kind": "airspeed", "points": pts[:2], "sensors": c.deriver.sensors("airspeed")})
    assert r.status_code == 400 and r.json()["error"]["code"] == "too_few_points"
    assert "at least 3 points" in r.json()["error"]["message"]
    r = client.post("/api/calibrations", json={"kind": "airspeed", "points": pts, "sensors": "pitot.sdp.dp"})
    assert r.status_code == 409 and r.json()["error"]["code"] == "sensors_changed"
    r = client.post("/api/calibrations", json={"kind": "airspeed", "points": pts, "sensors": c.deriver.sensors("airspeed")})
    assert r.status_code == 200, r.json()
    assert client.get("/api/setup").json()["recalibrate"]["airspeed"] is False


def test_renaming_a_channel_keeps_its_formulas_and_its_records(client):
    """D60: the key formulas use can change; formulas follow, the channel's identity stays."""
    c = client.app.state.core
    client.post("/api/auth/unlock", json={"pin": "1234"})
    r = client.put("/api/channels/lift/look", json={"name": "L", "label": "Auftrieb", "show_unit": "mN", "color": "--c2"})
    assert r.status_code == 200 and (r.json()["name"], r.json()["label"], r.json()["show_unit"]) == ("L", "Auftrieb", "mN")
    rows = {f["key"]: f for f in client.get("/api/formulas").json()["formulas"]}
    assert rows["cl"]["expression"] == "L / (q * area)" and rows["cl"]["unit_found"] == ""
    assert c.deriver.formulas["cl"].src == "lift / (q * area)"  # stored by key
    assert client.post("/api/formulas/test", json={"expression": "L * 2"}).json()["unit"] == "N"
    assert not client.post("/api/formulas/test", json={"expression": "lift * 2"}).json()["ok"]  # the old name is gone
    assert client.put("/api/channels/drag/look", json={"name": "L"}).status_code == 400  # taken
    assert client.put("/api/channels/drag/look", json={"show_unit": "m/s"}).status_code == 400  # not a force
    assert client.put("/api/channels/drag/look", json={"name": "area"}).status_code == 400  # a constant
    assert c.db.get_setting("channel_looks")["lift"]["name"] == "L"
    # Names have no dots (node keys do), and one taken by a channel that is offline now stays taken.
    assert client.put("/api/channels/drag/look", json={"name": "my.drag"}).status_code == 400
    c.store.looks["gone.s.x"] = {"name": "fy", "label": "Offline sensor"}
    r = client.put("/api/channels/drag/look", json={"name": "fy"})
    assert r.status_code == 400 and "Offline sensor" in r.json()["error"]["message"]
    # Values compute as stored: a temperature formula is in °C, the typed-in pressure in hPa.
    assert client.post("/api/formulas/test", json={"expression": "tair + 1"}).json()["unit"] == "°C"
    assert client.post("/api/formulas/test", json={"expression": "p_amb * 2"}).json()["unit"] == "hPa"
    mixed = client.post("/api/formulas/test", json={"expression": "q / 100 + p_amb"}).json()
    assert mixed["unit"] is None and "hPa" in mixed["show_units"]  # the person chooses
    assert client.post("/api/formulas", json={"name": "pm", "label": "P", "unit": None, "expression": "q / 100 + p_amb", "digits": 1}).status_code == 400
    assert client.post("/api/formulas", json={"name": "pm", "label": "P", "unit": "hPa", "expression": "q / 100 + p_amb", "digits": 1}).status_code == 200
    # The pitot pressure cannot be none (the temperature can, D62: typed in); a dict is no channel.
    assert client.put("/api/setup/sources/dp", json={"key": None}).status_code == 400
    assert client.put("/api/setup/sources/temp", json={"key": None}).status_code == 200
    assert client.put("/api/setup/sources/dp", json={"key": {"a": "b"}}).status_code == 422
    # A formula's unit must be the quantity it gives.
    bad = client.post("/api/formulas", json={"name": "x", "label": "X", "unit": "m/s", "expression": "L * 2", "digits": 1})
    assert bad.status_code == 400 and "gives N" in bad.json()["error"]["message"]


def test_rgb_leds_are_one_light_set_in_one_message(client):
    """RGB LEDs (D58): level, hue and saturation are listed with their kinds and limits, set
    together in one message to the node, the hue wraps round the circle, and a light is never
    offered for the AoA."""
    from pathlib import Path as _P
    from types import SimpleNamespace

    c = client.app.state.core
    cat = json.loads((_P(__file__).parents[1] / "windtunnel" / "sim" / "catalog.json").read_text())
    c.hub.catalog_cache["h-led"] = cat
    comps = [{"id": "led", "driver": "rgb_led", "pins": {"data": 48}, "params": {"count": 1}}]
    c.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                 ("wt-led", "Bench", "bench", "", json.dumps({"schema": 1, "batch_ms": 100, "components": comps}), "", "h-led"))
    sent: list = []

    async def send(msg):
        sent.append(msg)

    c.hub.sessions["wt-led"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None), ota=None,
                                               config_error=None, config_warnings=[], drops=0, shift_us=0, adopted=True)
    outs = {o["key"]: o for o in client.get("/api/outputs").json()["outputs"]}
    assert {k: (o["kind"], o["unit"], o["min"], o["max"]) for k, o in outs.items()} == {
        "bench.led.level": ("level", "%", 0, 100), "bench.led.hue": ("hue", "°", 0, 360), "bench.led.sat": ("sat", "%", 0, 100)}
    r = client.put("/api/outputs", json={"values": {"bench.led.hue": 370, "bench.led.sat": 80}})
    assert r.status_code == 200 and {o["key"]: o["value"] for o in r.json()["outputs"]} == {"bench.led.hue": 10, "bench.led.sat": 80}
    assert sent[-1] == {"t": "set", "v": {"led.hue": 10.0, "led.sat": 80.0}}
    assert client.put("/api/outputs", json={"values": {"bench.led.sat": 120}}).json()["error"]["code"] == "out_of_range"
    assert client.put("/api/outputs", json={"values": {}}).status_code == 400
    client.post("/api/auth/unlock", json={"pin": "1234"})
    assert client.put("/api/output-roles/aoa", json={"key": "bench.led.hue"}).json()["error"]["code"] == "invalid_role"


def test_outputs_are_set_repeated_and_move_the_aoa(client):
    """Node outputs (D57): listed with their kind and limits, set within them, repeated to the
    node (its lease), and the servo chosen for the AoA moves when the AoA is set."""
    import time as _t
    from pathlib import Path as _P
    from types import SimpleNamespace

    c = client.app.state.core
    cat = json.loads((_P(__file__).parents[1] / "windtunnel" / "sim" / "catalog.json").read_text())
    c.hub.catalog_cache["h-test"] = cat
    comps = [{"id": "aoa", "driver": "servo_pwm", "pins": {"signal": 25}, "params": {"min_deg": -15, "max_deg": 25}},
             {"id": "light", "driver": "gpio_out", "pins": {"pin": 4}}]
    c.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                 ("wt-out", "AoA servo", "aoa", "aoa", json.dumps({"schema": 1, "batch_ms": 100, "components": comps}), "", "h-test"))
    sent: list = []

    async def send(msg):
        sent.append(msg)

    c.hub.sessions["wt-out"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None), ota=None,
                                               config_error=None, config_warnings=[], drops=0, shift_us=0, adopted=True)
    outs = {o["key"]: o for o in client.get("/api/outputs").json()["outputs"]}
    assert outs["aoa.aoa.angle"]["kind"] == "angle" and (outs["aoa.aoa.angle"]["min"], outs["aoa.aoa.angle"]["max"]) == (-15, 25)
    assert outs["aoa.light.state"]["kind"] == "switch" and outs["aoa.light.state"]["value"] is None
    def put(values):
        return client.put("/api/outputs", json={"values": values})

    r = put({"aoa.aoa.angle": 30})
    assert r.status_code == 400 and r.json()["error"]["code"] == "out_of_range"
    assert put({"aoa.light.state": 1}).json()["outputs"][0]["value"] == 1
    assert put({"nope.x.y": 1}).status_code == 404
    # All are checked before any is set: one refused value sets none of them.
    assert put({"aoa.light.state": 0, "aoa.aoa.angle": 30}).status_code == 400 and c.outputs.values["aoa.light.state"] == 1
    _t.sleep(1.2)  # repeated every half second, so the node's lease (1 s) does not run out
    assert len([m for m in sent if m == {"t": "set", "v": {"light.state": 1.0}}]) >= 2, sent
    # The AoA: only a servo can move it, chosen with the PIN; then setting the AoA moves it.
    assert client.put("/api/output-roles/aoa", json={"key": "aoa.aoa.angle"}).status_code == 403
    client.post("/api/auth/unlock", json={"pin": "1234"})
    assert client.put("/api/output-roles/aoa", json={"key": "aoa.light.state"}).json()["error"]["code"] == "invalid_role"
    assert client.put("/api/output-roles/aoa", json={"key": "aoa.aoa.angle"}).json() == {"roles": {"aoa": "aoa.aoa.angle"}}
    bad = client.patch("/api/constants", json={"aoa": 40})
    assert bad.status_code == 400 and client.get("/api/state").json()["constants"]["aoa"] != 40
    assert client.patch("/api/constants", json={"aoa": 7.5}).json()["aoa"] == 7.5
    assert c.outputs.values["aoa.aoa.angle"] == 7.5
    assert {"t": "set", "v": {"aoa.angle": 7.5, "light.state": 1.0}} in sent
    # The servo set directly (its node card): the recorded AoA follows it.
    assert put({"aoa.aoa.angle": 12}).status_code == 200
    assert client.get("/api/state").json()["constants"]["aoa"] == 12
    # Repeated within the node's lease: a third of a 300 ms failsafe timeout.
    assert c.outputs._repeat_s("wt-out") == 0.5
    cfg = json.loads(c.db.query("SELECT config FROM nodes WHERE device_id='wt-out'")[0]["config"])
    cfg["components"][0]["failsafe"] = {"timeout_ms": 300, "action": "hold"}
    c.db.execute("UPDATE nodes SET config=? WHERE device_id='wt-out'", (json.dumps(cfg),))
    assert abs(c.outputs._repeat_s("wt-out") - 0.1) < 1e-9
    # Shown on the Tunnel screen: chosen with the PIN, kept on the server.
    assert client.put("/api/outputs/aoa.light.state/dashboard", json={"on": True}).json()["dashboard"] is True
    assert {o["key"]: o for o in client.get("/api/outputs").json()["outputs"]}["aoa.light.state"]["dashboard"] is True
    assert c.db.get_setting("outputs") == {"aoa.light.state": 1.0, "aoa.aoa.angle": 12.0}
    # A request refused for another reason does not move the servo first.
    assert client.patch("/api/constants", json={"aoa": 3, "model_tag": "X99"}).status_code == 404
    assert c.outputs.values["aoa.aoa.angle"] == 12.0
    # Removing the light forgets its value and card; narrowing the servo's range brings its
    # value (and the AoA it moves) inside; forgetting the node forgets the role too.
    del c.hub.sessions["wt-out"]  # offline: the configuration is stored for later
    narrow = [{**comps[0], "params": {"min_deg": -15, "max_deg": 10}}]
    r = client.put("/api/nodes/wt-out/config", json={"config": {"schema": 1, "batch_ms": 100, "components": narrow}})
    assert r.json() == {"ok": True, "applied": False}, r.json()
    assert "aoa.light.state" not in c.outputs.values and "aoa.light.state" not in c.outputs.dashboard
    assert c.outputs.values == {"aoa.aoa.angle": 10.0}
    assert client.get("/api/state").json()["constants"]["aoa"] == 10
    client.delete("/api/nodes/wt-out")
    assert c.outputs.values == {} and c.outputs.roles == {} and c.db.get_setting("output_roles") == {}


def test_a_stuck_node_does_not_hold_up_the_others_outputs(client):
    """One node's connection stuck (its send never returns): the other node's values are still
    repeated, so its lease does not run out (Codex P2)."""
    import asyncio as _a
    import time as _t
    from pathlib import Path as _P
    from types import SimpleNamespace

    c = client.app.state.core
    c.hub.catalog_cache["h-test"] = json.loads((_P(__file__).parents[1] / "windtunnel" / "sim" / "catalog.json").read_text())
    comp = [{"id": "light", "driver": "gpio_out", "pins": {"pin": 4}}]
    for did, alias in (("wt-stuck", "a"), ("wt-ok", "b")):
        c.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                     (did, alias, alias, "empty", json.dumps({"schema": 1, "batch_ms": 100, "components": comp}), "", "h-test"))
    sent: list = []

    async def stuck(msg):
        await _a.Event().wait()

    async def ok(msg):
        sent.append(msg)

    base = {"state": {}, "hello": {"fw": {}}, "ws": SimpleNamespace(client=None), "ota": None, "config_error": None, "config_warnings": [],
            "drops": 0, "shift_us": 0, "adopted": True}
    c.hub.sessions["wt-stuck"] = SimpleNamespace(send=stuck, **base)
    c.hub.sessions["wt-ok"] = SimpleNamespace(send=ok, **base)
    c.outputs.values = {"a.light.state": 1.0, "b.light.state": 1.0}
    _t.sleep(1.3)
    assert len(sent) >= 2, sent
    del c.hub.sessions["wt-stuck"], c.hub.sessions["wt-ok"]


def test_the_power_button_asks_before_the_pi_shuts_down(client):
    """A short press of the Pi's power button opens a question on every screen (no PIN); Shut down
    or Restart answers it within its 30 s, Cancel closes it; without a press nothing happens."""
    c = client.app.state.core
    post = lambda action: client.post("/api/system/power/button", json={"action": action})  # noqa: E731
    r = post("shutdown")
    assert r.status_code == 409 and r.json()["error"]["code"] == "not_pressed"
    r = post("press")  # the demo's stand-in for the button
    assert r.status_code == 200 and r.json()["open"] is True and r.json()["left_s"] > 29
    assert c.power_button["open"] is True
    assert post("cancel").json()["open"] is False
    post("press")
    c.control.mode = "manual"  # a running fan is stopped first
    r = post("shutdown")
    assert r.status_code == 200 and r.json()["open"] is False
    assert c.control.mode == "stopped"
    assert post("restart").status_code == 409  # answered: a restart needs a new press
    reboots = []
    real = c.agent.call

    async def call(action, args=None, **kw):
        reboots.append(action)
        return await real(action, args, **kw)

    c.agent.call = call
    try:
        post("press")
        c.control.mode = "manual"
        r = post("restart")
    finally:
        c.agent.call = real
    assert r.status_code == 200 and r.json()["open"] is False
    assert "system.reboot" in reboots and "system.shutdown" not in reboots
    assert c.control.mode == "stopped"


def test_the_nodes_remarks_on_its_config_reach_the_nodes_card(tmp_path):
    """A node runs a config with remarks (e.g. a component on the status LED's pin): they come
    with the config.set reply and the config.applied event, and the node's summary shows them."""
    import asyncio
    from types import SimpleNamespace

    from windtunnel.app import Core

    core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
    hub = core.hub
    did = "wt-0000000001ed"  # a node id (hex): the real connection handler checks it
    hub.sessions[did] = SimpleNamespace(device_id=did, hello={"fw": {"version": "1.0.5"}, "hw": {"chip": "esp32"}}, adopted=False, state={},
                                      ws=SimpleNamespace(client=None), ota=None, config_error=None, config_warnings=[],
                                      drops=0, shift_us=0)
    led = {"component": "lamp", "field": "pins.pin", "msg": "GPIO 2 is the status LED; the LED is disabled while this config runs"}

    async def command(device_id, op, args=None, timeout=5.0):
        if op == "config.set":
            return {"config_hash": "sha256:x", "changed": True, "warnings": [led, {"field": "x"}, "junk"]}
        return {}

    hub.command = command
    asyncio.run(hub.adopt(did, "Lamp", "pitot"))
    comps = [{"id": "lamp", "driver": "digital_out", "pins": {"pin": 2}, "params": {},
              "failsafe": {"timeout_ms": 1000, "action": "hold"}}]
    assert asyncio.run(hub.set_config(did, {"schema": 1, "batch_ms": 100, "components": comps}))

    def card() -> dict:
        return next(n for n in hub.summary() if n["device_id"] == did)

    assert card()["config_warnings"] == [led]  # the malformed ones are left out
    # A config the node takes when it connects reports its remarks in config.applied.
    asyncio.run(hub._dispatch(hub.sessions[did], {"t": "event", "kind": "config.applied",
                                                  "data": {"ok": True, "warnings": []}}))
    assert card()["config_warnings"] == []
    # After a restart (of the node or the Pi) the node reports the remarks of the config it runs in
    # its hello, so the card keeps showing them.
    from starlette.websockets import WebSocketDisconnect

    inbox = [json.dumps({"t": "hello", "device_id": did, "token": hub.token, "fw": {"version": "1.0.11"},
                         "hw": {"chip": "esp32"}, "catalog_hash": "", "config_hash": "sha256:x",
                         "config_warnings": [led, "junk"]})]
    seen: list = []

    async def receive_text():
        if inbox:
            return inbox.pop(0)
        seen.append(card()["config_warnings"])
        raise WebSocketDisconnect(1000)

    async def nothing(*a, **k):
        pass

    hub.sessions.pop(did)  # the stand-in session above went offline
    asyncio.run(hub.handle(SimpleNamespace(accept=nothing, close=nothing, send_text=nothing,
                                           receive_text=receive_text, client=None)))
    assert seen == [[led]]


def test_the_screens_know_when_the_clock_is_synced_and_not_set_by_hand(tmp_path):
    """The agent refuses time.set while the clock follows a time server: the System screen asks
    time.status (through the flags) and does not offer it then."""
    import asyncio

    from windtunnel.app import Core
    from windtunnel.system import SimulatedAgent

    core = Core(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)
    assert asyncio.run(SimulatedAgent(tmp_path).call("time.status")) == {"synced": False}
    assert core.system_flags()["clock_synced"] is False  # not asked yet, or the agent did not answer
    core.flags["time"] = {"synced": True}
    assert core.system_flags()["clock_synced"] is True


def test_marks_of_sequences_are_listed_for_the_plots(client):
    """`mark "…"` lines are events (sequence.mark); the plots ask for those in their time range."""
    c = client.app.state.core
    c.db.event("sequence.mark", {"text": "smoke on", "sequence": "Polar", "line": 3, "run_id": 1}, t=2_000_000)
    c.db.event("sequence.mark", {"text": "later", "sequence": "Polar", "line": 5, "run_id": 1}, t=9_000_000)
    c.db.event("sequence.capture", {"table": "polar"}, t=2_500_000)
    r = client.get("/api/marks", params={"t0": 1_000_000, "t1": 5_000_000}).json()
    assert r == {"marks": [{"t": 2_000_000, "text": "smoke on", "sequence": "Polar"}], "from": 1_000_000}
    # More than fit in one answer: the newest are returned, and `from` says where the list is complete.
    from windtunnel.api import MAX_MARKS

    for i in range(MAX_MARKS + 5):
        c.db.event("sequence.mark", {"text": f"m{i}", "sequence": "S"}, t=10_000_000 + i * 1000)
    r = client.get("/api/marks", params={"t0": 9_500_000, "t1": 20_000_000}).json()
    assert len(r["marks"]) == MAX_MARKS and r["marks"][-1]["text"] == f"m{MAX_MARKS + 4}"
    assert r["from"] == r["marks"][0]["t"] == 10_000_000 + 5 * 1000
    # exactly as many as fit: the list is complete
    r = client.get("/api/marks", params={"t0": 10_005_000, "t1": 20_000_000}).json()
    assert len(r["marks"]) == MAX_MARKS and r["from"] == 10_005_000
