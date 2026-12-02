"""Physics of the core derived quantities (tested): calibrated pitot pressure, air density,
airspeed, and force-balance loads."""

from __future__ import annotations

import math
from dataclasses import dataclass, field

R_AIR = 287.05  # J/(kg·K), dry air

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

    def dp(self, s: float) -> float:
        x = s - self.zero_offset
        return sum(c * x**i for i, c in enumerate(self.coeffs))


def air_density(p_hpa: float, t_c: float) -> float:
    return p_hpa * 100.0 / (R_AIR * (t_c + 273.15))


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


@dataclass
class BalanceCalibration:
    """Three-cell balance: per-cell factor k (counts per N) and tare (counts), and the geometry."""

    cells: dict[str, dict] = field(default_factory=lambda: {
        "lift_front": {"k": 20850.0, "tare": 81190.0},
        "lift_rear": {"k": 21120.0, "tare": -40160.0},
        "drag": {"k": 20400.0, "tare": 12610.0},
    })
    lift_cells: list[str] = field(default_factory=lambda: ["lift_front", "lift_rear"])
    drag_cells: list[str] = field(default_factory=lambda: ["drag"])
    lever_m: float = 0.08  # distance between the two lift cells
    method: str = "Factors from the legacy balance; recalibrate with known weights"
    calibrated: str = "Legacy balance factors (date unknown)"

    def force(self, cell: str, raw: float) -> float:
        c = self.cells[cell]
        return (raw - c["tare"]) / c["k"]

    def loads(self, raw: dict[str, float]) -> dict[str, float]:
        f = {name: self.force(name, raw[name]) for name in self.cells if name in raw}
        lift = sum(f[c] for c in self.lift_cells)
        drag = sum(f[c] for c in self.drag_cells)
        front, rear = self.lift_cells[0], self.lift_cells[-1]
        moment = (f[front] - f[rear]) * self.lever_m / 2.0 if len(self.lift_cells) == 2 else 0.0
        return {"lift": lift, "drag": drag, "moment": moment}
