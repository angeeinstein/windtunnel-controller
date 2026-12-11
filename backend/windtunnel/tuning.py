"""Automatic controller tuning (D62, docs/spec/tuning.md).

The program runs once on site with the test section empty: it steps the fan in fan power mode,
measures how the airspeed answers, fits a model of the tunnel, finds controller settings for it
by simulation with the real controller code, and tries them on the tunnel. Nothing is applied
until someone applies the report.

The analysis is pure Python (no numpy): the fits use running sums and the periodogram a small
FFT, so a 2-hour run is analysed in seconds on the Pi.
"""

from __future__ import annotations

import asyncio
import bisect
import cmath
import logging
import math
import random
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from typing import Any

from .clock import monotonic
from .control import (
    KI_MAX,
    KP_MAX,
    TOLERANCE_MAX,
    AirspeedController,
    ControllerSettings,
    MeasurementStopped,
    is_settled,
)
from .sim.plant import interp

log = logging.getLogger("windtunnel.tuning")

MAX_POINTS = 300  # series in the report are thinned to at most this many points
STEP_FAN = 5.0  # % of the small steps around each level
PRBS_FAN = 3.0  # % of the pseudo-random switching
MIN_HOLD_S, MAX_HOLD_S = 20.0, 120.0
LIMIT_MARGIN = 1.5  # m/s below the controller's maximum airspeed: the highest airspeed the run asks for
MIN_AIRSPEED = 2.0  # m/s: below this the pitot reads too little for the dynamics
TAU_C = (0.5, 0.75, 1.0, 1.5, 2.0, 3.0)  # closed-loop time constants tried, × the dead time
# The integral time is also tried longer than SIMC's: the feedforward already does most of the work
# on a target change, and the integral of the lag while the airspeed follows makes it overshoot.
TI_LONGER = (1.0, 2.0, 4.0)
ROBUST_OVERSHOOT, GOOD_OVERSHOOT = 15.0, 5.0  # %
SMITH_BETTER = 0.85  # the Smith predictor wins only with an IAE this much lower than PI per speed
RAMP_SHARE = 0.8  # the ramp recommended: this share of the slower of the drive's acceleration and deceleration
SCHEDULED_BETTER = 0.99  # gains per speed win only with an IAE this much lower than one PI
SIM_DT = 0.1
MIN_CURVE_POINTS = 8  # the fan curve has at least this many powers: finer steps when the fan allowed is low
MIN_MAX_FAN = 30.0  # % allowed at the least: below it the airspeed changes too little for a tuning
MAX_FAN_TOO_LOW = (f"The fan power allowed is too low for a tuning: allow at least {MIN_MAX_FAN:g} %. Below that "
                   "the airspeed changes too little to measure how the tunnel responds.")
TRIAL_SAFE = 0.5  # a trial stopped for overshoot goes on at the fan power for this share of the usable range


# ---------------------------------------------------------------- small helpers
def _mean(x: list[float]) -> float:
    return sum(x) / len(x)


