"""A servo output used as a motor through its ESC (D64): 0-100 % throttle on the same servo signal,
its failsafe, and 0 % on every fan stop and every end of a sequence."""

from __future__ import annotations

import asyncio
import json

import pytest
from test_sequences import CATALOG, Tunnel

from windtunnel import sequence_lang as L
from windtunnel.nodes import config_hash
from windtunnel.outputs import MOTOR_FAILSAFE, MOTOR_RATE, OutputError

FAILSAFE_0 = {"timeout_ms": 500, "action": "value", "value": 0}


@pytest.fixture()
def client(tmp_path):
    from fastapi.testclient import TestClient

    from windtunnel.app import create_app
    from windtunnel.config import Settings

    with TestClient(create_app(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)) as c:
        yield c


def add_prop_node(t: Tunnel, failsafe: dict | None = FAILSAFE_0, rate: float = 0) -> list[dict]:
    """A node with a servo output "prop" (0-180°, 1000-2000 µs) and an LED strip, both online and
    running the stored setup."""
    sent: list[dict] = []
    comps = [{"id": "prop", "driver": "servo_pwm", "pins": {"signal": 26},
              "params": {"min_us": 1000, "max_us": 2000, "min_deg": 0, "max_deg": 180, "max_rate_deg_s": rate},
              **({"failsafe": failsafe} if failsafe else {})},
             {"id": "strip", "driver": "pwm_out", "pins": {"pin": 27}}]
    cfg = {"schema": 1, "batch_ms": 100, "components": comps}
    t.core.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                      ("wt-prop", "Prop node", "propnode", "", json.dumps(cfg), config_hash(cfg), "h-sim"))

    async def send(msg):
        sent.append(msg)

    from types import SimpleNamespace

    t.core.hub.sessions["wt-prop"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None),
                                                     ota=None, config_error=None, config_warnings=[], drops=0, shift_us=0, adopted=True,
                                                     running_hash=config_hash(cfg))
    return sent


def entry(t: Tunnel, key: str = "propnode.prop.angle") -> dict:
    return next(e for e in t.core.outputs.entries() if e["key"] == key)


async def test_a_servo_becomes_a_motor_in_percent_on_the_same_signal(tmp_path):
    t = Tunnel(tmp_path)
    sent = add_prop_node(t)
    o = t.core.outputs
    e = entry(t)
    assert (e["kind"], e["unit"], e["motor"], e["failsafe_ok"], e["rate"]) == ("angle", "°", None, True, None)
    await o.set({"propnode.prop.angle": 90.0})  # a servo angle, before it is a motor
    e = await o.set_motor("propnode.prop.angle", True, 60)
    assert {k: e[k] for k in ("kind", "unit", "min", "max", "value", "rate", "failsafe_ok", "failsafe_note")} == {
        "kind": "motor", "unit": "%", "min": 0.0, "max": 60.0, "value": 0.0, "rate": None, "failsafe_ok": True,
        "failsafe_note": None}
    assert e["motor"] == {"max": 60.0, "min_deg": 0.0, "max_deg": 180.0, "min_us": 1000, "max_us": 2000}
    assert o.values["propnode.prop.angle"] == 0.0  # the angle it held never becomes a throttle
    # % in, the servo's angle out (so 1000-2000 µs on the node), and back
    res = await o.set({"propnode.prop.angle": 50.0})
    assert res[0]["value"] == 50.0 and o.values["propnode.prop.angle"] == 90.0
    assert sent[-1]["v"]["prop.angle"] == 90.0
    assert t.core.db.get_setting("outputs")["propnode.prop.angle"] == 90.0
    # what the node reports driving, in % too
    from windtunnel.channels import Channel
    from windtunnel.clock import now_us

    t.store.define(Channel("propnode.prop.angle_cmd", "cmd", "°", kind="node"))
    t.store.add("propnode.prop.angle_cmd", [(now_us(), 45.0, 0)])
    assert (entry(t)["value"], entry(t)["reported"]) == (50.0, 25.0)
    with pytest.raises(OutputError, match="maximum throttle of 60 %"):
        await o.set({"propnode.prop.angle": 70.0})
    # a servo again: at its lowest end, in degrees
    e = await o.set_motor("propnode.prop.angle", False, None)
    assert (e["kind"], e["motor"], e["value"]) == ("angle", None, 0.0)


