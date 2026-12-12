"""The sequence language (D63, docs/spec/sequences.md): parser, canonical formatter, checker and plan.

A sequence is a small MATLAB-like program, one statement per line. The server is the only place
that reads it: `parse` turns code into a program tree (with ids, line numbers and comments),
`format_program` writes a tree back as canonical code (parse(format(p)) == p), `check` lists the
problems against the tunnel as it is (its outputs, channels, limits, which nodes are online) and
`plan` is a dry run for the estimated length and the timeline. The runner (sequences.py) runs the
same tree.
"""

from __future__ import annotations

import bisect
import difflib
import itertools
import math
import re
from dataclasses import dataclass, field
from typing import Any

from .formula import CONSTANTS, FUNCTIONS, Formula, FormulaError, Node, num_text, to_text

# ---------------------------------------------------------------- limits
MAX_VALUES = 1000  # values of one loop
MAX_WAIT_S = 2 * 3600  # one wait
MAX_LIMIT_S = 3600  # the limit of a wait until or a while
MAX_RAMP_S = 3600
CAPTURE_S = (1.0, 600.0)
STEADY_DEFAULT_S = 120.0  # wait until steady without (max …)
STEADY_ESTIMATE_S = 8.0  # what the plan counts for it once the setpoint is there
TICK_S = 0.1  # the runner's step; a loop round that takes no time waits this long
PLAN_MAX_S = 4 * 3600.0
PLAN_MAX_SPANS = 5000
PLAN_MAX_STEPS = 100_000  # statements the plan steps through
WORK_BUDGET = 1_000_000  # one check and plan together: expression nodes evaluated, plan statements × 3
MIN_TIME_S = TICK_S  # the shortest wait, ramp, capture or limit: the runner works in whole ticks
MAX_TEXT = 200
TABLE_RE = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,30}")

# Colour words of a light: hue (°) and saturation (%).
COLOURS: dict[str, tuple[float, float]] = {
    "red": (0, 100), "orange": (30, 100), "yellow": (60, 100), "green": (120, 100), "cyan": (180, 100),
    "blue": (240, 100), "purple": (275, 100), "magenta": (300, 100), "white": (0, 0),
}
KEYWORDS = ["set", "wait", "capture", "mark", "stop", "for", "if", "elseif", "else", "while", "repeat", "end", "at"]
# Numbers: the digits after the point are optional, but never a second way to match the same
# digits (\d+\.?\d* would backtrack quadratically on a long run of digits).
POS = r"(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"
NUM = r"-?" + POS
MAX_LINE = 300  # characters of code on one line (its comment not counted)
MAX_DEPTH = 20  # blocks inside blocks
UNIT_RE = re.compile(r"(\d)\s*(m/s|km/h|degC|°C|deg|°|rpm|Pa|N|s|min)(?![A-Za-z0-9_])")


# The examples every database starts with (D63): they check clean against the demo with its AoA
# servo (sim node "aoa"); on the tunnel they show what a sequence looks like.
SAMPLES = {
    "Polar at three speeds": """% Polar at three speeds
for v = [10 15 20]
    set airspeed to v over 10 s     % ramp from the current value
    wait until steady
    for a = -4:2:12
        set aoa to a                % a step
        wait 3 s
        capture 10 s as "polar"
    end
    if tair > 35
        stop "Air too warm"
    end
end

at end
    set aoa to 0
end
""",
    "Speed sweep": """% Airspeed sweep against the reference probe
for v = 5:2.5:25
    set airspeed to v at 1 m/s per s
    wait until steady (max 1 min)
    capture 15 s as "sweep"
end
""",
    "Smoke visualisation": """% Smoke lines over the wing, for photos: switch the smoke on when asked
set airspeed to 4 over 5 s
wait until steady
mark "smoke on"
wait 30 s
for a = [0 5 10 15]
    set aoa to a over 2 s
    mark "new angle"
    wait 20 s
end

at end
    set aoa to 0
end
""",
}


