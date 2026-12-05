"""Physics of the core derived quantities (tested): calibrated pitot pressure, air density,
airspeed, and force-balance loads."""

from __future__ import annotations

import math
from dataclasses import dataclass, field

R_AIR = 287.05  # J/(kg·K), dry air
R_VAPOUR = 461.5  # J/(kg·K), water vapour

# Legacy calibration (docs/hardware/airspeed-calibration.md): SDP811 reading s → reference Δp.
LEGACY_AIRSPEED_POINTS = [
    (0.03, 0.2), (0.12, 2), (0.33, 5.9), (0.59, 12), (0.98, 20), (1.55, 33), (2.43, 46), (3.19, 60),
    (4.29, 80), (5.2, 100), (6.52, 120), (7.8, 142), (9.35, 170), (10.75, 195), (12.5, 223), (13.7, 240),
]


@dataclass
class AirspeedCalibration:
    coeffs: list[float] = field(default_factory=lambda: [0.0, 19.516, -0.14052])  # c0 + c1·s + c2·s² …
    zero_offset: float = 0.0
    points: list[tuple[float, float]] = field(default_factory=lambda: list(LEGACY_AIRSPEED_POINTS))
    reference: str = "PCE-PDA handheld with its own Prandtl tube, side by side"
    tubing: str = "Legacy setup"
    note: str = "Imported from the legacy calibration spreadsheet"
    calibrated: str = "Legacy spreadsheet (date unknown)"
    made_with: str = ""  # the pitot pressure sensor it was made with (Deriver._sensor, D60); "" = before D60: pitot.sdp.dp

    def _poly(self, x: float) -> float:
        return sum(c * x**i for i, c in enumerate(self.coeffs))

    def _slope(self, x: float) -> float:
        return sum(i * c * x ** (i - 1) for i, c in enumerate(self.coeffs) if i)

    def dp(self, s: float) -> float:
        """Δp for a sensor reading. Beyond the highest calibration point the curve goes on as a
        straight line with its slope there: a parabola fitted to the points can bend back
        outside them, and then more flow would read as less (the controller would push the fan
        to full while the reading falls)."""
        x = s - self.zero_offset
        hi = max((p[0] for p in self.points), default=None)
        if hi is not None:
            x_hi = hi - self.zero_offset
            if x > x_hi > 0:
                return self._poly(x_hi) + max(self._slope(x_hi), 0.0) * (x - x_hi)
        return self._poly(x)

    def rising(self) -> bool:
        """Whether Δp rises with the reading from zero up to the highest calibration point."""
        hi = max((p[0] for p in self.points), default=0.0) - self.zero_offset
        xs = [hi * k / 20 for k in range(21)] if hi > 0 else [0.0]
        return all(self._slope(x) > 0 for x in xs)


def saturation_vapour_pressure(t_c: float) -> float:
    """hPa over water at t_c in °C (Magnus formula, WMO)."""
    return 6.112 * math.exp(17.62 * t_c / (243.12 + t_c))


def air_density(p_hpa: float, t_c: float, rh_pct: float | None = None) -> float:
    """Dry air, or moist air when its relative humidity is known: water vapour is lighter than
    the air it displaces (50 % at 20 °C: about 0.4 % less dense)."""
    t_k = t_c + 273.15
    p_v = 0.0 if rh_pct is None else min(max(rh_pct, 0.0), 100.0) / 100.0 * saturation_vapour_pressure(t_c)
    return (p_hpa - p_v) * 100.0 / (R_AIR * t_k) + p_v * 100.0 / (R_VAPOUR * t_k)


def airspeed(dp_pa: float, rho: float) -> float:
    return math.copysign(math.sqrt(2.0 * abs(dp_pa) / rho), dp_pa)


