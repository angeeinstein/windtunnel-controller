"""Sequences (D63, docs/spec/sequences.md): the language (parser, formatter, checker, plan), the
runner against a fast simulated tunnel, results and the API."""

from __future__ import annotations

import pytest

from windtunnel import sequence_lang as L

# ---------------------------------------------------------------- a tunnel for the check
ENTRIES = [
    {"key": "aoa.aoa.angle", "node": "n1", "node_name": "AoA servo", "component": "aoa", "channel": "angle",
     "driver": "servo_pwm", "kind": "angle", "unit": "°", "min": -15, "max": 25, "online": True, "roles": ["aoa"]},
    *[{"key": f"smoke.light.{ch}", "node": "n2", "node_name": "Smoke node", "component": "light", "channel": ch,
       "driver": "rgb_led", "kind": kind, "unit": unit, "min": 0, "max": hi, "online": False, "roles": []}
      for ch, kind, unit, hi in (("level", "level", "%", 100), ("hue", "hue", "°", 360), ("sat", "sat", "%", 100))],
    {"key": "smoke.pump.state", "node": "n2", "node_name": "Smoke node", "component": "pump", "channel": "state",
     "driver": "gpio_out", "kind": "switch", "unit": "", "min": 0, "max": 1, "online": False, "roles": []},
    {"key": "model.flap.angle", "node": "n3", "node_name": "Model node", "component": "flap", "channel": "angle",
     "driver": "servo_pwm", "kind": "angle", "unit": "°", "min": -20, "max": 20, "online": True, "roles": []},
    {"key": "model.pump.state", "node": "n3", "node_name": "Model node", "component": "pump", "channel": "state",
     "driver": "gpio_out", "kind": "switch", "unit": "", "min": 0, "max": 1, "online": True, "roles": []},
    {"key": "model.heater.duty", "node": "n3", "node_name": "Model node", "component": "heater", "channel": "duty",
     "driver": "pwm_out", "kind": "level", "unit": "%", "min": 0, "max": 100, "online": True, "roles": []},
]
CHANNELS = [{"key": k, "unit": u, "label": lbl} for k, u, lbl in (
    ("airspeed", "m/s", "Airspeed"), ("tair", "°C", "Air temperature"), ("q", "Pa", "Dynamic pressure"),
    ("lift", "N", "Lift"), ("drag", "N", "Drag"), ("cl", "", "C_L"), ("cd", "", "C_D"))]


@pytest.fixture()
def ctx() -> L.Context:
    return L.build_context(ENTRIES, {"aoa": "aoa.aoa.angle"}, CHANNELS, 25.0, 2.0)


def problems(code: str, ctx: L.Context) -> list[dict]:
    return L.analyse(code, ctx)["problems"]


def messages(code: str, ctx: L.Context, severity: str | None = None) -> list[str]:
    return [p["message"] for p in problems(code, ctx) if severity is None or p["severity"] == severity]


# ---------------------------------------------------------------- parser and formatter
PROGRAMS = [
    "set airspeed to 10\n",
    "% only a comment\n",
    "set airspeed to v over 10 s     % ramp\n",
    "set fan to 40 at 5 per s\nset aoa to -4 at 2 deg per s\nset airspeed to 2 * 3 + 1 at 1 m/s per s\n",
    "set light to cyan 80\nset light to off\nset light to on\nset light to white\nset pump to on\nset light to 50\n",
    "wait 3 s\nwait 2 min\nwait until steady\nwait until steady (max 30 s)\nwait until tair < 30 (max 2 min)\n",
    'capture 10 s as "polar"\ncapture 1.5 min as "t2"\nmark "smoke on"\nstop "Air too warm"\nstop\n',
    "for v = [10 15 20]\n    for a = -4:2:12\n        for b = 0:3\n            wait 1 s\n        end\n    end\nend\n",
    "repeat 3 times\n    wait 1 s\nend\nwhile tair > 30 (max 20 times)\n    wait 1 s\nend\n"
    "while tair > 30 && ~(q < 2) || cl >= 1 (max 2 min)\n    wait 1 s\nend\n",
    "if tair > 35\n    stop \"hot\"\nelseif tair > 30 % warm\n    mark \"warm\"\nelse\n    wait 1 s\nend\n",
    "if tair ~= 3\nend\nfor v = [1]\nend     % after the loop\n",
    "% header\n%% a section\n%\nset airspeed to -(2 * v) ^ 2 / max(1, 2)   %%\n\nat end % last\n    set aoa to 0\n"
    "    % note at the end\nend\n",
    "set aoa to 1e-05 + 0.1\nset aoa to sqrt(4) - -2\n",
]


@pytest.mark.parametrize("code", PROGRAMS)
def test_parse_format_round_trip(code):
    p, probs = L.parse(code)
    assert [x for x in probs if x["syntax"]] == []
    text = L.format_program(p)
    p2, probs2 = L.parse(text)
    assert probs2 == []
    assert L.strip_positions(p2) == L.strip_positions(p)  # parse(format(p)) == p
    assert L.format_program(p2) == text  # canonical: formatting twice changes nothing


def test_the_tree_has_ids_lines_and_comments():
    code = "% Polar\nfor v = [10 15] % speeds\n    set airspeed to v over 10 s\nend\nif tair>35\nelse  % else note\nend % done\n"
    p, probs = L.parse(code)
    assert probs == []
    note, loop, cond, after = p["body"]
    assert note == {"t": "note", "id": "s1", "line": 1, "note": None, "text": "Polar"}
    assert loop["t"] == "for" and loop["var"] == "v" and loop["range"] == {"kind": "list", "values": [10, 15]}
    assert (loop["line"], loop["note"]) == (2, "speeds")
    s = loop["body"][0]
    assert s == {"t": "set", "id": "s3", "line": 3, "note": None, "out": "airspeed", "value": "v", "mode": "over",
                 "dur": 10, "dur_unit": "s", "rate": None, "rate_unit": None}
    assert cond["branches"][0]["cond"] == "tair > 35" and cond["else"][0]["text"] == "else note"
    assert after == {"t": "note", "id": after["id"], "line": 7, "note": None, "text": "done"}
    assert len({x["id"] for x in L.walk(p["body"])}) == 6


def test_samples_check_clean_and_are_canonical(ctx):
    for code in L.SAMPLES.values():
        p, _ = L.parse(code)
        assert L.format_program(p) == code
        assert [x for x in problems(code, ctx) if x["severity"] == "error"] == []


def test_semicolons_and_single_quotes_are_accepted():
    p, probs = L.parse("wait 3 s;\nmark 'it''s'\nmark 'a 100% b'\n")
    assert probs == []
    assert p["body"][0]["n"] == 3 and p["body"][1]["text"] == "it's" and p["body"][2]["text"] == "a 100% b"


SYNTAX = {
    "x = 3": "Setting a variable (x = …) is not part of sequences",
    "break": "break is not part of sequences",
    "continue": "continue is not part of sequences",
    "switch a": "Use if … elseif … else … end",
    "pause(3)": "Use wait 3 s instead of pause(3)",
    "disp('hi')": 'use mark "text"',
    "sett airspeed to 3": "Did you mean set?",
    "Wait 3 s": "Did you mean wait?",
    "set airspeed 15": "A set line looks like: set airspeed to 15",
    "set airspeed = 15": "Write to instead of =: set airspeed to 15",
    "set airspeed to 15 m/s": "Write the number without its unit: 15, not 15 m/s",
    "set aoa to 5 deg": "Write the number without its unit: 5, not 5 deg",
    "set airspeed to 15 over 10": "A ramp looks like: set airspeed to 15 over 10 s",
    "set fan to 50 at 5 % per s": "for a percentage, without a unit: set fan to 50 at 5 per s",
    "wait 3": "Write the time in s or min: wait 3 s",
    "wait(3)": "Write the time in s or min: wait 3 s",
    "wait until": "A wait line looks like",
    "wait until steady (max 2)": "A limit looks like (max 2 min) or (max 30 s)",
    "capture 10 s": 'A capture line looks like: capture 10 s as "polar"',
    "capture 10 s as polar": 'Put the text in quotes: capture 10 s as "polar"',
    "mark hi": 'Put the text in quotes: mark "your text"',
    "for v = foo\nend": "After = comes a list like [10 15 20] or a range like -4:2:12",
    "for v = [1:3]\nend": "Write the range without brackets",
    "for v = [1 x]\nend": "“x” is not a number",
    "for v in [1 2]\nend": "A for line looks like: for v = [10 15 20]",
    "if\nend": "An if line looks like: if tair > 35",
    "if x = 3\nend": "Write == to compare",
    "if a != b\nend": "Write ~= for “not equal”",
    "if a & b\nend": "Write && for “and”",
    "if a and b\nend": "Write && instead of “and”",
    "if !a\nend": "Write ~ for “not”",
    "if a < b < c\nend": "Compare two values at a time",
    "if true\nend": "true and false are not used here",
    "else": "else has no if above it.",
    "elseif x > 1": "elseif has no if above it.",
    "end": "This end has no for, if, while, repeat or at end to close.",
    "for v = [1 2]": "This for has no end.",
    "at end\nset aoa to 0": "This at end has no end.",
    "if x > 1\nelse\nelse\nend": "This if already has an else.",
    "if x > 1\nelse\nelseif y > 1\nend": "elseif can't come after else.",
    "if x > 1\nelse if y > 1\nend": "Write elseif as one word",
    "for v = [1]\nendfor": "Write end (as in MATLAB).",
    "at end\nwait 3 s\nend": "Only set lines can go in at end",
    "for v = [1]\nat end\nend\nend": "at end can only be used at the outer level",
    "at end\nend\nat end\nend": "There is already an at end block",
    "repeat 3": "A repeat line looks like: repeat 3 times",
    "while x > 1 (max 3 hours)\nend": "A limit looks like (max 20 times), (max 30 s) or (max 2 min)",
    "set airspeed to (3": "A “)” is missing.",
    "set airspeed to 3 +": "A value is missing at the end.",
    "set airspeed to 3 4": "“4” is unexpected here",
    "set airspeed to 3 # 4": "“#” can't be used",
    "function f()": "Functions are not part of sequences",
    "try": "try is MATLAB, but not part of sequences",
    "hello world": "I can't read “hello world”. A line starts with set, wait",
}


