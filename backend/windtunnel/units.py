"""Units of channels and formulas (D60): what each unit is in SI base units, which units a value
can be shown in, and the unit a formula's result has, worked out from its inputs.

A unit is a scale and powers of base units: hPa is 100 × kg·m⁻¹·s⁻². Units this table does not
know (a node's "counts", a stepper's "steps") are a base unit of their own, so they can be added to
themselves but not to anything else. Angles in degrees are a base of their own too: sin() wants
radians, which have no unit (radians(aoa)).

Formulas compute with the values as their channels store them (p_amb in hPa, a tap in mV), as
before: the check compares quantities (a force, a pressure, a speed), not scales, so hand-made
conversions (q / 100 + p_amb) stay possible. A result gets the SI unit of its quantity unless the
formula says another unit of the same quantity."""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass, field
from fractions import Fraction

from .formula import BINARY, CONSTANTS, FUNCTIONS, Formula, FormulaError, Node

Dims = dict[str, float]


@dataclass(frozen=True)
class Unit:
    scale: float
    dims: tuple[tuple[str, float], ...] = field(default=())

    @staticmethod
    def of(scale: float, **dims: float) -> Unit:
        # Powers as exact small fractions: q ^ (1/3) cubed is Pa again, not kg^0.999999….
        exact = {k: float(Fraction(v).limit_denominator(1000)) for k, v in dims.items()}
        return Unit(scale, tuple(sorted((k, v) for k, v in exact.items() if v)))

    def d(self) -> Dims:
        return dict(self.dims)


_KG_M_S = {"kg": 1, "m": -1, "s": -2}
KNOWN: dict[str, Unit] = {
    "": Unit.of(1), "–": Unit.of(1), "%": Unit.of(0.01), "1/s": Unit.of(1, s=-1), "Hz": Unit.of(1, s=-1),
    "rpm": Unit.of(1 / 60, s=-1),
    "m": Unit.of(1, m=1), "mm": Unit.of(1e-3, m=1), "m²": Unit.of(1, m=2), "m³": Unit.of(1, m=3), "s": Unit.of(1, s=1),
    "m/s": Unit.of(1, m=1, s=-1), "km/h": Unit.of(1 / 3.6, m=1, s=-1),
    "Pa": Unit.of(1, **_KG_M_S), "hPa": Unit.of(100, **_KG_M_S), "mbar": Unit.of(100, **_KG_M_S), "kPa": Unit.of(1000, **_KG_M_S),
    "N": Unit.of(1, kg=1, m=1, s=-2), "mN": Unit.of(1e-3, kg=1, m=1, s=-2),
    "N·m": Unit.of(1, kg=1, m=2, s=-2), "N·mm": Unit.of(1e-3, kg=1, m=2, s=-2),
    "kg/m³": Unit.of(1, kg=1, m=-3), "g/L": Unit.of(1, kg=1, m=-3), "kg": Unit.of(1, kg=1), "g": Unit.of(1e-3, kg=1),
    "W": Unit.of(1, kg=1, m=2, s=-3), "V": Unit.of(1, kg=1, m=2, s=-3, A=-1), "mV": Unit.of(1e-3, kg=1, m=2, s=-3, A=-1),
    "A": Unit.of(1, A=1), "mA": Unit.of(1e-3, A=1),
    "°C": Unit.of(1, K=1), "K": Unit.of(1, K=1), "°": Unit.of(1, deg=1),
}
# The name a result is given when several units fit: the first one listed here wins.
PREFERRED = ["", "m/s", "Pa", "N", "N·m", "kg/m³", "m", "m²", "m³", "s", "1/s", "kg", "W", "V", "A", "°C", "K", "°", "%",
             "hPa", "kPa", "mN", "N·mm", "mm", "mV", "mA", "km/h", "g/L", "g", "Hz", "rpm", "mbar", "–"]
# Shown in another unit: units with the same base units, except across an offset (°C and K).
NO_SHOW = {"°C": {"K"}, "K": {"°C"}, "": {"–", "%"}, "–": {"", "%"}, "%": {"", "–"}}


BASES = {"kg", "m", "s", "K", "A", "deg"}


