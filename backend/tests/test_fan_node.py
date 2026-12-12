"""The fan driven by a node output (D70): the "fan" role, the checks before it may run, the value
sent at once and never stored, and the stop when its node goes away or its failsafe acts."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from test_sequences import CATALOG, Tunnel

from windtunnel.nodes import config_hash
from windtunnel.outputs import FAN_FAILSAFE, NodeFan, OutputError, Outputs

FAILSAFE_0 = {"timeout_ms": 500, "action": "value", "value": 0}
KEY = "fannode.drive.duty"


def add_fan_node(t: Tunnel, failsafe: dict | None = FAILSAFE_0, params: dict | None = None) -> list[dict]:
    """A node with a PWM output "drive" (into a 0-10 V module) and a lamp, online and running the
    stored setup. Returns the messages sent to it."""
    sent: list[dict] = []
    comps = [{"id": "drive", "driver": "pwm_out", "pins": {"pin": 25},
              "params": {"freq_hz": 2000, **(params or {})}, **({"failsafe": failsafe} if failsafe else {})},
             {"id": "lamp", "driver": "pwm_out", "pins": {"pin": 27}}]
    cfg = {"schema": 1, "batch_ms": 100, "components": comps}
    t.core.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                      ("wt-fan", "Fan node", "fannode", "", json.dumps(cfg), config_hash(cfg), "h-sim"))

    async def send(msg):
        sent.append(msg)

    t.core.hub.sessions["wt-fan"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None),
                                                    ota=None, config_error=None, config_warnings=[], drops=0, shift_us=0,
                                                    adopted=True, running_hash=config_hash(cfg))
    return sent


def node_fan(t: Tunnel) -> NodeFan:
    """The tunnel's fan output, as on the Pi (a demo drives the simulated tunnel instead)."""
    fan = NodeFan(t.core.outputs)
    fan.CHECK_S = 0.0  # every check afresh: the tests change the node between ticks
    t.core.control.fan = fan
    return fan


async def settle() -> None:
    for _ in range(5):
        await asyncio.sleep(0)


async def test_the_fan_runs_only_on_an_output_chosen_and_safe_for_it(tmp_path):
    t = Tunnel(tmp_path)
    c = t.core.control
    fan = node_fan(t)
    add_fan_node(t, failsafe=None)
    o = t.core.outputs
    assert "No output is chosen for the fan" in (fan.problem() or "")
    with pytest.raises(ValueError, match="not ready. No output is chosen"):
        c.start("manual")
    assert c.state_dict()["fan_problem"].startswith("No output is chosen")
    o.set_role("fan", KEY)
    # without a failsafe to 0 % it would keep the last value on a dropped link
    assert FAN_FAILSAFE in (fan.problem() or "")
    with pytest.raises(OutputError, match="servo"):
        o.set_role("aoa", KEY)


@pytest.mark.parametrize(("params", "words"), [({"initial": 20}, "value after start to 0 %"),
                                                ({"max_rate_pct_s": 10}, "fade to 0")])
async def test_the_fan_output_starts_at_0_and_follows_at_once(tmp_path, params, words):
    t = Tunnel(tmp_path)
    fan = node_fan(t)
    add_fan_node(t, params=params)
    t.core.outputs.set_role("fan", KEY)
    assert words in (fan.problem() or "")


