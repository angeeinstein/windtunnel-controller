"""Plant model of the tunnel for demo mode: drive cabinet, fan, flow, sensors and model forces.

Numbers follow the legacy calibration data (fan % → airspeed, saturating near 20 m/s) and the
mockup. It is deliberately simple; tune it against real recordings when they exist.
"""

from __future__ import annotations

import math
import random
from dataclasses import dataclass, field

from ..physics import AirspeedCalibration, air_density

FAN_MAP = [(0, 0.0), (5, 0.0), (10, 0.6), (15, 1.8), (20, 3.1), (25, 4.5), (30, 5.8), (35, 7.4), (40, 8.8),
           (45, 10.0), (50, 11.5), (55, 12.9), (60, 14.1), (65, 15.4), (70, 16.8), (75, 18.0), (80, 19.3),
           (85, 20.0), (100, 20.0)]


def interp(table: list[tuple[float, float]], x: float) -> float:
    if x <= table[0][0]:
        return table[0][1]
    for (x0, y0), (x1, y1) in zip(table, table[1:], strict=False):
        if x <= x1:
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    return table[-1][1]


@dataclass
class Plant:
    u: float = 0.0             # commanded fan output %
    drive: float = 0.0         # what the cabinet actually applies (current-limited ramp)
    v: float = 0.0             # true airspeed m/s
    t_air: float = 21.3        # °C
    p_amb: float = 975.0       # hPa
    aoa_deg: float = 4.0
    chord: float = 0.10
    span: float = 0.30
    rng: random.Random = field(default_factory=lambda: random.Random(7))
    sensor_cal: AirspeedCalibration = field(default_factory=AirspeedCalibration)
    zero_error: float = 0.003  # SDP raw offset at zero flow (removable with "zero")
    cells_offset: dict[str, float] = field(default_factory=lambda: {"lift_front": 81234.0, "lift_rear": -40211.0,
                                                                     "drag": 12650.0})
    cells_k: dict[str, float] = field(default_factory=lambda: {"lift_front": 20850.0, "lift_rear": 21120.0,
                                                                "drag": 20400.0})
    balance_d: float = 0.08

    def step(self, dt: float) -> None:
        self.drive += max(-10 * dt, min(6 * dt, self.u - self.drive))
        vss = interp(FAN_MAP, self.drive)
        tau = 2.2 if vss > self.v else 3.6
        self.v += (vss - self.v) * dt / tau
        self.t_air += ((21.3 + self.drive * 0.012) - self.t_air) * dt / 600

    @property
    def rho(self) -> float:
        return air_density(self.p_amb, self.t_air)

    def gauss(self) -> float:
        return self.rng.gauss(0.0, 1.0)

    def sdp_reading(self) -> tuple[float, float]:
        """(raw SDP reading in 'sensor Pa', temperature °C), as the flow-through sensor reports it."""
        v = max(0.0, self.v * (1 + 0.012 * self.gauss()) + 0.03 * self.gauss())
        dp = 0.5 * self.rho * v * v
        c1, c2 = self.sensor_cal.coeffs[1], self.sensor_cal.coeffs[2]
        disc = c1 * c1 + 4 * c2 * dp
        s = (-c1 + math.sqrt(max(0.0, disc))) / (2 * c2) if c2 else dp / c1
        return s + 0.0025 * self.gauss() + self.zero_error, self.t_air + 0.03 * self.gauss()

    def loads(self) -> tuple[float, float, float]:
        q = 0.5 * self.rho * self.v * self.v
        area = self.chord * self.span
        a = math.radians(self.aoa_deg)
        cl = 2 * math.pi * a * 0.85
        cd = 0.014 + 0.045 * cl * cl
        return q * area * cl, q * area * cd, q * area * self.chord * -0.02

    def cell_raw(self) -> dict[str, float]:
        lift, drag, moment = self.loads()
        buffet = 0.004 * self.v
        f = {
            "lift_front": 0.55 * lift + moment / self.balance_d + buffet * self.gauss(),
            "lift_rear": 0.45 * lift - moment / self.balance_d + buffet * self.gauss(),
            "drag": drag + 0.6 * buffet * self.gauss(),
        }
        return {k: self.cells_offset[k] + f[k] * self.cells_k[k] + 35 * self.gauss() for k in f}
