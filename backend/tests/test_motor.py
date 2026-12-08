"""A servo output used as a motor through its ESC (D64): 0-100 % throttle on the same servo signal,
its failsafe, and 0 % on every fan stop and every end of a sequence."""

from __future__ import annotations

import asyncio
import json

import pytest
from test_sequences import CATALOG, Tunnel

from windtunnel import sequence_lang as L
from windtunnel.outputs import MOTOR_FAILSAFE, OutputError

FAILSAFE_0 = {"timeout_ms": 500, "action": "value", "value": 0}


@pytest.fixture()
def client(tmp_path):
    from fastapi.testclient import TestClient

    from windtunnel.app import create_app
    from windtunnel.config import Settings

    with TestClient(create_app(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)) as c:
        yield c


def add_prop_node(t: Tunnel, failsafe: dict | None = FAILSAFE_0) -> list[dict]:
    """A node with a servo output "prop" (0-180°, 1000-2000 µs) and an LED strip, both online."""
    sent: list[dict] = []
    comps = [{"id": "prop", "driver": "servo_pwm", "pins": {"signal": 26},
              "params": {"min_us": 1000, "max_us": 2000, "min_deg": 0, "max_deg": 180, "max_rate_deg_s": 90},
              **({"failsafe": failsafe} if failsafe else {})},
             {"id": "strip", "driver": "pwm_out", "pins": {"pin": 27}}]
    t.core.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                      ("wt-prop", "Prop node", "propnode", "", json.dumps({"schema": 1, "batch_ms": 100, "components": comps}),
                       "", "h-sim"))

    async def send(msg):
        sent.append(msg)

    from types import SimpleNamespace

    t.core.hub.sessions["wt-prop"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None),
                                                     ota=None, config_error=None, drops=0, shift_us=0, adopted=True)
    return sent


def entry(t: Tunnel, key: str = "propnode.prop.angle") -> dict:
    return next(e for e in t.core.outputs.entries() if e["key"] == key)


async def test_a_servo_becomes_a_motor_in_percent_on_the_same_signal(tmp_path):
    t = Tunnel(tmp_path)
    sent = add_prop_node(t)
    o = t.core.outputs
    e = entry(t)
    assert (e["kind"], e["unit"], e["motor"], e["failsafe_ok"], e["rate"]) == ("angle", "°", None, True, 90.0)
    await o.set({"propnode.prop.angle": 90.0})  # a servo angle, before it is a motor
    e = await o.set_motor("propnode.prop.angle", True, 60)
    assert {k: e[k] for k in ("kind", "unit", "min", "max", "value", "rate", "failsafe_ok")} == {
        "kind": "motor", "unit": "%", "min": 0.0, "max": 60.0, "value": 0.0, "rate": 50.0, "failsafe_ok": True}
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
    assert (o.kind, o.unit, o.min, o.max, o.failsafe_ok, o.rate) == ("motor", "%", 0.0, 60.0, True, 50.0)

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
              "params": {"min_us": 1000, "max_us": 2000, "min_deg": 0, "max_deg": 180}},
             {"id": "strip", "driver": "pwm_out", "pins": {"pin": 27}}]
    core.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                    ("wt-prop", "Prop node", "propnode", "", json.dumps({"schema": 1, "batch_ms": 100, "components": comps}),
                     "", "h-sim"))

    async def send(msg):
        pass

    core.hub.sessions["wt-prop"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None),
                                                   ota=None, config_error=None, drops=0, shift_us=0, adopted=True)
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