async def test_the_fan_value_goes_out_at_once_and_is_never_stored(tmp_path):
    t = Tunnel(tmp_path)
    c = t.core.control
    o = t.core.outputs
    fan = node_fan(t)
    sent = add_fan_node(t)
    o.set_role("fan", KEY)
    assert fan.problem() is None and c.state_dict()["fan_problem"] is None
    c.manual = 40.0
    c.start("manual")
    for _ in range(40):
        c.tick(0.05)
        await settle()
    assert c.mode == "manual" and o.values[KEY] == pytest.approx(c.output) and c.output > 30
    assert sent and sent[-1]["v"]["drive.duty"] == pytest.approx(c.output)
    assert KEY not in (t.core.db.get_setting("outputs") or {})
    # not from the screens, not on the Tunnel screen, not changed while it runs
    with pytest.raises(OutputError, match="drives the fan"):
        await o.set({KEY: 10.0})
    with pytest.raises(OutputError, match="drives the fan"):
        o.set_dashboard(KEY, True)
    with pytest.raises(OutputError, match="Stop the fan first"):
        o.set_role("fan", None)
    await o.set({"fannode.lamp.duty": 50.0})  # the node's other output: stored, and sent with the fan's value
    await settle()
    assert t.core.db.get_setting("outputs") == {"fannode.lamp.duty": 50.0}
    assert sent[-1]["v"] == {"drive.duty": pytest.approx(c.output), "lamp.duty": 50.0}
    c.stop("user")
    await settle()
    assert o.values[KEY] == 0.0 and sent[-1]["v"]["drive.duty"] == 0.0


async def test_the_fan_stops_when_its_node_goes_away_and_does_not_come_back_by_itself(tmp_path):
    t = Tunnel(tmp_path)
    c = t.core.control
    fan = node_fan(t)
    add_fan_node(t)
    t.core.outputs.set_role("fan", KEY)
    c.manual = 50.0
    c.start("manual")
    c.tick(0.5)
    session = t.core.hub.sessions.pop("wt-fan")  # the Wi-Fi link dropped: the node's failsafe has it at 0 %
    c.tick(0.05)
    assert c.mode == "stopped" and c.alarm["code"] == "fan_output" and "offline" in c.alarm["message"]
    assert t.core.outputs.values[KEY] == 0.0 and fan.problem() is not None
    t.core.hub.sessions["wt-fan"] = session  # back: the fan stays stopped until started again
    for _ in range(5):
        c.tick(0.05)
        await settle()
    assert c.mode == "stopped" and t.core.outputs.values[KEY] == 0.0 and fan.problem() is None


async def test_the_nodes_failsafe_stops_the_fan(tmp_path):
    t = Tunnel(tmp_path)
    c = t.core.control
    fan = node_fan(t)
    add_fan_node(t)
    t.core.outputs.set_role("fan", KEY)
    c.manual = 50.0
    c.start("manual")
    c.tick(0.5)
    for fn in t.core.hub.on_failsafe:  # commands came late, the link is still up
        fn("wt-fan", "drive")
    c.tick(0.05)
    assert c.mode == "stopped" and "set it to 0 % by itself" in c.alarm["message"]
    assert fan.problem() is None  # stopped: it may start again when asked
    for fn in t.core.hub.on_failsafe:  # the lamp's failsafe is not the fan's
        fn("wt-fan", "lamp")
    assert fan.problem() is None


async def test_the_fan_starts_at_0_after_a_restart_and_a_new_output_takes_over_at_0(tmp_path):
    t = Tunnel(tmp_path)
    o = t.core.outputs
    add_fan_node(t)
    await o.set({KEY: 30.0})  # a dimmer before it drives the fan: its value is stored
    assert t.core.db.get_setting("outputs")[KEY] == 30.0
    o.set_role("fan", KEY)
    assert o.values[KEY] == 0.0 and KEY not in t.core.db.get_setting("outputs")
    t.core.db.set_setting("outputs", {KEY: 55.0})  # whatever was stored, e.g. by an older version
    again = Outputs(t.core.hub, t.core.db, t.store, lambda *_: None)
    assert again.values[KEY] == 0.0
    o.set_role("fan", "fannode.lamp.duty")  # another output: both at 0 %
    assert o.values[KEY] == 0.0 and o.values["fannode.lamp.duty"] == 0.0


async def test_the_linearisation_corrects_the_value_sent(tmp_path):
    t = Tunnel(tmp_path)
    fan = node_fan(t)
    add_fan_node(t)
    t.core.outputs.set_role("fan", KEY)
    fan.lin = [(0.0, 0.0), (40.0, 50.0), (100.0, 100.0)]  # 50 % duty gives 4 V
    fan.set(40.0)
    assert t.core.outputs.values[KEY] == pytest.approx(50.0)
    fan.set(0.0)
    assert t.core.outputs.values[KEY] == 0.0