async def test_a_motor_needs_a_failsafe_to_0_percent(tmp_path):
    t = Tunnel(tmp_path)
    add_prop_node(t, failsafe={"timeout_ms": 1000, "action": "hold"})
    o = t.core.outputs
    e = await o.set_motor("propnode.prop.angle", True, 100)
    assert e["failsafe_ok"] is False
    with pytest.raises(OutputError) as err:
        await o.set({"propnode.prop.angle": 10.0})
    assert err.value.code == "motor_failsafe" and err.value.message == MOTOR_FAILSAFE
    assert (await o.set({"propnode.prop.angle": 0.0}))[0]["value"] == 0.0  # 0 % is always allowed
    for fs, ok in (({"timeout_ms": 2000, "action": "value", "value": 0}, False),  # too slow
                   ({"timeout_ms": 500, "action": "value", "value": 10}, False),  # not 0 %
                   ({"timeout_ms": 500, "action": "disable"}, False),
                   (FAILSAFE_0, True)):
        cfg = json.loads(t.core.db.query("SELECT config FROM nodes WHERE device_id='wt-prop'")[0]["config"])
        cfg["components"][0]["failsafe"] = fs
        t.core.db.execute("UPDATE nodes SET config=? WHERE device_id='wt-prop'", (json.dumps(cfg),))
        t.core.hub.sessions["wt-prop"].running_hash = config_hash(cfg)  # the node runs it
        assert entry(t)["failsafe_ok"] is ok, fs


async def test_only_a_servo_can_be_a_motor_and_not_the_aoa_servo(tmp_path):
    t = Tunnel(tmp_path, role=True)
    add_prop_node(t)
    o = t.core.outputs
    with pytest.raises(OutputError) as err:
        await o.set_motor("propnode.strip.duty", True, 50)
    assert err.value.code == "not_a_servo"
    with pytest.raises(OutputError, match="moves the angle of attack"):
        await o.set_motor("aoa.aoa.angle", True, 50)
    with pytest.raises(OutputError, match="1 to 100"):
        await o.set_motor("propnode.prop.angle", True, 0)
    await o.set_motor("propnode.prop.angle", True, 50)
    with pytest.raises(OutputError, match="degrees"):
        o.set_role("aoa", "propnode.prop.angle")


async def test_every_fan_stop_sets_the_motors_to_0_even_with_a_hanging_node(tmp_path):
    t = Tunnel(tmp_path)
    add_prop_node(t)
    o = t.core.outputs
    await o.set_motor("propnode.prop.angle", True, 80)
    await o.set({"propnode.prop.angle": 40.0})
    hang = asyncio.Event()

    async def stuck(msg):
        await hang.wait()

    t.core.hub.sessions["wt-prop"].send = stuck
    t.control.stop("user")  # STOP: returns at once
    assert o.values["propnode.prop.angle"] == 0.0 and entry(t)["value"] == 0.0
    assert t.core.db.get_setting("outputs")["propnode.prop.angle"] == 0.0
    await asyncio.sleep(0)
    hang.set()
    # an alarm stops the motors too
    await o.set({"propnode.prop.angle": 40.0})
    t.control.raise_alarm("overspeed", "x")
    t.control.stop("overspeed")
    assert entry(t)["value"] == 0.0


@pytest.mark.parametrize("ending", ["finished", "takeover"])
async def test_every_end_of_a_sequence_sets_the_motors_to_0(tmp_path, ending):
    t = Tunnel(tmp_path)
    add_prop_node(t)
    await t.core.outputs.set_motor("propnode.prop.angle", True, 60)
    seen: list = []
    t.timed.append([2.5, lambda: seen.append(entry(t)["value"])])
    if ending == "takeover":
        t.timed.append([3, lambda: t.control.set_target(4.0)])
    end = await t.run("set airspeed to 6\nset prop to 30 over 2 s\nwait 5 s")
    assert end["outcome"] == ("finished" if ending == "finished" else "stopped")
    assert seen == [30.0] and entry(t)["value"] == 0.0
    if ending == "takeover":
        assert t.control.mode == "airspeed" and t.control.target == 4.0  # the fan was taken over, not the motor


