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
import zlib
from collections import deque
from dataclasses import dataclass, field

from ..balance import (
    DEFAULT_PRESET,
    LOADS,
    Setup,
    from_tunnel,
    known_load,
    measured_loads,
    nominal_matrix,
    preset,
    readings_for,
)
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
    p_amb: float = 978.2       # hPa: the room's true pressure (the typed-in default is 975, as on a real day)
    rh: float = 45.0           # % relative humidity
    aoa_deg: float = 4.0
    chord: float = 0.10        # reference length
    area: float = 0.02         # reference area
    ref_offset: float = 0.0    # the moment reference point behind the rod (an airfoil: c/4 - rod)
    rng: random.Random = field(default_factory=lambda: random.Random(7))
    sensor_cal: AirspeedCalibration = field(default_factory=AirspeedCalibration)
    zero_error: float = 0.003  # SDP raw offset at zero flow (removable with "zero")
    # The balance in use (D65): the simulated cells follow its geometry, so the demo works for any
    # setup. Each real cell differs a little from its rated output (TRUE_GAIN), so the nominal
    # values are a few per cent off until the weight calibration; the cells all read positive
    # for a force along their direction (the setup's `invert` is a setting, not the cell).
    balance: Setup = field(default_factory=lambda: preset(DEFAULT_PRESET))
    # A calibration load the person says is on the balance: (grams, dir, point mm, standing); see
    # balance.known_load. Set by the capture endpoint in demo mode only.
    test_load: tuple[float, str, list[float], str] | None = None
    _true: tuple[list[str], list[list[float]]] = field(init=False, repr=False)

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
    TRUE_GAIN = (1.03, 0.97, 1.04, 0.98, 1.02, 0.96)  # each cell's output against its rated one
    CELL_NOISE = 35.0          # counts rms

    def __post_init__(self) -> None:
        self.set_balance(self.balance)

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

    def loads(self) -> dict[str, float]:
        """The aerodynamic loads in the tunnel frame (N, N·m), the moments about the model's moment
        reference point (pitch nose-up positive); a little side force, roll and yaw, as a real
        model mounted a little skewed would give."""
        q = 0.5 * self.rho * self.v * self.v
        area = self.area
        a = math.radians(self.aoa_deg)
        cl = 2 * math.pi * a * 0.85
        cd = 0.014 + 0.045 * cl * cl
        lift, drag = q * area * cl, q * area * cd
        return {"Fx": drag, "Fy": 0.02 * lift, "Fz": lift, "Mx": 0.005 * lift, "My": q * area * self.chord * -0.02,
                "Mz": 0.002 * drag}

    def set_balance(self, setup: Setup) -> None:
        """The balance the simulated cells belong to (the active setup)."""
        self.balance = setup
        self._true = self.true_matrix(setup)

    def true_matrix(self, setup: Setup) -> tuple[list[str], list[list[float]]]:
        """The simulated balance's loads about O (balance frame) per count of each cell: what a
        perfect weight calibration measures."""
        loads = measured_loads(setup)
        a = nominal_matrix(setup)
        rows = [a[LOADS.index(k)] for k in loads]
        gain = [abs(c.scale()) * self.TRUE_GAIN[i % len(self.TRUE_GAIN)] for i, c in enumerate(setup.cells)]
        return loads, [[row[i] * gain[i] for i in range(len(gain))] for row in rows]

    @staticmethod
    def offset(channel: str) -> float:
        """A cell's reading with nothing on it (each channel its own)."""
        return float(zlib.crc32(channel.encode()) % 160_000 - 80_000)

    def cell_raw(self) -> dict[str, float]:
        """The balance's cells' readings by channel."""
        t = self.loads()
        buffet = 0.004 * self.v
        t["Fz"] += buffet * self.gauss()
        t["Fx"] += 0.6 * buffet * self.gauss()
        s = self.balance
        w = from_tunnel(t, s.mount, s.model_point, self.ref_offset, self.aoa_deg)
        if self.test_load:
            grams, d, point, standing = self.test_load
            extra = known_load(d, grams, point, standing)
            w = {k: w[k] + extra[k] for k in LOADS}
        loads, matrix = self._true
        r = readings_for(matrix, [w[k] for k in loads])
        return {c.channel: self.offset(c.channel) + v + self.CELL_NOISE * self.gauss()
                for c, v in zip(s.cells, r, strict=True) if c.channel}

    def idle_raw(self, channel: str) -> float:
        """A load cell that belongs to no balance in use: its reading with nothing on it."""
        return self.offset(channel) + self.CELL_NOISE * self.gauss()

    def exact_calibration(self, setup: Setup) -> dict:
        """The calibration a perfect weight calibration of the simulated balance would give."""
        loads, matrix = self.true_matrix(setup)
        return {"inputs": [c.id for c in setup.cells], "loads": loads, "matrix": matrix,
                "zero": {c.id: self.offset(c.channel) for c in setup.cells if c.channel},
                "made_with": setup.channels(), "standing": setup.standing(), "frame": "balance",
                "method": "matrix", "note": "Demo: the exact calibration of the simulated balance", "calibrated": "Demo"}