@pytest.mark.parametrize("code", list(SYNTAX))
def test_every_syntax_error_explains_itself(code):
    _, probs = L.parse(code)
    assert probs, code
    assert all(p["syntax"] and p["severity"] == "error" and p["line"] for p in probs)
    assert SYNTAX[code] in probs[0]["message"], probs


def test_a_broken_block_opener_does_not_mismatch_its_end():
    _, probs = L.parse("for v = foo\n    wait 1 s\nend\nwait 2 s\n")
    assert len(probs) == 1 and probs[0]["line"] == 1


def test_the_block_editor_keeps_its_ids(ctx):
    code = "for v = [10 15]\n    set airspeed to v\n    wait until steady\nend\n"
    tree, _ = L.parse(code)
    tree["body"][0]["id"] = "loop-1"
    tree["body"][0]["body"][1]["id"] = "w"
    tree["body"][0]["body"].insert(0, {"t": "mark", "text": "new"})  # a new block without an id
    res = L.analyse_program(tree, ctx)
    assert res["code"] == 'for v = [10 15]\n    mark "new"\n    set airspeed to v\n    wait until steady\nend\n'
    body = res["program"]["body"][0]
    assert body["id"] == "loop-1" and body["body"][2]["id"] == "w" and body["body"][0]["id"] not in ("loop-1", "w")
    assert body["body"][0]["line"] == 2
    with pytest.raises(L.ProgramError):
        L.analyse_program({"body": [{"t": "set", "out": "airspeed"}]}, ctx)
    with pytest.raises(L.ProgramError):
        L.analyse_program({"body": [{"t": "mark", "text": "a\nb"}]}, ctx)


# ---------------------------------------------------------------- the check
def test_names_ambiguity_and_suggestions(ctx):
    assert messages("set airspeeed to 3", ctx) == ["“airspeeed” is not an output. Did you mean airspeed?"]
    assert messages("set pump to on", ctx) == ["“pump” is on more than one node: write smoke.pump or model.pump."]
    assert messages("set model.pump to on\nset smoke.pump to off", ctx, "error") == []
    assert messages("set tair to 3", ctx) == ["“tair” is a measured channel; it can be read, not set."]
    assert messages("set flap.angle to 3\nset model.flap to 3\nset aoa.aoa.angle to 3\nset light.hue to 400", ctx, "error") == []
    assert messages("if tiar > 3\nend", ctx) == ["“tiar” is not a known name. Did you mean tair?"]
    assert messages("if light > 3\nend", ctx)[0].startswith("“light” is an output.")
    assert messages("set airspeed to tair > 3", ctx) == ["airspeed takes a number; “tair > 3” is a condition."]
    assert messages("if tair\nend", ctx) == ["if needs a condition, like tair > 35."]
    assert messages("if tair > 3 && q\nend", ctx) == ["Both sides of && must be conditions; “q” is a value."]
    assert messages("if ~tair\nend", ctx) == ["~ (not) goes in front of a condition, like ~(tair > 35)."]


def test_the_aoa_needs_an_output():
    bare = L.build_context([], {}, CHANNELS, 25.0, 2.0)
    assert messages("set aoa to 3", bare)[0] == ("No output moves the angle of attack: choose its servo on the Tunnel "
                                                 "screen, under Now → AoA moved by.")
    # without the role, a component called aoa is the AoA (the demo's servo node)
    comp = L.build_context([{**ENTRIES[0], "roles": []}], {}, CHANNELS, 25.0, 2.0)
    assert messages("set aoa to 3", comp) == []


def test_units_and_values_per_output(ctx):
    assert messages("set model.pump to 3", ctx) == ["model.pump is a switch: set it to on or off (or 1 or 0)."]
    assert messages("set model.pump to on over 3 s", ctx) == ["A switch can't ramp: remove “over …”."]
    assert messages("set aoa to on", ctx) == ["aoa takes a number in °, not “on”."]
    assert messages("set light to cyan 120", ctx, "error") == ["brightness: 120 % is above its limit of 100 %."]
    assert messages("set light to 50 over 2 s", ctx, "error") == ["A light changes at once: remove “over …”."]
    assert messages("set airspeed to 10 at 1 deg per s", ctx) == ["airspeed changes in m/s per s: write at 1 m/s per s."]
    assert messages("set fan to 10 at 1 m/s per s", ctx)[0].startswith("fan changes in % per s: write the rate without a unit")
    assert messages("set aoa to 10 at 2 deg per s\nset aoa to 5 at 2 ° per s\nset fan to 3 at 1 per s", ctx) == []
    assert messages("set aoa to 3 over 0 s", ctx) == ["A ramp takes at least 0.1 s."]


def test_limits_also_through_loop_values(ctx):
    assert messages("set airspeed to 30", ctx) == ["airspeed: 30 m/s is above the maximum airspeed of 25 m/s."]
    assert messages("for v = [10 40]\n    set airspeed to v\nend", ctx) == [
        "airspeed: 40 m/s is above the maximum airspeed of 25 m/s (v goes up to 40)."]
    assert messages("for a = -20:5:10\n    set aoa to a / 2\nend", ctx) == []
    assert messages("for a = -20:5:10\n    set aoa to a\nend", ctx) == ["aoa: -20° is below its limit of -15° (a goes down to -20)."]
    assert messages("for v = 5:5:30\n    for k = [1 2]\n        set airspeed to v * k\n    end\nend", ctx) == [
        "airspeed: 60 m/s is above the maximum airspeed of 25 m/s (v * k goes up to 60)."]
    assert messages("set airspeed to tair", ctx) == []  # known only while running


def test_missing_limits_and_loop_sizes(ctx):
    assert messages("wait until tair < 3", ctx) == ["wait until needs a limit, like (max 2 min), so it can never wait for ever."]
    assert messages("while tair > 3\nend", ctx) == ["while needs a limit, like (max 20 times), so it can never run for ever."]
    assert messages("while tair > 3 (max 2000 times)\nend", ctx) == ["A while's limit is 1 to 1000 times."]
    assert messages("for v = 1:0.001:3\nend", ctx) == ["Too many values (more than 1000)."]
    assert messages("for v = 5:1:1\nend", ctx)[0].startswith("5:1:1 has no values")
    assert messages("for v = 1:0:3\nend", ctx) == ["The step of a range can't be 0."]
    assert messages("repeat 2000 times\nend", ctx) == ["repeat takes 1 to 1000 times."]
    assert messages("wait 3 h", ctx)  # a syntax error
    assert messages("wait 200 min", ctx) == ["A wait can be at most 2 h."]
    assert messages('capture 20 min as "x"', ctx) == ["A capture takes 1 s to 10 min."]
    assert messages('capture 10 s as "1x"', ctx)[0].startswith("A table's name is used as a MATLAB variable")
    assert messages("", ctx) == ["The sequence is empty: add a line such as set airspeed to 10."]
    assert messages("at end\n    set airspeed to 0\nend\nwait 1 s", ctx) == [
        "The fan always turns off when a sequence ends: at end can't set the airspeed or the fan."]


def test_warnings(ctx):
    w = problems("set light to on\nset pump.state to on\nfor tair = [1 2]\nend\nset fan to 30\nwait until steady\n"
                 "at end\n    set aoa to 0 over 3 s\nend", ctx)
    assert [(p["line"], p["severity"], p["message"]) for p in w] == [
        (1, "warning", "The node “Smoke node” is offline: light can't be set until it is back."),
        (2, "error", "“pump.state” is on more than one node: write smoke.pump or model.pump."),
        (3, "warning", "“tair” is also a channel (Air temperature). Inside this loop, tair means the loop value."),
        (6, "warning", "wait until steady waits for the airspeed controller, but here the sequence holds fan power: "
                       "use set airspeed to … first, or wait a time."),
        (8, "warning", "At the end, outputs are set at once: the ramp is left out."),
    ]
    assert messages("for a = [1]\n    for a = [2]\n    end\nend", ctx) == [
        "“a” is already the loop variable of the for on line 1: pick another name."]


# ---------------------------------------------------------------- the plan
def test_plan_duration_captures_and_timeline(ctx):
    code = ("for v = [10 20]\n    set airspeed to v over 10 s\n    wait until steady\n    for a = [0 4]\n"
            "        set aoa to a\n        wait 3 s\n        capture 10 s as \"polar\"\n    end\nend\n"
            "at end\n    set aoa to 0\nend\n")
    plan = L.analyse(code, ctx)["plan"]
    # per speed: ramp 10 s (the setpoint at 2 m/s per s needs 5 s), steady 8 s, 2 × (3 + 10) s
    assert plan["duration_s"] == 2 * (10 + 8 + 26) and plan["estimated"] is True
    assert plan["captures"] == {"polar": 4} and plan["outputs"] == ["airspeed", "aoa"]
    air = plan["spans"]["airspeed"]
    assert air[0] == {"t0": 0.0, "t1": 10.0, "from": 0.0, "to": 10.0, "kind": "ramp", "id": "s2"}
    assert air[1]["kind"] == "estimate" and (air[1]["t0"], air[1]["t1"]) == (10.0, 18.0)
    assert air[-1] == {"t0": 88.0, "t1": 88.0, "from": 20.0, "to": 0.0, "kind": "step", "id": None}  # the fan stops
    assert plan["spans"]["aoa"][-1]["to"] == 0 and plan["lanes"]["aoa"]["unit"] == "°"
    # a step of the airspeed: the program goes on while the setpoint ramps; steady waits for it
    plan = L.analyse("set airspeed to 20\nwait until steady\nwait 1 s", ctx)["plan"]
    assert plan["duration_s"] == 10 + 8 + 1
    assert L.analyse("wait 10 s\nwait 1 min", ctx)["plan"] == {**L.analyse("wait 10 s\nwait 1 min", ctx)["plan"],
                                                               "duration_s": 70, "estimated": False}
    # a stop that is reached ends the plan; a condition on measured values counts as false
    plan = L.analyse("wait 5 s\nif tair > 30\n    wait 100 s\nend\nstop\nwait 50 s", ctx)["plan"]
    assert plan["duration_s"] == 5
    # an empty loop round takes one tick; while counts as its limit
    assert L.analyse("repeat 10 times\n    mark \"x\"\nend", ctx)["plan"]["duration_s"] == 1.0
    assert L.analyse("while tair > 3 (max 2 min)\n    wait 10 s\nend", ctx)["plan"]["duration_s"] == 120