async def test_motors_in_the_language(tmp_path):
    t = Tunnel(tmp_path)
    add_prop_node(t)
    await t.core.outputs.set_motor("propnode.prop.angle", True, 60)
    ctx = t.core.sequences.context()
    o = ctx.resolve("prop")[0]
    assert (o.kind, o.unit, o.min, o.max, o.failsafe_ok, o.rate) == ("motor", "%", 0.0, 60.0, True, None)

    def msgs(code):
        return [p["message"] for p in L.analyse(code, ctx)["problems"]]

    assert msgs("set prop to 50 over 5 s\nset prop to 20 at 5 per s\nwait 1 s") == []
    assert msgs("for v = 10:10:80\n    set prop to v\nend") == [
        "prop: 80 % is above the motor's maximum throttle of 60 % (set on the Nodes screen) (v goes up to 80)."]
    assert msgs("set prop to 10\nat end\n    set prop to 0\nend") == [
        "Motors go to 0 % when a sequence ends: at end can't set them."]
    plan = L.analyse("set prop to 50\nwait 10 s", ctx)["plan"]
    assert plan["spans"]["prop"][-1] == {"t0": 10.0, "t1": 10.0, "from": 50.0, "to": 0.0, "kind": "step", "id": None}
    cfg = json.loads(t.core.db.query("SELECT config FROM nodes WHERE device_id='wt-prop'")[0]["config"])
    del cfg["components"][0]["failsafe"]
    t.core.db.execute("UPDATE nodes SET config=? WHERE device_id='wt-prop'", (json.dumps(cfg),))
    ctx = t.core.sequences.context()
    assert msgs("set prop to 10") == [MOTOR_FAILSAFE] and msgs("set prop to 0") == []


def test_the_motor_endpoint_and_the_names(client):
    from types import SimpleNamespace

    core = client.app.state.core
    core.hub.catalog_cache["h-sim"] = CATALOG
    comps = [{"id": "prop", "driver": "servo_pwm", "pins": {"signal": 26}, "failsafe": FAILSAFE_0,
              "params": {"min_us": 1000, "max_us": 2000, "min_deg": 0, "max_deg": 180, "max_rate_deg_s": 0}},
             {"id": "strip", "driver": "pwm_out", "pins": {"pin": 27}}]
    core.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                    ("wt-prop", "Prop node", "propnode", "", json.dumps({"schema": 1, "batch_ms": 100, "components": comps}),
                     "", "h-sim"))

    async def send(msg):
        pass

    core.hub.sessions["wt-prop"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None),
                                                   ota=None, config_error=None, config_warnings=[], drops=0, shift_us=0, adopted=True,
                                                   running_hash=config_hash(core.hub.node_rows()["wt-prop"]["config"]))
    url = "/api/outputs/propnode.prop.angle/motor"
    assert client.put(url, json={"on": True, "max": 60}).status_code == 403
    client.post("/api/auth/unlock", json={"pin": "1234"})
    r = client.put(url, json={"on": True, "max": 60})
    assert r.status_code == 200 and r.json()["kind"] == "motor" and r.json()["motor"]["max"] == 60
    assert client.put(url, json={"on": True, "max": 0}).status_code == 422
    r = client.put("/api/outputs/propnode.strip.duty/motor", json={"on": True, "max": 50})
    assert r.status_code == 400 and r.json()["error"]["code"] == "not_a_servo"
    assert client.put("/api/outputs/nope.x.y/motor", json={"on": True, "max": 50}).status_code == 404
    r = client.put("/api/outputs", json={"values": {"propnode.prop.angle": 25}})
    assert r.status_code == 200 and r.json()["outputs"][0]["value"] == 25
    outs = {o["key"]: o for o in client.get("/api/outputs").json()["outputs"]}
    assert outs["propnode.prop.angle"]["value"] == 25 and outs["propnode.prop.angle"]["failsafe_ok"] is True
    assert outs["propnode.strip.duty"]["motor"] is None and outs["propnode.strip.duty"]["failsafe_ok"] is None
    names = {o["key"]: o for o in client.get("/api/sequences/names").json()["outputs"]}
    assert names["propnode.prop.angle"]["kind"] == "motor" and names["propnode.prop.angle"]["name"] == "prop"
    assert names["propnode.prop.angle"]["unit"] == "%" and names["propnode.prop.angle"]["max"] == 60
    client.post("/api/control/stop")
    assert core.outputs.values["propnode.prop.angle"] == 0.0
    assert client.put(url, json={"on": False}).json()["kind"] == "angle"


