"""Safe formula expressions for formula channels (no eval).

Grammar: numbers, names, + - * / ^, unary minus, parentheses, whitelisted function calls. The
conditions of sequences (D63) add, with `logic=True`, the comparisons == ~= < > <= >=, && || and
~ (not), written as in MATLAB. `to_text` writes a parsed expression back in one canonical form.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass

FUNCTIONS: dict[str, Callable[..., float]] = {
    "sqrt": math.sqrt, "abs": abs, "min": min, "max": max, "sin": math.sin, "cos": math.cos,
    "tan": math.tan, "exp": math.exp, "log": math.log, "atan2": math.atan2, "radians": math.radians,
    "degrees": math.degrees,
}
# How many values each function takes: (fewest, most).
ARITY = {name: (1, 1) for name in FUNCTIONS} | {"atan2": (2, 2), "min": (2, 16), "max": (2, 16)}
CONSTANTS = {"pi": math.pi}
# Only the requested operation is evaluated, so "x * 0" or "x + 0" never trips over "x / 0".
BINARY: dict[str, Callable[[float, float], float]] = {
    "+": lambda a, b: a + b,
    "-": lambda a, b: a - b,
    "*": lambda a, b: a * b,
    "/": lambda a, b: a / b,
    "^": lambda a, b: a**b,
}

_TOKEN = re.compile(r"\s*(?:(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)|([A-Za-z_][A-Za-z0-9_.]*)|(.))")
MAX_TOKENS = 200  # a sequence's value or condition (its tree is walked recursively)
# Conditions: comparisons and logic as in MATLAB. The second group are what other languages
# write; each gets a message naming MATLAB's form.
COMPARE: dict[str, Callable[[float, float], bool]] = {
    "==": lambda a, b: abs(a - b) <= 1e-9 * max(1.0, abs(a), abs(b)),
    "~=": lambda a, b: abs(a - b) > 1e-9 * max(1.0, abs(a), abs(b)),
    "<": lambda a, b: a < b, ">": lambda a, b: a > b, "<=": lambda a, b: a <= b, ">=": lambda a, b: a >= b,
}
_LOGIC_OP = re.compile(r"==|~=|<=|>=|&&|\|\||!=|[<>~!=&|]")
_LOGIC_HINTS = {
    "!=": "Write ~= for “not equal” (as in MATLAB).", "!": "Write ~ for “not” (as in MATLAB).",
    "=": "Write == to compare; a single = is not used here.", "&": "Write && for “and” (as in MATLAB).",
    "|": "Write || for “or” (as in MATLAB).",
}
_WORD_HINTS = {
    "and": "Write && instead of “and” (as in MATLAB).", "or": "Write || instead of “or” (as in MATLAB).",
    "not": "Write ~ instead of “not” (as in MATLAB).",
    "true": "true and false are not used here: compare a value instead, like tair > 35.",
    "false": "true and false are not used here: compare a value instead, like tair > 35.",
}


class FormulaError(ValueError):
    pass


@dataclass(frozen=True)
class Node:
    op: str
    args: tuple = ()
    value: float | str | None = None


def _tokens(src: str, logic: bool = False) -> list[tuple[str, str]]:
    out = []
    pos = 0
    src = src.strip()
    while pos < len(src):
        if logic:
            ws = len(src[pos:]) - len(src[pos:].lstrip())
            m = _LOGIC_OP.match(src, pos + ws)
            if m:
                op = m.group(0)
                if op in _LOGIC_HINTS:
                    raise FormulaError(_LOGIC_HINTS[op])
                out.append(("sym", op))
                pos = m.end()
                continue
        m = _TOKEN.match(src, pos)
        if not m or m.end() == pos:
            raise FormulaError(f"Unexpected character at position {pos + 1}")
        pos = m.end()
        num, name, sym = m.groups()
        if num:
            out.append(("num", num))
        elif name:
            if logic and name in _WORD_HINTS:
                raise FormulaError(_WORD_HINTS[name])
            out.append(("name", name))
        elif sym and not sym.isspace():
            if sym not in "+-*/^(),":
                if logic:
                    raise FormulaError(f"“{sym}” can't be used in a value or condition.")
                raise FormulaError(f"'{sym}' is not allowed. Use numbers, names, + - * / ^ and parentheses.")
            out.append(("sym", sym))
    return out


class _Parser:
    def __init__(self, toks: list[tuple[str, str]], logic: bool = False) -> None:
        self.t = toks
        self.i = 0
        self.logic = logic

    def top(self) -> Node:
        return self.either() if self.logic else self.expr()

    def either(self) -> Node:
        n = self.both()
        while self.peek() == ("sym", "||"):
            self.take()
            n = Node("||", (n, self.both()))
        return n

    def both(self) -> Node:
        n = self.compare()
        while self.peek() == ("sym", "&&"):
            self.take()
            n = Node("&&", (n, self.compare()))
        return n

    def compare(self) -> Node:
        n = self.expr()
        tok = self.peek()
        if tok and tok[0] == "sym" and tok[1] in COMPARE:
            self.take()
            n = Node(tok[1], (n, self.expr()))
            nxt = self.peek()
            if nxt and nxt[0] == "sym" and nxt[1] in COMPARE:
                raise FormulaError("Compare two values at a time: write a < b && b < c instead of a < b < c.")
        return n

    def peek(self) -> tuple[str, str] | None:
        return self.t[self.i] if self.i < len(self.t) else None

    def take(self, sym: str | None = None) -> tuple[str, str]:
        tok = self.peek()
        if tok is None:
            raise FormulaError("A value is missing at the end." if self.logic else "The formula ends too early")
        if sym is not None and tok != ("sym", sym):
            raise FormulaError(f"A “{sym}” is missing here." if self.logic else f"Expected '{sym}'")
        self.i += 1
        return tok

    def expr(self) -> Node:
        n = self.term()
        while self.peek() in (("sym", "+"), ("sym", "-")):
            op = self.take()[1]
            n = Node(op, (n, self.term()))
        return n

    def term(self) -> Node:
        n = self.unary()
        while self.peek() in (("sym", "*"), ("sym", "/")):
            op = self.take()[1]
            n = Node(op, (n, self.unary()))
        return n

    def unary(self) -> Node:
        # A sign binds less tightly than ^, as in maths: -q^2 = -(q^2).
        if self.peek() == ("sym", "-"):
            self.take()
            return Node("neg", (self.unary(),))
        if self.peek() == ("sym", "+"):
            self.take()
            return self.unary()
        if self.logic and self.peek() == ("sym", "~"):
            self.take()
            return Node("not", (self.unary(),))
        return self.power()

    def power(self) -> Node:
        n = self.primary()
        if self.peek() == ("sym", "^"):
            self.take()
            n = Node("^", (n, self.unary()))  # right-associative; allows 2^-1
        return n

    def primary(self) -> Node:
        kind, val = self.take()
        if kind == "num":
            x = float(val)
            if not math.isfinite(x):
                raise FormulaError(f"{val[:20]} is too large a number.")
            return Node("num", value=x)
        if kind == "name":
            if self.peek() == ("sym", "("):
                if val not in FUNCTIONS:
                    raise FormulaError(f"Unknown function '{val}'")
                self.take("(")
                args = []
                if self.peek() != ("sym", ")"):
                    args.append(self.top())
                    while self.peek() == ("sym", ","):
                        self.take()
                        args.append(self.top())
                self.take(")")
                lo, hi = ARITY[val]
                if not lo <= len(args) <= hi:
                    want = str(lo) if lo == hi else f"{lo} or more"
                    raise FormulaError(f"{val}() takes {want} value{'s' if hi > 1 else ''}, not {len(args)}")
                return Node("call", tuple(args), val)
            return Node("name", value=val)
        if (kind, val) == ("sym", "("):
            n = self.top()
            if self.peek() != ("sym", ")"):
                raise FormulaError("A “)” is missing." if self.logic else "Expected ')'")
            self.take(")")
            return n
        if self.logic:
            raise FormulaError(f"“{val}” can't start a value.")
        raise FormulaError(f"Unexpected '{val}'")


class Formula:
    def __init__(self, src: str, logic: bool = False) -> None:
        self.src = src
        toks = _tokens(src, logic)
        if logic and len(toks) > MAX_TOKENS:
            raise FormulaError(f"This value or condition is too long: at most {MAX_TOKENS} numbers, names and signs.")
        if not toks:
            raise FormulaError("A value or condition is missing." if logic else "The formula is empty")
        p = _Parser(toks, logic)
        try:
            self.tree = p.top()
        except RecursionError as e:
            raise FormulaError("The formula is nested too deeply") from e
        if p.peek() is not None:
            nxt = p.peek()[1]
            if logic:
                raise FormulaError(f"“{nxt}” is unexpected here. Is an operator such as * or && missing?")
            raise FormulaError(f"Unexpected '{nxt}'")
        try:
            self.names = sorted(self._names(self.tree) - set(CONSTANTS))
        except RecursionError as e:
            raise FormulaError("The formula is nested too deeply") from e

    def _names(self, n: Node) -> set[str]:
        s = {str(n.value)} if n.op == "name" else set()
        for a in n.args:
            s |= self._names(a)
        return s

    def evaluate(self, env: Mapping[str, float | None]) -> float | None:
        """Value, or None when an input is missing or the result is not a finite number."""
        try:
            v = self._ev(self.tree, env)
            # e.g. (-1)^0.5 is complex in Python: not a measurement value
            return float(v) if isinstance(v, (int, float)) and math.isfinite(v) else None
        except (ZeroDivisionError, ValueError, OverflowError, TypeError, RecursionError):
            return None

    def _ev(self, n: Node, env: Mapping[str, float | None]) -> float | None:
        op = n.op
        if op == "num":
            return float(n.value)  # type: ignore[arg-type]
        if op == "name":
            name = str(n.value)
            if name in CONSTANTS:
                return CONSTANTS[name]
            if name not in env:
                raise FormulaError(f"Unknown name '{name}'")
            return env[name]
        if op in ("&&", "||"):  # short-circuit, as in MATLAB: q > 0 && lift / q > 1 with q = 0 is false
            a = self._ev(n.args[0], env)
            if a is None:
                return None
            if (op == "&&") != bool(a):
                return 1.0 if a else 0.0
            b = self._ev(n.args[1], env)
            return None if b is None else (1.0 if b else 0.0)
        vals = [self._ev(a, env) for a in n.args]
        if any(v is None for v in vals):
            return None
        if op == "neg":
            return -vals[0]
        if op == "not":
            return 0.0 if vals[0] else 1.0
        if op in COMPARE:
            return 1.0 if COMPARE[op](*vals) else 0.0
        if op == "call":
            return float(FUNCTIONS[str(n.value)](*vals))
        a, b = vals
        return BINARY[op](a, b)


    @property
    def text(self) -> str:
        """The expression in its canonical form (see to_text)."""
        return to_text(self.tree)


# How tightly each operation binds, for writing it back: higher binds tighter.
_PREC = {"||": 1, "&&": 2, **dict.fromkeys(COMPARE, 3), "+": 4, "-": 4, "*": 5, "/": 5, "neg": 6, "not": 6, "^": 7}


def num_text(x: float) -> str:
    """A number as short as it reads back exactly: 40, -4, 2.5, 1e-05."""
    if x == 0:
        return "0"
    if float(x).is_integer() and abs(x) < 1e15:
        return str(int(x))
    return repr(float(x))


def to_text(n: Node, least: int = 0) -> str:
    """The expression written back in one form: one space around each binary operator, none
    after a sign or ~, parentheses only where they are needed. Parsing it gives the same tree."""
    op = n.op
    if op == "num":
        return num_text(float(n.value))  # type: ignore[arg-type]
    if op == "name":
        return str(n.value)
    if op == "call":
        return f"{n.value}({', '.join(to_text(a) for a in n.args)})"
    p = _PREC[op]
    if op in ("neg", "not"):
        s = ("-" if op == "neg" else "~") + to_text(n.args[0], p)
    elif op == "^":
        s = f"{to_text(n.args[0], p + 1)} ^ {to_text(n.args[1], 6)}"
    elif op in COMPARE:
        s = f"{to_text(n.args[0], 4)} {op} {to_text(n.args[1], 4)}"
    else:
        s = f"{to_text(n.args[0], p)} {op} {to_text(n.args[1], p + 1)}"
    return f"({s})" if p < least else s


def substitute(src: str, mapping: Mapping[str, str]) -> str:
    """`src` with the names in `mapping` replaced (function names and everything else kept as
    written): formulas are stored with channel keys and shown with channel names (D60)."""
    out = []
    pos = 0
    while pos < len(src):
        m = _TOKEN.match(src, pos)
        if not m or m.end() == pos:
            out.append(src[pos:])
            break
        name = m.group(2)
        start = m.start(2) if name else m.end()
        out.append(src[pos:start])
        if name:
            follows = src[m.end():].lstrip()[:1]
            out.append(mapping.get(name, name) if follows != "(" else name)
        pos = m.end()
    return "".join(out)