def test_plan_is_capped(ctx):
    plan = L.analyse("repeat 1000 times\n    repeat 1000 times\n        wait 1 min\n    end\nend", ctx)["plan"]
    assert plan["truncated"] and plan["estimated"] and plan["duration_s"] <= L.PLAN_MAX_S + 60


# ---------------------------------------------------------------- the runner, on a fast simulated tunnel
import asyncio  # noqa: E402
import json  # noqa: E402
from pathlib import Path  # noqa: E402
from types import SimpleNamespace  # noqa: E402

from windtunnel.app import Core  # noqa: E402
from windtunnel.clock import now_us  # noqa: E402
from windtunnel.config import Settings  # noqa: E402

CATALOG = json.loads((Path(__file__).parents[1] / "windtunnel" / "sim" / "catalog.json").read_text())


class Tunnel:
    """A dev core whose plant, readings, control loop and derived values run on a virtual clock
    (as the tuning's tests do), with an AoA servo node that moves the simulated model."""

    def __init__(self, path: Path, role: bool = False, stale: tuple[str, ...] = ()) -> None:
        self.core = c = Core(Settings(mode="dev", data_dir=path), start_sim=False)
        self.control, self.plant, self.store = c.control, c.plant, c.store
        self.control.ui_clients = 1
        self.clock = 0.0
        self.n = 0
        self.stale: set[str] = set(stale)  # channels that get no values
        self.hooks: list = []  # fn(clock), called on every step
        self.timed: list = []  # [seconds after the run's start, fn]: each called once
        self.t0 = 0.0
        self.sent: list[dict] = []
        c.hub.catalog_cache["h-sim"] = CATALOG
        comps = [{"id": "aoa", "driver": "servo_pwm", "pins": {"signal": 25},
                  "params": {"min_deg": -15, "max_deg": 25, "max_rate_deg_s": 10}},
                 {"id": "light", "driver": "rgb_led", "pins": {"data": 4}, "params": {"count": 1}}]
        c.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                     ("wt-aoa", "AoA servo", "aoa", "aoa", json.dumps({"schema": 1, "batch_ms": 100, "components": comps}),
                      "", "h-sim"))

        async def send(msg):
            self.sent.append(msg)
            if "aoa.angle" in msg["v"]:
                self.plant.aoa_deg = msg["v"]["aoa.angle"]

        c.hub.sessions["wt-aoa"] = SimpleNamespace(send=send, state={}, hello={"fw": {}}, ws=SimpleNamespace(client=None),
                                                   ota=None, config_error=None, drops=0, shift_us=0, adopted=True)
        if role:
            c.outputs.set_role("aoa", "aoa.aoa.angle")
        c.sequences.sleep, c.sequences.now = self.sleep, lambda: self.clock
        self.feed()

    def feed(self) -> None:
        p, t = self.plant, now_us()
        v = max(0.0, p.airspeed())
        loads = p.loads()
        lift, drag = loads["Fz"], loads["Fx"]
        for k, x in (("airspeed", v), ("q", 0.5 * p.rho * v * v), ("tair", p.t_air), ("lift", lift), ("drag", drag)):
            if k not in self.stale:
                self.store.add(k, [(t, x, 1)])

    async def sleep(self, dt: float) -> None:
        for _ in range(max(1, round(dt / 0.05))):
            self.plant.step(0.05)
            self.clock += 0.05
            self.n += 1
            self.feed()
            self.control.tick(0.05)
            if self.n % 2 == 0:
                self.core.deriver.frame()
            for fn in list(self.hooks):
                fn(self.clock)
            for item in list(self.timed):
                if self.clock - self.t0 >= item[0] - 1e-6:
                    self.timed.remove(item)
                    item[1]()
        await asyncio.sleep(0)

    async def run(self, code: str, name: str = "Test") -> dict:
        seq = await self.core.sequences.save(None, name, code)
        ended: list[dict] = []
        events = self.core.ui.event

        def spy(kind, data):
            if kind == "sequence.ended":
                ended.append(data)
            events(kind, data)

        self.core.sequences.events = spy
        self.t0 = self.clock
        await self.core.sequences.start(seq["id"])
        await asyncio.wait_for(self.core.sequences.task, 120)
        assert self.core.sequences.active is None and len(ended) == 1
        return ended[0]


async def test_a_polar_runs_end_to_end_with_results(tmp_path):
    import time

    t = Tunnel(tmp_path, role=True)
    r = t.core.sequences
    started = time.monotonic()
    end = await t.run(L.SAMPLES["Polar at three speeds"], "Polar")
    assert time.monotonic() - started < 60
    assert end["outcome"] == "finished" and end["message"] == "" and end["line"] is None
    assert 300 < t.clock < 600  # about the plan's length
    assert t.control.mode == "stopped" and t.control.output == 0.0 and t.control.sequence_owner is None
    # at end: the AoA back to 0, stored, and the recorded AoA follows
    assert t.core.outputs.values["aoa.aoa.angle"] == 0 and t.core.db.get_setting("outputs")["aoa.aoa.angle"] == 0
    assert t.core.deriver.constants["aoa"] == 0
    run = t.core.runs.get(end["run_id"])
    assert run["name"] == "Sequence · Polar" and run["t1"] is not None
    res = r.results(end["run_id"])
    assert res["sequence"]["name"] == "Polar" and [x["name"] for x in res["tables"]] == ["polar"]
    tbl = res["tables"][0]
    assert len(tbl["rows"]) == 27
    row = tbl["rows"][5]
    assert row["vars"] == {"v": 10, "a": 6} and row["set"] == {"airspeed": 10, "aoa": 6}
    assert row["units"]["vars"] == {"v": "m/s", "a": "°"} and row["units"]["values"]["lift"] == "N"
    mean, std, n = row["values"]["airspeed"]
    assert abs(mean - 10) < 0.5 and 0 <= std < 0.5 and n >= 150  # 10 s of 20 Hz readings
    assert row["t1"] - row["t0"] > 0 and row["values"]["cl"][2] > 0
    lifts = [x["values"]["lift"][0] for x in tbl["rows"][:9]]
    assert lifts == sorted(lifts)  # more angle, more lift
    cols = {c["key"]: c for c in tbl["columns"]}
    assert cols["v"]["group"] == "vars" and cols["set_aoa"] == {"key": "set_aoa", "name": "aoa", "group": "set", "unit": "°"}
    # the list of runs with results, and CSV for MATLAB
    runs = r.result_runs(None)
    assert runs[0]["run_id"] == end["run_id"] and runs[0]["tables"] == [{"name": "polar", "rows": 27}]
    name, text = r.export_csv(end["run_id"], "polar")
    lines = text.splitlines()
    assert name.startswith("Polar_polar_") and name.endswith(".csv") and len(lines) == 2 + 27
    head, units = lines[0].split(","), lines[1].split(",")
    assert head[:5] == ["t", "v", "a", "set_airspeed", "set_aoa"]
    i = head.index("lift")
    assert head[i + 1:i + 3] == ["lift_std", "lift_n"]  # each mean with its spread and its sample count
    assert units[i:i + 3] == ["N", "N", ""] and units[0] == "s"
    n = [int(line.split(",")[i + 2]) for line in lines[2:]]
    assert n == [x["values"]["lift"][2] for x in tbl["rows"]] and min(n) > 0
    # the events of the run: a step per line for the export, captures, the end
    evs = t.core.db.events(run["t0"], run["t1"] + 1, ["sequence.capture", "sequence.step", "sequence.ended"])
    assert sum(e["kind"] == "sequence.capture" for e in evs) == 27
    assert evs[-1]["kind"] == "sequence.ended" and evs[-2]["data"] == {"sequence": None, "step": None}
    assert (await r.list())[-1]["last_run"]["outcome"] == "finished"


async def test_stop_runs_at_end_and_turns_the_fan_off(tmp_path):
    t = Tunnel(tmp_path)
    t.timed.append([15, lambda: t.control.stop("user")])
    end = await t.run("set airspeed to 8\nset aoa to 5\nwait 1 min\n\nat end\n    set aoa to -2\n    set light to off\nend\n")
    assert (end["outcome"], end["message"], end["line"]) == ("stopped", "Stopped with STOP.", 3)
    assert t.control.mode == "stopped" and t.core.outputs.values["aoa.aoa.angle"] == -2
    assert t.core.outputs.values["aoa.light.level"] == 0
    assert t.core.runs.open_run() is None


async def test_a_stop_line_ends_as_stopped_with_its_message(tmp_path):
    t = Tunnel(tmp_path)
    end = await t.run('set fan to 40\nwait 6 s\nif airspeed > 1\n    stop "Fast enough"\nend\nwait 1 min')
    assert (end["outcome"], end["message"], end["line"]) == ("stopped", "Fast enough", 4)
    assert t.control.mode == "stopped" and t.clock < 7


async def test_a_stale_channel_fails_the_sequence(tmp_path):
    t = Tunnel(tmp_path, stale=("lift",))
    end = await t.run("set airspeed to 6\nwait 1 s\nwait until lift > 1 (max 30 s)\n")
    assert end["outcome"] == "failed" and end["line"] == 3
    assert end["message"].startswith("lift has no fresh value: the sequence stopped so it never acts on old data")
    assert t.control.mode == "stopped"