class SyntaxProblem(Exception):
    def __init__(self, message: str, token: str | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.token = token


class ProgramError(ValueError):
    """A program tree (from the block editor) that is not a program at all."""


def ticks(dt: float) -> float:
    """A time as the runner takes it: whole ticks of 0.1 s."""
    return math.ceil(max(0.0, dt) / TICK_S - 1e-6) * TICK_S


def number(x: float) -> int | float:
    """Whole numbers as int, so the tree reads 10, not 10.0."""
    x = float(x)
    return int(x) if x.is_integer() and abs(x) < 1e15 else x


def seconds(n: float, unit: str | None) -> float:
    return float(n) * (60.0 if unit == "min" else 1.0)


def nearest(word: str, candidates: list[str]) -> str | None:
    """The candidate meant by a misspelt word, if one is close."""
    same = [c for c in candidates if c.lower() == word.lower()]
    if same:
        return same[0]
    hit = difflib.get_close_matches(word, candidates, n=1, cutoff=0.7)
    return hit[0] if hit else None


def duration_text(s: float) -> str:
    s = round(s)
    if s < 60:
        return f"{s} s"
    m, r = divmod(s, 60)
    if m < 60:
        return f"{m} min {r} s" if r else f"{m} min"
    return f"{m // 60} h {m % 60} min"


# ---------------------------------------------------------------- expressions
def parse_expr(text: str) -> Formula:
    """A value or condition, or a SyntaxProblem in plain words."""
    try:
        return Formula(text, logic=True)
    except FormulaError as e:
        m = UNIT_RE.search(text)
        if m:
            num = text[: m.start(2)].rstrip().split()[-1] if text[: m.start(2)].strip() else m.group(1)
            raise SyntaxProblem(f"Write the number without its unit: {num}, not {num} {m.group(2)}. Each output "
                                "has its own unit (the airspeed in m/s, angles in degrees, percentages as plain "
                                "numbers).", m.group(2)) from e
        raise SyntaxProblem(str(e)) from e


def expr_text(text: str) -> str:
    return parse_expr(text).text


def value_text(text: str) -> str:
    """A set's value in its canonical form: on, off, a colour with a brightness, or an expression."""
    text = " ".join(text.split())
    if text in ("on", "off"):
        return text
    first, _, rest = text.partition(" ")
    if first in COLOURS:
        return f"{first} {expr_text(rest)}" if rest else first
    return expr_text(text)


def split_comment(raw: str) -> tuple[str, str | None]:
    """The code and the comment of a line: % starts a comment, except inside quotes."""
    quote = None
    for i, c in enumerate(raw):
        if quote:
            if c == quote:
                quote = None
        elif c in "\"'":
            quote = c
        elif c == "%":
            note = raw[i + 1:]
            if note.startswith(" "):
                note = note[1:]
            return raw[:i], note.rstrip()
    return raw, None


# ---------------------------------------------------------------- parser
@dataclass
class _Frame:
    kind: str  # root | for | while | repeat | if | at_end | broken
    node: dict | None
    list: list
    line: int
    has_else: bool = False


def _stmt(t: str, **kw: Any) -> dict:
    return {"t": t, "id": None, "line": None, "note": None, **kw}


def _num(text: str) -> int | float:
    """A number of the code (a time, a limit, a range's value); too large ones are refused."""
    x = float(text)
    if not math.isfinite(x) or abs(x) > 1e15:
        raise SyntaxProblem(f"{text[:20]}{'…' if len(text) > 20 else ''} is too large a number.", text[:20])
    return number(x)


def _quoted(text: str, example: str) -> str:
    m = re.fullmatch(r"\"([^\"]*)\"|'((?:[^']|'')*)'", text.strip())
    if not m:
        raise SyntaxProblem(f"Put the text in quotes: {example}")
    out = m.group(1) if m.group(1) is not None else m.group(2).replace("''", "'")  # MATLAB: '' is one '

    if '"' in out:
        raise SyntaxProblem("The text can't contain double quotes.")
    return out


def _limit(text: str, units: tuple[str, ...], example: str) -> tuple[int | float, str]:
    m = re.fullmatch(rf"\s*({POS})\s*(times|time|s|min)\s*", text)
    if not m or (m.group(2).startswith("time") and "times" not in units):
        raise SyntaxProblem(f"A limit looks like {example}.", "max")
    return _num(m.group(1)), "times" if m.group(2).startswith("time") else m.group(2)


def _split_limit(text: str) -> tuple[str, str | None]:
    """`cond (max 2 min)` → ("cond", "2 min"); without a limit → (text, None)."""
    m = re.search(r"\(\s*max\b([^()]*)\)\s*$", text)
    if not m:
        return text.strip(), None
    return text[: m.start()].strip(), m.group(1)


def _range(text: str) -> dict:
    text = text.strip()
    m = re.fullmatch(r"\[(.*)\]", text)
    if m:
        inner = m.group(1)
        if ":" in inner:
            raise SyntaxProblem(f"Write the range without brackets: for … = {inner.strip()}")
        parts = [p for p in re.split(r"[\s,;]+", inner) if p]
        if not parts:
            raise SyntaxProblem("The list is empty: write values like [10 15 20].")
        values = []
        for p in parts:
            if not re.fullmatch(NUM, p):
                raise SyntaxProblem(f"“{p}” is not a number. A list holds numbers: [10 15 20].", p)
            values.append(_num(p))
        return {"kind": "list", "values": values}
    m = re.fullmatch(rf"({NUM})\s*:\s*({NUM})(?:\s*:\s*({NUM}))?", text)
    if m:
        a, b, c = m.groups()
        if c is None:
            return {"kind": "range", "from": _num(a), "step": 1, "to": _num(b)}
        return {"kind": "range", "from": _num(a), "step": _num(b), "to": _num(c)}
    raise SyntaxProblem("After = comes a list like [10 15 20] or a range like -4:2:12 (start:step:stop), "
                        "written with numbers.")


def range_values(r: dict) -> tuple[list[float], str | None]:
    """The values of a for loop's range, or an error in plain words."""
    if r["kind"] == "list":
        vals = [float(v) for v in r["values"]]
        return vals, (f"Too many values (more than {MAX_VALUES})." if len(vals) > MAX_VALUES else None)
    a, step, b = float(r["from"]), float(r["step"]), float(r["to"])
    if step == 0:
        return [], "The step of a range can't be 0."
    span = (b - a) / step
    if not math.isfinite(span) or span > MAX_VALUES:
        return [], f"Too many values (more than {MAX_VALUES})."
    n = math.floor(span + 1e-9) + 1
    if n < 1:
        return [], (f"{num_text(a)}:{num_text(step)}:{num_text(b)} has no values: with a step of {num_text(step)} it "
                    f"never gets from {num_text(a)} to {num_text(b)}.")
    if n > MAX_VALUES:
        return [], f"Too many values (more than {MAX_VALUES})."
    return [round(a + i * step, 10) + 0.0 for i in range(n)], None


def range_text(r: dict) -> str:
    if r["kind"] == "list":
        return "[" + " ".join(num_text(float(v)) for v in r["values"]) + "]"
    a, step, b = (num_text(float(r[k])) for k in ("from", "step", "to"))
    return f"{a}:{b}" if float(r["step"]) == 1 else f"{a}:{step}:{b}"


NOT_HERE = {
    "break": "break is not part of sequences. To end the sequence, use stop \"message\"; to leave a loop early, "
             "use while with a condition.",
    "continue": "continue is not part of sequences. Use if … end around the lines to skip.",
    "switch": "switch is MATLAB, but not part of sequences. Use if … elseif … else … end.",
    "case": "case is MATLAB, but not part of sequences. Use if … elseif … else … end.",
    "otherwise": "otherwise is MATLAB, but not part of sequences. Use if … else … end.",
    "function": "Functions are not part of sequences: a sequence is one program.",
    "return": "return is not part of sequences. To end the sequence, use stop \"message\".",
}


def _word(text: str) -> str:
    """The command a line starts with (`wait(3)` starts with wait)."""
    m = re.match(r"[A-Za-z_]\w*", text)
    return m.group(0) if m else text.split()[0]


class Parser:
    def __init__(self) -> None:
        self.n = 0
        self.problems: list[dict] = []

    def _id(self) -> str:
        self.n += 1
        return f"s{self.n}"

    def parse(self, code: str) -> tuple[dict, list[dict]]:
        prog: dict = {"body": [], "at_end": []}
        stack = [_Frame("root", None, prog["body"], 0)]
        at_end_seen = False
        at_end_closed = 0  # the line of the end that closed at end
        for ln, raw in enumerate(re.split(r"\r\n|\r|\n", code), 1):
            code_part, note = split_comment(raw)
            text = code_part.strip().rstrip("; \t")  # MATLAB habit: a semicolon at the end changes nothing
            top = stack[-1]
            if not text:
                if note is not None:
                    top.list.append(self._put(_stmt("note", text=note), ln, None))
                continue
            try:
                if len(text) > MAX_LINE:
                    raise SyntaxProblem(f"This line is too long: a line has at most {MAX_LINE} characters (its comment "
                                        "not counted).", _word(text)[:20])
                closing = len(stack) == 2 and stack[1].kind == "at_end"
                at_end_seen = self._line(text, note, ln, stack, prog, at_end_seen)
                if closing and len(stack) == 1:
                    at_end_closed = ln
            except SyntaxProblem as e:
                self.problems.append(problem(ln, None, "error", e.message, e.token or text.split()[0], syntax=True))
                first = _word(text).lower()
                if first in ("for", "while", "repeat", "if") or re.fullmatch(r"at\s+end", text):
                    stack.append(_Frame("broken", None, [], ln))  # its end closes it, not the block around it
        for f in reversed(stack[1:]):
            if f.kind != "broken":
                word = "at end" if f.kind == "at_end" else f.kind
                self.problems.append(problem(f.line, f.node["id"] if f.node else None, "error",
                                             f"This {word} has no end.", word.split()[0], syntax=True))
        # Comments after the at end block stay after it.
        after: list[dict] = []
        while at_end_closed and prog["body"] and prog["body"][-1]["t"] == "note" and prog["body"][-1]["line"] >= at_end_closed:
            after.insert(0, prog["body"].pop())
        if after:
            prog["after"] = after
        return prog, self.problems

    def _put(self, s: dict, ln: int, note: str | None) -> dict:
        s["id"], s["line"], s["note"] = self._id(), ln, note
        return s

    def _line(self, text: str, note: str | None, ln: int, stack: list[_Frame], prog: dict, at_end_seen: bool) -> bool:
        top = stack[-1]
        word = _word(text)

        def opened(s: dict, kind: str, body: list) -> None:
            if len(stack) > MAX_DEPTH:
                raise SyntaxProblem(f"Blocks can go at most {MAX_DEPTH} deep inside each other.", kind)
            top.list.append(self._put(s, ln, note))
            stack.append(_Frame(kind, s, body, ln))

        def leading_note(body: list) -> None:  # a comment on an else/elseif/at end line opens that block
            if note is not None:
                body.append(self._put(_stmt("note", text=note), ln, None))

        if text == "end" or re.fullmatch(r"end(for|if|while|_\w+|\s+\w+)", text):
            if len(stack) == 1:
                raise SyntaxProblem("This end has no for, if, while, repeat or at end to close.", "end")
            stack.pop()
            if note is not None:  # a comment on an end line follows the block
                stack[-1].list.append(self._put(_stmt("note", text=note), ln, None))
            if text != "end":
                raise SyntaxProblem("Write end (as in MATLAB).", text.split()[0])
            return at_end_seen
        if text == "else" or re.match(r"(else\b|elseif\b)", text):
            if re.match(r"else\s+if\b", text):
                raise SyntaxProblem("Write elseif as one word (as in MATLAB).", "else")
            if top.kind == "broken":
                return at_end_seen
            kw = "else" if text == "else" else "elseif"
            if top.kind != "if":
                raise SyntaxProblem(f"{kw} has no if above it.", kw)
            if top.has_else:
                raise SyntaxProblem("This if already has an else." if kw == "else" else "elseif can't come after else.", kw)
            assert top.node is not None
            if kw == "else":
                if text != "else":
                    raise SyntaxProblem("Nothing goes after else on its line; put the lines below it.", "else")
                top.node["else"] = []
                top.has_else = True
                top.list = top.node["else"]
            else:
                m = re.fullmatch(r"elseif\s+(.+)", text)
                if not m:
                    raise SyntaxProblem("An elseif line looks like: elseif tair > 30", "elseif")
                branch = {"cond": expr_text(m.group(1)), "line": ln, "body": []}
                top.node["branches"].append(branch)
                top.list = branch["body"]
            leading_note(top.list)
            return at_end_seen
        if re.fullmatch(r"at\s+end", text):
            if len(stack) > 1:
                raise SyntaxProblem("at end can only be used at the outer level, not inside for, if, while or repeat.", "at")
            if at_end_seen:
                raise SyntaxProblem("There is already an at end block: put all its lines there.", "at")
            stack.append(_Frame("at_end", None, prog["at_end"], ln))
            leading_note(prog["at_end"])
            return True
        if top.kind == "at_end" and word != "set":
            raise SyntaxProblem("Only set lines can go in at end: the sequence is over, so nothing can wait or "
                                "capture there.", word)
        if word == "for":
            m = re.fullmatch(r"for\s+([A-Za-z_]\w*)\s*=\s*(.+)", text)
            if not m:
                raise SyntaxProblem("A for line looks like: for v = [10 15 20]  or  for a = -4:2:12", "for")
            s = _stmt("for", var=m.group(1), range=_range(m.group(2)), body=[])
            opened(s, "for", s["body"])
            return at_end_seen
        if word == "if":
            m = re.fullmatch(r"if\s+(.+)", text)
            if not m:
                raise SyntaxProblem("An if line looks like: if tair > 35", "if")
            s = _stmt("if", branches=[{"cond": expr_text(m.group(1)), "line": ln, "body": []}], **{"else": None})
            opened(s, "if", s["branches"][0]["body"])
            return at_end_seen
        if word == "while":
            m = re.fullmatch(r"while\s+(.+)", text)
            if not m:
                raise SyntaxProblem("A while line looks like: while tair > 30 (max 20 times)", "while")
            cond, lim = _split_limit(m.group(1))
            if not cond:
                raise SyntaxProblem("A while line looks like: while tair > 30 (max 20 times)", "while")
            mx, mu = _limit(lim, ("times", "s", "min"), "(max 20 times), (max 30 s) or (max 2 min)") if lim is not None else (None, None)
            s = _stmt("while", cond=expr_text(cond), max=mx, max_unit=mu, body=[])
            opened(s, "while", s["body"])
            return at_end_seen
        if word == "repeat":
            m = re.fullmatch(r"repeat\s+(\d+)\s+times?", text)
            if not m:
                raise SyntaxProblem("A repeat line looks like: repeat 3 times", "repeat")
            s = _stmt("repeat", n=int(m.group(1)), body=[])
            opened(s, "repeat", s["body"])
            return at_end_seen
        if word == "set":
            top.list.append(self._put(self._set(text), ln, note))
            return at_end_seen
        if word == "wait":
            top.list.append(self._put(self._wait(text), ln, note))
            return at_end_seen
        if word == "capture":
            m = re.fullmatch(rf"capture\s+({POS})\s*(s|min)\s+as\s+(.+)", text)
            if not m:
                raise SyntaxProblem('A capture line looks like: capture 10 s as "polar"', "capture")
            table = _quoted(m.group(3), 'capture 10 s as "polar"')
            top.list.append(self._put(_stmt("capture", n=_num(m.group(1)), unit=m.group(2), table=table), ln, note))
            return at_end_seen
        if word in ("mark", "stop"):
            rest = text[len(word):].strip()
            if word == "stop" and not rest:
                top.list.append(self._put(_stmt("stop", text=""), ln, note))
                return at_end_seen
            if word == "mark" and not rest:
                raise SyntaxProblem('A mark line looks like: mark "smoke on"', "mark")
            top.list.append(self._put(_stmt(word, text=_quoted(rest, f'{word} "your text"')), ln, note))
            return at_end_seen
        self._not_a_statement(text, word)
        return at_end_seen  # not reached

    def _set(self, text: str) -> dict:
        m = re.fullmatch(r"set\s+(\S+)\s+to\s+(.+)", text)
        if not m:
            m2 = re.fullmatch(r"set\s+(\S+)\s*=\s*(.+)", text)
            if m2:
                raise SyntaxProblem(f"Write to instead of =: set {m2.group(1)} to {m2.group(2).strip()}", "=")
            raise SyntaxProblem("A set line looks like: set airspeed to 15  (add “over 10 s” for a ramp).", "set")
        out, rest = m.group(1), m.group(2).strip()
        s = _stmt("set", out=out, value=None, mode="step", dur=None, dur_unit=None, rate=None, rate_unit=None)
        over = re.fullmatch(rf"(.*?)\s+over\s+({POS})\s*(s|min)", rest)
        rate = re.fullmatch(rf"(.*?)\s+at\s+({POS})\s*(m/s|deg|°)?\s*per\s+s", rest)
        if over:
            rest, s["mode"], s["dur"], s["dur_unit"] = over.group(1), "over", _num(over.group(2)), over.group(3)
        elif rate:
            rest, s["mode"], s["rate"] = rate.group(1), "rate", _num(rate.group(2))
            s["rate_unit"] = {"°": "deg"}.get(rate.group(3) or "", rate.group(3))
        elif re.search(r"\sover(\s|$)", rest):
            raise SyntaxProblem("A ramp looks like: set airspeed to 15 over 10 s  (in s or min).", "over")
        elif re.search(r"\sper(\s|$)", rest) or re.search(r"\sat\s", rest):
            raise SyntaxProblem("A rate looks like: set airspeed to 15 at 1 m/s per s  (for a percentage, without "
                                "a unit: set fan to 50 at 5 per s).", "at")
        s["value"] = value_text(rest)
        return s

    def _wait(self, text: str) -> dict:
        s = _stmt("wait", kind="time", n=None, unit=None, cond=None, max=None, max_unit=None)
        m = re.fullmatch(rf"wait\s+({POS})\s*(s|min)", text)
        if m:
            s["n"], s["unit"] = _num(m.group(1)), m.group(2)
            return s
        m = re.fullmatch(r"wait\s+until\s+(.+)", text)
        if m:
            cond, lim = _split_limit(m.group(1))
            if lim is not None:
                s["max"], s["max_unit"] = _limit(lim, ("s", "min"), "(max 2 min) or (max 30 s)")
            if cond == "steady":
                s["kind"] = "steady"
            elif not cond:
                raise SyntaxProblem("A wait line looks like: wait until tair < 30 (max 2 min)", "until")
            else:
                s["kind"], s["cond"] = "until", expr_text(cond)
            return s
        m = re.fullmatch(rf"wait\s*\(?\s*({POS})\s*([A-Za-z]*)\s*\)?", text)
        if m:
            raise SyntaxProblem(f"Write the time in s or min: wait {m.group(1)} s", m.group(2) or "wait")
        raise SyntaxProblem("A wait line looks like: wait 3 s, wait until steady, or wait until tair < 30 (max 2 min).", "wait")

    def _not_a_statement(self, text: str, word: str) -> None:
        m = re.match(r"([A-Za-z_][\w.]*)\s*=(?!=)", text)
        if m:
            raise SyntaxProblem(f"Setting a variable ({m.group(1)} = …) is not part of sequences. An output is set with: "
                                f"set {m.group(1)} to …; loop variables come from for.", m.group(1))
        bare = re.match(r"[A-Za-z_]\w*", text)
        name = bare.group(0) if bare else word
        if name in NOT_HERE:
            raise SyntaxProblem(NOT_HERE[name], name)
        if name in ("try", "catch", "parfor", "global", "persistent", "do", "until", "classdef"):
            raise SyntaxProblem(f"{name} is MATLAB, but not part of sequences.", name)
        if name == "pause":
            m = re.match(rf"pause\s*\(?\s*({POS})", text)
            n = m.group(1) if m else "3"
            raise SyntaxProblem(f"Use wait {n} s instead of pause({n}).", "pause")
        if name in ("disp", "fprintf", "sprintf", "display", "printf", "print", "error", "warning"):
            raise SyntaxProblem('To write a note into the recording, use mark "text".', name)
        hit = nearest(name, KEYWORDS)
        if hit and hit != name:
            raise SyntaxProblem(f"Unknown command “{name}”. Did you mean {hit}?", name)
        shown = text if len(text) <= 40 else text[:40] + "…"
        raise SyntaxProblem(f"I can't read “{shown}”. A line starts with set, wait, capture, mark, stop, for, if, "
                            "while, repeat or end.", word)


def problem(line: int | None, sid: str | None, severity: str, message: str, token: str | None = None,
            syntax: bool = False) -> dict:
    return {"line": line, "id": sid, "severity": severity, "message": message, "token": token, "syntax": syntax}


def parse(code: str) -> tuple[dict, list[dict]]:
    """The program tree of `code` and its syntax problems. A line that can't be read is left out
    of the tree (its problem says why); everything else is kept."""
    return Parser().parse(code)


# ---------------------------------------------------------------- formatter
def _need(s: dict, key: str, kind: type | tuple[type, ...]) -> Any:
    v = s.get(key)
    if not isinstance(v, kind) or isinstance(v, bool) and kind is not bool:
        raise ProgramError(f"A {s.get('t')} block needs “{key}”.")
    if isinstance(v, str) and ("\n" in v or "\r" in v):
        raise ProgramError(f"“{key}” of a {s.get('t')} block can't have more than one line.")
    if isinstance(v, (int, float)) and not math.isfinite(v):
        raise ProgramError(f"“{key}” of a {s.get('t')} block must be a number.")
    return v


def _limit_text(s: dict) -> str:
    if s.get("max") is None:
        return ""
    return f" (max {num_text(float(_need(s, 'max', (int, float))))} {_need(s, 'max_unit', str)})"


def stmt_text(s: dict) -> str:
    """One statement's line (without indentation and comment)."""
    t = s.get("t")
    if t == "set":
        line = f"set {_need(s, 'out', str)} to {_need(s, 'value', str)}"
        mode = s.get("mode", "step")
        if mode == "over":
            line += f" over {num_text(float(_need(s, 'dur', (int, float))))} {_need(s, 'dur_unit', str)}"
        elif mode == "rate":
            unit = s.get("rate_unit")
            line += f" at {num_text(float(_need(s, 'rate', (int, float))))}{' ' + unit if unit else ''} per s"
        elif mode != "step":
            raise ProgramError("A set block's mode is step, over or rate.")
        return line
    if t == "wait":
        kind = s.get("kind")
        if kind == "time":
            return f"wait {num_text(float(_need(s, 'n', (int, float))))} {_need(s, 'unit', str)}"
        if kind == "steady":
            return "wait until steady" + _limit_text(s)
        if kind == "until":
            return f"wait until {_need(s, 'cond', str)}" + _limit_text(s)
        raise ProgramError("A wait block's kind is time, steady or until.")
    if t == "capture":
        return f'capture {num_text(float(_need(s, "n", (int, float))))} {_need(s, "unit", str)} as "{_need(s, "table", str)}"'
    if t == "mark":
        return f'mark "{_need(s, "text", str)}"'
    if t == "stop":
        text = s.get("text") or ""
        return f'stop "{_need(s, "text", str)}"' if text else "stop"
    if t == "for":
        r = _need(s, "range", dict)
        if r.get("kind") == "list":
            vals = r.get("values")
            if not isinstance(vals, list) or not all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in vals):
                raise ProgramError("A for block's list holds numbers.")
        elif r.get("kind") == "range":
            for k in ("from", "step", "to"):
                _need(r, k, (int, float))
        else:
            raise ProgramError("A for block's range is a list or a range.")
        return f"for {_need(s, 'var', str)} = {range_text(r)}"
    if t == "while":
        return f"while {_need(s, 'cond', str)}" + _limit_text(s)
    if t == "repeat":
        return f"repeat {int(_need(s, 'n', (int, float)))} times"
    if t == "note":
        text = s.get("text") or ""
        _need({**s, "text": text}, "text", str)
        return "%" + (text if not text or text.startswith("%") else " " + text)
    raise ProgramError(f"Unknown block “{t}”.")