# ---------------------------------------------------------------- review: a motor never starts by itself
K = "propnode.prop.angle"


async def set_config(t: Tunnel, change) -> None:
    """The node's setup changed (as PUT /api/nodes/{id}/config changes it), and the node runs it."""
    cfg = t.core.hub.node_rows()["wt-prop"]["config"]
    change(cfg["components"][0])
    await t.core.outputs.hold_motors("setup changed", "wt-prop")
    t.core.db.execute("UPDATE nodes SET config=?, config_hash=? WHERE device_id='wt-prop'", (json.dumps(cfg), config_hash(cfg)))
    t.core.hub.sessions["wt-prop"].running_hash = config_hash(cfg)
    t.core.outputs.prune()
    t.core.outputs.release_motors("wt-prop")


async def test_a_motor_never_resumes_after_a_restart_or_a_reconnect(tmp_path):
    from windtunnel.app import Core
    from windtunnel.config import Settings

    t = Tunnel(tmp_path)
    add_prop_node(t)
    o = t.core.outputs
    await o.set_motor(K, True, 100)
    await o.set({K: 50.0})
    # the node connects again (a dropped link, a reboot): before it gets anything, its motor is 0 %
    for fn in t.core.hub.on_session:
        fn("wt-prop")
    assert o.values[K] == 0.0
    ev = t.core.db.last_event("output.motors_stopped", 2**62)["data"]
    assert ev == {"reason": "node connected", "keys": [K]}
    # a crash or power cut: the next start does not send the stored throttle
    await o.set({K: 50.0})
    t.core.db.execute("INSERT INTO catalogs(hash, data) VALUES('h-sim', ?)", (json.dumps(CATALOG),))
    c2 = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    c2.hub.catalog_cache["h-sim"] = CATALOG
    assert c2.outputs.values[K] == 0.0 and c2.db.get_setting("outputs")[K] == 0.0
    assert c2.db.last_event("output.motors_stopped", 2**62)["data"]["reason"] == "startup"


async def test_a_reconnecting_node_gets_its_motor_at_0_before_anything_else(tmp_path):
    """The node's real connection: when it connects again, the motor is at 0 % before the
    session can be sent anything (the welcome, a repeated setpoint)."""
    from types import SimpleNamespace

    from windtunnel.nodes import Session

    t = Tunnel(tmp_path)
    add_prop_node(t)
    o = t.core.outputs
    await o.set_motor(K, True, 100)
    await o.set({K: 50.0})
    hub = t.core.hub
    del hub.sessions["wt-prop"]  # the link dropped
    seen: list = []
    hub.on_session.append(lambda did: seen.append((did in hub.sessions, o.values[K], list(out))))
    out: list = []

    async def send_text(text):
        out.append(json.loads(text))

    async def receive_text():
        raise ConnectionError("closed")

    cfg = hub.node_rows()["wt-prop"]["config"]
    sess = Session(ws=SimpleNamespace(send_text=send_text, receive_text=receive_text), device_id="wt-prop",
                   hello={"fw": {"version": "1"}, "hw": {}, "catalog_hash": "h-sim", "config_hash": config_hash(cfg)},
                   adopted=True)
    with pytest.raises(ConnectionError):
        await hub._serve(sess)
    assert seen == [(False, 0.0, [])]  # not registered, nothing sent, the motor already at 0 %
    assert out[0]["t"] == "welcome" and entry(t)["value"] == 0.0