async def test_limits_of_waits_fail_and_steady_needs_airspeed_control(tmp_path):
    t = Tunnel(tmp_path)
    end = await t.run("set airspeed to 6\nwait until airspeed > 50 (max 5 s)")
    assert end["outcome"] == "failed" and end["message"] == "“airspeed > 50” did not happen within 5 s."
    end = await t.run("set fan to 20\nwait until steady", "B")
    assert end["outcome"] == "failed" and "needs the airspeed to be controlled" in end["message"]


async def test_pause_freezes_and_skip_ends_a_wait(tmp_path):
    t = Tunnel(tmp_path)
    r = t.core.sequences
    seen: dict = {}

    def unpause():
        seen["paused"] = r.status()
        r.pause(False)

    t.timed += [[2, lambda: r.pause(True)], [12, unpause], [14, r.skip_wait]]
    end = await t.run('set aoa to 3\nwait 30 s\nmark "after"\nwait 2 s')
    assert end["outcome"] == "finished"
    st = seen["paused"]
    assert st["state"] == "paused" and abs(st["elapsed_s"] - 2) < 0.3 and st["line"] == 2
    assert st["doing"] == "Waiting 30 s" and st["left_s"] > 25
    assert 15.5 < t.clock < 17  # 2 s, paused 10 s, 2 s more, skipped, then 2 s
    kinds = [e["kind"] for e in t.core.db.events(0, now_us() + 10**6, ["sequence.paused", "sequence.skip_wait", "sequence.mark"])]
    assert kinds == ["sequence.paused", "sequence.paused", "sequence.skip_wait", "sequence.mark"]
    with pytest.raises(Exception, match="No sequence is running"):
        r.pause(True)


async def test_taking_over_by_hand_ends_it_as_stopped_and_leaves_the_fan_to_the_operator(tmp_path):
    t = Tunnel(tmp_path)
    t.timed.append([5, lambda: t.control.set_target(4.0)])
    code = "set airspeed to 8\nset aoa to 5\nwait 1 min\n\nat end\n    set aoa to -2\nend\n"
    end = await t.run(code)
    assert (end["outcome"], end["message"]) == ("stopped", "The airspeed target was changed by hand.")
    # the fan runs on as the operator set it; at end still runs for the other outputs
    assert t.control.mode == "airspeed" and t.control.target == 4.0 and t.control.sequence_owner is None
    assert t.core.outputs.values["aoa.aoa.angle"] == -2 and t.core.runs.open_run() is None
    t.control.stop("user")
    t.timed.append([5, lambda: t.control.set_mode("manual")])
    end = await t.run("set airspeed to 8\nwait 1 min", "B")
    assert (end["outcome"], end["message"]) == ("stopped", "The fan was switched to fan power by hand.")
    assert t.control.mode == "manual" and t.control.output > 0
    t.control.stop("user")


async def test_the_controller_stopping_on_its_own_fails_it(tmp_path):
    t = Tunnel(tmp_path)

    def alarm():
        t.control.raise_alarm("overspeed", "The airspeed was above 33 m/s: the fan was stopped.")
        t.control.stop("overspeed")

    t.timed.append([3, alarm])
    end = await t.run("set airspeed to 8\nwait 1 min")
    assert (end["outcome"], end["message"], end["line"]) == ("failed", "The airspeed was above 33 m/s: the fan was stopped.", 2)


async def test_fan_and_airspeed_switch_inside_a_sequence(tmp_path):
    t = Tunnel(tmp_path)
    modes = []
    t.hooks.append(lambda clock: modes.append(t.control.mode))
    end = await t.run("set fan to 30 over 3 s\nwait 5 s\nset airspeed to 6\nwait until steady\nset fan to 10\nwait 1 s")
    assert end["outcome"] == "finished", end
    assert "manual" in modes and "airspeed" in modes and modes.index("manual") < modes.index("airspeed")
    assert t.control.mode == "stopped"


async def test_a_ramp_of_a_node_output_is_stored_only_at_its_end(tmp_path):
    t = Tunnel(tmp_path, role=True)
    writes: list = []
    set_setting = t.core.db.set_setting

    def spy(key, value):
        writes.append(key)
        set_setting(key, value)

    t.core.db.set_setting = spy
    angles: list = []
    t.hooks.append(lambda clock: angles.append(t.core.deriver.constants["aoa"]))
    end = await t.run("set aoa to 0\nset aoa to 10 over 2 s\nwait 1 s")
    assert end["outcome"] == "finished"
    assert writes.count("outputs") <= 4 and writes.count("constants") <= 3  # the step, the ramp's end, the end
    sets = [m["v"]["aoa.angle"] for m in t.sent if "aoa.angle" in m["v"]]
    assert 8 <= len(sets) <= 14 and sets[-1] == 10 and sorted(sets) == sets  # at 5 Hz, rising
    assert 0 < angles[20] < 10  # the recorded AoA follows the ramp
    assert t.core.outputs.values["aoa.aoa.angle"] == 10


async def test_an_offline_node_fails_the_set(tmp_path):
    t = Tunnel(tmp_path)
    del t.core.hub.sessions["wt-aoa"]
    seq = await t.core.sequences.save(None, "Off", "set aoa to 3")
    assert seq["offline"] == ["AoA servo"] and seq["runnable"] is True  # a warning only
    end = await t.run("set aoa to 3", "Off2")
    assert end["outcome"] == "failed" and "is offline" in end["message"]


async def test_start_needs_a_clean_check_and_one_at_a_time(tmp_path):
    t = Tunnel(tmp_path)
    r = t.core.sequences
    bad = await r.save(None, "Bad", "set airspeed to 99")
    assert bad["runnable"] is False
    with pytest.raises(Exception, match="Line 1: airspeed: 99 m/s is above the maximum airspeed of 30 m/s."):
        await r.start(bad["id"])
    ok = await r.save(None, "Ok", "wait 1 min")
    await r.start(ok["id"])
    with pytest.raises(Exception, match="“Ok” is running"):
        await r.start(ok["id"])
    st = r.status()
    assert set(st) == {"id", "name", "state", "line", "stmt_id", "loops", "elapsed_s", "left_s", "estimated", "doing",
                       "started", "run_id"}
    await r.stop()
    assert r.active is None and (await t.core.sequences.list())[-1]["last_run"]["outcome"] == "stopped"


async def test_loops_in_the_status(tmp_path):
    t = Tunnel(tmp_path)
    seen = []
    t.timed.append([2.5, lambda: seen.append(t.core.sequences.status())])
    end = await t.run("for v = [1 2 3]\n    repeat 2 times\n        wait 1 s\n    end\nend")
    assert end["outcome"] == "finished" and 5.9 < t.clock < 7
    assert seen[0]["loops"] == [{"var": "v", "value": 2, "index": 2, "count": 3},
                                {"var": None, "value": None, "index": 1, "count": 2}]


async def test_a_sequence_running_at_a_restart_is_closed_as_stopped(tmp_path):
    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    seq = await core.sequences.save(None, "Ramp", "wait 1 min")
    run = core.runs.start("Sequence · Ramp", meta={"sequence": "Ramp", "sequence_id": seq["id"]})
    core.db.event("sequence.started", {"id": seq["id"], "name": "Ramp", "run_id": run["id"], "started": now_us()})
    core.db.event("sequence.step", {"sequence": "Ramp", "step": 1})
    # power loss: no clean end. A new backend on the same database:
    core2 = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    assert core2.db.last_event("sequence.step", now_us() + 10**6)["data"]["sequence"] is None
    ended = core2.db.last_event("sequence.ended", now_us() + 10**6)["data"]
    assert ended["outcome"] == "stopped" and ended["id"] == seq["id"]
    assert core2.runs.open_run() is None
    assert (await core2.sequences.list())[-1]["last_run"]["outcome"] == "stopped"
    Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)  # nothing more to close
    assert len(core2.db.events(0, now_us() + 10**6, ["sequence.ended"])) == 1


def test_the_migration_removes_old_sequences_and_adds_the_samples(tmp_path):
    import sqlite3

    from windtunnel.db import SCHEMA, Database

    conn = sqlite3.connect(tmp_path / "wt.db")
    for i, script in enumerate(SCHEMA[:5], start=1):
        conn.executescript("BEGIN;" + script + f"PRAGMA user_version={i};COMMIT;")
    conn.execute("INSERT INTO sequences(name, definition) VALUES ('Mine', '{\"steps\": []}')")
    conn.execute("INSERT INTO settings VALUES ('sequences_seeded', 'true')")
    conn.commit()
    conn.close()
    db = Database(tmp_path / "wt.db")
    assert [r["name"] for r in db.query("SELECT name FROM sequences ORDER BY id")] == list(L.SAMPLES)
    assert db.get_setting("sequences_seeded") is None
    assert [r[1] for r in db.query("PRAGMA table_info(results)")] == ["id", "run_id", "sequence_id", "sequence", "tbl", "t", "row"]


# ---------------------------------------------------------------- the API
@pytest.fixture()
def client(tmp_path):
    from fastapi.testclient import TestClient

    from windtunnel.app import create_app

    with TestClient(create_app(Settings(mode="dev", data_dir=tmp_path, port=8765), start_sim=False)) as c:
        yield c