def _with_note(line: str, s: dict) -> str:
    note = s.get("note")
    if note is None or s.get("t") == "note":
        return line
    if not isinstance(note, str) or "\n" in note:
        raise ProgramError("A comment has one line.")
    return line.ljust(max(36, len(line) + 2)) + "%" + (note if not note or note.startswith("%") else " " + note)


def format_program(prog: dict) -> str:
    """The program as canonical code: 4-space indentation, one statement per line, comments kept."""
    if not isinstance(prog, dict) or not isinstance(prog.get("body"), list):
        raise ProgramError("A program has a body: a list of blocks.")
    lines: list[str] = []

    def block(stmts: Any, depth: int) -> None:
        if not isinstance(stmts, list):
            raise ProgramError("A block's body is a list of blocks.")
        if depth > 50:
            raise ProgramError("The program is nested too deeply.")
        ind = "    " * depth
        for s in stmts:
            if not isinstance(s, dict):
                raise ProgramError("A block is an object.")
            if s.get("t") == "if":
                branches = s.get("branches")
                if not isinstance(branches, list) or not branches:
                    raise ProgramError("An if block has at least one branch.")
                for i, b in enumerate(branches):
                    if not isinstance(b, dict):
                        raise ProgramError("An if block's branch is an object.")
                    cond = _need(b, "cond", str)
                    line = ind + ("if " if i == 0 else "elseif ") + cond
                    lines.append(_with_note(line, s) if i == 0 else line)
                    block(b.get("body", []), depth + 1)
                if s.get("else") is not None:
                    lines.append(ind + "else")
                    block(s["else"], depth + 1)
                lines.append(ind + "end")
            elif s.get("t") in ("for", "while", "repeat"):
                lines.append(_with_note(ind + stmt_text(s), s))
                block(s.get("body", []), depth + 1)
                lines.append(ind + "end")
            else:
                lines.append(_with_note(ind + stmt_text(s), s))

    block(prog["body"], 0)
    at_end = prog.get("at_end") or []
    if at_end:
        if lines:
            lines.append("")
        lines.append("at end")
        block(at_end, 1)
        lines.append("end")
    after = prog.get("after") or []
    if not isinstance(after, list) or any(not isinstance(n, dict) or n.get("t") != "note" for n in after):
        raise ProgramError("Only comments come after the at end block.")
    block(after, 0)
    return "\n".join(lines) + ("\n" if lines else "")