@pytest.mark.parametrize("change", ["failsafe_hold", "min_deg", "max_deg"])
async def test_a_new_node_setup_puts_its_motor_to_0(tmp_path, change):
    t = Tunnel(tmp_path)
    add_prop_node(t)
    o = t.core.outputs
    await o.set_motor(K, True, 100)
    await o.set({K: 80.0})
    if change == "failsafe_hold":
        await set_config(t, lambda c: c.update(failsafe={"timeout_ms": 1000, "action": "hold"}))
    elif change == "min_deg":
        await set_config(t, lambda c: (c["params"].update(min_deg=-90), c["failsafe"].update(value=-90)))
    else:
        await set_config(t, lambda c: c["params"].update(max_deg=90))
    e = entry(t)
    assert e["value"] == 0.0 and o.values[K] == e["motor"]["min_deg"]
    if change == "failsafe_hold":
        assert e["failsafe_ok"] is False and e["failsafe_note"] == MOTOR_FAILSAFE


def test_the_setup_endpoint_stops_the_motor_first_and_waits_for_a_sequence(client):
    from types import SimpleNamespace

    core = client.app.state.core
    core.hub.catalog_cache["h-sim"] = CATALOG
    comps = [{"id": "prop", "driver": "servo_pwm", "pins": {"signal": 26}, "failsafe": FAILSAFE_0,
              "params": {"min_us": 1000, "max_us": 2000, "min_deg": 0, "max_deg": 180, "max_rate_deg_s": 0}}]
    cfg = {"schema": 1, "batch_ms": 100, "components": comps}
    core.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                    ("wt-prop", "Prop node", "propnode", "", json.dumps(cfg), config_hash(cfg), "h-sim"))
    sent: list = []

    async def send(msg):
        sent.append(msg)

    core.hub.sessions["wt-prop"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None),
                                                   ota=None, config_error=None, config_warnings=[], drops=0, shift_us=0, adopted=True,
                                                   running_hash=config_hash(cfg))
    client.post("/api/auth/unlock", json={"pin": "1234"})
    client.put(f"/api/outputs/{K}/motor", json={"on": True, "max": 100})
    assert client.put("/api/outputs", json={"values": {K: 60}}).status_code == 200
    core.sequences._starting = 1  # a sequence is starting
    new = {**cfg, "components": [{**comps[0], "failsafe": {"timeout_ms": 1000, "action": "hold"}}]}
    r = client.put("/api/nodes/wt-prop/config", json={"config": new})
    assert r.status_code == 409 and r.json()["error"]["code"] == "running"
    core.sequences._starting = None
    order: list = []

    async def command(did, cmd, args):
        order.append((cmd, sent[-1]["v"]["prop.angle"]))  # what the node had been sent when its setup came

    core.hub.command = command
    assert client.put("/api/nodes/wt-prop/config", json={"config": new}).json()["applied"] is True
    assert order == [("config.set", 0.0)] and core.outputs.values[K] == 0.0  # 0 % sent before the new setup


async def test_a_motor_needs_no_rate_limit_and_the_setup_the_node_runs(tmp_path):
    t = Tunnel(tmp_path)
    add_prop_node(t, rate=90)
    o = t.core.outputs
    await o.set_motor(K, True, 100)
    e = entry(t)
    assert e["failsafe_ok"] is False and e["failsafe_note"] == MOTOR_RATE and e["rate"] == 50.0
    with pytest.raises(OutputError, match="rate limit to 0"):
        await o.set({K: 10.0})
    await set_config(t, lambda c: c["params"].update(max_rate_deg_s=0))
    assert entry(t)["failsafe_ok"] is True
    s = t.core.hub.sessions["wt-prop"]
    s.running_hash = "sha256:other"  # the node still runs an older setup
    assert entry(t)["failsafe_note"] == "The node does not run its stored setup yet: wait until it has taken it."
    s.running_hash, s.config_error = config_hash(t.core.hub.node_rows()["wt-prop"]["config"]), "pin 26 is in use"
    assert entry(t)["failsafe_note"].startswith("The node did not take its setup (pin 26 is in use)")
    s.config_error = None
    del t.core.hub.sessions["wt-prop"]
    assert entry(t)["failsafe_note"] == "The node is offline."


async def test_no_screen_stops_a_motor_run_with_the_fan_off(tmp_path):
    t = Tunnel(tmp_path)
    add_prop_node(t)
    o = t.core.outputs
    await o.set_motor(K, True, 100)
    await o.set({K: 40.0})
    c = t.control
    assert c.mode == "stopped" and c.motors_running()
    c.ui_clients, c.last_client_seen = 0, -1e9
    c.tick(0.05)
    assert entry(t)["value"] == 0.0 and c.alarm["message"] == "No screen connected: the motors were stopped."
    assert not c.motors_running()