def test_api(client):
    lst = client.get("/api/sequences").json()
    assert lst["status"] is None and [s["name"] for s in lst["sequences"]] == list(L.SAMPLES)
    s = lst["sequences"][1]
    assert set(s) == {"id", "name", "code", "updated", "runnable", "duration_s", "estimated", "outputs", "last_run", "offline"}
    assert s["runnable"] is True and s["outputs"] == ["airspeed"] and s["estimated"] is True and s["last_run"] is None
    assert lst["sequences"][0]["runnable"] is False  # the polar needs the AoA servo, which this setup has not
    # check: code or program, no PIN
    r = client.post("/api/sequences/check", json={"code": "set airspeed to 10\nwait 3 s"}).json()
    assert set(r) == {"code", "formatted", "program", "problems", "plan"} and r["problems"] == []
    assert r["plan"]["duration_s"] == 3
    r2 = client.post("/api/sequences/check", json={"program": r["program"]}).json()
    assert r2["code"] == r["formatted"] == "set airspeed to 10\nwait 3 s\n"
    assert client.post("/api/sequences/check", json={}).status_code == 400
    assert client.post("/api/sequences/check", json={"program": {"body": [{"t": "zap"}]}}).json()["error"]["code"] == "invalid_program"
    assert client.post("/api/sequences/check", json={"code": "x" * 20001}).status_code == 422
    # saving needs the PIN; drafts are kept
    assert client.post("/api/sequences", json={"name": "A", "code": "wait 1 s"}).status_code == 403
    client.post("/api/auth/unlock", json={"pin": "1234"})
    a = client.post("/api/sequences", json={"name": "  A  ", "code": "set airspeed to 99"}).json()
    assert a["name"] == "A" and a["runnable"] is False
    assert client.post("/api/sequences", json={"name": "A", "code": ""}).json()["error"]["code"] == "name_taken"
    assert client.post("/api/sequences", json={"name": "", "code": ""}).json()["error"]["code"] == "invalid_name"
    assert client.put(f"/api/sequences/{a['id']}", json={"name": "A", "code": "wait 1 s"}).json()["runnable"] is True
    assert client.put("/api/sequences/999", json={"name": "Z", "code": ""}).status_code == 404
    # starting: a check against the tunnel as it is
    bad = client.post("/api/sequences", json={"name": "B", "code": "set airspeed to 99"}).json()
    r = client.post(f"/api/sequences/{bad['id']}/start")
    assert r.status_code == 409 and r.json()["error"]["code"] == "cannot_start" and r.json()["error"]["message"].startswith("Line 1:")
    assert client.post("/api/sequences/999/start").status_code == 404
    assert client.post("/api/sequences/pause", json={"paused": True}).json()["error"]["code"] == "not_running"
    assert client.post("/api/sequences/skip-wait").status_code == 409
    assert client.post("/api/sequences/stop").json() == {"status": None}
    st = client.post(f"/api/sequences/{a['id']}/start").json()["status"]
    assert st["name"] == "A" and st["state"] == "running"
    assert client.get("/api/state").json()["sequence"]["id"] == a["id"]
    assert client.delete(f"/api/sequences/{a['id']}").json()["error"]["code"] == "running"
    assert client.post("/api/sequences/stop").json() == {"status": None}
    assert client.delete(f"/api/sequences/{a['id']}").json() == {}
    # results
    assert client.get("/api/sequences/results", params={"run": 999}).status_code == 404
    assert client.get("/api/sequences/results/runs").json() == {"runs": []}
    assert client.get("/api/sequences/results/export", params={"run": 1, "table": "x"}).status_code == 404


# ---------------------------------------------------------------- review findings (language)
PATHOLOGICAL = [
    "wait " + "1" * 19000 + "x", "for v = " + "1" * 19000 + "x\nend", "set aoa to 1" + " " * 19000 + "x",
    "set aoa to 1" + " over" * 3000 + "x", "set aoa to " + "1+" * 3000 + "1", "set aoa to " + "(" * 140 + "1" + ")" * 140,
    "if tair>1\n" * 1500 + "wait 1 s\n" + "end\n" * 1500, "mark " + "'" * 19000,
    "set aoa to " + "-" * 250 + "1", "for a = 1:1000\nfor b = 1:1000\nfor c = 1:1000\nmark \"x\"\nend\nend\nend",
    "for a = 1:1000\nfor b = 1:1000\nfor c = 1:1000\nwait 0.1 s\nend\nend\nend",
]


@pytest.mark.parametrize("code", PATHOLOGICAL)
def test_pathological_input_is_checked_quickly_and_never_crashes(code, ctx):
    import time

    t = time.perf_counter()
    res = L.analyse(code, ctx)
    limit = 0.6 if code.startswith("for a") else 0.25  # whole plans are capped at 100 000 statements; loose limits, as a busy machine pauses
    assert time.perf_counter() - t < limit
    assert res["plan"]["duration_s"] <= L.PLAN_MAX_S + 1


def test_long_lines_deep_nesting_and_long_expressions_are_syntax_problems(ctx):
    assert messages("wait " + "1" * 400 + " s", ctx)[0].startswith("This line is too long")
    assert "Blocks can go at most 20 deep inside each other." in messages("if tair > 1\n" * 25 + "end\n" * 25, ctx)
    assert messages("set aoa to " + "1+" * 120 + "1", ctx)[0].startswith("This value or condition is too long")
    tree = {"body": [{"t": "if", "branches": [{"cond": "tair > 1", "body": []}], "else": None}], "at_end": []}
    node = tree["body"][0]
    for _ in range(3000):  # a tree nested far too deep (the block editor's)
        inner = {"t": "if", "branches": [{"cond": "tair > 1", "body": []}], "else": None}
        node["branches"][0]["body"].append(inner)
        node = inner
    with pytest.raises(L.ProgramError):
        L.format_program(tree)


def test_old_mac_line_ends_and_numbers(ctx):
    p, probs = L.parse("wait 1 s\rmark \"a\"\r\nwait 2 s")
    assert probs == [] and [s["line"] for s in p["body"]] == [1, 2, 3]
    for code in ("wait 0.00001 s", "set aoa to 1e-05 + 2.5e3", "for v = [1e-3 2.5E2]\nend", "for v = 0:1e-3:0.002\nend"):
        p, probs = L.parse(code)
        assert probs == []
        p2, probs2 = L.parse(L.format_program(p))
        assert probs2 == [] and L.strip_positions(p2) == L.strip_positions(p)
    assert messages("set aoa to 1e400", ctx) == ["1e400 is too large a number."]
    assert messages("wait 1e400 s", ctx) == ["1e400 is too large a number."]
    assert messages("for v = 1:1e300\nend", ctx) == ["1e300 is too large a number."]
    assert messages("for v = 1:1e12\nend", ctx) == ["Too many values (more than 1000)."]
    assert messages("for v = 0:1e-300:1\nend", ctx) == ["Too many values (more than 1000)."]


def test_limits_through_many_loop_values_and_every_switch_value(ctx):
    assert messages("for a = 1:100\n    for b = 1:100\n        set model.flap to a + b\n    end\nend", ctx) == [
        "flap: 200° is above its limit of 20° (a + b goes up to 200)."]
    assert messages("for a = 0:0.5:1\n    set model.pump to a\nend", ctx) == [
        "model.pump is a switch: set it to on or off (or 1 or 0)."]
    assert messages("for a = [0 1]\n    set model.pump to a\nend", ctx) == []


def test_values_that_cant_be_worked_out(ctx):
    assert messages("set model.flap to 1/0", ctx) == [
        "“1 / 0” can't be worked out (for example a division by 0 or the root of a negative number)."]
    assert messages("for a = [0 1]\n    set model.flap to 10 / a\nend", ctx) == [
        "“10 / a” can't be worked out for a = 0 (for example a division by 0 or the root of a negative number)."]
    assert messages("if sqrt(-1) > 0\nend", ctx)[0].startswith("“sqrt(-1) > 0” can't be worked out")
    assert messages("if tair / 0 > 1\nend", ctx) == []  # reads a channel: known only while running


def test_comments_after_at_end_stay_after_it():
    code = "set aoa to 1\n\nat end\n    set aoa to 0\nend\n% after the end\n% and more\n"
    p, probs = L.parse(code)
    assert probs == [] and [n["text"] for n in p["after"]] == ["after the end", "and more"]
    assert L.format_program(p) == code
    p, _ = L.parse("set aoa to 1\nat end\n    set aoa to 0\nend % on the end line\n")
    assert L.format_program(p).endswith("end\n% on the end line\n")


def test_review_messages(ctx):
    assert messages("for pi = 1:2\nend", ctx) == ["“pi” is a constant (3.141593); pick another name for the loop value."]
    assert messages("for sin = 1:2\nend", ctx) == ["“sin” is the name of a function; pick another name for the loop value."]
    assert messages("if abs(tair > 3)\nend", ctx) == ["abs() takes numbers, not a condition."]
    assert messages("sett airspeed to 3", ctx) == ["Unknown command “sett”. Did you mean set?"]  # not also "empty"
    assert messages("set aoa to 1\nstop", ctx) == []  # a bare stop ends with a plain message of its own


# ---------------------------------------------------------------- review findings (runner)
async def test_stop_turns_the_fan_off_at_once_even_when_a_node_hangs(tmp_path):
    t = Tunnel(tmp_path)
    r = t.core.sequences
    hang = asyncio.Event()

    async def stuck(msg):
        await hang.wait()

    t.core.hub.sessions["wt-aoa"].send = stuck
    seq = await r.save(None, "Hang", "set airspeed to 8\nwait 1 s\nset aoa to 5\nwait 1 min")
    await r.start(seq["id"])
    while not (r.cur and r.cur["line"] == 3):  # noqa: ASYNC110 - the runner's own state
        await asyncio.sleep(0.01)
    assert t.control.mode == "airspeed"
    stopping = asyncio.create_task(r.stop())
    await asyncio.sleep(0)
    assert t.control.mode == "stopped"  # at once, not after the node answers
    await asyncio.wait_for(stopping, 10)
    assert r.active is None and t.core.db.last_event("sequence.ended", now_us() + 10**6)["data"]["outcome"] == "stopped"
    # a node that does not answer fails the sequence after a while
    end = await t.run("set aoa to 5\nwait 1 min", "Hang2")
    assert end["outcome"] == "failed" and end["message"] == "aoa: the node “AoA servo” does not answer."
    assert "aoa.aoa.angle" not in t.core.outputs.values  # the failed command is not repeated later
    hang.set()