def walk(stmts: list[dict]):
    """Every statement, nested ones too, in program order."""
    for s in stmts:
        yield s
        if s.get("t") in ("for", "while", "repeat"):
            yield from walk(s.get("body") or [])
        elif s.get("t") == "if":
            for b in s.get("branches") or []:
                yield from walk(b.get("body") or [])
            yield from walk(s.get("else") or [])


def strip_positions(x: Any) -> Any:
    """The program without ids and line numbers: what parse(format(p)) == p compares."""
    if isinstance(x, dict):
        return {k: strip_positions(v) for k, v in x.items() if k not in ("id", "line")}
    if isinstance(x, list):
        return [strip_positions(v) for v in x]
    return x


def keep_ids(new: dict, old: dict) -> None:
    """The block editor's ids on the program read back from its code, where the two have the
    same shape (so a selection survives a round trip); the rest keep the new ones."""
    used: set[str] = set()

    def pair(a: list, b: Any) -> None:
        if not isinstance(b, list):
            return
        for x, y in zip(a, b, strict=False):
            if not isinstance(y, dict) or x.get("t") != y.get("t"):
                return
            oid = y.get("id")
            if isinstance(oid, str) and 0 < len(oid) <= 40 and oid not in used:
                x["id"] = oid
                used.add(oid)
            if x["t"] in ("for", "while", "repeat"):
                pair(x["body"], y.get("body"))
            elif x["t"] == "if":
                for bx, by in zip(x["branches"], y.get("branches") or [], strict=False):
                    if isinstance(by, dict):
                        pair(bx["body"], by.get("body"))
                if x["else"] is not None:
                    pair(x["else"], y.get("else"))

    pair(new["body"], old.get("body"))
    pair(new["at_end"], old.get("at_end"))
    pair(new.get("after", []), old.get("after"))
    # New ids where one is taken twice now (a new id may equal one the editor kept).
    seen: set[str] = set()
    counter = itertools.count(1)
    for s in [*walk(new["body"]), *walk(new["at_end"]), *new.get("after", [])]:
        if s["id"] in seen:
            while (nid := f"s{next(counter)}") in seen or nid in used:
                pass
            s["id"] = nid
        seen.add(s["id"])


# ---------------------------------------------------------------- the tunnel as the check sees it
@dataclass
class Out:
    """Something a sequence can set."""

    key: str  # "airspeed", "fan", a node output's key, or a light's "<alias>.<component>"
    name: str  # how code names it (the shortest name that is not ambiguous)
    kind: str  # airspeed | fan | angle | motor | level | hue | sat | switch | light | value
    unit: str = ""
    min: float | None = None
    max: float | None = None
    node: str | None = None  # device id
    node_name: str | None = None
    online: bool = True
    rate: float | None = None  # how fast it moves by itself, per s (the controller's ramp, a servo's rate)
    parts: dict[str, str] = field(default_factory=dict)  # a light: {"level": key, "hue": key, "sat": key}
    role: str | None = None
    failsafe_ok: bool | None = None  # a motor: its node brings it to 0 % without commands (D64)
    failsafe_note: str | None = None  # why not, in plain words
    label: str = ""

    def info(self) -> dict:
        return {"name": self.name, "key": self.key, "kind": self.kind, "unit": self.unit, "min": self.min,
                "max": self.max, "node": self.node_name, "online": self.online}


@dataclass
class Context:
    outputs: list[Out]
    names: dict[str, list[Out]]  # every name code may use → the outputs it means
    channels: dict[str, dict]  # name in code → {key, unit, label}
    max_airspeed: float
    initial: dict[str, float | None] = field(default_factory=dict)  # by output key: where it is now

    def resolve(self, name: str) -> list[Out]:
        return self.names.get(name, [])