def test_a_motor_is_recorded_as_its_servo_angle(tmp_path):
    t = Tunnel(tmp_path)
    add_prop_node(t)
    t.core.hub._define_channels("wt-prop")
    assert t.store.channels[f"{K}_cmd"].unit == "°"  # results and exports read it in degrees, as it is


async def test_a_motor_unknown_at_the_start_is_not_sent_at_all(tmp_path):
    from windtunnel.app import Core
    from windtunnel.config import Settings

    t = Tunnel(tmp_path)
    add_prop_node(t)
    await t.core.outputs.set_motor(K, True, 100)
    await t.core.outputs.set({K: 50.0})
    # the node's driver list is not in the database: its outputs are unknown at the start
    c2 = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    assert K not in c2.outputs.values and K not in c2.db.get_setting("outputs")


# ---------------------------------------------------------------- re-review
def test_a_setup_change_sends_no_old_angle_while_the_node_takes_it(client):
    import time
    from types import SimpleNamespace

    core = client.app.state.core
    core.hub.catalog_cache["h-sim"] = CATALOG
    comps = [{"id": "prop", "driver": "servo_pwm", "pins": {"signal": 26}, "failsafe": FAILSAFE_0,
              "params": {"min_us": 1000, "max_us": 2000, "min_deg": 0, "max_deg": 180, "max_rate_deg_s": 0}}]
    cfg = {"schema": 1, "batch_ms": 100, "components": comps}
    core.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                    ("wt-prop", "Prop node", "propnode", "", json.dumps(cfg), config_hash(cfg), "h-sim"))
    log: list = []

    async def send(msg):
        log.append(("set", msg["v"].get("prop.angle")))

    core.hub.sessions["wt-prop"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None),
                                                   ota=None, config_error=None, config_warnings=[], drops=0, shift_us=0, adopted=True,
                                                   running_hash=config_hash(cfg))

    async def command(did, cmd, args):  # the node re-creates its drivers: it takes a while
        log.append(("config.set", None))
        await asyncio.sleep(1.2)  # over two rounds of the repeater
        log.append(("config.done", None))

    core.hub.command = command
    client.post("/api/auth/unlock", json={"pin": "1234"})
    client.put(f"/api/outputs/{K}/motor", json={"on": True, "max": 100})
    assert client.put("/api/outputs", json={"values": {K: 40}}).status_code == 200
    time.sleep(0.6)
    new = {**cfg, "components": [{**comps[0], "failsafe": {**FAILSAFE_0, "value": -90},
                                  "params": {**comps[0]["params"], "min_deg": -90, "max_deg": 90}}]}
    assert client.put("/api/nodes/wt-prop/config", json={"config": new}).status_code == 200
    time.sleep(0.7)
    start, done = log.index(("config.set", None)), log.index(("config.done", None))
    assert log[start - 1] == ("set", 0.0)  # 0 % of the old range, sent before the setup
    assert [x for x in log[start:done] if x[0] == "set" and x[1] is not None] == []  # no angle meanwhile
    after = [x[1] for x in log[done:] if x[0] == "set" and x[1] is not None]
    assert after and set(after) == {-90.0}  # then 0 % of the new range only
    assert core.outputs.entries()[0]["value"] == 0.0


async def test_nothing_is_repeated_for_a_motor_to_a_node_on_another_setup(tmp_path):
    t = Tunnel(tmp_path)
    sent = add_prop_node(t)
    o = t.core.outputs
    await o.set_motor(K, True, 100)
    await o.set({K: 40.0, "propnode.strip.duty": 10.0})
    s = t.core.hub.sessions["wt-prop"]
    s.running_hash = "sha256:an-older-setup"
    n = len(sent)
    await o._send("wt-prop")
    assert len(sent) == n + 1 and sent[-1]["v"] == {"strip.duty": 10.0}  # the strip is repeated still
    s.running_hash, s.config_error = config_hash(t.core.hub.node_rows()["wt-prop"]["config"]), "pin 26 is in use"
    await o._send("wt-prop")
    assert sent[-1]["v"] == {"strip.duty": 10.0}
    s.config_error = None
    await o._send("wt-prop")
    assert sent[-1]["v"]["prop.angle"] == 72.0