async def test_nothing_goes_on_while_paused(tmp_path):
    t = Tunnel(tmp_path)
    r = t.core.sequences
    seen: dict = {}

    def check():
        seen["status"] = r.status()
        with pytest.raises(Exception, match="paused: continue it first"):
            r.skip_wait()
        seen["marks"] = len(t.core.db.events(0, now_us() + 10**6, ["sequence.mark"]))

    t.timed += [[1, lambda: r.pause(True)], [20, check], [25, lambda: seen.update(later=len(
        t.core.db.events(0, now_us() + 10**6, ["sequence.mark"])))], [26, lambda: r.pause(False)]]
    end = await t.run('set fan to 40\nrepeat 30 times\n    mark "x"\nend\nwait until airspeed > 3 (max 1 min)\nmark "done"')
    assert end["outcome"] == "finished"
    assert seen["status"]["state"] == "paused" and seen["marks"] == seen["later"] < 30  # no line ran while paused


async def test_a_takeover_during_the_last_lines_send_is_seen(tmp_path):
    """The operator changes the fan power while the sequence's last line is still being sent to a
    node: that is a takeover (the fan stays as they set it), not a finished sequence."""
    t = Tunnel(tmp_path, role=True)
    session = t.core.hub.sessions["wt-aoa"]
    fast = session.send

    async def slow(msg):
        if "aoa.angle" in msg["v"] and msg["v"]["aoa.angle"] == 5:
            t.control.set_manual(35.0)  # the operator, meanwhile
            await t.sleep(0.3)
        await fast(msg)

    session.send = slow
    end = await t.run("set fan to 20\nwait 1 s\nset aoa to 5")
    assert end["outcome"] == "stopped" and "by hand" in end["message"]
    assert t.control.mode == "manual" and t.control.manual == 35.0


async def test_a_loop_round_that_never_waits_still_yields(tmp_path):
    """With a clock that moves between lines (as the real one does), a round of only conditions
    and marks still waits one step, so the controller, the sensors and STOP are served."""
    t = Tunnel(tmp_path)
    r = t.core.sequences
    sleeps = 0
    sleep = r.sleep

    async def counted(dt):
        nonlocal sleeps
        sleeps += 1
        await sleep(dt)

    def moving():
        t.clock += 0.001  # time passes between lines without anything waiting
        return t.clock

    r.sleep, r.now = counted, moving
    end = await t.run('repeat 50 times\n    if 1 == 1\n        mark "x"\n    end\nend')
    assert end["outcome"] == "finished" and sleeps >= 50


async def test_slow_node_sends_do_not_stretch_a_ramp(tmp_path):
    """Each send to the node takes 0.4 s: a 2 s ramp of the AoA still takes about 2 s of tunnel
    time (the sends count as program time), not 2 s plus every send."""
    t = Tunnel(tmp_path, role=True)
    session = t.core.hub.sessions["wt-aoa"]
    fast = session.send

    async def slow(msg):
        await t.sleep(0.4)
        await fast(msg)

    session.send = slow
    t0 = t.clock
    end = await t.run("set aoa to 0\nset aoa to 10 over 2 s")
    assert end["outcome"] == "finished"
    took = t.clock - t0
    assert took < 4.0, took  # before: about 2 s of ticks plus 0.4 s for each of the many sends


async def test_a_pause_at_a_ramps_start_applies_nothing(tmp_path):
    """Paused during the ramp's first step: the fan is not started (nor switched to airspeed
    control) until the sequence goes on."""
    t = Tunnel(tmp_path)
    r = t.core.sequences
    seen: dict = {}
    t.timed += [[0, lambda: r.pause(True)], [20, lambda: seen.update(mode=t.control.mode)], [25, lambda: r.pause(False)]]
    end = await t.run("set airspeed to 6 over 3 s")
    assert end["outcome"] == "finished"
    assert seen["mode"] == "stopped"


async def test_a_stopped_aoa_ramp_stores_the_aoa_where_the_servo_is(tmp_path):
    t = Tunnel(tmp_path, role=True)
    t.timed.append([5, lambda: t.control.stop("user")])
    end = await t.run("set airspeed to 5\nset aoa to 0\nset aoa to 10 over 20 s")
    assert end["outcome"] == "stopped"
    servo = t.core.db.get_setting("outputs")["aoa.aoa.angle"]
    assert 0 < servo < 10 and t.core.db.get_setting("constants")["aoa"] == servo


async def test_a_lowered_maximum_airspeed_fails_the_sequence(tmp_path):
    t = Tunnel(tmp_path)
    t.timed.append([5, lambda: t.control.update_settings({"max_airspeed": 6})])
    end = await t.run("set airspeed to 8\nwait until steady (max 1 min)\nwait 1 min")
    assert (end["outcome"], end["message"]) == ("failed", "The maximum airspeed was lowered to 6 m/s, below the sequence's 8 m/s.")
    assert t.control.mode == "stopped"


async def test_a_database_error_at_the_end_never_leaves_it_running(tmp_path):
    import sqlite3

    t = Tunnel(tmp_path)
    event = t.core.db.event

    def full(kind, data=None, t=None):
        if kind == "sequence.step" and data.get("step") == 4:
            raise sqlite3.OperationalError("database or disk is full")
        return event(kind, data, t)

    t.core.db.event = full
    end = await t.run("set fan to 20\nwait 1 s\nat end\n    set aoa to 0\nend")
    assert end["outcome"] == "failed" and "disk is full" in end["message"]
    assert t.core.sequences.active is None and t.control.mode == "stopped"


async def test_a_ramp_from_an_unknown_value_fails_instead_of_jumping(tmp_path):
    t = Tunnel(tmp_path)
    end = await t.run("set aoa to 5 over 2 s")
    assert end["outcome"] == "failed" and end["message"].startswith("aoa: where it is now is not known")
    assert not any("aoa.angle" in m["v"] for m in t.sent)


async def test_run_time_and_rows_are_limited(tmp_path, monkeypatch):
    from windtunnel import sequences as S

    t = Tunnel(tmp_path)
    monkeypatch.setattr(S, "MAX_RUN_S", 5.0)
    end = await t.run("wait 1 min")
    assert end["outcome"] == "failed" and end["message"].startswith("The sequence ran longer than")
    monkeypatch.setattr(S, "MAX_RUN_S", 3600.0)
    monkeypatch.setattr(S, "MAX_ROWS", 2)
    end = await t.run('repeat 3 times\n    capture 1 s as "t"\nend', "B")
    assert end["outcome"] == "failed" and end["message"] == "The results table “t” has 2 rows, as many as one run can have."


async def test_a_pause_during_a_capture_starts_it_again(tmp_path):
    t = Tunnel(tmp_path)
    r = t.core.sequences
    t.timed += [[0.5, lambda: r.pause(True)], [5, lambda: r.pause(False)]]
    end = await t.run('set fan to 20\ncapture 2 s as "t"')
    row = r.results(end["run_id"])["tables"][0]["rows"][0]
    assert 38 <= row["values"]["airspeed"][2] <= 44  # 2 s at 20 Hz, not the 0.5 s before the pause


def test_captures_take_samples_by_when_they_were_measured(tmp_path):
    from windtunnel.channels import Channel

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    r = core.sequences
    core.store.define(Channel("late", "late", "N", kind="node"))
    r._cap = {"t0": 1000, "t1": None, "acc": {}, "latest": {}}
    core.store.add("late", [(900, 50.0, 0), (1000, 1.0, 0), (1500, 3.0, 0)])  # one measured before the capture
    r._cap["t1"] = 2000
    core.store.add("late", [(1900, 5.0, 0), (2100, 99.0, 0)])  # a late batch: one sample from inside
    n, mean, _ = r._cap["acc"]["late"]
    assert (n, mean) == (3, 3.0) and r._cap["latest"]["late"] == 2100


def test_result_columns_never_collide_and_csv_cells_are_text_safe(tmp_path):
    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    row = {"t": 2_000_000, "t0": 1, "t1": 2, "vars": {"airspeed": 10}, "set": {"airspeed": 10},
           "values": {"airspeed": [9.9, 0.1, 100], "airspeed_std": [1, 0, 1]},
           "units": {"vars": {"airspeed": "m/s"}, "set": {"airspeed": "m/s"}, "values": {"airspeed": "m/s", "airspeed_std": "=cmd"}}}
    core.db.execute("INSERT INTO results(run_id, sequence_id, sequence, tbl, t, row) VALUES(7, 1, 'S', 't', 2000000, ?)",
                    (json.dumps(row),))
    cols = core.sequences.results(7)["tables"][0]["columns"]
    assert [(c["key"], c["group"], c["name"]) for c in cols] == [
        ("airspeed_loop", "vars", "airspeed"), ("set_airspeed", "set", "airspeed"),
        ("airspeed", "values", "airspeed"), ("airspeed_std_2", "values", "airspeed_std")]
    _, text = core.sequences.export_csv(7, "t")
    head, units, data = text.splitlines()
    assert head.split(",") == ["t", "airspeed_loop", "set_airspeed", "airspeed", "airspeed_std", "airspeed_n",
                               "airspeed_std_2", "airspeed_std_2_std", "airspeed_std_2_n"]
    assert units.split(",")[-2] == "'=cmd" and data.split(",")[3:6] == ["9.9", "0.1", "100"]


async def test_one_sequence_that_cant_be_checked_does_not_break_the_list(tmp_path, monkeypatch):
    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    real = L.analyse

    def broken(code, ctx, tree=None):
        if code == "boom":
            raise RuntimeError("boom")
        return real(code, ctx, tree)

    monkeypatch.setattr(L, "analyse", broken)
    core.db.execute("INSERT INTO sequences(name, code) VALUES('Bad', 'boom')")
    entries = await core.sequences.list()
    assert [e["runnable"] for e in entries] == [True, True, True, False][: len(entries)] or entries[-1]["runnable"] is False
    assert entries[-1]["name"] == "Bad" and entries[-1]["runnable"] is False