def fit_polynomial(points: list[tuple[float, float]], degree: int = 2, through_origin: bool = True) -> list[float]:
    """Least-squares polynomial fit y = Σ c_i x^i (c0 = 0 when through_origin). Returns [c0, c1, …]."""
    powers = list(range(1 if through_origin else 0, degree + 1))
    n = len(powers)
    if len(points) < n:
        raise ValueError(f"Need at least {n} points for a degree-{degree} fit")
    ata = [[0.0] * n for _ in range(n)]
    aty = [0.0] * n
    for x, y in points:
        row = [x**p for p in powers]
        for i in range(n):
            aty[i] += row[i] * y
            for j in range(n):
                ata[i][j] += row[i] * row[j]
    sol = _solve(ata, aty)
    coeffs = [0.0] * (degree + 1)
    for p, c in zip(powers, sol, strict=True):
        coeffs[p] = c
    return coeffs


def _solve(a: list[list[float]], b: list[float]) -> list[float]:
    n = len(b)
    m = [row[:] + [b[i]] for i, row in enumerate(a)]
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(m[r][col]))
        if abs(m[piv][col]) < 1e-15:
            raise ValueError("Calibration points are degenerate")
        m[col], m[piv] = m[piv], m[col]
        for r in range(n):
            if r != col:
                f = m[r][col] / m[col][col]
                for c in range(col, n + 1):
                    m[r][c] -= f * m[col][c]
    return [m[i][n] / m[i][i] for i in range(n)]


G = 9.80665  # m/s², standard gravity: grams of a calibration weight → newtons

# What a balance calibration gives (D50): lift and drag in N, and the pitching moment in N·m about
# the rod the model is mounted on, nose-up positive. A six-axis balance would add outputs.
BALANCE_OUTPUTS = ("lift", "drag", "moment")
MIN_SPREAD_MM = 20.0  # the two places for weights at least this far apart along the chord
EXTRA_POINTS = 2      # calibration points beyond one per cell, so the check can show a misplaced weight


@dataclass
class BalanceCalibration:
    """A force balance as a matrix (D50): loads = matrix · (raw − zero). One row per output
    (BALANCE_OUTPUTS), one column per input (a load cell, in counts). The matrix comes from known
    loads, so it holds every way one load shows on several cells (drag tilting the lift cells, for
    example) without a geometry model."""

    inputs: list[str]
    zero: dict[str, float]
    matrix: list[list[float]]
    points: list[dict] = field(default_factory=list)
    residuals: list[list[float]] = field(default_factory=list)
    method: str = ""
    calibrated: str = ""
    made_with: dict[str, str] = field(default_factory=dict)  # the cells' channels (D60); {} = before D60

    @classmethod
    def from_dict(cls, d: dict) -> BalanceCalibration:
        """A calibration as stored; ValueError when it is not one of this form."""
        try:
            cal = cls(inputs=list(d["inputs"]), zero={k: float(v) for k, v in d["zero"].items()},
                      matrix=[[float(x) for x in row] for row in d["matrix"]], points=list(d.get("points", [])),
                      residuals=[list(r) for r in d.get("residuals", [])], method=str(d.get("method", "")),
                      calibrated=str(d.get("calibrated", "")), made_with=dict(d.get("made_with") or {}))
        except (KeyError, TypeError, AttributeError) as e:
            raise ValueError(f"not a balance calibration: {e}") from e
        n = len(cal.inputs)
        if not n or len(cal.matrix) != len(BALANCE_OUTPUTS) or any(len(r) != n for r in cal.matrix) \
                or set(cal.zero) != set(cal.inputs):
            raise ValueError("balance calibration has the wrong shape")
        return cal

    def loads(self, raw: dict[str, float]) -> dict[str, float]:
        x = [raw[n] - self.zero[n] for n in self.inputs]
        return {o: sum(c * v for c, v in zip(row, x, strict=True)) for o, row in zip(BALANCE_OUTPUTS, self.matrix, strict=True)}


def calibration_load(kind: str, grams: float, position_mm: float = 0.0) -> tuple[float, float, float]:
    """The (lift, drag, moment about the rod) a calibration weight puts on the balance.
    "mass": lying on the model at position_mm along the chord from the rod (behind it positive),
    with the model at 0°: it pushes down, and behind the rod it turns the nose up.
    "pull": hanging on a string led horizontally over a pulley downstream, tied at the rod's
    height: pure drag."""
    f = grams / 1000.0 * G
    if kind == "mass":
        return (-f, 0.0, f * position_mm / 1000.0)
    if kind == "pull":
        return (0.0, f, 0.0)
    raise ValueError(f"unknown calibration load '{kind}'")


