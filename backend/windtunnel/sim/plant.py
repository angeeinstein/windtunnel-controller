"""Plant model of the tunnel for demo mode: drive cabinet, fan, flow, sensors and model forces.

Numbers follow the legacy calibration data (fan % → airspeed, saturating near 20 m/s) and the
mockup. The flow behaves like a closed-return tunnel, so the controller tuning (D62) finds
something meaningful in a demo: the drive ramps its output, the air needs a while to get round
the circuit (a dead time, longer at low speed), then follows with a lag that is longer at low
speed and longer when slowing down (the fan coasts), and the flow fluctuates slowly. Tune it
against real recordings when they exist.
"""

from __future__ import annotations

import math
import random
from collections import deque
from dataclasses import dataclass, field

from ..physics import BALANCE_OUTPUTS, AirspeedCalibration, _solve, air_density, calibration_load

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
    p_amb: float = 978.2       # hPa: the room's true pressure (the typed-in default is 975, as on a real day)
    rh: float = 45.0           # % relative humidity
    aoa_deg: float = 4.0
    chord: float = 0.10        # reference length
    area: float = 0.02         # reference area
    ref_offset: float = 0.0    # the moment reference point behind the rod (an airfoil: c/4 - rod)
    rng: random.Random = field(default_factory=lambda: random.Random(7))
    sensor_cal: AirspeedCalibration = field(default_factory=AirspeedCalibration)
    zero_error: float = 0.003  # SDP raw offset at zero flow (removable with "zero")
    # The balance as the bachelor thesis built it (docs/hardware/force-balance.md): two lift cells
    # 99 mm apart along the flow, the front one 29 mm ahead of the rod, and the drag acting 335 mm
    # above them, so drag tilts the lift cells. Counts per newton differ (different cells, one
    # mounted the other way round); the drag cell feels a little of the lift.
    cells_offset: dict[str, float] = field(default_factory=lambda: {"lift_front": 81234.0, "lift_rear": -40211.0,
                                                                     "drag": 12650.0})
    cells_k: dict[str, float] = field(default_factory=lambda: {"lift_front": -21480.0, "lift_rear": 20730.0,
                                                                "drag": 51200.0})
    cell_x: tuple[float, float] = (-0.029, 0.070)  # lift cells along the flow from the rod, m
    drag_height: float = 0.335                       # the rod above the lift cells, m
    drag_feels_lift: float = 0.02
    # A calibration weight the person says is on the balance: (kind, grams, position_mm); see
    # physics.calibration_load. Set by the capture endpoint in demo mode only.
    test_load: tuple[str, float, float] | None = None

    time: float = 0.0          # s since the plant was made
    fluct: float = 0.0         # slow fluctuation of the flow, relative to the airspeed
    phase: float = 0.0         # of the return circuit's surge
    history: deque = field(default_factory=deque)  # (time, drive): the dead time reads from it

    DRIVE_UP = 8.0             # %/s: the cabinet's ramp
    DRIVE_DOWN = 5.0           # %/s: slower, the fan coasts down
    FLUCT = 0.006              # rms of the slow fluctuation, relative
    FLUCT_S = 6.0              # its correlation time
    SURGE = 0.003              # amplitude of the surge, relative ...
    SURGE_HZ = 0.8             # ... and its frequency

    def dead_time(self) -> float:
        """The time the air takes to get round the circuit to the pitot, s: about 1.2 s at 20 m/s,
        1.6 s at 5 m/s."""
        return min(2.2, 0.9 + 8.0 / (self.v + 6.0))

    def lag(self, rising: bool) -> float:
        """Time constant of the airspeed, s: longer at low speed and when slowing down."""
        base = 1.4 + 14.0 / (self.v + 6.0)
        return base if rising else 1.7 * base

    def step(self, dt: float) -> None:
        self.time += dt
        self.drive += max(-self.DRIVE_DOWN * dt, min(self.DRIVE_UP * dt, self.u - self.drive))
        h = self.history
        h.append((self.time, self.drive))
        while len(h) > 2 and h[1][0] < self.time - 3.0:
            h.popleft()
        due = self.time - self.dead_time()
        delayed = h[0][1]
        for t, d in h:
            if t > due:
                break
            delayed = d
        vss = interp(FAN_MAP, delayed)
        self.v += (vss - self.v) * min(1.0, dt / self.lag(vss > self.v))
        a = math.exp(-dt / self.FLUCT_S)
        self.fluct = a * self.fluct + math.sqrt(1 - a * a) * self.FLUCT * self.gauss()
        self.phase = (self.phase + 2 * math.pi * self.SURGE_HZ * dt) % (2 * math.pi)
        self.t_air += ((21.3 + self.drive * 0.012) - self.t_air) * dt / 600

    def airspeed(self) -> float:
        """The airspeed at the pitot: the mean flow with its slow fluctuation and surge."""
        return self.v * (1 + self.fluct + self.SURGE * math.sin(self.phase))

    @property
    def rho(self) -> float:
        return air_density(self.p_amb, self.t_air, self.rh)

    def gauss(self) -> float:
        return self.rng.gauss(0.0, 1.0)

    def sdp_reading(self) -> tuple[float, float]:
        """(raw SDP reading in 'sensor Pa', temperature °C), as the flow-through sensor reports it."""
        v = max(0.0, self.airspeed() * (1 + 0.004 * self.gauss()) + 0.02 * self.gauss())
        dp = 0.5 * self.rho * v * v
        c1, c2 = self.sensor_cal.coeffs[1], self.sensor_cal.coeffs[2]
        disc = c1 * c1 + 4 * c2 * dp
        s = (-c1 + math.sqrt(max(0.0, disc))) / (2 * c2) if c2 else dp / c1
        return s + 0.0025 * self.gauss() + self.zero_error, self.t_air + 0.03 * self.gauss()

    def loads(self) -> tuple[float, float, float]:
        """Aerodynamic lift, drag (N) and pitching moment about the rod (N·m, nose-up positive)."""
        q = 0.5 * self.rho * self.v * self.v
        area = self.area
        a = math.radians(self.aoa_deg)
        cl = 2 * math.pi * a * 0.85
        cd = 0.014 + 0.045 * cl * cl
        lift, drag, m_ref = q * area * cl, q * area * cd, q * area * self.chord * -0.02
        d = self.ref_offset  # the reference point behind the rod
        return lift, drag, m_ref - lift * d * math.cos(a) - drag * d * math.sin(a)

    def cell_forces(self, lift: float, drag: float, moment: float) -> dict[str, float]:
        """What each cell feels (N) under these loads at the rod: the two lift cells carry the lift
        and the moment, the drag's included (it acts drag_height above them)."""
        xf, xr = self.cell_x
        m = moment + drag * self.drag_height
        front = (m + xr * lift) / (xr - xf)
        return {"lift_front": front, "lift_rear": lift - front, "drag": drag + self.drag_feels_lift * lift}

    def cell_raw(self) -> dict[str, float]:
        lift, drag, moment = self.loads()
        if self.test_load:
            tl, td, tm = calibration_load(*self.test_load) if self.test_load[0] != "none" else (0.0, 0.0, 0.0)
            lift, drag, moment = lift + tl, drag + td, moment + tm
        buffet = 0.004 * self.v
        f = self.cell_forces(lift + buffet * self.gauss(), drag + 0.6 * buffet * self.gauss(), moment)
        return {k: self.cells_offset[k] + f[k] * self.cells_k[k] + 35 * self.gauss() for k in f}

    def exact_calibration(self) -> dict:
        """The calibration a perfect weight calibration of this simulated balance would give."""
        names = list(self.cells_k)
        # Counts per unit lift, drag and moment: the columns of counts = A · loads.
        cols = [self.cell_forces(*(1.0 if i == j else 0.0 for j in range(3))) for i in range(3)]
        a = [[cols[j][n] * self.cells_k[n] for j in range(3)] for n in names]
        inv_cols = [_solve(a, [1.0 if r == o else 0.0 for r in range(3)]) for o in range(3)]
        matrix = [[inv_cols[k][o] for k in range(3)] for o in range(len(BALANCE_OUTPUTS))]
        return {"inputs": names, "zero": dict(self.cells_offset), "matrix": matrix, "points": [], "residuals": [],
                "method": "Demo: the exact calibration of the simulated balance", "calibrated": "Demo"}