def build_context(entries: list[dict], roles: dict[str, str], channels: list[dict], max_airspeed: float,
                  ramp: float, initial: dict[str, float | None] | None = None) -> Context:
    """The check's view of the tunnel from Outputs.entries(), the output roles, the channels'
    metadata and the controller's limits."""
    outs: list[Out] = [
        Out("airspeed", "airspeed", "airspeed", "m/s", 0.0, float(max_airspeed), rate=float(ramp), label="Airspeed"),
        Out("fan", "fan", "fan", "%", 0.0, 100.0, label="Fan power"),
    ]
    cands: dict[str, list[str]] = {}  # output key → the names it may be called, best first
    by_comp: dict[tuple[str, str], list[dict]] = {}
    for e in entries:
        if "fan" in (e.get("roles") or []):
            continue  # the output that drives the fan (D70) is set as "fan" only, never by its own name
        by_comp.setdefault((e["node"], e["component"]), []).append(e)
    alias_of = {e["node"]: e["key"].split(".")[0] for e in entries}
    for (node, comp), es in by_comp.items():
        alias = alias_of[node]
        if es[0]["driver"] == "rgb_led":
            key = f"{alias}.{comp}"
            lvl = next((e for e in es if e["channel"] == "level"), es[0])
            outs.append(Out(key, key, "light", "%", 0.0, 100.0, node, lvl["node_name"], lvl["online"],
                            parts={e["channel"]: e["key"] for e in es}, label=f"{comp} (light)"))
            cands[key] = [comp, key]
        for e in es:
            o = Out(e["key"], e["key"], e["kind"], e.get("unit") or "", e.get("min"), e.get("max"), node,
                    e["node_name"], e["online"], label=f"{comp}.{e['channel']}")
            o.rate = e.get("rate")  # a servo's own rate limit (°/s, a motor's in %/s)
            o.failsafe_ok, o.failsafe_note = e.get("failsafe_ok"), e.get("failsafe_note")
            if "aoa" in (e.get("roles") or []):
                o.role = "aoa"
            outs.append(o)
            one = len(es) == 1 and es[0]["driver"] != "rgb_led"
            cands[e["key"]] = ([comp, f"{alias}.{comp}"] if one else []) + [f"{comp}.{e['channel']}", e["key"]]
    names: dict[str, list[Out]] = {}
    by_key = {o.key: o for o in outs}
    for key, ns in cands.items():
        for n in ns:
            names.setdefault(n, []).append(by_key[key])
    # The tunnel's own names come first; aoa is the output chosen for the angle of attack (D57),
    # else a component called aoa.
    names["airspeed"], names["fan"] = [by_key["airspeed"]], [by_key["fan"]]
    aoa = by_key.get(roles.get("aoa") or "")
    if aoa is not None:
        names["aoa"] = [aoa]
    for key, ns in cands.items():
        o = by_key[key]
        o.name = next((n for n in ns if names.get(n) == [o]), key)
    if aoa is not None:
        aoa.name = "aoa"
    chans = {(c.get("name") or c["key"]): {"key": c["key"], "unit": c.get("unit") or "", "label": c.get("label") or c["key"]}
             for c in channels}
    return Context(outs, names, chans, float(max_airspeed), dict(initial or {}))


# ---------------------------------------------------------------- the check
@dataclass
class _Var:
    name: str
    values: list[float] | None  # None: unknown (not a for loop)
    line: int


def _types(n: Node, scope: dict[str, _Var], ctx: Context, errs: list[tuple[str, str | None]],
           unknown: list[str]) -> str:
    """"num" or "bool"; type errors and unknown names are collected."""
    op = n.op
    if op == "num":
        return "num"
    if op == "name":
        name = str(n.value)
        if name not in scope and name not in ctx.channels and name not in CONSTANTS:
            unknown.append(name)
        return "num"
    if op == "call":
        for a in n.args:
            if _types(a, scope, ctx, errs, unknown) == "bool":
                errs.append((f"{n.value}() takes numbers, not a condition.", str(n.value)))
        return "num"
    kinds = [_types(a, scope, ctx, errs, unknown) for a in n.args]
    if op == "neg":
        if kinds[0] == "bool":
            errs.append(("A minus sign can't go in front of a condition; use ~ for “not”.", "-"))
        return "num"
    if op == "not":
        if kinds[0] != "bool":
            errs.append(("~ (not) goes in front of a condition, like ~(tair > 35).", "~"))
        return "bool"
    if op in ("&&", "||"):
        for k, a in zip(kinds, n.args, strict=True):
            if k != "bool":
                errs.append((f"Both sides of {op} must be conditions; “{to_text(a)}” is a value.", op))
        return "bool"
    if any(k == "bool" for k in kinds):
        errs.append((f"A condition can't be used in a calculation or compared again (at {op}).", op))
    return "bool" if op in ("==", "~=", "<", ">", "<=", ">=") else "num"


MAX_COMBOS = 5000


def _spread(values: list[float], k: int) -> list[float]:
    """At most k of the values, evenly spread, the lowest and the highest included."""
    vals = sorted(set(values))
    if len(vals) <= k:
        return vals
    return [vals[round(i * (len(vals) - 1) / (k - 1))] for i in range(k)]


@dataclass
class Budget:
    """The work one analyse() may do, shared by the check and the plan: a large program is
    checked and planned in part (with a warning), never for long."""

    left: int = WORK_BUDGET
    out: bool = False

    def take(self, n: int) -> bool:
        if self.out:
            return False
        self.left -= n
        if self.left < 0:
            self.out = True
        return not self.out


def _size(f: Formula) -> int:
    """How much work one evaluation of the expression is: its nodes."""
    n = getattr(f, "_size", None)
    if n is None:
        def count(x: Node) -> int:
            return 1 + sum(count(a) for a in x.args)
        n = count(f.tree)
        f._size = n  # type: ignore[attr-defined]
    return n


@dataclass
class Tried:
    """What an expression gives over its loop values (see try_values)."""

    lo: float | None = None
    hi: float | None = None
    bad: dict[str, float] | None = None  # loop values for which it can't be worked out
    only01: bool = True  # every value is 0 or 1 (a switch)
    complete: bool = True  # False: there were too many combinations to try them all


def try_values(f: Formula, scope: dict[str, _Var], budget: Budget | None = None) -> Tried | None:
    """The expression over the combinations of its loop values, when it uses loop variables and
    numbers only (None when it reads a channel). Above MAX_COMBOS combinations each variable is
    tried at evenly spread values, its lowest and highest included (exact for expressions that
    rise or fall with each variable); when even that is too many, only the first MAX_COMBOS are
    tried and `complete` is False. At most MAX_COMBOS evaluations, one at a time."""
    vars_ = []
    for n in f.names:
        v = scope.get(n)
        if v is None or v.values is None:
            return None
        vars_.append(v)
    lists = [sorted(set(v.values or [])) for v in vars_]
    if math.prod(len(x) for x in lists) > MAX_COMBOS:
        k = max(2, int(MAX_COMBOS ** (1 / len(lists))))
        lists = [_spread(x, k) for x in lists]
    out = Tried(complete=math.prod(len(x) for x in lists) <= MAX_COMBOS)
    names = [v.name for v in vars_]
    env: dict[str, float] = {}
    cost = _size(f)
    for vals in itertools.islice(itertools.product(*lists), MAX_COMBOS):
        if budget is not None and not budget.take(cost):
            out.complete = False
            break
        env.update(zip(names, vals, strict=True))
        x = f.evaluate(env)
        if x is None:
            if out.bad is None:
                out.bad = dict(env)
            continue
        out.lo = x if out.lo is None else min(out.lo, x)
        out.hi = x if out.hi is None else max(out.hi, x)
        out.only01 = out.only01 and x in (0.0, 1.0)
    return out


def _unit(v: float, unit: str) -> str:
    s = num_text(round(v, 6))
    return f"{s}°" if unit == "°" else f"{s} {unit}" if unit else s


RATE_UNIT = {"airspeed": "m/s", "angle": "deg", "hue": "deg", "fan": "", "level": "", "sat": "", "motor": ""}
MOTOR_FAILSAFE = "Set the motor's failsafe to 0 % first: Nodes → Configure → If no command arrives."