def test_the_fan_node_is_not_set_up_again_while_the_fan_runs(tmp_path):
    from fastapi.testclient import TestClient

    from windtunnel.app import create_app
    from windtunnel.config import Settings

    with TestClient(create_app(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)) as client:
        core = client.app.state.core
        core.hub.catalog_cache["h-sim"] = CATALOG
        t = SimpleNamespace(core=core)
        add_fan_node(t)  # type: ignore[arg-type]
        core.outputs.set_role("fan", KEY)
        client.post("/api/auth/unlock", json={"pin": "1234"})
        core.control.mode = "manual"
        for r in (client.post("/api/nodes/wt-fan/reboot"), client.delete("/api/nodes/wt-fan"),
                  client.put("/api/nodes/wt-fan/config", json={"config": {"schema": 1, "components": []}})):
            assert r.status_code == 409 and "drives the fan" in r.json()["error"]["message"]
        core.control.stop("user")


async def test_a_dac_output_can_drive_the_fan_but_a_light_cannot(tmp_path):
    t = Tunnel(tmp_path)
    fan = node_fan(t)
    comps = [{"id": "i2c0", "driver": "i2c_bus", "pins": {"sda": 21, "scl": 22}},
             {"id": "dac", "driver": "gp8403", "pins": {}, "uses": {"bus": "i2c0"},
              "params": {"address": 88, "output": 0, "range_v": 10, "initial": 0, "max_rate_pct_s": 0}, "failsafe": FAILSAFE_0},
             {"id": "strip", "driver": "rgb_led", "pins": {"data": 27}, "failsafe": FAILSAFE_0}]
    cfg = {"schema": 1, "batch_ms": 100, "components": comps}
    t.core.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                      ("wt-dac", "DAC node", "dacnode", "", json.dumps(cfg), config_hash(cfg), "h-sim"))

    async def send(msg):
        pass

    t.core.hub.sessions["wt-dac"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None),
                                                    ota=None, config_error=None, config_warnings=[], drops=0, shift_us=0,
                                                    adopted=True, running_hash=config_hash(cfg))
    o = t.core.outputs
    with pytest.raises(OutputError, match="output in %"):
        o.set_role("fan", "dacnode.strip.level")
    o.set_role("fan", "dacnode.dac.level")
    assert fan.problem() is None


async def test_a_quick_reconnect_of_the_fan_node_stops_the_fan_and_sends_it_nothing_above_0(tmp_path):
    """The node restarted or its link dropped and came back before a control tick saw it gone:
    the old value must not reach the new connection (Codex P1)."""
    t = Tunnel(tmp_path)
    c = t.core.control
    o = t.core.outputs
    fan = node_fan(t)
    sent = add_fan_node(t)
    o.set_role("fan", KEY)
    c.manual = 50.0
    c.start("manual")
    c.tick(0.5)
    await settle()
    assert o.values[KEY] > 0
    for fn in t.core.hub.on_session:  # the new connection, before it gets anything
        fn("wt-fan")
    assert o.values[KEY] == 0.0
    n = len(sent)
    c.tick(0.05)
    await settle()
    assert c.mode == "stopped" and "connected again" in c.alarm["message"]
    assert all(m["v"]["drive.duty"] == 0.0 for m in sent[n:])
    assert fan.problem() is None  # stopped: it may be started again


async def test_a_role_change_is_seen_at_once_despite_the_check_cache(tmp_path):
    t = Tunnel(tmp_path)
    c = t.core.control
    o = t.core.outputs
    fan = node_fan(t)
    fan.CHECK_S = 60.0  # the cache would hide a change for a minute
    add_fan_node(t)
    o.set_role("fan", KEY)
    assert fan.problem() is None
    o.set_role("fan", None)
    with pytest.raises(ValueError, match="No output is chosen"):
        c.start("manual")
    o.set_role("fan", "fannode.lamp.duty")  # not set up for the fan: refused at once too
    assert "failsafe" in (fan.problem() or "")
