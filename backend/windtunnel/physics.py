"""Physics of the core derived quantities (tested): calibrated pitot pressure, air density and
airspeed; small linear algebra shared with the force balance (balance.py)."""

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