def fit_balance(inputs: list[str], zero: dict[str, float], points: list[dict]) -> tuple[list[list[float]], list[list[float]]]:
    """Least-squares calibration matrix from points {raw: {input: counts}, kind, grams, position_mm}.
    Returns (matrix, residuals): residuals are reading − known load per point and output.
    ValueError, in words for the person calibrating, when the points cannot give a matrix."""
    if not any(p["kind"] == "pull" for p in points):
        raise ValueError("Pull on the string at least once, so the drag can be calibrated.")
    places = [float(p.get("position_mm", 0.0)) for p in points if p["kind"] == "mass"]
    if not places or max(places) - min(places) < MIN_SPREAD_MM:
        raise ValueError(f"Put weights at two places at least {MIN_SPREAD_MM:.0f} mm apart along the chord, so the "
                         "moment can be calibrated. The farther apart, the better.")
    if len(points) < len(inputs) + EXTRA_POINTS:
        # With as many points as cells the fit passes through every point and cannot show a mistake.
        raise ValueError(f"Capture at least {len(inputs) + EXTRA_POINTS} weights in all (now {len(points)}): with fewer, "
                         "the check cannot show a weight that was misplaced. Two weights at each place, for example.")
    xs = [[float(p["raw"][n]) - zero[n] for n in inputs] for p in points]
    ys = [calibration_load(p["kind"], float(p["grams"]), float(p.get("position_mm", 0.0))) for p in points]
    for j, name in enumerate(inputs):
        change = max(abs(x[j]) for x in xs)
        if change < 100:
            raise ValueError(f"Load cell '{name}' hardly changed with the weights ({change:.0f} counts). "
                             "Check that it is connected and carries the model.")
    n = len(inputs)
    ata = [[sum(x[i] * x[k] for x in xs) for k in range(n)] for i in range(n)]
    if _conditioning(ata) < 1e-6:
        raise ValueError("These points cannot tell the cells apart: the loads are too much alike. Use weights at two "
                         "places far apart and a pull on the string.")
    try:
        matrix = [_solve(ata, [sum(x[i] * y[o] for x, y in zip(xs, ys, strict=True)) for i in range(n)])
                  for o in range(len(BALANCE_OUTPUTS))]
    except ValueError as e:
        raise ValueError("These points cannot tell the cells apart. Use weights at two places and a pull on the string.") from e
    residuals = [[sum(c * v for c, v in zip(row, x, strict=True)) - y[o] for o, row in enumerate(matrix)]
                 for x, y in zip(xs, ys, strict=True)]
    return matrix, residuals


def _conditioning(a: list[list[float]]) -> float:
    """How well a symmetric positive matrix can be solved, from 0 (not at all) to 1: the smallest
    pivot of Gaussian elimination after scaling the diagonal to 1."""
    n = len(a)
    d = [math.sqrt(a[i][i]) if a[i][i] > 0 else 0.0 for i in range(n)]
    if not all(d):
        return 0.0
    m = [[a[i][k] / (d[i] * d[k]) for k in range(n)] for i in range(n)]
    smallest = 1.0
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(m[r][col]))
        m[col], m[piv] = m[piv], m[col]
        p = m[col][col]
        smallest = min(smallest, abs(p))
        if p == 0:
            return 0.0
        for r in range(col + 1, n):
            f = m[r][col] / p
            for k in range(col, n):
                m[r][k] -= f * m[col][k]
    return smallest


def moment_about(m_rod: float, lift: float, drag: float, d: float, aoa_deg: float) -> float:
    """The pitching moment about the model's moment reference point from the one about the rod or
    mount (nose-up positive). The reference point sits d behind the rod along the model's
    reference line (for an airfoil the quarter chord: d = c/4 − rod position), which the angle of
    attack tilts."""
    a = math.radians(aoa_deg)
    return m_rod + lift * d * math.cos(a) + drag * d * math.sin(a)