class Checker:
    def __init__(self, prog: dict, ctx: Context, syntax_errors: bool = False, budget: Budget | None = None) -> None:
        self.prog, self.ctx = prog, ctx
        self.budget = budget or Budget()
        self.budget_warned = False
        self.syntax_errors = syntax_errors  # then an empty program is not worth a problem of its own
        self.problems: list[dict] = []
        self.offline_warned: set[str] = set()
        self.holder: str | None = None  # airspeed or fan: what the sequence holds at this point
        self.out_names = sorted({n for n in ctx.names})
        self.tried: Tried | None = None  # what the last expression gave over its loop values

    def add(self, s: dict | None, severity: str, message: str, token: str | None = None, line: int | None = None) -> None:
        self.problems.append(problem(line if line is not None else (s or {}).get("line"), (s or {}).get("id"),
                                     severity, message, token))

    def run(self) -> list[dict]:
        self.block(self.prog["body"], {}, False)
        self.block(self.prog.get("at_end") or [], {}, True)
        if not any(s["t"] != "note" for s in self.prog["body"]) and not self.syntax_errors:
            self.add(None, "error", "The sequence is empty: add a line such as set airspeed to 10.")
        return self.problems

    def expr(self, s: dict, text: str, scope: dict[str, _Var], want: str, label: str,
             line: int | None = None) -> Formula | None:
        try:
            f = parse_expr(text)
        except SyntaxProblem as e:
            self.add(s, "error", e.message, e.token, line)
            return None
        errs: list[tuple[str, str | None]] = []
        unknown: list[str] = []
        kind = _types(f.tree, scope, self.ctx, errs, unknown)
        for m, tok in errs:
            self.add(s, "error", m, tok, line)
        for n in dict.fromkeys(unknown):
            if n in self.ctx.names and n not in self.ctx.channels:
                self.add(s, "error", f"“{n}” is an output. Values and conditions read measured channels (as on the "
                                     "Channels screen) and loop variables.", n, line)
                continue
            hit = nearest(n, [*self.ctx.channels, *scope])
            self.add(s, "error", f"“{n}” is not a known name." + (f" Did you mean {hit}?" if hit else
                                                                  " Use a channel's name as on the Channels screen, or a loop variable."), n, line)
        if want == "bool" and kind != "bool" and not errs:
            self.add(s, "error", f"{label} needs a condition, like tair > 35.", None, line)
        if want == "num" and kind == "bool" and not errs:
            self.add(s, "error", f"{label} takes a number; “{f.text}” is a condition.", None, line)
        self.tried = None
        if not errs and not unknown:
            tried = try_values(f, scope, self.budget)
            if tried and tried.bad is not None:
                bad = tried.bad
                where = " for " + ", ".join(f"{k} = {num_text(v)}" for k, v in bad.items()) if bad else ""
                self.add(s, "error", f"“{f.text}” can't be worked out{where} (for example a division by 0 or the "
                                     "root of a negative number).", None, line)
                return None
            if tried and not tried.complete and self.budget.out:
                if not self.budget_warned:
                    self.budget_warned = True
                    self.add(s, "warning", "The sequence is too large for the check to try every loop value from "
                                           "here on: the rest is checked while it runs.", None, line)
            elif tried and not tried.complete:
                self.add(s, "warning", f"The check can't try every combination of the loop values in “{f.text}” "
                                       f"(it tried {MAX_COMBOS}): the rest is checked while it runs.", None, line)
            self.tried = tried
        return f

    def output(self, s: dict) -> Out | None:
        name = s["out"]
        hits = self.ctx.resolve(name)
        if len(hits) == 1:
            return hits[0]
        if len(hits) > 1:
            self.add(s, "error", f"“{name}” is on more than one node: write {' or '.join(o.name for o in hits)}.", name)
            return None
        if name == "aoa":
            self.add(s, "error", "No output moves the angle of attack: choose its servo on the Tunnel screen, "
                                 "under Now → AoA moved by.", name)
            return None
        if name in self.ctx.channels:
            self.add(s, "error", f"“{name}” is a measured channel; it can be read, not set.", name)
            return None
        hit = nearest(name, self.out_names)
        if hit:
            self.add(s, "error", f"“{name}” is not an output. Did you mean {hit}?", name)
        else:
            shown = ", ".join(sorted({o.name for o in self.ctx.outputs})[:8])
            self.add(s, "error", f"“{name}” is not an output. The outputs are: {shown}.", name)
        return None

    def block(self, stmts: list[dict], scope: dict[str, _Var], at_end: bool) -> None:
        for s in stmts:
            getattr(self, "s_" + s["t"])(s, scope, at_end)

    def s_note(self, s: dict, scope: dict[str, _Var], at_end: bool) -> None:
        pass

    def s_set(self, s: dict, scope: dict[str, _Var], at_end: bool) -> None:
        o = self.output(s)
        if o is None:
            return
        name, val = o.name, s["value"]
        if at_end and o.kind in ("airspeed", "fan"):
            self.add(s, "error", "The fan always turns off when a sequence ends: at end can't set the airspeed or "
                                 "the fan.", s["out"])
            return
        if at_end and o.kind == "motor":
            self.add(s, "error", "Motors go to 0 % when a sequence ends: at end can't set them.", s["out"])
            return
        if at_end and s["mode"] != "step":
            self.add(s, "warning", "At the end, outputs are set at once: the ramp is left out.",
                     "over" if s["mode"] == "over" else "at")
        if o.node and not o.online and o.node not in self.offline_warned:
            self.offline_warned.add(o.node)
            self.add(s, "warning", f"The node “{o.node_name}” is offline: {name} can't be set until it is back.", s["out"])
        if o.kind in ("airspeed", "fan"):
            self.holder = o.kind
        word = val.split()[0]
        if o.kind == "switch":
            if s["mode"] != "step":
                self.add(s, "error", "A switch can't ramp: remove “over …”.", "over" if s["mode"] == "over" else "at")
            if val in ("on", "off"):
                return
            if word in COLOURS:
                self.add(s, "error", f"{name} is a switch: set it to on or off.", word)
                return
            f = self.expr(s, val, scope, "num", name)
            if f and self.tried and not self.tried.only01:
                self.add(s, "error", f"{name} is a switch: set it to on or off (or 1 or 0).", val)
            return
        if o.kind == "light":
            if s["mode"] != "step":
                self.add(s, "error", "A light changes at once: remove “over …”.", "over" if s["mode"] == "over" else "at")
            if val in ("on", "off"):
                return
            rest = val
            if word in COLOURS:
                rest = val[len(word):].strip()
                if not rest:
                    return
            self._value(s, o, rest, scope)
            return
        if val in ("on", "off") or word in COLOURS:
            self.add(s, "error", f"{name} takes a number{' in ' + o.unit if o.unit else ''}, not “{val}”.", word)
            return
        self._value(s, o, val, scope)
        if o.kind == "motor" and not o.failsafe_ok:
            t = self.tried
            if not (t and t.complete and t.lo == t.hi == 0.0):  # only 0 % is allowed without it
                self.add(s, "error", o.failsafe_note or MOTOR_FAILSAFE, s["out"])
        if s["mode"] == "over":
            d = seconds(s["dur"], s["dur_unit"])
            if d < MIN_TIME_S - 1e-9:
                self.add(s, "error", "A ramp takes at least 0.1 s.", "over")
            elif d > MAX_RAMP_S:
                self.add(s, "error", "A ramp can take at most 1 h.", "over")
        elif s["mode"] == "rate":
            want = RATE_UNIT.get(o.kind)
            if not s["rate"] > 0:
                self.add(s, "error", "A rate needs to be above 0.", "at")
            elif o.min is not None and o.max is not None and not (o.max - o.min) / s["rate"] <= MAX_RAMP_S:
                self.add(s, "error", f"At {num_text(s['rate'])} per s a ramp of {name} from {num_text(o.min)} to "
                                     f"{num_text(o.max)} would take longer than 1 h: use a faster rate.", "at")
            elif want is not None and (s["rate_unit"] or "") != want:
                if want:
                    self.add(s, "error", f"{name} changes in {o.unit} per s: write at {num_text(s['rate'])} {want} per s.",
                             s["rate_unit"] or "per")
                else:
                    self.add(s, "error", f"{name} changes in % per s: write the rate without a unit, like at "
                                         f"{num_text(s['rate'])} per s (% starts a comment).", s["rate_unit"])

    def _value(self, s: dict, o: Out, text: str, scope: dict[str, _Var]) -> None:
        f = self.expr(s, text, scope, "num", o.name)
        t = self.tried
        if f is None or t is None or t.lo is None or t.hi is None:
            return
        r = (t.lo, t.hi)
        lo, hi = (0.0, 100.0) if o.kind == "light" else (o.min, o.max)
        if o.kind == "hue":
            return  # round the colour circle
        tok = f.text if f.tree.op in ("num", "name", "neg") else None
        via = f" ({f.text} goes up to {num_text(round(r[1], 6))})" if f.names else ""
        via_lo = f" ({f.text} goes down to {num_text(round(r[0], 6))})" if f.names else ""
        what = "brightness" if o.kind == "light" else o.name
        if hi is not None and r[1] > hi + 1e-9:
            if o.kind == "airspeed":
                self.add(s, "error", f"airspeed: {_unit(r[1], 'm/s')} is above the maximum airspeed of "
                                     f"{_unit(hi, 'm/s')}{via}.", tok)
            elif o.kind == "motor":
                self.add(s, "error", f"{what}: {_unit(r[1], '%')} is above the motor's maximum throttle of "
                                     f"{_unit(hi, '%')} (set on the Nodes screen){via}.", tok)
            else:
                self.add(s, "error", f"{what}: {_unit(r[1], o.unit)} is above its limit of {_unit(hi, o.unit)}{via}.", tok)
        if lo is not None and r[0] < lo - 1e-9:
            self.add(s, "error", f"{what}: {_unit(r[0], o.unit)} is below its limit of {_unit(lo, o.unit)}{via_lo}.", tok)

    def s_wait(self, s: dict, scope: dict[str, _Var], at_end: bool) -> None:
        if s["kind"] == "time":
            d = seconds(s["n"], s["unit"])
            if d < MIN_TIME_S - 1e-9:
                self.add(s, "error", "A wait takes at least 0.1 s.", "wait")
            elif d > MAX_WAIT_S:
                self.add(s, "error", "A wait can be at most 2 h.", "wait")
            return
        if s["kind"] == "until":
            self.expr(s, s["cond"], scope, "bool", "wait until")
            if s["max"] is None:
                self.add(s, "error", "wait until needs a limit, like (max 2 min), so it can never wait for ever.", "until")
        elif self.holder == "fan":
            self.add(s, "warning", "wait until steady waits for the airspeed controller, but here the sequence holds "
                                   "fan power: use set airspeed to … first, or wait a time.", "steady")
        if s["max"] is not None:
            d = seconds(s["max"], s["max_unit"])
            if d < MIN_TIME_S - 1e-9:
                self.add(s, "error", "A limit is at least 0.1 s.", "max")
            elif d > MAX_LIMIT_S:
                self.add(s, "error", "A wait's limit can be at most 1 h.", "max")

    def s_capture(self, s: dict, scope: dict[str, _Var], at_end: bool) -> None:
        d = seconds(s["n"], s["unit"])
        if not CAPTURE_S[0] <= d <= CAPTURE_S[1]:
            self.add(s, "error", "A capture takes 1 s to 10 min.", num_text(s["n"]))
        if not TABLE_RE.fullmatch(s["table"]):
            self.add(s, "error", "A table's name is used as a MATLAB variable: letters, digits and _, starting with a "
                                 "letter (at most 31).", f'"{s["table"]}"')

    def s_mark(self, s: dict, scope: dict[str, _Var], at_end: bool) -> None:
        if not s["text"].strip():
            self.add(s, "error", "A mark needs a text, like mark \"smoke on\".", "mark")
        elif len(s["text"]) > MAX_TEXT:
            self.add(s, "error", f"A mark's text can have at most {MAX_TEXT} characters.", "mark")

    def s_stop(self, s: dict, scope: dict[str, _Var], at_end: bool) -> None:
        if len(s["text"]) > MAX_TEXT:
            self.add(s, "error", f"The text can have at most {MAX_TEXT} characters.", "stop")

    def s_for(self, s: dict, scope: dict[str, _Var], at_end: bool) -> None:
        var = s["var"]
        vals, err = range_values(s["range"])
        if err:
            self.add(s, "error", err, "=")
        if var in CONSTANTS:
            self.add(s, "error", f"“{var}” is a constant ({num_text(round(CONSTANTS[var], 6))}); pick another name for the "
                                 "loop value.", var)
        elif var in FUNCTIONS:
            self.add(s, "error", f"“{var}” is the name of a function; pick another name for the loop value.", var)
        elif var in scope:
            self.add(s, "error", f"“{var}” is already the loop variable of the for on line {scope[var].line}: pick "
                                 "another name.", var)
        elif var in self.ctx.channels:
            ch = self.ctx.channels[var]
            self.add(s, "warning", f"“{var}” is also a channel ({ch['label']}). Inside this loop, {var} means the "
                                   "loop value.", var)
        self.block(s["body"], {**scope, var: _Var(var, vals if not err else None, s["line"])}, at_end)

    def s_repeat(self, s: dict, scope: dict[str, _Var], at_end: bool) -> None:
        if not 1 <= s["n"] <= MAX_VALUES:
            self.add(s, "error", f"repeat takes 1 to {MAX_VALUES} times.", "repeat")
        self.block(s["body"], scope, at_end)

    def s_while(self, s: dict, scope: dict[str, _Var], at_end: bool) -> None:
        self.expr(s, s["cond"], scope, "bool", "while")
        if s["max"] is None:
            self.add(s, "error", "while needs a limit, like (max 20 times), so it can never run for ever.", "while")
        elif s["max_unit"] == "times":
            if not (float(s["max"]).is_integer() and 1 <= s["max"] <= MAX_VALUES):
                self.add(s, "error", f"A while's limit is 1 to {MAX_VALUES} times.", "max")
        else:
            d = seconds(s["max"], s["max_unit"])
            if not MIN_TIME_S - 1e-9 <= d <= MAX_LIMIT_S:
                self.add(s, "error", "A while's limit is 0.1 s to 1 h.", "max")
        self.block(s["body"], scope, at_end)

    def s_if(self, s: dict, scope: dict[str, _Var], at_end: bool) -> None:
        for i, b in enumerate(s["branches"]):
            self.expr(s, b["cond"], scope, "bool", "elseif" if i else "if", b.get("line"))
            self.block(b["body"], scope, at_end)
        if s["else"] is not None:
            self.block(s["else"], scope, at_end)