def test_the_check_endpoint_measures_a_program_before_it_reads_it(client):
    big = {"body": [{"t": "mark", "text": "x" * 190} for _ in range(120)], "at_end": []}
    r = client.post("/api/sequences/check", json={"program": big})
    assert r.status_code == 400 and r.json()["error"]["code"] == "too_long"


# ---------------------------------------------------------------- second review
def test_and_and_or_short_circuit_as_in_matlab():
    from windtunnel.formula import Formula

    f = Formula("q > 0 && lift / q > 1", logic=True)
    assert f.evaluate({"q": 0.0, "lift": 1.0}) == 0.0 and f.evaluate({"q": 0.5, "lift": 1.0}) == 1.0
    g = Formula("q == 0 || lift / q > 1", logic=True)
    assert g.evaluate({"q": 0.0, "lift": 1.0}) == 1.0 and g.evaluate({"q": 2.0, "lift": 1.0}) == 0.0
    assert Formula("1 / q > 0 && q > 0", logic=True).evaluate({"q": 0.0}) is None  # the left side can't be worked out


async def test_a_failed_strict_set_keeps_the_values_before_it(tmp_path):
    t = Tunnel(tmp_path)
    o = t.core.outputs
    await o.set({"aoa.aoa.angle": 3.0})
    saved = t.core.db.get_setting("outputs")

    async def gone(msg):
        raise OSError("connection reset")

    t.core.hub.sessions["wt-aoa"].send = gone
    from windtunnel.outputs import OutputError

    with pytest.raises(OutputError):
        await o.set({"aoa.aoa.angle": 9.0, "aoa.light.level": 50.0}, strict=True)
    assert o.values == {"aoa.aoa.angle": 3.0} and t.core.db.get_setting("outputs") == saved  # nothing to repeat later
    # a send cut off by the runner's time limit: the same
    hang = asyncio.Event()

    async def stuck(msg):
        await hang.wait()

    t.core.hub.sessions["wt-aoa"].send = stuck
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(o.set({"aoa.aoa.angle": 9.0}, strict=True), 0.2)
    assert o.values == {"aoa.aoa.angle": 3.0}
    hang.set()
    # an operator sets the same output while the sequence's send hangs: when that send then
    # fails, the operator's newer value stays (only the failed call's own values roll back)
    release, calls = asyncio.Event(), []

    async def first_hangs(msg):
        calls.append(msg)
        if len(calls) == 1:
            await release.wait()
            raise OSError("connection reset")

    t.core.hub.sessions["wt-aoa"].send = first_hangs
    seq_send = asyncio.create_task(o.set({"aoa.aoa.angle": 10.0}, strict=True))
    await asyncio.sleep(0)
    await o.set({"aoa.aoa.angle": -5.0})
    release.set()
    with pytest.raises(OutputError):
        await seq_send
    assert o.values == {"aoa.aoa.angle": -5.0}


def test_runs_and_sequences_never_reuse_an_id(tmp_path):
    import sqlite3

    from windtunnel.db import SCHEMA, Database

    conn = sqlite3.connect(tmp_path / "wt.db")
    for i, script in enumerate(SCHEMA[:6], start=1):
        conn.executescript("BEGIN;" + script + f"PRAGMA user_version={i};COMMIT;")
    rows = [(1, "A", "n", 10, 20, '{"x": 1}', 1), (2, "B", "", 30, None, "{}", 0), (5, "C", "", 40, 50, "{}", 0)]
    conn.executemany("INSERT INTO runs(id, name, notes, t0, t1, meta, keep) VALUES(?,?,?,?,?,?,?)", rows)
    conn.execute("INSERT INTO results(run_id, sequence_id, sequence, tbl, t, row) VALUES(9, 12, 'Old', 't', 1, '{}')")
    seqs = conn.execute("SELECT * FROM sequences ORDER BY id").fetchall()
    conn.commit()
    conn.close()
    db = Database(tmp_path / "wt.db")
    assert [tuple(r) for r in db.query("SELECT id, name, notes, t0, t1, meta, keep FROM runs ORDER BY id")] == rows
    assert [tuple(r) for r in db.query("SELECT * FROM sequences ORDER BY id")] == [tuple(r) for r in seqs]
    # the next ids come after every run and sequence the results name (run 9, sequence 12)
    assert db.execute("INSERT INTO runs(name, t0) VALUES('D', 60)").lastrowid == 10
    assert db.execute("INSERT INTO sequences(name, code) VALUES('E', '')").lastrowid == 13
    db.execute("DELETE FROM runs WHERE id = 10")
    assert db.execute("INSERT INTO runs(name, t0) VALUES('F', 70)").lastrowid == 11


# ---------------------------------------------------------------- third review
@pytest.mark.parametrize("how", ["STOP", "Stop"])
async def test_stop_while_a_sequence_is_being_checked_cancels_its_start(tmp_path, monkeypatch, how):
    import threading

    from windtunnel.sequences import SequenceError

    t = Tunnel(tmp_path)
    r = t.core.sequences
    seq = await r.save(None, "Fan", "set airspeed to 8\nwait 1 min")
    held, entered = threading.Event(), threading.Event()
    real = L.analyse

    def slow(code, ctx, tree=None):
        entered.set()
        held.wait(5)
        return real(code, ctx)

    monkeypatch.setattr(L, "analyse", slow)
    starting = asyncio.create_task(r.start(seq["id"]))
    await asyncio.to_thread(entered.wait, 5)
    with pytest.raises(SequenceError, match="Stop the sequence to change it"):
        await r.save(seq["id"], "Fan", "wait 1 s")  # not while it starts either
    if how == "STOP":
        t.control.stop("user")
    else:
        await r.stop()
    held.set()
    with pytest.raises(SequenceError) as e:
        await starting
    assert e.value.code == "cannot_start" and e.value.message == (
        "STOP was pressed while the sequence was starting." if how == "STOP" else "The sequence was stopped while it was starting.")
    assert r.active is None and t.core.runs.open_run() is None and t.control.mode == "stopped"
    monkeypatch.setattr(L, "analyse", real)
    await r.start(seq["id"])  # a later start is not affected
    assert r.active is not None
    await r.stop()


def test_a_running_sequence_cannot_be_changed(client):
    client.post("/api/auth/unlock", json={"pin": "1234"})
    a = client.post("/api/sequences", json={"name": "A", "code": "wait 1 min"}).json()
    assert client.post(f"/api/sequences/{a['id']}/start").status_code == 200
    r = client.put(f"/api/sequences/{a['id']}", json={"name": "B", "code": "wait 2 s"})
    assert r.status_code == 409 and r.json()["error"] == {"code": "running", "message": "Stop the sequence to change it."}
    assert client.delete(f"/api/sequences/{a['id']}").json()["error"]["code"] == "running"
    client.post("/api/sequences/stop")
    assert client.put(f"/api/sequences/{a['id']}", json={"name": "B", "code": "wait 2 s"}).json()["name"] == "B"


def test_a_sequence_being_started_cannot_be_deleted(client):
    """While the check before the start runs (in a thread), deleting it is refused: otherwise the
    deleted program would still start the fan once the check is done."""
    client.post("/api/auth/unlock", json={"pin": "1234"})
    a = client.post("/api/sequences", json={"name": "A", "code": "wait 1 min"}).json()
    runner = client.app.state.core.sequences
    runner._starting = a["id"]
    r = client.delete(f"/api/sequences/{a['id']}")
    assert r.status_code == 409 and r.json()["error"]["code"] == "running"
    runner._starting = None
    assert client.delete(f"/api/sequences/{a['id']}").status_code == 200


def test_many_loop_variables_in_one_value_are_checked_within_bounds(ctx, monkeypatch):
    n = 20
    code = "".join(f"for a{i} = [0 1]\n" for i in range(n)) + "set airspeed to " + " + ".join(f"a{i}" for i in range(n)) \
        + "\n" + "end\n" * n
    count = {"n": 0}
    evaluate = L.Formula.evaluate

    def counted(self, env):
        count["n"] += 1
        return evaluate(self, env)

    monkeypatch.setattr(L.Formula, "evaluate", counted)
    prog, _ = L.parse(code)
    problems = L.check(prog, ctx)
    assert count["n"] == L.MAX_COMBOS  # not 2^20
    assert [p["message"] for p in problems] == [
        "The check can't try every combination of the loop values in “" + " + ".join(f"a{i}" for i in range(n))
        + "” (it tried 5000): the rest is checked while it runs."]
    res = L.analyse(code, ctx)  # a million rounds: the plan stops within the work budget
    assert res["plan"]["truncated"] and "The sequence is too large to plan in full: its length and timeline are " \
        "estimates." in [p["message"] for p in res["problems"]]
    # 12 binary loops are 4096 combinations: all of them are tried, and the limit is found
    code = "".join(f"for a{i} = [0 2.5]\n" for i in range(12)) + "set airspeed to " + " + ".join(f"a{i}" for i in range(12)) \
        + "\n" + "end\n" * 12
    assert messages(code, ctx) == [f"airspeed: 30 m/s is above the maximum airspeed of 25 m/s ({' + '.join(f'a{i}' for i in range(12))} goes up to 30)."]