@pytest.mark.parametrize("how", ["connected again: its motor was stopped", "went offline: its failsafe stops its motor",
                                 "stopped its motor: no command arrived in time (its failsafe)"])
@pytest.mark.parametrize("code", ["set airspeed to 6\nset prop to 20\nset prop to 80 over 10 s\nwait 1 s",
                                  'set airspeed to 6\nset prop to 50\nwait 2 s\ncapture 3 s as "t"\nwait 1 s'])
async def test_a_sequence_fails_when_its_motor_node_drops_or_connects_again(tmp_path, code, how):
    t = Tunnel(tmp_path)
    add_prop_node(t)
    await t.core.outputs.set_motor(K, True, 100)
    after: list = []

    def event():
        if how.startswith("stopped"):  # commands came late, the link still up
            for fn in t.core.hub.on_failsafe:
                fn("wt-prop", "prop")
            return
        for fn in t.core.hub.on_session if how.startswith("connected") else t.core.hub.on_offline:
            fn("wt-prop")

    t.timed += [[3, event], [3.5, lambda: after.append(entry(t)["value"])]]
    end = await t.run(code)
    assert (end["outcome"], end["message"]) == ("failed", f"The node “Prop node” {how}.")
    assert after == [] or after == [0.0]
    assert entry(t)["value"] == 0.0 and t.core.db.query("SELECT COUNT(*) FROM results")[0][0] == 0  # no row with that throttle


async def test_another_node_set_up_or_forgotten_leaves_a_running_motor_alone(tmp_path):
    # prune() runs after any node's setup changes or a node is forgotten: a motor on another node
    # keeps its throttle (only the node whose setup changes stops its motors, see hold_motors)
    t = Tunnel(tmp_path)
    add_prop_node(t)
    o = t.core.outputs
    await o.set_motor(K, True, 60)
    await o.set({K: 50.0})
    assert o.prune() == {} and entry(t)["value"] == 50.0 and o.values[K] == 90.0
    o.values[K] = 150.0  # above its highest throttle (60 % = 108°): brought inside, in degrees
    assert o.prune() == {K: 108.0} and entry(t)["value"] == 60.0


async def test_the_hub_tells_when_a_node_goes_offline(tmp_path):
    """The real connection handler: when a node's link drops, on_offline hears it (a sequence that
    set its motor then fails, see above)."""
    from types import SimpleNamespace

    from starlette.websockets import WebSocketDisconnect

    t = Tunnel(tmp_path)
    hub = t.core.hub
    gone: list = []
    hub.on_offline.append(lambda did: gone.append((did, did in hub.sessions)))
    did = "wt-0123456789ab"
    inbox = [json.dumps({"t": "hello", "device_id": did, "token": hub.token, "fw": {"version": "1"}, "hw": {},
                         "catalog_hash": "h-sim", "config_hash": ""})]
    registered: list = []

    async def receive_text():
        if inbox:
            return inbox.pop(0)
        registered.append(did in hub.sessions)
        raise WebSocketDisconnect(1000)

    async def nothing(*a, **k):
        pass

    await hub.handle(SimpleNamespace(accept=nothing, close=nothing, send_text=nothing, receive_text=receive_text,
                                     client=None))
    assert registered == [True] and gone == [(did, False)]


async def test_no_motor_runs_while_still_air_is_measured(tmp_path):
    """Zeroing, taring, a balance calibration hold the fan off while still air is averaged: a motor
    can't start then (0 % still works), and none may be running when it begins."""
    t = Tunnel(tmp_path)
    add_prop_node(t)
    o = t.core.outputs
    await o.set_motor(K, True, 100)
    t.control.hold = "Zeroing"
    with pytest.raises(OutputError) as err:
        await o.set({K: 20.0})
    assert err.value.code == "busy" and err.value.message == "Zeroing is in progress: the motor can run when it is done."
    assert (await o.set({K: 0.0}))[0]["value"] == 0.0
    t.control.hold = None
    await o.set({K: 20.0})
    from fastapi import HTTPException

    from windtunnel.api import _require_still

    with pytest.raises(HTTPException) as err2:
        _require_still(t.core)
    assert "Set the motors to 0 % first" in str(err2.value.detail)