def _median(x: list[float]) -> float:
    s = sorted(x)
    n = len(s)
    return s[n // 2] if n % 2 else 0.5 * (s[n // 2 - 1] + s[n // 2])


def _percentile(x: list[float], p: float) -> float:
    s = sorted(x)
    k = (len(s) - 1) * p / 100.0
    i = int(k)
    return s[i] if i + 1 >= len(s) else s[i] + (s[i + 1] - s[i]) * (k - i)


def _linfit(t: list[float], v: list[float]) -> tuple[float, float]:
    """Slope and intercept of the least-squares line."""
    n = len(t)
    mt, mv = sum(t) / n, sum(v) / n
    stt = sum((a - mt) ** 2 for a in t)
    slope = sum((a - mt) * (b - mv) for a, b in zip(t, v, strict=True)) / stt if stt > 0 else 0.0
    return slope, mv - slope * mt


def _r(x: float | None, digits: int = 3) -> float | None:
    return None if x is None or not math.isfinite(x) else round(x, digits)


def thin(*series: list[float], n_max: int = MAX_POINTS, digits: int = 3) -> list[list[float]]:
    """Every k-th point of each series (the same k), so at most n_max remain; rounded."""
    n = len(series[0]) if series else 0
    k = max(1, math.ceil(n / n_max))
    return [[round(x, digits) for x in s[::k]] for s in series]


def moving_mean(v: list[float], n: int) -> list[float]:
    """Centred moving mean over n samples (shorter at the ends)."""
    if n <= 1 or len(v) < 2:
        return list(v)
    h = n // 2
    cum = [0.0]
    for x in v:
        cum.append(cum[-1] + x)
    out = []
    for i in range(len(v)):
        a, b = max(0, i - h), min(len(v), i + h + 1)
        out.append((cum[b] - cum[a]) / (b - a))
    return out


def _dt(t: list[float]) -> float:
    return _median([b - a for a, b in zip(t, t[1:], strict=False)]) if len(t) > 1 else 0.05


# ---------------------------------------------------------------- steadiness
def _fft(x: list[complex]) -> list[complex]:
    """Radix-2 FFT; len(x) is a power of two."""
    a = list(x)
    n = len(a)
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j |= bit
        if i < j:
            a[i], a[j] = a[j], a[i]
    size = 2
    while size <= n:
        half = size // 2
        ws = [cmath.exp(-2j * math.pi * k / size) for k in range(half)]
        for start in range(0, n, size):
            for k in range(half):
                u, w = a[start + k], ws[k] * a[start + k + half]
                a[start + k], a[start + k + half] = u + w, u - w
        size *= 2
    return a


def welch(v: list[float], dt: float) -> tuple[list[float], list[float]]:
    """Power spectrum (frequencies in Hz, power) of a detrended series: Hann-windowed segments,
    half overlapping, averaged."""
    n = len(v)
    seg = 32
    while seg * 2 <= n / 2.5:
        seg *= 2
    if n < seg:
        return [], []
    win = [0.5 - 0.5 * math.cos(2 * math.pi * i / seg) for i in range(seg)]
    power = [0.0] * (seg // 2 + 1)
    count = 0
    for start in range(0, n - seg + 1, seg // 2):
        part = v[start:start + seg]
        m = sum(part) / seg
        spec = _fft([complex((x - m) * w) for x, w in zip(part, win, strict=True)])
        for k in range(len(power)):
            power[k] += abs(spec[k]) ** 2
        count += 1
    return [k / (seg * dt) for k in range(len(power))], [p / count for p in power]


PEAK_RATIO = 6.0  # a peak stands this far above the spectrum around it


def periodogram_peak(t: list[float], v: list[float]) -> float | None:
    """The dominant frequency of the fluctuation (Hz), or None without a clear peak: a local maximum
    of the detrended series' spectrum at least PEAK_RATIO times the median of the bins around it
    (from half to one and a half times its frequency). The lowest bins are left out: drift."""
    if len(v) < 64:
        return None
    slope, icept = _linfit(t, v)
    freqs, p = welch([x - (slope * a + icept) for a, x in zip(t, v, strict=True)], _dt(t))
    best, best_ratio = None, PEAK_RATIO
    top = len(p) - 1
    for k in range(4, top):
        if p[k] < p[k - 1] or p[k] < p[k + 1]:
            continue
        w = max(3, k // 2)
        around = [p[j] for j in range(k - w, min(top, k + w) + 1) if abs(j - k) >= 2 and j >= 1]
        if len(around) < 3:
            continue
        bg = _median(around)
        if bg > 0 and p[k] / bg >= best_ratio:
            den = p[k - 1] - 2 * p[k] + p[k + 1]  # between the bins: the vertex of a parabola through three
            shift = 0.5 * (p[k - 1] - p[k + 1]) / den if den < 0 else 0.0
            best, best_ratio = freqs[k] + shift * (freqs[1] - freqs[0]), p[k] / bg
    return best


def steadiness(t: list[float], v: list[float]) -> dict:
    """How the airspeed fluctuates at one fan power."""
    slope, _ = _linfit(t, v)
    m = _mean(v)
    std = math.sqrt(sum((x - m) ** 2 for x in v) / len(v))
    return {"v_mean": _r(m), "v_std": _r(std, 4), "v_p2p": _r(_percentile(v, 99) - _percentile(v, 1)),
            "drift_per_min": _r(slope * 60, 4), "peak_hz": _r(periodogram_peak(t, v), 3)}


# ---------------------------------------------------------------- step model (FOPDT)
def _log_grid(lo: float, hi: float, n: int) -> list[float]:
    return [lo * (hi / lo) ** (i / (n - 1)) for i in range(n)]


def fit_fopdt(t: list[float], v: list[float], t_step: float, du: float, max_dead: float = 8.0) -> dict | None:
    """Fits first order plus dead time to a step response by least squares: for each dead time L
    and time constant T on a grid, the model v = a + b · (1 − exp(−(t − t_step − L) / T)) after
    L (a before) has its offset a and step b in closed form; the pair with the least squared error
    wins. Running sums make each (L, T) cost O(1). Returns gain (b / du), dead_time_s,
    time_constant_s, fit_rmse, and v_fit; None when the step is too small to fit."""
    if du == 0 or len(t) < 20:
        return None
    tau = [a - t_step for a in t]
    ref = _mean([x for a, x in zip(tau, v, strict=True) if a < 0] or v[:1])
    y = [x - ref for x in v]
    n = len(y)
    sy, syy = sum(y), sum(x * x for x in y)
    k0 = bisect.bisect_left(tau, 0.0)
    span = tau[-1]
    if span <= 1.0:
        return None
    dt = max(0.01, _dt(t))
    dead_grid = [i * dt for i in range(int(min(max_dead, 0.6 * span) / dt) + 1)]
    starts = [bisect.bisect_left(tau, d, lo=k0) for d in dead_grid]
    # suffix sums of y from k (independent of T)
    sv = [0.0] * (n + 1)
    for i in range(n - 1, -1, -1):
        sv[i] = sv[i + 1] + y[i]

    def best_for(taus: list[float]) -> tuple[float, float, float, float, float] | None:
        found = None
        for T in taus:
            e = [math.exp(-a / T) if a >= 0 else 0.0 for a in tau]
            se, se2, sye = [0.0] * (n + 1), [0.0] * (n + 1), [0.0] * (n + 1)
            for i in range(n - 1, k0 - 1, -1):
                se[i] = se[i + 1] + e[i]
                se2[i] = se2[i + 1] + e[i] * e[i]
                sye[i] = sye[i + 1] + y[i] * e[i]
            for d, k in zip(dead_grid, starts, strict=True):
                cnt = n - k
                if cnt < 3:
                    continue
                c = math.exp(d / T)
                ss = cnt - c * se[k]
                sss = cnt - 2 * c * se[k] + c * c * se2[k]
                sys_ = sv[k] - c * sye[k]
                det = n * sss - ss * ss
                if det <= 1e-9 * n * n:
                    continue
                b = (n * sys_ - ss * sy) / det
                a = (sy - b * ss) / n
                rss = syy - a * sy - b * sys_
                if found is None or rss < found[0]:
                    found = (rss, d, T, a, b)
        return found

    grid = _log_grid(0.1, max(1.0, min(60.0, span)), 40)
    found = best_for(grid)
    if found is None:
        return None
    i = grid.index(found[2])
    lo, hi = grid[max(0, i - 1)], grid[min(len(grid) - 1, i + 1)]
    fine = best_for([lo + (hi - lo) * j / 16 for j in range(17)])
    if fine is not None and fine[0] < found[0]:
        found = fine
    rss, dead, T, a, b = found

    def model(at: float) -> float:
        return ref + a + (b * (1 - math.exp(-(at - dead) / T)) if at >= dead else 0.0)

    return {"gain": b / du, "dead_time_s": dead, "time_constant_s": T, "fit_rmse": math.sqrt(max(0.0, rss) / n),
            "v_fit": [model(a) for a in tau], "v_from": ref + a, "v_to": ref + a + b}


def operating_points(steps: list[dict]) -> list[dict]:
    """The step fits combined per level and direction: median and spread (half the range) of each
    parameter, sorted by airspeed. Steps whose airspeed changed by less than 0.2 m/s are left out."""
    by_level: dict[Any, list[dict]] = {}
    for s in steps:
        if s.get("gain") is None or abs(s["v_to"] - s["v_from"]) < 0.2 or s["gain"] <= 0:
            continue
        by_level.setdefault(s["level"], []).append(s)
    out = []
    for group in by_level.values():
        point: dict[str, Any] = {"v": _r(_mean([0.5 * (s["v_from"] + s["v_to"]) for s in group]), 2),
                                 "fan": _r(_mean([0.5 * (s["fan_from"] + s["fan_to"]) for s in group]), 1)}
        for direction in ("up", "down"):
            ss = [s for s in group if s["direction"] == direction]
            if not ss:
                point[direction] = None
                continue
            point[direction] = {k: _r(_median([s[k] for s in ss]), 3) for k in ("gain", "dead_time_s", "time_constant_s")}
            point[direction]["n"] = len(ss)
            point[direction]["spread"] = {k: _r(0.5 * (max(s[k] for s in ss) - min(s[k] for s in ss)), 3)
                                          for k in ("gain", "dead_time_s", "time_constant_s")}
        out.append(point)
    return sorted(out, key=lambda p: p["v"])


def large_step(t: list[float], v: list[float], t_step: float, v_from: float) -> dict:
    """Acceleration or deceleration (m/s², from the 1 s smoothed derivative) and the 10–90 % time
    of a large step."""
    dt = _dt(t)
    s = moving_mean(v, max(1, round(1.0 / dt)))
    h = max(1, round(0.5 / dt))
    deriv = [(s[i + h] - s[i - h]) / (t[i + h] - t[i - h]) for i in range(h, len(s) - h) if t[i + h] > t[i - h]]
    v_to = _mean([x for a, x in zip(t, s, strict=True) if a >= t[-1] - 2.0])
    up = v_to > v_from
    rise = None
    change = v_to - v_from
    if abs(change) > 0.2:
        t10 = next((a for a, x in zip(t, s, strict=True) if a >= t_step and (x - v_from) / change >= 0.1), None)
        t90 = next((a for a, x in zip(t, s, strict=True) if a >= t_step and (x - v_from) / change >= 0.9), None)
        rise = t90 - t10 if t10 is not None and t90 is not None else None
    return {"max_accel": _r(max(deriv), 3) if up and deriv else None,
            "max_decel": _r(-min(deriv), 3) if not up and deriv else None, "rise_s": _r(rise, 2)}


# ---------------------------------------------------------------- the model of the tunnel
class TunnelModel:
    """The tunnel as the run measured it: the fan curve as the static map, gain, dead time and time
    constant over the airspeed (rising and falling separately), and the drive's limits on the
    acceleration and deceleration. `gain` and `dead` scale the gain and the dead time (the
    robustness checks): the gain around the fan power `ref` (where the feedforward puts the fan),
    so the feedforward stays right and only the loop gain changes."""

    def __init__(self, static: list[tuple[float, float]], up: list[tuple[float, float, float, float]],
                 down: list[tuple[float, float, float, float]], max_accel: float | None = None,
                 max_decel: float | None = None, gain: float = 1.0, dead: float = 1.0) -> None:
        self.static = sorted(static)
        self.up, self.down = sorted(up or down), sorted(down or up)
        self.max_accel, self.max_decel = max_accel or math.inf, max_decel or math.inf
        self.gain, self.dead = gain, dead
        self.ref: float | None = None
        self.v = 0.0
        self.ts: list[float] = []
        self.us: list[float] = []
        self.t = 0.0

    def scaled(self, gain: float = 1.0, dead: float = 1.0) -> TunnelModel:
        return TunnelModel(self.static, self.up, self.down, self.max_accel, self.max_decel, gain, dead)

    def v_for(self, u: float) -> float:
        v = interp(self.static, u)
        if self.gain == 1.0 or self.ref is None:
            return v
        base = interp(self.static, self.ref)
        return base + self.gain * (v - base)

    def fan_for(self, v: float) -> float:
        """The fan power whose settled airspeed is v (the lowest, where the curve is flat)."""
        pts = [(b, a) for a, b in self.static]
        rising = [pts[0]]
        for p in pts[1:]:
            if p[0] > rising[-1][0]:
                rising.append(p)
        return interp(rising, v) if len(rising) > 1 else rising[0][1]

    @staticmethod
    def _at(rows: list[tuple[float, float, float, float]], v: float) -> tuple[float, float]:
        return interp([(r[0], r[2]) for r in rows], v), interp([(r[0], r[3]) for r in rows], v)

    def reset(self, v: float, u: float) -> None:
        self.v, self.t = v, 0.0
        self.ts, self.us = [-60.0], [u]

    def _u_at(self, t: float) -> float:
        return self.us[max(0, bisect.bisect_right(self.ts, t) - 1)]

    def step(self, u: float, dt: float) -> float:
        """Applies the output u from now for dt; returns the airspeed after it."""
        self.ts.append(self.t)
        self.us.append(u)
        dead_up, tau_up = self._at(self.up, self.v)
        dead_dn, tau_dn = self._at(self.down, self.v)
        self.t += dt
        v_up = self.v_for(self._u_at(self.t - dead_up * self.dead))
        v_dn = self.v_for(self._u_at(self.t - dead_dn * self.dead))
        if v_up > self.v:
            target, tau = v_up, tau_up
        elif v_dn < self.v:
            target, tau = v_dn, tau_dn
        else:
            return self.v
        dv = (target - self.v) * min(1.0, dt / max(1e-3, tau))
        self.v += max(-self.max_decel * dt, min(self.max_accel * dt, dv))
        return self.v


def static_map(fan_curve: dict) -> list[tuple[float, float]]:
    """The fan curve, up and down averaged where both were measured."""
    pts: dict[float, list[float]] = {}
    for u, v in fan_curve.get("up", []) + fan_curve.get("down", []):
        pts.setdefault(float(u), []).append(float(v))
    return sorted((u, _mean(vs)) for u, vs in pts.items())


def build_model(fan_curve: dict, ops: list[dict], large: list[dict]) -> TunnelModel | None:
    static = static_map(fan_curve)
    up = [(p["v"], p["up"]["gain"], p["up"]["dead_time_s"], p["up"]["time_constant_s"]) for p in ops if p["up"]]
    down = [(p["v"], p["down"]["gain"], p["down"]["dead_time_s"], p["down"]["time_constant_s"]) for p in ops if p["down"]]
    if len(static) < 2 or not (up or down):
        return None
    accel = [s["max_accel"] for s in large if s.get("max_accel")]
    decel = [s["max_decel"] for s in large if s.get("max_decel")]
    return TunnelModel(static, up, down, max(accel) if accel else None, max(decel) if decel else None)


def model_check(model: TunnelModel, prbs: list[dict]) -> dict | None:
    """The model's response to the fan as it was switched during the PRBS, against the airspeed
    measured: rmse and r²."""
    ts: list[float] = []
    vs: list[float] = []
    ms: list[float] = []
    ss_tot = 0.0  # around each segment's own mean: the levels' difference is no fit
    for seg in prbs:
        t, v, fan = seg["t"], seg["v"], seg["fan"]
        if len(t) < 10:
            continue
        model.reset(v[0], fan[0])
        m = _mean(v)
        ss_tot += sum((x - m) ** 2 for x in v)
        for i in range(len(t)):
            ts.append(t[i])
            vs.append(v[i])
            ms.append(model.v)
            if i + 1 < len(t):
                model.step(fan[i], t[i + 1] - t[i])
    if len(vs) < 10:
        return None
    ss_res = sum((a - b) ** 2 for a, b in zip(vs, ms, strict=True))
    t_, v_, m_ = thin(ts, vs, ms)
    return {"rmse": _r(math.sqrt(ss_res / len(vs)), 4), "r2": _r(1 - ss_res / ss_tot if ss_tot > 0 else 0.0, 4),
            "t": t_, "v": v_, "v_model": m_}


# ---------------------------------------------------------------- recommendation
def simc(gain: float, tau: float, dead: float, tau_c: float, ti_longer: float = 1.0) -> tuple[float, float]:
    """SIMC PI settings: Kc = T / (K · (τc + L)), Ti = min(T, 4 (τc + L)) (× ti_longer), Ki = Kc /
    Ti. Not limited: see `limited`."""
    kc = tau / (gain * (tau_c + dead))
    ti = min(tau, 4 * (tau_c + dead)) * ti_longer
    return kc, kc / ti


KP_MIN = 0.001  # Kp in a gain table must be more than 0


def limited(kp: float, ki: float) -> tuple[float, float, bool]:
    """Kp and Ki within what the controller settings accept (Kp 0.001–50, Ki 0–20), and whether
    one of them had to be limited."""
    kp2, ki2 = max(KP_MIN, min(KP_MAX, kp)), max(0.0, min(KI_MAX, ki))
    return kp2, ki2, (kp2, ki2) != (kp, ki)


def _gain_table(rows: list[tuple[float, float, float]]) -> tuple[list[list[float | None]], bool]:
    """A gain table [[m/s, kp, ki], …] from the rule's rows, limited; and whether one was."""
    out, hit = [], False
    for v, kp, ki in rows:
        kp, ki, h = limited(kp, ki)
        out.append([_r(v, 2), _r(kp, 3), _r(ki, 3)])
        hit = hit or h
    return out, hit


SEQUENCES = ((0.3, 0.7, 0.45, 0.85, 0.2), (0.55, 0.25, 0.75, 0.4, 0.9))
FIRST_HOLD_S = 5.0  # the first target is where the sequence starts: no step


def reference_sequence(v_lo: float, v_hi: float, hold: float, count: int) -> tuple[list[tuple[float, float]], float]:
    """Target steps through the usable airspeed range, up and down: [(time, target)] and the end."""
    fractions = [f for i in range(count) for f in SEQUENCES[i % len(SEQUENCES)]]
    seq = [(0.0, round(v_lo + fractions[0] * (v_hi - v_lo), 2))]
    t = FIRST_HOLD_S
    for f in fractions[1:]:
        seq.append((t, round(v_lo + f * (v_hi - v_lo), 2)))
        t += hold
    return seq, t


def _target_at(seq: list[tuple[float, float]], t: float) -> float:
    tgt = seq[0][1]
    for ts, v in seq:
        if ts <= t:
            tgt = v
    return tgt


def simulate(cfg: ControllerSettings, model: TunnelModel, seq: list[tuple[float, float]], end: float,
             noise: float = 0.0, dt: float = SIM_DT, seed: int = 7) -> dict:
    """The real controller (AirspeedController) on the model, from settled at the first target.
    The controller sees the airspeed with noise; the series hold the model's airspeed."""
    rng = random.Random(seed)
    v0 = seq[0][1]
    u = model.fan_for(v0)
    model.reset(v0, u)
    ctl = AirspeedController(cfg)
    ctl.reset(v0, u, settled=True)
    out: dict[str, list[float]] = {"t": [], "target": [], "v": [], "fan": []}
    for k in range(int(round(end / dt))):
        t = k * dt
        target = _target_at(seq, t)
        out["t"].append(t)
        out["target"].append(target)
        out["v"].append(model.v)
        u = ctl.step(target, model.v + noise * rng.gauss(0.0, 1.0), dt, u)
        out["fan"].append(u)
        model.ref = model.fan_for(ctl.sp)
        model.step(u, dt)
    return out


def step_metrics(series: dict, seq: list[tuple[float, float]], band: float, smooth: bool = False) -> dict:
    """Overshoot (% of the step, the largest), settling time (s into the target, the longest; None
    when one did not settle in its time) and the integral of absolute error (m/s · s) over the
    target steps; `stable`: in the last third of each target the airspeed swings (its range less
    its net change: a slow creep is no swing) by less than `band`. `smooth`: on the 1 s mean
    (measured)."""
    t, v = series["t"], series["v"]
    if smooth:
        v = moving_mean(v, max(1, round(1.0 / _dt(t))))
    overshoot, settle, iae = 0.0, 0.0, 0.0
    settled = stable = True
    for k in range(1, len(seq)):
        t0, target = seq[k]
        t1 = seq[k + 1][0] if k + 1 < len(seq) else math.inf
        step = target - seq[k - 1][1]
        if abs(step) < 0.1:
            continue
        idx = [i for i, a in enumerate(t) if t0 <= a < t1]
        if len(idx) < 2:
            continue
        sign = 1.0 if step > 0 else -1.0
        overshoot = max(overshoot, max(sign * (v[i] - target) for i in idx) / abs(step) * 100.0)
        outside = [i for i in idx if abs(v[i] - target) > band]
        if outside and outside[-1] == idx[-1]:
            settled = False
        elif outside:
            settle = max(settle, t[outside[-1] + 1] - t0)
        for i in idx[:-1]:
            iae += abs(target - v[i]) * (t[i + 1] - t[i])
        end = [v[i] for i in idx[2 * len(idx) // 3:]]
        if max(end) - min(end) - abs(end[-1] - end[0]) > band:
            stable = False
    return {"overshoot_pct": _r(max(0.0, overshoot), 1), "settle_s": _r(settle, 1) if settled else None,
            "iae": _r(iae, 2), "settled": settled, "stable": stable}


def settings_from(rec: dict, base: ControllerSettings, ff_table: list[tuple[float, float]] | None) -> ControllerSettings:
    """The controller settings a recommendation becomes (spec §5), on top of `base`."""
    return replace(base, kp=rec["kp"], ki=rec["ki"], structure="smith" if rec["structure"] == "smith" else "pi",
                   gain_table=[list(r) for r in rec["gain_table"]] if rec["structure"] != "pi" else [],
                   model={"points": [list(p) for p in rec["model"]["points"]]}, tolerance=rec["tolerance"],
                   ramp=rec["ramp"], ff_table=list(ff_table) if ff_table else list(base.ff_table))


def ff_table_of(static: list[tuple[float, float]]) -> list[tuple[float, float]] | None:
    """The feedforward table [(m/s, %)] from a fan curve, as the controller keeps it (rising only)."""
    table: list[tuple[float, float]] = []
    for u, v in static:
        if v > 0.2 and (not table or v > table[-1][0] + 0.1):
            table.append((round(v, 3), u))
    return table if len(table) >= 3 else None


STRUCTURE_NAMES = {"pi": "One PI for all speeds", "pi_scheduled": "PI per speed", "smith": "Smith predictor"}


def _structure_of(cfg: ControllerSettings) -> str:
    return "smith" if cfg.structure == "smith" else "pi_scheduled" if cfg.gain_table else "pi"


def _point_params(p: dict) -> tuple[float, float, float, float, float, float, float]:
    """For one operating point: the cautious gain, dead time and time constant (the larger gain and
    dead time, the shorter time constant of up and down), and their averages for the model."""
    ds = [p[d] for d in ("up", "down") if p[d]]
    gains = [d["gain"] for d in ds]
    deads = [d["dead_time_s"] for d in ds]
    taus = [d["time_constant_s"] for d in ds]
    return max(gains), max(deads), min(taus), _mean(gains), _mean(deads), _mean(taus), p["v"]


def recommend(ops: list[dict], model: TunnelModel, current: ControllerSettings, noise: float, ramp: float | None,
              v_range: tuple[float, float], count: int) -> tuple[dict, list[dict], dict]:
    """Candidates by SIMC over the τc range, simulated with the real controller on the model, each
    also with the dead time and gain 30 % longer and shorter, higher and lower. Returns the
    recommendation, the comparison and the reference sequence used ({seq, end, hold, band})."""
    params = [_point_params(p) for p in ops if p["up"] or p["down"]]
    tolerance_wanted = max(0.1, round(2 * noise / 0.05) * 0.05)
    tolerance = min(TOLERANCE_MAX, tolerance_wanted)
    ramp = round(max(0.5, min(5.0, ramp)), 1) if ramp else current.ramp
    worst = max(dead + tau for _, dead, tau, *_ in params)
    hold = max(20.0, min(60.0, 8 * worst))
    seq, end = reference_sequence(*v_range, hold, count)
    band = tolerance
    ff = ff_table_of(model.static)
    model_points = {"points": [[_r(v, 2), _r(g, 4), _r(d, 3), _r(t, 3)] for *_, g, d, t, v in params]}
    variants = [model.scaled(dead=1.3), model.scaled(dead=0.7), model.scaled(gain=1.3), model.scaled(gain=0.7)]

    def evaluate(cfg: ControllerSettings, check_robust: bool) -> dict:
        res = simulate(cfg, model, seq, end, noise)
        m = step_metrics(res, seq, band)
        robust = False
        if m["stable"] and (m["overshoot_pct"] or 0) < ROBUST_OVERSHOOT and check_robust:
            robust = True
            for var in variants:
                mv = step_metrics(simulate(cfg, var, seq, end, noise), seq, band)
                if not mv["stable"] or (mv["overshoot_pct"] or 0) >= ROBUST_OVERSHOOT:
                    robust = False
                    break
        return {**m, "robust": robust, "series": res}

    candidates: list[dict] = []
    for f, longer in ((f, m) for f in TAU_C for m in TI_LONGER):
        pi_rows, smith_rows = [], []  # [(m/s, kp, ki)] by the rule, not yet limited
        for k, dead, tau, _, _, _, v in params:
            tau_c = f * max(dead, 0.2)
            pi_rows.append((v, *simc(k, tau, dead, tau_c, longer)))
            smith_rows.append((v, *simc(k, tau, 0.0, tau_c, longer)))  # the predictor takes the dead time out of the loop

        # (structure, kp, ki, gain table, whether a Kp or Ki had to be limited)
        kp, ki, hit = limited(min(r[1] for r in pi_rows), min(r[2] for r in pi_rows))
        recs = [("pi", kp, ki, [], hit)]
        for structure, rows in (("pi_scheduled", pi_rows), ("smith", smith_rows)):
            if structure == "pi_scheduled" and len(rows) < 2:
                continue
            table, hit = _gain_table(rows)
            kp, ki, _ = limited(_median([r[1] for r in rows]), _median([r[2] for r in rows]))
            recs.append((structure, kp, ki, table, hit))
        for structure, kp, ki, table, hit in recs:
            rec = {"structure": structure, "kp": _r(kp, 3), "ki": _r(ki, 3), "gain_table": table, "model": model_points,
                   "tolerance": round(tolerance, 2), "ramp": ramp, "tau_c": f, "ti_longer": longer, "limited": hit}
            cfg = settings_from(rec, current, ff)
            nominal = evaluate(cfg, check_robust=True)
            candidates.append({**rec, **nominal})

    def best(pool: list[dict]) -> dict | None:
        return min(pool, key=lambda c: c["iae"]) if pool else None

    good = [c for c in candidates if c["robust"] and c["overshoot_pct"] <= GOOD_OVERSHOOT]
    per_structure = {}
    for s in ("pi", "pi_scheduled", "smith"):
        mine = [c for c in candidates if c["structure"] == s]
        per_structure[s] = (best([c for c in mine if c in good]) or best([c for c in mine if c["robust"]])
                            or best([c for c in mine if c["stable"]]))
    notes: list[str] = []
    plain = best([c for c in good if c["structure"] == "pi"])
    per_speed = best([c for c in good if c["structure"] == "pi_scheduled"])
    if per_speed and (plain is None or per_speed["iae"] < SCHEDULED_BETTER * plain["iae"]):
        plain = per_speed  # gains per speed only when they make a difference
    smith = best([c for c in good if c["structure"] == "smith"])
    against = per_speed or plain
    if smith and (against is None or smith["iae"] <= SMITH_BETTER * against["iae"]):
        chosen = smith
        if against:
            notes.append(f"The Smith predictor was clearly better than PI per speed: its error over the test "
                         f"sequence is {100 * (1 - smith['iae'] / against['iae']):.0f} % lower.")
    elif plain:
        chosen = plain
        if smith:
            notes.append("A Smith predictor was not clearly better (at least 15 % less error), so plain PI is "
                         "recommended: it depends less on the model.")
    else:
        robust = [c for c in candidates if c["robust"]]
        if robust:
            chosen = min(robust, key=lambda c: (c["overshoot_pct"], c["iae"]))
            notes.append(f"No setting stayed within {GOOD_OVERSHOOT:.0f} % overshoot; this one overshoots least.")
        else:
            chosen = next(c for c in reversed(candidates) if c["structure"] == "pi")
            notes.append("No setting stayed stable in all the checks with a different dead time and gain. This is "
                         "the most cautious one: try it with care.")
    rec = {k: chosen[k] for k in ("structure", "kp", "ki", "gain_table", "model", "tolerance", "ramp")}
    if rec["structure"] == "pi":
        rec["gain_table"] = []
    notes.append(f"{STRUCTURE_NAMES[chosen['structure']]}, set for a closed-loop time constant of {chosen['tau_c']:g} × "
                 f"the dead time" + (f" and an integral time {chosen['ti_longer']:g} × the SIMC rule's"
                                     if chosen["ti_longer"] != 1 else "") + ".")
    if chosen["limited"]:
        notes.append(f"The rule gave a Kp or Ki above what the controller accepts (Kp up to {KP_MAX:g}, Ki up to "
                     f"{KI_MAX:g}): they were limited to it. The tunnel reacts little to the fan here.")
    if tolerance < tolerance_wanted:
        notes.append(f"The airspeed fluctuates so much that the tolerance would be {tolerance_wanted:g} m/s; it was "
                     f"limited to {TOLERANCE_MAX:g} m/s, the most the controller accepts.")
    if ramp < current.ramp:
        notes.append(f"The proposed ramp ({ramp:g} m/s per s) is slower than the current one ({current.ramp:g}): the "
                     "drive cannot speed the air up or slow it down faster, so with a faster ramp the airspeed falls "
                     "behind the target and then overshoots. A change of target takes a little longer.")
    rec["notes"] = notes

    def entry(name: str, structure: str, cfg: ControllerSettings, result: dict) -> dict:
        s = result["series"]
        t, target, v, fan = thin(s["t"], s["target"], s["v"], s["fan"])
        settings: dict[str, Any] = {"kp": _r(cfg.kp, 3), "ki": _r(cfg.ki, 3)}
        if cfg.gain_table:
            settings["gain_table"] = cfg.gain_table
        return {"name": name, "structure": structure, "settings": settings, "overshoot_pct": result["overshoot_pct"],
                "settle_s": result["settle_s"], "iae": result["iae"], "robust": result["robust"],
                "t": t, "target": target, "v": v, "fan": fan}

    # The recommended candidate itself stands for its structure (in the fallbacks it need not be
    # the structure's best), so the comparison always shows it, marked.
    per_structure[chosen["structure"]] = chosen
    comparison = [{**entry("Current settings", _structure_of(current), current, evaluate(current, True)), "chosen": False}]
    for s, c in per_structure.items():
        if c is not None:
            cfg = settings_from(c, current, ff)
            comparison.append({**entry(STRUCTURE_NAMES[s], s, cfg, c), "chosen": c is chosen})
    return rec, comparison, {"seq": seq, "end": end, "hold": hold, "band": band}


def _notes(ops: list[dict], fan_curve: dict, completed: bool) -> list[str]:
    notes = []
    pts = [(p["v"], d["dead_time_s"]) for p in ops for d in (p["up"], p["down"]) if d]
    if pts:
        lo, hi = min(pts, key=lambda p: p[1]), max(pts, key=lambda p: p[1])
        if hi[1] - lo[1] >= 0.2:
            notes.append(f"The dead time grows from {lo[1]:.1f} s at {lo[0]:.0f} m/s to {hi[1]:.1f} s at {hi[0]:.0f} m/s.")
        else:
            notes.append(f"The dead time is about {_median([p[1] for p in pts]):.1f} s at all speeds.")
    up = [p["up"]["time_constant_s"] for p in ops if p["up"]]
    down = [p["down"]["time_constant_s"] for p in ops if p["down"]]
    if up and down and _median(down) > 1.3 * _median(up):
        notes.append(f"The airspeed falls more slowly than it rises (time constant {_median(down):.1f} s down, "
                     f"{_median(up):.1f} s up).")
    ups, downs = dict(fan_curve.get("up", [])), dict(fan_curve.get("down", []))
    diffs = [downs[u] - ups[u] for u in ups if u in downs]
    if diffs and max(abs(d) for d in diffs) >= 0.3:
        d = max(diffs, key=abs)
        notes.append(f"At the same fan power the airspeed is up to {abs(d):.1f} m/s {'higher' if d > 0 else 'lower'} "
                     "coming down than going up.")
    if not completed:
        notes.append("The run was stopped before its end: the recommendation uses what was measured until then.")
    return notes


# ---------------------------------------------------------------- the analysis
@dataclass
class TuningData:
    """What the run measured; times in s from its start."""
    length: str
    max_fan: float
    v_limit: float
    curve_up: dict[float, list[float]] = field(default_factory=dict)
    curve_down: dict[float, list[float]] = field(default_factory=dict)
    steady: list[dict] = field(default_factory=list)       # {fan, t, v}
    steps: list[dict] = field(default_factory=list)        # {level, fan_from, fan_to, direction, t_step, t, v}
    large: list[dict] = field(default_factory=list)        # {fan_from, fan_to, t_step, v_from, t, v, fan}
    prbs: list[dict] = field(default_factory=list)         # {t, v, fan}
    tair: list[float] = field(default_factory=list)
    rho: list[float] = field(default_factory=list)
    v_range: tuple[float, float] | None = None              # the usable airspeed range found


def fan_curve_of(data: TuningData) -> dict:
    return {"up": [[u, _r(_mean(vs), 3)] for u, vs in sorted(data.curve_up.items())],
            "down": [[u, _r(_mean(vs), 3)] for u, vs in sorted(data.curve_down.items(), reverse=True)]}


def fit_step(s: dict) -> dict:
    """One small step of the run, fitted (spec §5 `steps`)."""
    fit = fit_fopdt(s["t"], s["v"], s["t_step"], s["fan_to"] - s["fan_from"])
    out = {"level": s["level"], "fan_from": s["fan_from"], "fan_to": s["fan_to"], "direction": s["direction"]}
    if fit is None:
        return {**out, "v_from": None, "v_to": None, "gain": None, "dead_time_s": None, "time_constant_s": None,
                "fit_rmse": None, "t": [], "v": [], "v_fit": []}
    t, v, vf = thin(s["t"], s["v"], fit["v_fit"])
    return {**out, "v_from": fit["v_from"], "v_to": fit["v_to"], "gain": fit["gain"], "dead_time_s": fit["dead_time_s"],
            "time_constant_s": fit["time_constant_s"], "fit_rmse": fit["fit_rmse"], "t": t, "v": v, "v_fit": vf}


def measured_only(data: TuningData) -> dict:
    """The report's parts with what the run measured but nothing worked out from it: for when the
    analysis failed. The statistics and fits are null; the series are kept."""
    steady = []
    for s in data.steady:
        t, v = thin(s["t"], s["v"])
        steady.append({"fan": s["fan"], "v_mean": None, "v_std": None, "v_p2p": None, "drift_per_min": None,
                       "peak_hz": None, "t": t, "v": v})
    steps = []
    for s in data.steps:
        t, v = thin(s["t"], s["v"])
        steps.append({"level": s["level"], "fan_from": s["fan_from"], "fan_to": s["fan_to"], "direction": s["direction"],
                      "v_from": None, "v_to": None, "gain": None, "dead_time_s": None, "time_constant_s": None,
                      "fit_rmse": None, "t": t, "v": v, "v_fit": []})
    large = []
    for s in data.large:
        t, v, fan = thin(s["t"], s["v"], s["fan"])
        large.append({"fan_from": s["fan_from"], "fan_to": s["fan_to"], "max_accel": None, "max_decel": None,
                      "rise_s": None, "t": t, "v": v, "fan": fan})
    return {"steady": steady, "steps": steps, "operating_points": [], "large_steps": large,
            "fan_curve": fan_curve_of(data), "model_check": None, "recommendation": None, "comparison": []}


def analyse(data: TuningData, current: ControllerSettings, completed: bool) -> tuple[dict, dict | None]:
    """Everything the report says about the tunnel, and the recommendation (spec §2). Also returns
    the reference sequence for the verification (None without a recommendation)."""
    steady = []
    for s in data.steady:
        t, v = thin(s["t"], s["v"])
        steady.append({"fan": s["fan"], **steadiness(s["t"], s["v"]), "t": t, "v": v})
    steps = [fit_step(s) for s in data.steps]
    ops = operating_points(steps)
    for s in steps:
        for k in ("v_from", "v_to", "gain", "dead_time_s", "time_constant_s", "fit_rmse"):
            s[k] = _r(s[k], 4 if k == "gain" else 3)
    large = []
    for s in data.large:
        t, v, fan = thin(s["t"], s["v"], s["fan"])
        large.append({"fan_from": s["fan_from"], "fan_to": s["fan_to"], **large_step(s["t"], s["v"], s["t_step"], s["v_from"]),
                      "t": t, "v": v, "fan": fan})
    fan_curve = fan_curve_of(data)
    report: dict[str, Any] = {"steady": steady, "steps": steps, "operating_points": ops, "large_steps": large,
                              "fan_curve": fan_curve, "model_check": None, "recommendation": None, "comparison": []}
    model = build_model(fan_curve, ops, large)
    if model is None or data.v_range is None:
        return report, None
    if data.prbs:
        report["model_check"] = model_check(model, data.prbs)
    noise = max([s["v_std"] for s in steady if s["v_std"] is not None], default=0.05)
    accel = [s["max_accel"] for s in large if s["max_accel"]]
    decel = [s["max_decel"] for s in large if s["max_decel"]]
    ramp = RAMP_SHARE * min(min(accel), min(decel)) if accel and decel else None
    count = 2 if data.length == "thorough" else 1
    rec, comparison, plan = recommend(ops, model, current, noise, ramp, data.v_range, count)
    rec["notes"] = _notes(ops, fan_curve, completed) + rec["notes"]
    report["recommendation"], report["comparison"] = rec, comparison
    plan["ff_table"] = ff_table_of(model.static)
    return report, plan


def summary(report: dict) -> dict:
    """What the list of reports shows of each."""
    rec = report.get("recommendation") or {}
    ops = report.get("operating_points") or []

    def span(key: str) -> list[float] | None:
        vals = [d[key] for p in ops for d in (p["up"], p["down"]) if d and d.get(key) is not None]
        return [min(vals), max(vals)] if vals else None

    return {"duration_s": report.get("duration_s"), "structure": rec.get("structure"), "kp": rec.get("kp"),
            "ki": rec.get("ki"), "dead_time_s": span("dead_time_s"), "time_constant_s": span("time_constant_s"),
            "v_range": (report.get("conditions") or {}).get("v_range")}


# ---------------------------------------------------------------- the program
def _sentence(e: Exception) -> str:
    """An error's text as the end of a sentence."""
    return (str(e) or type(e).__name__).rstrip(".") + "."


def _times(n: int) -> str:
    return {1: "once", 2: "twice"}.get(n, f"{n} times")


@dataclass(frozen=True)
class Length:
    warmup_s: float
    curve_step: float
    curve_passes: int
    steady_levels: int
    steady_s: float
    step_levels: int
    step_repeats: int
    large_pairs: tuple[tuple[float, float], ...]  # fractions of the usable fan range
    prbs_s: float  # per level, two levels; 0: none
    verify: int  # reference sequences per verification


LENGTHS = {
    "quick": Length(60, 10, 1, 3, 30, 3, 1, ((0.2, 0.6),), 0, 1),
    "standard": Length(300, 5, 1, 4, 90, 4, 2, ((0.2, 0.6), (0.3, 0.8)), 0, 1),
    "thorough": Length(600, 5, 2, 6, 180, 6, 4, ((0.2, 0.6), (0.3, 0.8)) * 2, 240, 2),
}
PHASES = {"warmup": "Warming up", "fan_curve": "Fan curve", "steady": "Steadiness", "steps": "Small steps",
          "large_steps": "Large steps", "prbs": "Model check", "analysis": "Analysis", "verify": "Trying the settings"}


class Tuning:
    """One run of the program on the tunnel. `ctl` is the ControlService; `report(fraction, line)`
    shows progress. Time comes from `sleep` and `now`, and heavy work goes through `offload`, so
    tests can run the whole program against a fast simulated plant."""

    def __init__(self, ctl: Any, report: Callable[[float, str | None], None], length: str = "standard",
                 max_fan: float = 100.0, sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep,
                 now: Callable[[], float] = monotonic, offload: Callable[..., Awaitable[Any]] = asyncio.to_thread,
                 poll: float = 0.05) -> None:
        if length not in LENGTHS:
            raise ValueError("The length is quick, standard or thorough.")
        self.ctl, self._report, self.len = ctl, report, LENGTHS[length]
        self.sleep, self.now, self.offload, self.poll = sleep, now, offload, poll
        self.max_fan = min(100.0, float(max_fan))
        if not self.max_fan >= MIN_MAX_FAN:
            raise ValueError(MAX_FAN_TOO_LOW)
        # The fan curve's step: finer when the fan power allowed would give too few points.
        self.curve_step = min(self.len.curve_step, math.floor((self.max_fan - 5) / (MIN_CURVE_POINTS - 1) * 2) / 2)
        self.v_max = float(ctl.cfg.max_airspeed)
        self.data = TuningData(length, self.max_fan, self.v_max - LIMIT_MARGIN)
        self.t: list[float] = []
        self.v: list[float] = []
        self.u: list[float] = []
        self.taus: list[float] = []  # time constants found so far
        self.expect: tuple[str, float] = ("stopped", 0.0)
        self.phase = "warmup"
        self.phase_started = 0.0
        self.t0 = 0.0
        self.last_progress = -math.inf
        self.u_lo = self.u_hi = 0.0
        self.plan: dict | None = None  # the reference sequence, once the analysis has chosen it

    # --- measuring ----------------------------------------------------------------------
    def elapsed(self) -> float:
        return self.now() - self.t0

    def still_ours(self) -> None:
        ctl = self.ctl
        alarm = getattr(ctl, "alarm", None) or {}
        if alarm.get("code") == "no_airflow":
            raise MeasurementStopped("No airflow: check that the drive cabinet is on external setpoint and that the "
                                     "pitot tubes are connected.")
        mode, value = self.expect
        current = ctl.manual if mode == "manual" else ctl.target
        if ctl.mode != mode or abs(current - value) > 1e-9:
            why = f" ({alarm['message']})" if alarm.get("message") else " (STOP, or the fan was changed by hand)"
            raise MeasurementStopped(f"The tuning was stopped{why}.")

    async def tick(self) -> float:
        await self.sleep(self.poll)
        self.still_ours()
        v = self.ctl.airspeed_now()
        if v is None:
            raise MeasurementStopped("The airspeed reading was lost.")
        if v > self.v_max + 0.5:
            raise MeasurementStopped(f"The airspeed went above the maximum of {self.v_max:.0f} m/s.")
        t = self.elapsed()
        self.t.append(t)
        self.v.append(v)
        self.u.append(float(self.ctl.output))
        if int(t / 5) != int((t - self.poll) / 5):
            store = getattr(self.ctl, "store", None)
            for key, out in (("tair", self.data.tair), ("rho", self.data.rho)):
                val = store.value(key) if store is not None else None
                if val is not None:
                    out.append(val)
        if t - self.last_progress >= 2.0:
            self.progress()
        return v

    def set_fan(self, u: float) -> float:
        u = round(max(0.0, min(self.max_fan, u)), 1)
        self.ctl.set_manual(u)
        self.expect = ("manual", u)
        return u

    def min_hold(self) -> float:
        return max(MIN_HOLD_S, min(MAX_HOLD_S, 5 * _median(self.taus))) if self.taus else MIN_HOLD_S

    async def hold(self, u: float, min_s: float | None = None, max_s: float = MAX_HOLD_S,
                   watch_limit: bool = False) -> tuple[int, float]:
        """Sets the fan and holds it until the airspeed has settled (the 1 s means 2 s apart differ
        by less than 0.1 m/s), at least `min_s` (the minimum hold), at most `max_s`. Returns the
        index of the first sample and the settled airspeed (mean of the last 2 s).
        `watch_limit`: stop early, returning NaN, once the airspeed passes the maximum − 0.5."""
        self.set_fan(u)
        start = len(self.t)
        t_start = self.elapsed()
        min_s = self.min_hold() if min_s is None else min_s
        n = max(1, round(1.0 / self.poll))
        while True:
            v = await self.tick()
            if watch_limit and v > self.v_max - 0.5:
                return start, math.nan
            held = self.elapsed() - t_start
            if held >= max_s:
                break
            if held >= min_s and len(self.t) - start >= 3 * n and is_settled(self.v, n):
                break
        k = max(1, round(2.0 / self.poll))
        return start, _mean(self.v[-k:])

    async def record(self, seconds: float) -> int:
        start = len(self.t)
        t_end = self.elapsed() + seconds
        while self.elapsed() < t_end:
            await self.tick()
        return start

    def segment(self, start: int, before_s: float = 0.0) -> tuple[list[float], list[float], list[float]]:
        """The samples from `start` (and `before_s` before it) to now."""
        t0 = self.t[start] - before_s if start < len(self.t) else self.elapsed()
        i = bisect.bisect_left(self.t, t0)
        return self.t[i:], self.v[i:], self.u[i:]

    async def learn_tau(self, start: int, du: float) -> None:
        """Fits the step just held, for the minimum hold of the later ones."""
        t, v, _ = self.segment(start, 2.0)
        fit = await self.offload(fit_fopdt, t, v, self.t[start] if start < len(self.t) else t[0], du)
        if fit and abs(fit["v_to"] - fit["v_from"]) >= 0.3 and 0.1 < fit["time_constant_s"] < 60:
            self.taus.append(fit["time_constant_s"])

    # --- progress -----------------------------------------------------------------------
    def remaining(self) -> float:
        """Estimated seconds left."""
        ln = self.len
        hold = max(self.min_hold(), 22.0)  # a step settles soon after the minimum hold
        n_curve = (2 * math.ceil((self.max_fan - 5) / self.curve_step) - 1) * ln.curve_passes
        sequence = self.plan["end"] if self.plan else FIRST_HOLD_S + 35.0 * (5 * ln.verify - 1)
        est = {"warmup": ln.warmup_s + 20, "fan_curve": n_curve * hold,
               "steady": ln.steady_levels * (hold + ln.steady_s),
               "steps": ln.step_levels * (hold + 2 * ln.step_repeats * hold),
               "large_steps": len(ln.large_pairs) * 1.5 * hold,
               "prbs": 2 * (hold + ln.prbs_s) if ln.prbs_s else 0.0, "analysis": 20.0,
               "verify": 2 * (35.0 + sequence)}
        order = list(est)
        i = order.index(self.phase)
        here = max(est[self.phase] * 0.1, est[self.phase] - (self.elapsed() - self.phase_started))
        return here + sum(est[p] for p in order[i + 1:])

    def progress(self, line: str | None = None) -> None:
        el = self.elapsed()
        self.last_progress = el
        left = self.remaining()
        if line:
            line = f"{PHASES[self.phase]}: {line} About {max(1, round(left / 60))} min left."
        self._report(min(0.99, el / max(1.0, el + left)), line)

    def start_phase(self, phase: str, line: str) -> None:
        self.phase, self.phase_started = phase, self.elapsed()
        self.progress(line)

    # --- the phases ---------------------------------------------------------------------
    async def warmup(self) -> None:
        mid = 5 + 0.5 * (self.max_fan - 5)
        self.start_phase("warmup", f"the fan goes up to {mid:.0f} % and runs there for {self.len.warmup_s / 60:.0f} min.")
        u = 5.0
        n = max(1, round(1.0 / self.poll))
        while u < mid:
            u = self.set_fan(min(mid, u + 5))
            for _ in range(round(2.0 / self.poll)):
                await self.tick()
            if _mean(self.v[-n:]) >= 0.5 * self.data.v_limit:
                break
        await self.record(self.len.warmup_s)

    async def fan_curve(self) -> None:
        ln = self.len
        step = self.curve_step
        steps = [5.0 + step * i for i in range(int((self.max_fan - 5) / step + 1e-9) + 1)]
        self.start_phase("fan_curve", f"{len(steps)} fan powers up from 5 %, then down.")
        prev_u = self.u[-1] if self.u else 0.0
        for p in range(ln.curve_passes):
            top: list[tuple[float, float]] = []
            for u in steps:
                start, v = await self.hold(u, watch_limit=True)
                if math.isnan(v):  # past the maximum: back down at once
                    self.progress(f"{u:g} % passes the airspeed limit: the curve ends below it.")
                    break
                await self.learn_tau(start, u - prev_u)
                prev_u = u
                self.data.curve_up.setdefault(u, []).append(v)
                top.append((u, v))
                self.progress(f"{u:g} % gives {v:.2f} m/s (pass {p + 1} of {ln.curve_passes}).")
                if v >= self.data.v_limit:
                    break
                flat = 0.15 * step / STEP_FAN  # m/s: less than this per step, the airspeed no longer rises
                if len(top) >= 3 and top[-1][1] - top[-2][1] < flat and top[-2][1] - top[-3][1] < flat and v > 1.0:
                    break  # the tunnel is saturated
                slope = (top[-1][1] - top[-2][1]) / (top[-1][0] - top[-2][0]) if len(top) > 1 else 0.0
                if v + slope * step > self.v_max - 0.5:
                    break  # the next step could pass the maximum
            for u in reversed([u for u, _ in top[:-1]]):
                start, v = await self.hold(u)
                await self.learn_tau(start, u - prev_u)
                prev_u = u
                self.data.curve_down.setdefault(u, []).append(v)
                self.progress(f"{u:g} % gives {v:.2f} m/s coming down.")
        self.usable_range()

    def usable_range(self) -> None:
        """From the fan curve: the fan range where the air clearly moves and the airspeed still
        rises, below the airspeed limit."""
        curve = static_map(fan_curve_of(self.data))
        moving = [(u, v) for u, v in curve if v >= MIN_AIRSPEED and v < self.data.v_limit]
        rising = []
        for i, (u, v) in enumerate(moving):
            if i == 0 or v - moving[i - 1][1] >= 0.15 * (u - moving[i - 1][0]) / STEP_FAN:
                rising.append((u, v))
        if len(rising) < 3 or rising[-1][0] - rising[0][0] < 3 * STEP_FAN:
            top = max(u for u, _ in curve)
            if rising and rising[-1][0] >= top and top >= self.max_fan - self.curve_step:
                # still rising at the fan power allowed: it is the limit that leaves too little
                raise MeasurementStopped(f"Up to the fan power allowed ({self.max_fan:g} %) the airspeed changes too "
                                         "little for a tuning. Allow a higher fan power.")
            raise MeasurementStopped("The airspeed does not rise enough with the fan power for a tuning: check that "
                                     "the drive cabinet is on external setpoint.")
        self.curve = curve
        self.u_lo, self.u_hi = rising[0][0], rising[-1][0]
        self.data.v_range = (round(max(MIN_AIRSPEED, rising[0][1]), 2), round(rising[-1][1], 2))

    def fan_for(self, v: float) -> float:
        pts = [(b, a) for a, b in self.curve]
        rising = [pts[0]]
        for p in pts[1:]:
            if p[0] > rising[-1][0]:
                rising.append(p)
        return interp(rising, v)

    def levels(self, n: int) -> list[float]:
        """n fan powers spread evenly over the usable airspeed range, each with room for a step up."""
        va, vb = self.data.v_range or (0.0, 0.0)
        vb = min(vb, interp(self.curve, self.u_hi - STEP_FAN))
        out = []
        for k in range(n):
            u = round(self.fan_for(va + (k + 0.5) / n * (vb - va)) * 2) / 2
            out.append(max(self.u_lo, min(self.u_hi - STEP_FAN, u)))
        return out

    async def steady(self) -> None:
        ln = self.len
        levels = self.levels(ln.steady_levels)
        self.start_phase("steady", f"{len(levels)} fan powers, {ln.steady_s:g} s each.")
        for i, u in enumerate(levels):
            await self.hold(u)
            start = await self.record(ln.steady_s)
            t, v, _ = self.segment(start)
            self.data.steady.append({"fan": u, "t": t, "v": v})
            self.progress(f"{u:g} % held ({i + 1} of {len(levels)}).")

    async def steps(self) -> None:
        ln = self.len
        levels = self.levels(ln.step_levels)
        self.start_phase("steps", f"{STEP_FAN:g} % up and back at {len(levels)} fan powers, {_times(ln.step_repeats)} each.")
        n = 0
        for level, u in enumerate(levels):
            await self.hold(u)
            for _ in range(ln.step_repeats):
                for a, b, direction in ((u, u + STEP_FAN, "up"), (u + STEP_FAN, u, "down")):
                    start, _ = await self.hold(b)
                    t, v, _ = self.segment(start, 2.0)
                    self.data.steps.append({"level": level, "fan_from": a, "fan_to": b, "direction": direction,
                                            "t_step": self.t[start], "t": t, "v": v})
                    await self.learn_tau(start, b - a)
                    n += 1
                    self.progress(f"step {n} of {len(levels) * ln.step_repeats * 2} ({a:g} → {b:g} %).")

    async def large_steps(self) -> None:
        pairs = [(round(self.u_lo + a * (self.u_hi - self.u_lo)), round(self.u_lo + b * (self.u_hi - self.u_lo)))
                 for a, b in self.len.large_pairs]
        self.start_phase("large_steps", f"from a low fan power to a high one and back, {_times(len(pairs))}.")
        for i, (lo, hi) in enumerate(pairs):
            await self.hold(lo)
            for a, b in ((lo, hi), (hi, lo)):
                v_from = _mean(self.v[-round(2.0 / self.poll):])
                start, _ = await self.hold(b)
                t, v, fan = self.segment(start, 2.0)
                self.data.large.append({"fan_from": a, "fan_to": b, "t_step": self.t[start], "v_from": v_from,
                                        "t": t, "v": v, "fan": fan})
            self.progress(f"{lo:g} ↔ {hi:g} % done ({i + 1} of {len(pairs)}).")

    async def prbs(self) -> None:
        if not self.len.prbs_s:
            return
        levels = [round(self.u_lo + f * (self.u_hi - self.u_lo)) for f in (0.35, 0.7)]
        bit_s = max(1.0, min(5.0, 0.5 * _median(self.taus))) if self.taus else 2.0
        self.start_phase("prbs", f"the fan switches ±{PRBS_FAN:g} % at random around {len(levels)} powers.")
        state = 0b1011011
        for u in levels:
            await self.hold(u)
            start = len(self.t)
            t_end = self.elapsed() + self.len.prbs_s
            while self.elapsed() < t_end:
                bit = ((state >> 6) ^ (state >> 5)) & 1  # x^7 + x^6 + 1: a maximal-length sequence
                state = ((state << 1) | bit) & 0x7F
                self.set_fan(u + (PRBS_FAN if bit else -PRBS_FAN))
                t_bit = self.elapsed() + bit_s
                while self.elapsed() < t_bit:
                    await self.tick()
            t, v, fan = self.segment(start)
            self.data.prbs.append({"t": t, "v": v, "fan": fan})
            self.progress(f"{u:g} % done.")

    async def closed_loop(self, cfg: ControllerSettings, plan: dict) -> dict:
        """The reference sequence in airspeed mode with `cfg`, tried without saving it."""
        ctl = self.ctl
        seq, end = plan["seq"], plan["end"]
        await self.hold(self.fan_for(seq[0][1]), min_s=10.0)
        ctl.try_settings(cfg, self.max_fan)  # the fan power allowed holds here too
        ctl.set_target(seq[0][1])
        ctl.start("airspeed")
        self.expect = ("airspeed", ctl.target)
        n = max(1, round(1.0 / self.poll))
        first = len(self.t)
        t_in = self.elapsed()
        stopped = None  # "overshoot": past the run's own limit, this trial ends and the run goes on
        while True:  # settled at the first target
            if await self.tick() > self.data.v_limit:
                stopped = "overshoot"
                break
            if self.elapsed() - t_in >= 10 and abs(_mean(self.v[-n:]) - seq[0][1]) < plan["band"]:
                break
            if self.elapsed() - t_in >= MAX_HOLD_S:
                break
        start = len(self.t)
        t0 = self.elapsed()
        k = 0
        while not stopped and self.elapsed() - t0 < end:
            while k + 1 < len(seq) and seq[k + 1][0] <= self.elapsed() - t0:
                k += 1
                ctl.set_target(seq[k][1])
                self.expect = ("airspeed", ctl.target)
            if await self.tick() > self.data.v_limit:
                stopped = "overshoot"
        ctl.set_mode("manual")  # bumpless, at the output it had
        ctl.try_settings(None)
        t, v, fan = self.segment(start)
        if stopped:
            lo, hi = self.data.v_range or (0.0, 0.0)
            self.set_fan(self.fan_for(lo + TRIAL_SAFE * (hi - lo)))
            self.progress(f"the airspeed passed {self.data.v_limit:.1f} m/s, so this trial was stopped early.")
            await self.record(5.0)  # the air goes on a little after the fan is turned down: the peak
        else:
            self.set_fan(ctl.manual)
        rel = [a - t0 for a in t]
        series = {"t": rel, "target": [_target_at(seq, a) for a in rel], "v": v, "fan": fan}
        m = step_metrics(series, seq, plan["band"], smooth=True)
        if stopped:  # part of the sequence only: the overshoot is at least this, the rest does not compare
            m["settle_s"] = m["iae"] = None
        tt, tg, vv, ff = thin(t, series["target"], v, fan)
        return {"overshoot_pct": m["overshoot_pct"], "settle_s": m["settle_s"], "iae": m["iae"], "stopped": stopped,
                "v_peak": _r(max(self.v[first:]), 2), "t": tt, "target": tg, "v": vv, "fan": ff}

    async def verify(self, rec: dict, plan: dict) -> dict:
        current = self.ctl.saved_cfg or self.ctl.cfg
        proposed = settings_from(rec, current, plan.get("ff_table"))
        self.start_phase("verify", "the airspeed is held through target steps, with the current settings and then "
                                   "with the proposed ones.")
        out = {}
        for name, cfg in (("current", replace(current)), ("proposed", proposed)):
            out[name] = await self.closed_loop(cfg, plan)
            self.progress(f"done with the {name} settings.")
        return out

    async def analysis(self, current: ControllerSettings) -> tuple[dict, dict | None]:
        """The analysis, while the fan runs on: it keeps being watched (a lost airspeed, an
        overspeed, STOP) until the analysis is done."""
        task = asyncio.ensure_future(self.offload(analyse, self.data, current, True))
        # retrieved even when a stop leaves it behind, so asyncio does not complain about it
        task.add_done_callback(lambda t: t.cancelled() or t.exception())
        try:
            while not task.done():
                await self.tick()
                await asyncio.sleep(0)  # the analysis gets its turn even when `sleep` never waits
        except BaseException:
            task.cancel()
            raise
        return task.result()

    # --- the whole program --------------------------------------------------------------
    async def run(self) -> dict:
        """Runs the program; returns the report (without id). The fan is stopped at the end."""
        ctl = self.ctl
        if ctl.mode != "stopped":
            raise ValueError("Stop the fan first: the tuning starts from standstill.")
        if ctl.airspeed_now() is None:
            raise ValueError("No current airspeed reading. Check that the Pitot node is online.")
        preset, target = ctl.manual, ctl.target
        current = replace(ctl.cfg)
        self.t0 = self.now()
        completed, stopped = False, None
        report: dict[str, Any] = {}
        analysis_failed = False
        verification = None
        try:
            self.set_fan(5.0)
            ctl.start("manual")
            await self.warmup()
            await self.fan_curve()
            await self.steady()
            await self.steps()
            await self.large_steps()
            await self.prbs()
            self.start_phase("analysis", "working out the model and the settings.")
            try:
                report, self.plan = await self.analysis(current)
            except MeasurementStopped:
                raise
            except Exception as e:
                log.exception("the tuning's analysis failed")
                report, analysis_failed = measured_only(self.data), True
                raise MeasurementStopped(f"The analysis failed: {_sentence(e)}") from e
            if report["recommendation"] and self.plan:
                verification = await self.verify(report["recommendation"], self.plan)
            completed = True
        except MeasurementStopped as e:
            stopped = str(e)
        except Exception as e:  # a fault in the program: the report keeps what was measured
            log.exception("the tuning failed")
            stopped = f"The tuning failed: {_sentence(e)}"
        finally:
            if ctl.mode != "stopped":
                ctl.stop("tuning_done" if stopped is None else "tuning_stopped")
            ctl.try_settings(None)
            ctl.set_manual(preset)
            ctl.set_target(target)
        duration = self.elapsed()
        if not completed and not analysis_failed:
            self.phase = "analysis"
            self._report(0.99, "Working out what the run measured until it was stopped…")
            try:
                report, _ = await self.offload(analyse, self.data, current, False)
            except Exception as e:
                log.exception("the tuning's analysis failed")
                report = measured_only(self.data)
                stopped = f"{stopped} Then the analysis failed: {_sentence(e)}"
        d = self.data
        return {"length": d.length, "completed": completed, "stopped_reason": stopped, "duration_s": round(duration),
                "conditions": {"tair": [_r(min(d.tair), 2), _r(max(d.tair), 2)] if d.tair else None,
                               "rho": [_r(min(d.rho), 4), _r(max(d.rho), 4)] if d.rho else None,
                               "max_fan": d.max_fan, "v_limit": _r(d.v_limit, 2),
                               "v_range": list(d.v_range) if d.v_range else None},
                **report, "verification": verification}