def test_the_names_endpoint_gives_the_names_the_check_uses(client):
    core = client.app.state.core
    core.hub.catalog_cache["h-sim"] = CATALOG
    comps = [{"id": "fan", "driver": "gpio_out", "pins": {"pin": 4}},
             {"id": "aoa", "driver": "servo_pwm", "pins": {"signal": 25}, "params": {"min_deg": -15, "max_deg": 25}}]
    core.db.execute("INSERT INTO nodes(device_id,name,alias,template,config,config_hash,catalog_hash) VALUES(?,?,?,?,?,?,?)",
                    ("wt-x", "Model node", "model", "", json.dumps({"schema": 1, "batch_ms": 100, "components": comps}), "", "h-sim"))
    r = client.get("/api/sequences/names").json()
    assert set(r) == {"outputs", "channels", "reserved"} and r["reserved"] == ["airspeed", "fan"]
    outs = {o["key"]: o for o in r["outputs"]}
    assert outs["fan"] == {"name": "fan", "key": "fan", "label": "Fan power", "kind": "fan", "unit": "%", "min": 0.0,
                           "max": 100.0, "node": None, "node_name": None, "online": True, "builtin": True}
    # a component called fan can't be "fan": that is the tunnel's fan
    assert outs["model.fan.state"]["name"] == "model.fan" and outs["model.fan.state"]["builtin"] is False
    assert outs["model.aoa.angle"]["name"] == "aoa" and outs["model.aoa.angle"]["node_name"] == "Model node"
    assert outs["model.aoa.angle"]["online"] is False and outs["airspeed"]["max"] == 30.0
    assert {"name": "tair", "key": "tair", "unit": "°C"} in r["channels"]
    # each name is one the check accepts for that output
    for o in r["outputs"]:
        assert core.sequences.context().resolve(o["name"])[0].key == o["key"]


# ---------------------------------------------------------------- sixth review
def test_a_rate_too_slow_for_any_ramp_is_an_error_not_a_crash(ctx):
    res = L.analyse("set fan to 50 at 1e-320 per s", ctx)
    assert [p["message"] for p in res["problems"]] == [
        "At 1e-320 per s a ramp of fan from 0 to 100 would take longer than 1 h: use a faster rate."]
    assert res["plan"]["duration_s"] <= L.MAX_RAMP_S + 1
    assert messages("set fan to 50 at 0.1 per s", ctx) == []  # 1000 s across the range
    # an output without limits: the plan caps the ramp (the runner refuses it)
    free = L.build_context([{**ENTRIES[0], "kind": "value", "unit": "", "min": None, "max": None, "roles": []}], {},
                           CHANNELS, 25.0, 2.0)
    assert L.analyse("set aoa to 50 at 1e-320 per s", free)["plan"]["duration_s"] <= L.MAX_RAMP_S + 1


async def test_a_ramp_that_would_take_too_long_fails_in_the_runner(tmp_path):
    t = Tunnel(tmp_path)
    await t.core.outputs.set({"aoa.aoa.angle": 0.0})
    seq = await t.core.sequences.save(None, "Slow", "set aoa to 5 at 0.001 deg per s")
    assert seq["runnable"] is False  # the check refuses it: 40° at 0.001 °/s is 11 h
    from windtunnel.sequences import SequenceRunner

    r: SequenceRunner = t.core.sequences
    r._reset()
    r.active = {"id": seq["id"], "name": "Slow", "run_id": None, "started": 0, "program": {"body": [], "at_end": []},
                "plan": {"duration_s": 0, "estimated": False}}
    prog, _ = L.parse("set aoa to 5 at 0.001 deg per s")
    s = prog["body"][0]
    r.outs[s["id"]] = t.core.sequences.context().resolve("aoa")[0]
    with pytest.raises(Exception, match="at this rate the ramp would take longer than 1 h"):
        await r._x_set(s, {})
    r.active = None


async def test_the_tuning_and_a_starting_sequence_exclude_each_other(tmp_path, monkeypatch):
    import threading
    from types import SimpleNamespace as NS

    from windtunnel.sequences import SequenceError

    t = Tunnel(tmp_path)
    r = t.core.sequences
    seq = await r.save(None, "S", "wait 1 min")
    held, entered = threading.Event(), threading.Event()
    real = L.analyse

    def slow(code, ctx, tree=None):
        entered.set()
        held.wait(5)
        return real(code, ctx)

    monkeypatch.setattr(L, "analyse", slow)
    starting = asyncio.create_task(r.start(seq["id"]))
    await asyncio.to_thread(entered.wait, 5)
    assert r.engaged  # the tuning endpoint refuses now (tunnel_running)
    t.core.tuning_job = NS(state="running")  # a tuning that got in anyway
    held.set()
    with pytest.raises(SequenceError, match="The controller tuning is running"):
        await starting
    assert r.active is None and t.core.runs.open_run() is None


def test_the_tuning_refuses_while_a_sequence_starts(client):
    core = client.app.state.core
    client.post("/api/auth/unlock", json={"pin": "1234"})
    core.sequences._starting = 1
    r = client.post("/api/control/tuning", json={"confirm_empty": True})
    assert r.status_code == 409 and r.json()["error"] == {"code": "tunnel_running",
                                                         "message": "A sequence is running or starting: stop it first."}
    core.sequences._starting = None


def test_an_output_keeps_its_last_value_to_the_end_of_the_plan(ctx):
    plan = L.analyse("set light to on\nset airspeed to 10\nwait 30 s", ctx)["plan"]
    assert plan["spans"]["light"] == [{"t0": 0.0, "t1": 0.0, "from": None, "to": 100.0, "kind": "step", "id": "s1"},
                                      {"t0": 0.0, "t1": 30.0, "from": 100.0, "to": 100.0, "kind": "hold", "id": None}]
    air = plan["spans"]["airspeed"]
    assert air[-2]["kind"] == "hold" and air[-2]["t1"] == 30.0 and air[-1] == {
        "t0": 30.0, "t1": 30.0, "from": 10.0, "to": 0.0, "kind": "step", "id": None}  # the fan stops at the end
    plan = L.analyse("set aoa to 5\nwait 10 s\nat end\n    set aoa to 0\nend", ctx)["plan"]
    assert [(x["t0"], x["t1"], x["to"], x["kind"]) for x in plan["spans"]["aoa"]] == [
        (0.0, 0.0, 5, "step"), (0.0, 10.0, 5, "hold"), (10.0, 10.0, 0, "step")]


# ---------------------------------------------------------------- final review
async def _hang_at_line(t, line):
    hang = asyncio.Event()

    async def stuck(msg):
        await hang.wait()

    t.core.hub.sessions["wt-aoa"].send = stuck
    while not (t.core.sequences.cur and t.core.sequences.cur["line"] == line):  # noqa: ASYNC110 - the runner's own state
        await asyncio.sleep(0.01)
    return hang


async def test_a_takeover_during_a_hanging_send_leaves_the_fan_to_the_operator(tmp_path):
    t = Tunnel(tmp_path)
    r = t.core.sequences
    seq = await r.save(None, "T", "set airspeed to 8\nwait 1 s\nset aoa to 5\nwait 1 min")
    await r.start(seq["id"])
    hang = await _hang_at_line(t, 3)
    t.control.set_target(4.0)  # the operator, on the Tunnel screen, while the node does not answer
    await asyncio.wait_for(r.task, 10)
    end = t.core.db.last_event("sequence.ended", now_us() + 10**6)["data"]
    assert end["outcome"] == "failed" and "does not answer" in end["message"]
    assert t.control.mode == "airspeed" and t.control.target == 4.0  # left to the operator
    hang.set()


async def test_the_sequences_stop_after_a_takeover_leaves_the_fan(tmp_path):
    t = Tunnel(tmp_path)
    r = t.core.sequences
    seq = await r.save(None, "T", "set airspeed to 8\nwait 1 s\nset aoa to 5\nwait 1 min")
    await r.start(seq["id"])
    hang = await _hang_at_line(t, 3)
    t.control.set_target(4.0)
    await r.stop()
    assert r.active is None and t.control.mode == "airspeed" and t.control.target == 4.0
    hang.set()


HEAVY = {
    "ifs": "for a = 1:100\nfor b = 1:100\n" + "if a*b > 5000\nend\n" * 1100 + "end\nend\n",
    "sets": "for a = 1:100\nfor b = 1:100\n" + "set airspeed to a*b/1000\n" * 790 + "end\nend\n",
    "waits": "for a = 1:1000\nfor b = 1:100\n" + "wait until lift > 1 (max 0.1 s)\n" * 30 + "set flap to 1\nset flap to 2\nend\nend\n",
}


@pytest.mark.parametrize("name", list(HEAVY))
def test_one_check_does_a_bounded_amount_of_work(ctx, monkeypatch, name):
    import time

    budgets: list = []
    real = L.Budget

    def spy():
        budgets.append(real())
        return budgets[-1]

    monkeypatch.setattr(L, "Budget", spy)
    t = time.perf_counter()
    res = L.analyse(HEAVY[name], ctx)
    assert time.perf_counter() - t < 5  # a wide bound; the counted work below is the real test
    assert len(budgets) == 1 and budgets[0].left >= -200  # one budget for check and plan, kept (one step over at most)
    assert sum(len(v) for v in res["plan"]["spans"].values()) <= L.PLAN_MAX_SPANS
    assert not [p for p in res["problems"] if p["severity"] == "error"]  # a valid program stays runnable


async def test_checks_run_one_at_a_time_and_a_long_queue_is_told_to_wait(tmp_path, monkeypatch):
    import threading

    from windtunnel import sequences as S
    from windtunnel.sequences import SequenceError

    core = Core(Settings(mode="dev", data_dir=tmp_path), start_sim=False)
    r = core.sequences
    held, entered = threading.Event(), threading.Event()
    running = {"now": 0, "most": 0}
    real = L.analyse

    def slow(code, ctx, tree=None):
        running["now"] += 1
        running["most"] = max(running["most"], running["now"])
        entered.set()
        held.wait(5)
        running["now"] -= 1
        return real(code, ctx)

    monkeypatch.setattr(L, "analyse", slow)
    monkeypatch.setattr(S, "CHECK_WAIT_S", 0.2)
    first = asyncio.create_task(r.analyse("wait 1 s"))
    await asyncio.to_thread(entered.wait, 5)
    with pytest.raises(SequenceError) as e:
        await r.analyse("wait 2 s")
    assert e.value.code == "check_busy"
    monkeypatch.setattr(S, "CHECK_WAIT_S", 10.0)
    second = asyncio.create_task(r.analyse("wait 3 s"))
    await asyncio.sleep(0.05)
    held.set()
    assert (await first)["plan"]["duration_s"] == 1 and (await second)["plan"]["duration_s"] == 3
    assert running["most"] == 1