def check(prog: dict, ctx: Context, syntax_errors: bool = False, budget: Budget | None = None) -> list[dict]:
    """The problems of a parsed program against the tunnel (without its syntax problems, which
    parse() gives)."""
    return Checker(prog, ctx, syntax_errors, budget).run()


# ---------------------------------------------------------------- the plan (a dry run)
class _PlanFull(Exception):
    pass


class Planner:
    def __init__(self, prog: dict, ctx: Context, budget: Budget | None = None) -> None:
        self.prog, self.ctx = prog, ctx
        self.budget = budget or Budget()
        self.formulas: dict[str, Formula | None] = {}
        self.t = 0.0
        self.estimated = False
        self.truncated = False
        self.captures: dict[str, int] = {}
        self.marks: list[dict] = []
        self.spans: dict[str, list[dict]] = {}
        self.n_spans = 0
        self.value: dict[str, float | None] = {}
        self.free: dict[str, float] = {}  # per output: until when its last change runs
        self.used: dict[str, Out] = {}
        self.estimates: list[tuple[float, float]] = []
        self.stopped = False
        self.steps = 0  # statements stepped through: the plan's work is capped

    def out(self, name: str) -> Out | None:
        hits = self.ctx.resolve(name)
        return hits[0] if len(hits) == 1 else None

    def span(self, o: Out, t0: float, t1: float, a: float | None, b: float | None, kind: str, sid: str | None) -> None:
        if self.n_spans >= PLAN_MAX_SPANS:  # the timeline is full; the plan's length goes on
            self.truncated = True
            return
        self.n_spans += 1
        self.spans.setdefault(o.name, []).append({"t0": round(t0, 2), "t1": round(t1, 2), "from": a, "to": b,
                                                  "kind": kind, "id": sid})

    def use(self, o: Out) -> None:
        if o.key not in self.used:
            self.used[o.key] = o
            init = self.ctx.initial.get(o.key)
            self.value[o.key] = init if init is not None else (0.0 if o.kind in ("airspeed", "fan") else None)
            self.free[o.key] = 0.0

    def change(self, o: Out, to: float | None, t0: float, t1: float, kind: str, sid: str | None) -> None:
        self.use(o)
        a = self.value[o.key]
        if t0 > self.free[o.key]:
            self.span(o, self.free[o.key], t0, a, a, "hold", None)
        self.span(o, t0, t1, a, to, kind, sid)
        self.value[o.key] = to
        self.free[o.key] = max(t1, t0)

    def advance(self, dt: float, estimate: bool = False) -> None:
        dt = ticks(dt)
        if estimate:
            self.estimated = True
            self.estimates.append((self.t, self.t + dt))
        self.t += dt
        if self.t > PLAN_MAX_S:
            self.truncated = True
            raise _PlanFull

    def formula(self, text: str) -> Formula | None:
        if text not in self.formulas:
            try:
                self.formulas[text] = parse_expr(text)
            except SyntaxProblem:
                self.formulas[text] = None
        return self.formulas[text]

    def value_of(self, text: str, env: dict[str, float]) -> float | None:
        f = self.formula(text)
        if f is None:
            return None
        if any(n not in env for n in f.names):
            self.estimated = True
            return None
        if not self.budget.take(_size(f)):
            self.truncated = True
            raise _PlanFull
        return f.evaluate(env)

    def cond(self, text: str, env: dict[str, float]) -> bool:
        v = self.value_of(text, env)
        return bool(v)  # a condition on measured values counts as false: the usual path

    def run(self) -> dict:
        try:
            self.block(self.prog["body"], {})
        except _PlanFull:
            pass
        end = self.t
        for o in list(self.used.values()):
            if o.kind in ("airspeed", "fan", "motor"):  # the fan stops, motors go to 0 %
                self.change_safe(o, 0.0, end, end, "step", None)
        for s in self.prog.get("at_end") or []:
            if s["t"] == "set":
                o = self.out(s["out"])
                if o and o.kind not in ("airspeed", "fan", "motor"):
                    self.change_safe(o, self.set_value(o, s["value"], {}), end, end, "step", s["id"])
        for o in self.used.values():  # the others keep their last value to the end
            if self.free[o.key] < end:
                try:
                    v = self.value[o.key]
                    self.span(o, self.free[o.key], end, v, v, "hold", None)
                    self.free[o.key] = end
                except _PlanFull:
                    break
        spans: dict[str, list[dict]] = {}
        est = [(round(a, 2), round(b, 2)) for a, b in self.estimates]
        ends = [b for _, b in est]
        n = 0
        for name, lane in self.spans.items():
            out: list[dict] = []
            for sp in lane:
                parts = self.split(sp, est, ends) if sp["kind"] == "hold" else [sp]
                if n + len(parts) > PLAN_MAX_SPANS:  # the timeline stays small, whatever was planned
                    parts = parts[: max(0, PLAN_MAX_SPANS - n)]
                    self.truncated = True
                n += len(parts)
                out.extend(parts)
            spans[name] = out
        return {"duration_s": round(end, 1), "estimated": self.estimated or self.truncated, "truncated": self.truncated,
                "captures": self.captures, "outputs": [o.name for o in self.used.values()],
                "lanes": {o.name: {"unit": o.unit, "kind": o.kind, "min": o.min, "max": o.max} for o in self.used.values()},
                "spans": spans, "marks": self.marks[:500]}

    def change_safe(self, *a: Any) -> None:
        try:
            self.change(*a)
        except _PlanFull:
            pass

    @staticmethod
    def split(sp: dict, est: list[tuple[float, float]], ends: list[float]) -> list[dict]:
        """A hold, in parts: where it lies inside an estimated wait it is an estimate. The waits
        are in time order: only those inside the hold are looked at."""
        out, t = [], sp["t0"]
        for a, b in itertools.islice(est, bisect.bisect_right(ends, t), None):
            if a >= sp["t1"]:
                break
            if b <= t:
                continue
            if a > t:
                out.append({**sp, "t0": t, "t1": a})
            out.append({**sp, "t0": max(a, t), "t1": min(b, sp["t1"]), "kind": "estimate"})
            t = min(b, sp["t1"])
        if t < sp["t1"] or not out:
            out.append({**sp, "t0": t})
        return out

    def set_value(self, o: Out, text: str, env: dict[str, float]) -> float | None:
        if text == "off":
            return 0.0
        if text == "on":
            return 1.0 if o.kind == "switch" else 100.0
        word = text.split()[0]
        if word in COLOURS:
            rest = text[len(word):].strip()
            return self.value_of(rest, env) if rest else 100.0
        return self.value_of(text, env)

    def block(self, stmts: list[dict], env: dict[str, float]) -> None:
        for s in stmts:
            if self.stopped:
                return
            self.steps += 1
            if self.steps > PLAN_MAX_STEPS:
                self.budget.out = True  # as much work as a plan may take
            if not self.budget.take(3):
                self.truncated = True
                raise _PlanFull
            getattr(self, "p_" + s["t"])(s, env)

    def loop_round(self, body: list[dict], env: dict[str, float]) -> None:
        t0 = self.t
        self.block(body, env)
        if self.t == t0 and not self.stopped:
            self.advance(TICK_S)

    def p_note(self, s: dict, env: dict[str, float]) -> None:
        pass

    def p_set(self, s: dict, env: dict[str, float]) -> None:
        o = self.out(s["out"])
        if o is None:
            return
        self.use(o)
        to = self.set_value(o, s["value"], env)
        if to is not None and o.min is not None and o.max is not None and o.kind not in ("hue",):
            to = min(max(to, o.min), o.max)
        a = self.value[o.key]
        delta = abs(to - a) if to is not None and a is not None else 0.0
        own = delta / o.rate if o.rate else 0.0  # how long the output itself needs (the setpoint's ramp)
        t0 = max(self.t, self.free[o.key]) if o.kind == "airspeed" else self.t
        if s["mode"] == "step" or o.kind in ("switch", "light"):
            self.change(o, to, t0, t0 + own, "step", s["id"])
            return
        if s["mode"] == "over":
            d = seconds(s["dur"], s["dur_unit"])
        else:
            rate = float(s["rate"] or 0)
            d = delta / rate if rate > 0 else 0.0
        if not math.isfinite(d) or d > MAX_RAMP_S:  # the check says so; the runner refuses it
            d = MAX_RAMP_S
            self.estimated = True
        d = ticks(d)
        self.change(o, to, self.t, self.t + max(d, own), "ramp", s["id"])
        self.advance(d)

    def p_wait(self, s: dict, env: dict[str, float]) -> None:
        if s["kind"] == "time":
            self.advance(seconds(s["n"], s["unit"]))
        elif s["kind"] == "steady":
            air = self.used.get("airspeed")
            busy = max(0.0, self.free["airspeed"] - self.t) if air else 0.0
            lim = seconds(s["max"], s["max_unit"]) if s["max"] is not None else STEADY_DEFAULT_S
            self.advance(min(busy + STEADY_ESTIMATE_S, lim), estimate=True)
        else:
            lim = seconds(s["max"], s["max_unit"]) if s["max"] is not None else 0.0
            self.advance(lim, estimate=True)

    def p_capture(self, s: dict, env: dict[str, float]) -> None:
        self.captures[s["table"]] = self.captures.get(s["table"], 0) + 1
        self.advance(seconds(s["n"], s["unit"]))

    def p_mark(self, s: dict, env: dict[str, float]) -> None:
        self.marks.append({"t": round(self.t, 2), "text": s["text"], "id": s["id"]})

    def p_stop(self, s: dict, env: dict[str, float]) -> None:
        self.stopped = True

    def p_for(self, s: dict, env: dict[str, float]) -> None:
        vals, err = range_values(s["range"])
        for v in vals if not err else []:
            self.loop_round(s["body"], {**env, s["var"]: v})
            if self.stopped:
                return

    def p_repeat(self, s: dict, env: dict[str, float]) -> None:
        for _ in range(max(0, min(int(s["n"]), MAX_VALUES))):
            self.loop_round(s["body"], env)
            if self.stopped:
                return

    def p_while(self, s: dict, env: dict[str, float]) -> None:
        f = None
        try:
            f = parse_expr(s["cond"])
        except SyntaxProblem:
            return
        known = all(n in env for n in f.names)
        if s["max"] is None:
            return
        self.estimated = self.estimated or not known
        t0, n = self.t, 0
        while not self.stopped:
            if known and not f.evaluate(env):
                return
            if s["max_unit"] == "times":
                if n >= min(int(s["max"]), MAX_VALUES):
                    return
            elif self.t - t0 >= seconds(s["max"], s["max_unit"]):
                return
            self.loop_round(s["body"], env)
            n += 1

    def p_if(self, s: dict, env: dict[str, float]) -> None:
        for b in s["branches"]:
            if self.cond(b["cond"], env):
                self.block(b["body"], env)
                return
        if s["else"] is not None:
            self.block(s["else"], env)