def _parse(name: str) -> Unit | None:
    """A unit written as name_of() writes base units (m^2·s^-2, 0.01 kg·m^-1, [counts]^2), or None."""
    scale, _, rest = name.partition(" ") if name[:1].isdigit() else ("1", "", name)
    try:
        sc = float(scale)
    except ValueError:
        return None
    dims: Dims = {}
    if rest == "1":  # no base units: a number at a scale (p_amb / q, hPa / Pa, is "100 1")
        return Unit.of(sc)
    for part in rest.split("·"):
        base, _, exp = part.partition("^")
        if not (base in BASES or base.startswith("[") and base.endswith("]") and len(base) > 2):
            return None
        try:
            dims[base] = dims.get(base, 0) + (float(Fraction(exp)) if exp else 1.0)
        except (ValueError, ZeroDivisionError):
            return None
    return Unit.of(sc, **dims)


def unit_of(name: str) -> Unit:
    """A unit by its name (a known one, or base units as name_of() writes them, so a formula's
    unit like m^2·s^-2 means the same to the formulas that use it); an unknown name is a base
    unit of its own."""
    return KNOWN.get(name) or _parse(name) or Unit.of(1, **{f"[{name}]": 1})


def name_of(u: Unit) -> str:
    """The name of a unit: a known one with the same scale and base units, else its base units."""
    for n in PREFERRED:
        k = KNOWN[n]
        if k.dims == u.dims and math.isclose(k.scale, u.scale, rel_tol=1e-9):
            return n
    if len(u.dims) == 1 and u.dims[0][0].startswith("[") and u.dims[0][1] == 1 and math.isclose(u.scale, 1):
        return u.dims[0][0][1:-1]  # an unknown unit stays itself
    base = "·".join(f"{b}{'' if e == 1 else '^' + str(Fraction(e).limit_denominator(1000))}" for b, e in u.dims) or "1"
    return base if math.isclose(u.scale, 1) else f"{format(u.scale, 'g')} {base}"


def show_units(unit: str) -> list[str]:
    """The units a channel in `unit` can be shown in (the same quantity, at another scale).
    Speeds follow the display setting for the airspeed unit (System, Display) instead."""
    u = unit_of(unit)
    if u.dims == KNOWN["m/s"].dims:
        return [unit]
    out = [n for n in KNOWN if KNOWN[n].dims == u.dims and n not in NO_SHOW.get(unit, set()) and n != "–"]
    if unit not in out:
        out.insert(0, unit)
    return sorted(out, key=lambda n: (n != unit, PREFERRED.index(n) if n in PREFERRED else 99))


def factor(unit: str, shown_in: str) -> float:
    """What a value in `unit` is multiplied by to show it in `shown_in`."""
    return unit_of(unit).scale / unit_of(shown_in).scale


class UnitError(FormulaError):
    pass


def _mul(a: Unit, b: Unit, sign: int = 1) -> Unit:
    d = a.d()
    for k, v in b.d().items():
        d[k] = d.get(k, 0) + sign * v
    return Unit.of(a.scale * b.scale**sign, **d)


def _pow(a: Unit, e: float) -> Unit:
    try:
        scale = a.scale**e if math.isfinite(e) else math.inf
    except OverflowError:  # p_amb ^ 200: 100^200 is beyond a float
        scale = math.inf
    if not math.isfinite(scale) or scale == 0:
        raise UnitError(f"the power {e:g} makes the unit too large or too small to work with")
    return Unit.of(scale, **{k: v * e for k, v in a.d().items()})


NONE = Unit.of(1)


def _same(a: Unit, b: Unit, what: str) -> Unit:
    if a.dims != b.dims:
        raise UnitError(f"cannot {what} {quantity(a)} and {quantity(b)}")
    return a


def quantity(u: Unit) -> str:
    """A unit's quantity by its SI unit name, for messages ("N", "Pa", "a number")."""
    return name_of(Unit(1, u.dims)) or "a number"


def _plain(a: Unit, fn: str, want: str = "a number without a unit") -> None:
    if a.dims:
        hint = " (use radians(…) for an angle in degrees)" if a.dims == KNOWN["°"].dims else ""
        raise UnitError(f"{fn}() takes {want}, not {quantity(a)}{hint}")


@dataclass(frozen=True)
class Found:
    """What a formula gives: `unit` the unit its values are in (None when its inputs are in units
    of different scale, such as Pa and hPa added: the person says which); `quantity` the SI unit
    of the quantity ("" for a plain number)."""

    unit: str | None
    quantity: str