async def test_a_setup_taken_again_clears_an_earlier_rejection(tmp_path):
    """The node rejected a setup and kept its old one; sending the old one again succeeds without a
    config.applied event (nothing changed on the node): the motor may run again."""
    t = Tunnel(tmp_path)
    add_prop_node(t)
    o = t.core.outputs
    await o.set_motor(K, True, 100)
    hub = t.core.hub
    hub.catalog_cache["h-sim"] = CATALOG
    hub.sessions["wt-prop"].config_error = "pin 26 is in use"
    assert entry(t)["failsafe_ok"] is False

    async def command(did, cmd, args):
        return {"ok": True}

    hub.command = command
    await hub.set_config("wt-prop", hub.node_rows()["wt-prop"]["config"])
    assert entry(t)["failsafe_ok"] is True and (await o.set({K: 20.0}))[0]["value"] == 20.0


async def test_every_stop_tells_the_screens_to_drop_an_unsent_throttle(tmp_path):
    """A screen may still hold a slider position it has not sent: every stop (an alarm, STOP on
    another screen) tells it, also when the server had the motor at 0 % already."""
    t = Tunnel(tmp_path)
    add_prop_node(t)
    o = t.core.outputs
    await o.set_motor(K, True, 100)
    seen: list = []
    o.events = lambda kind, data: seen.append(kind)
    o.stop_motors("user")
    assert seen == ["motors.stopped"]  # at 0 % already: nothing changed, the screens are told all the same
    await o.set({K: 30.0})
    seen.clear()
    o.stop_motors("alarm")
    assert seen == ["motors.stopped", "outputs.changed"]


async def test_the_node_failsafe_keeps_a_motor_stopped(tmp_path):
    """The node's failsafe acted (commands came late, the link still up): its throttle stored here
    goes to 0 %, so the repeater does not bring it back; other motors and outputs keep theirs."""
    from types import SimpleNamespace

    t = Tunnel(tmp_path)
    sent = add_prop_node(t)
    o = t.core.outputs
    await o.set_motor(K, True, 100)
    await o.set({K: 40.0, "propnode.strip.duty": 10.0})
    await t.core.hub._event(SimpleNamespace(device_id="wt-prop"), {
        "kind": "actuator.failsafe", "data": {"component": "prop", "action": "value", "reason": "timeout", "value": 0}})
    assert entry(t)["value"] == 0.0 and o.values["propnode.strip.duty"] == 10.0
    await o._send("wt-prop")
    assert sent[-1]["v"] == {"prop.angle": 0.0, "strip.duty": 10.0}
    await o.set({K: 30.0})
    await t.core.hub._event(SimpleNamespace(device_id="wt-prop"), {  # another component: the motor is not touched
        "kind": "actuator.failsafe", "data": {"component": "strip", "action": "hold", "reason": "timeout"}})
    assert entry(t)["value"] == 30.0


async def test_a_motor_the_sequence_drives_is_stopped_by_hand_only(tmp_path):
    """The motor's Stop on a screen while a sequence ramps it: the sequence stops (it can't send
    the motor again); a throttle above 0 % by hand is refused."""
    from windtunnel.sequences import SequenceError

    t = Tunnel(tmp_path)
    add_prop_node(t)
    await t.core.outputs.set_motor(K, True, 100)
    seen: list = []

    def by_hand():
        r = t.core.sequences
        with pytest.raises(SequenceError) as err:
            r.motors_by_hand({K: 30.0})
        seen.append(err.value.code)
        r.motors_by_hand({K: 0.0, "propnode.strip.duty": 5.0})
        asyncio.get_running_loop().create_task(t.core.outputs.set({K: 0.0}))

    t.timed += [[3, by_hand]]
    end = await t.run("set airspeed to 6\nset prop to 20\nset prop to 80 over 10 s\nwait 1 s")
    assert (end["outcome"], end["message"]) == ("stopped", "Stopped: the motor prop was stopped by hand.")
    assert seen == ["running"] and entry(t)["value"] == 0.0
    t.core.sequences.motors_by_hand({K: 50.0})  # no sequence now: anything goes (the outputs check the rest)
