"""Safe formula expressions for formula channels (no eval).

Grammar: numbers, names, + - * / ^, unary minus, parentheses, whitelisted function calls.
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


class FormulaError(ValueError):
    pass


@dataclass(frozen=True)
class Node:
    op: str
    args: tuple = ()
    value: float | str | None = None


def _tokens(src: str) -> list[tuple[str, str]]:
    out = []
    pos = 0
    src = src.strip()
    while pos < len(src):
        m = _TOKEN.match(src, pos)
        if not m or m.end() == pos:
            raise FormulaError(f"Unexpected character at position {pos + 1}")
        pos = m.end()
        num, name, sym = m.groups()
        if num:
            out.append(("num", num))
        elif name:
            out.append(("name", name))
        elif sym and not sym.isspace():
            if sym not in "+-*/^(),":
                raise FormulaError(f"'{sym}' is not allowed. Use numbers, names, + - * / ^ and parentheses.")
            out.append(("sym", sym))
    return out


class _Parser:
    def __init__(self, toks: list[tuple[str, str]]) -> None:
        self.t = toks
        self.i = 0

    def peek(self) -> tuple[str, str] | None:
        return self.t[self.i] if self.i < len(self.t) else None

    def take(self, sym: str | None = None) -> tuple[str, str]:
        tok = self.peek()
        if tok is None:
            raise FormulaError("The formula ends too early")
        if sym is not None and tok != ("sym", sym):
            raise FormulaError(f"Expected '{sym}'")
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
            return Node("num", value=float(val))
        if kind == "name":
            if self.peek() == ("sym", "("):
                if val not in FUNCTIONS:
                    raise FormulaError(f"Unknown function '{val}'")
                self.take("(")
                args = []
                if self.peek() != ("sym", ")"):
                    args.append(self.expr())
                    while self.peek() == ("sym", ","):
                        self.take()
                        args.append(self.expr())
                self.take(")")
                lo, hi = ARITY[val]
                if not lo <= len(args) <= hi:
                    want = str(lo) if lo == hi else f"{lo} or more"
                    raise FormulaError(f"{val}() takes {want} value{'s' if hi > 1 else ''}, not {len(args)}")
                return Node("call", tuple(args), val)
            return Node("name", value=val)
        if (kind, val) == ("sym", "("):
            n = self.expr()
            self.take(")")
            return n
        raise FormulaError(f"Unexpected '{val}'")


class Formula:
    def __init__(self, src: str) -> None:
        self.src = src
        toks = _tokens(src)
        if not toks:
            raise FormulaError("The formula is empty")
        p = _Parser(toks)
        try:
            self.tree = p.expr()
        except RecursionError as e:
            raise FormulaError("The formula is nested too deeply") from e
        if p.peek() is not None:
            raise FormulaError(f"Unexpected '{p.peek()[1]}'")
        self.names = sorted(self._names(self.tree) - set(CONSTANTS))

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
        vals = [self._ev(a, env) for a in n.args]
        if any(v is None for v in vals):
            return None
        if op == "neg":
            return -vals[0]
        if op == "call":
            return float(FUNCTIONS[str(n.value)](*vals))
        a, b = vals
        return BINARY[op](a, b)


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