def infer(f: Formula, units: dict[str, str]) -> Found:
    """The unit of a formula's result, from the units of the names it uses (`units`: name →
    unit). Values compute as stored, so scales go along (hPa · 2 is hPa, °C + 1 is °C). Raises
    UnitError when the quantities do not fit together."""

    def const(fn: Callable[..., float], *vals: float | None) -> float | None:
        """The value of a part made of plain numbers only ((1/2), 2 * 3), so it is a number like 0.5."""
        if any(v is None for v in vals):
            return None
        try:
            v = float(fn(*vals))
        except (ArithmeticError, ValueError, TypeError):  # TypeError: a complex result, (-1) ^ 0.5
            return None
        return v if math.isfinite(v) else None

    def go(n: Node) -> tuple[Unit, float | None, bool]:  # (unit, value when a plain number, scale known)
        if n.op == "num":
            return NONE, float(n.value), True  # type: ignore[arg-type]
        if n.op == "name":
            name = str(n.value)
            if name in CONSTANTS:
                return NONE, CONSTANTS[name], True
            return unit_of(units.get(name, "")), None, True
        args = [go(a) for a in n.args]
        clear = all(a[2] for a in args)
        if n.op == "neg":
            return args[0][0], None if args[0][1] is None else -args[0][1], clear
        if n.op == "call":
            fn = str(n.value)
            us = [a[0] for a in args]
            if all(a[1] is not None and not a[0].dims for a in args):  # of plain numbers: a plain number
                return (KNOWN["°"] if fn == "degrees" else NONE), const(FUNCTIONS[fn], *(a[1] for a in args)), True
            if fn == "sqrt":
                return _pow(us[0], 0.5), None, clear
            if fn == "abs":
                return us[0], None, clear
            # A plain number among values is in their unit (a bound: max(q, 0), min(airspeed, 30)).
            measured = [a[0] for a in args if not (a[1] is not None and not a[0].dims)]
            if fn in ("min", "max"):
                if not measured:
                    return NONE, None, True
                for u in measured[1:]:
                    _same(measured[0], u, "compare")
                return measured[0], None, all(a[2] for a in args if a[0] in measured) and all(
                    math.isclose(u.scale, measured[0].scale) for u in measured)
            if fn in ("sin", "cos", "tan", "exp", "log"):
                _plain(us[0], fn, "radians" if fn in ("sin", "cos", "tan") else "a number without a unit")
                return NONE, None, True
            if fn == "atan2":
                if len(measured) == 2:
                    _same(us[0], us[1], "compare")
                return NONE, None, True
            if fn == "radians":
                if us[0].dims not in ((), KNOWN["°"].dims):
                    raise UnitError(f"radians() takes an angle in degrees, not {quantity(us[0])}")
                return NONE, None, True
            if fn == "degrees":
                _plain(us[0], fn, "radians")
                return KNOWN["°"], None, True
            return NONE, None, True
        (a, av, _), (b, bv, _) = args
        if av is not None and bv is not None and not a.dims and not b.dims:  # plain numbers: (1/2) is 0.5
            return NONE, const(BINARY[str(n.op)], av, bv), True
        if n.op in "+-":
            # A plain number added to a value is in that value's unit (an offset: q + 1.5).
            if bv is not None and not b.dims:
                return a, None, args[0][2]
            if av is not None and not a.dims:
                return b, None, args[1][2]
            _same(a, b, "add" if n.op == "+" else "subtract")
            return a, None, clear and math.isclose(a.scale, b.scale, rel_tol=1e-9)
        if n.op == "*":
            return _mul(a, b), const(BINARY["*"], av, bv), clear  # degrees(pi / 2) * 2 stays in °
        if n.op == "/":
            return _mul(a, b, -1), const(BINARY["/"], av, bv), clear
        if n.op == "^":
            if b.dims:
                raise UnitError(f"a power cannot have a unit ({quantity(b)})")
            if bv is not None:  # the scale goes along too: (p_amb / q) ^ 0.5 is "10 1" like sqrt()
                return _pow(a, bv), None, clear
            if a.dims:
                raise UnitError(f"{quantity(a)} can only be raised to a plain number")
            return NONE, None, clear and math.isclose(a.scale, 1)  # a power of a measured value: scale unknown
        return NONE, None, True

    u, _, clear = go(f.tree)
    return Found(name_of(u) if clear else None, name_of(Unit(1, u.dims)))


def units_like(unit: str) -> list[str]:
    """The units a formula giving `unit` may be labelled with: every known unit of its quantity
    (°C and K, % and none for a ratio), and `unit` itself."""
    u = unit_of(unit)
    out = [n for n in KNOWN if KNOWN[n].dims == u.dims and n != "–"]
    if unit not in out:
        out.insert(0, unit)
    return sorted(out, key=lambda n: (n != unit, PREFERRED.index(n) if n in PREFERRED else 99))


def same_quantity(a: str, b: str) -> bool:
    return unit_of(a).dims == unit_of(b).dims