def plan(prog: dict, ctx: Context, budget: Budget | None = None) -> dict:
    """A dry run with the tunnel's model: the estimated length (estimated: it contains waits for a
    condition or for steady air), the captures per table, the outputs used and their timeline."""
    return Planner(prog, ctx, budget).run()


# ---------------------------------------------------------------- all of it
def analyse(code: str, ctx: Context, tree: dict | None = None) -> dict:
    """What the check endpoint answers for code: {code, formatted, program, problems, plan}. With
    `tree` (the block editor's program that `code` was formatted from), its ids are kept."""
    try:
        prog, problems = parse(code)
        if tree is not None:
            keep_ids(prog, tree)
        syntax_ok = not any(p["syntax"] for p in problems)
        budget = Budget()
        problems = problems + check(prog, ctx, not syntax_ok, budget)
        planned = plan(prog, ctx, budget)
        if budget.out:
            problems.append(problem(None, None, "warning", "The sequence is too large to plan in full: its length and "
                                                           "timeline are estimates."))
        problems.sort(key=lambda p: (p["line"] or 0, p["severity"] != "error"))
        return {"code": code, "formatted": format_program(prog) if syntax_ok else None, "program": prog,
                "problems": problems, "plan": planned}
    except (RecursionError, ArithmeticError, ProgramError) as e:  # a backstop: the limits above should prevent it
        msg = ("The sequence is nested too deeply to be read." if isinstance(e, RecursionError) else
               "A number in the sequence is out of range: check its times and rates." if isinstance(e, ArithmeticError)
               else str(e))
        return {"code": code, "formatted": None, "program": {"body": [], "at_end": []},
                "problems": [problem(None, None, "error", msg, None, syntax=True)], "plan": plan({"body": []}, ctx)}


def analyse_program(tree: dict, ctx: Context) -> dict:
    """The same for a program tree from the block editor: its code, read back (ids kept)."""
    return analyse(format_program(tree), ctx, tree)
