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
    assert [x["message"] for x in probs] == ["Put the text in double quotes: mark \"your text\""]
    assert p["body"][0]["n"] == 3 and p["body"][1]["text"] == "a 100% b"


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
    "capture 10 s as polar": 'Put the text in double quotes: capture 10 s as "polar"',
    "mark hi": 'Put the text in double quotes: mark "your text"',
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
    assert messages("set aoa to 3", bare)[0].startswith("No output moves the angle of attack")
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
    assert messages("set aoa to 3 over 0 s", ctx) == ["A ramp needs a time above 0 s."]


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
    assert messages("for v = 1:0.001:3\nend", ctx) == ["2001 values is too many (at most 1000)."]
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
