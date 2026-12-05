"""Channels: the unit for every measured, computed or commanded value (spec backend §5).

The ChannelStore keeps the latest sample, a full-rate ring buffer of the last hour and
running statistics per channel, and fans new samples out to subscribers.
"""

from __future__ import annotations

import math
from array import array
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from enum import IntEnum

from .clock import US, now_us
from .units import factor, show_units


class St(IntEnum):
    OK = 0
    SIMULATED = 1
    TIMEOUT = 2
    SENSOR_ERROR = 3
    OUT_OF_RANGE = 4
    SATURATED = 5
    STALE = 6
    NOT_COMPUTABLE = 7


VALID = (St.OK, St.SIMULATED)


def is_valid(st: int) -> bool:
    return st in VALID


# Colours (CSS tokens, frontend styles/global.css) for channels without one of their own: formulas
# and raw node values. color="auto" takes the least used of them, so channels plotted together differ.
PALETTE = tuple(f"--c{i}" for i in range(1, 6))


@dataclass
class Channel:
    """`key` identifies the channel for good (its recordings, roles and formulas refer to it); the
    person sees `label` and uses `name` in formulas, and can change both at any time (D60).
    `name` defaults to the key."""

    key: str
    label: str
    unit: str = ""
    digits: int = 2
    kind: str = "node"  # node | source | derived | scaled | formula | system
    group: str = "Raw"
    origin: dict = field(default_factory=dict)
    max_age_ms: int = 500
    color: str = ""
    description: str = ""
    name: str = ""
    show_unit: str = ""  # shown in this unit (same quantity); "" = its own unit

    def meta(self) -> dict:
        return {
            "key": self.key, "name": self.name or self.key, "label": self.label, "unit": self.unit, "digits": self.digits,
            "kind": self.kind, "group": self.group, "origin": self.origin, "color": self.color,
            "description": self.description, "max_age_ms": self.max_age_ms,
            "show_unit": self.show_unit or self.unit, "show_units": show_units(self.unit),
            "show_factor": factor(self.unit, self.show_unit) if self.show_unit else 1.0,
        }


Sample = tuple[int, float | None, int]  # (t_us, value or None, status)


class Ring:
    """Fixed-capacity ring buffer of samples using compact arrays."""

    def __init__(self, capacity: int) -> None:
        self.cap = capacity
        self.t = array("q", bytes(8 * capacity))
        self.v = array("d", bytes(8 * capacity))
        self.s = array("b", bytes(capacity))
        self.start = 0
        self.n = 0

    def push(self, t: int, v: float | None, st: int) -> None:
        if self.n < self.cap:
            i = (self.start + self.n) % self.cap
            self.n += 1
        else:
            i = self.start
            self.start = (self.start + 1) % self.cap
        self.t[i] = t
        self.v[i] = math.nan if v is None else v
        self.s[i] = st

    def snapshot(self) -> Ring:
        """A consistent copy to read from another thread while the event loop pushes. Each array
        copy is one C call (under the GIL); a push in between changes start or n, so the copy is
        taken again."""
        r = Ring.__new__(Ring)
        r.cap = self.cap
        for _ in range(20):
            start, n = self.start, self.n
            r.t, r.v, r.s = array("q", self.t), array("d", self.v), array("b", self.s)
            if (self.start, self.n) == (start, n):
                break
        r.start, r.n = start, n
        return r

    def range_copy(self, t0: int, t1: int) -> list[Sample]:
        """Samples in [t0, t1], read consistently from another thread while the event loop
        pushes. Only the range is copied (the whole ring of a fast channel is millions of
        entries): the bounds are found and the slices copied, and if a push came in between
        (start or n changed) it is done again. After many tries, the whole ring is copied."""
        for _ in range(50):
            start, n, cap = self.start, self.n, self.cap

            def time_at(j: int, start: int = start, cap: int = cap) -> int:
                return self.t[(start + j) % cap]

            lo, hi = 0, n
            while lo < hi:
                m = (lo + hi) // 2
                if time_at(m) < t0:
                    lo = m + 1
                else:
                    hi = m
            j0, hi = lo, n
            while lo < hi:
                m = (lo + hi) // 2
                if time_at(m) <= t1:
                    lo = m + 1
                else:
                    hi = m
            count, a = lo - j0, (start + j0) % cap
            parts = [(a, min(cap, a + count))]
            if a + count > cap:
                parts.append((0, a + count - cap))
            ts = [x for p, q in parts for x in self.t[p:q]]
            vs = [x for p, q in parts for x in self.v[p:q]]
            ss = [x for p, q in parts for x in self.s[p:q]]
            if (self.start, self.n) == (start, n):
                return [(t, None if math.isnan(v) else v, s) for t, v, s in zip(ts, vs, ss, strict=True)]
        return list(self.snapshot().iter_range(t0, t1))

    def _idx(self, j: int) -> int:
        return (self.start + j) % self.cap

    def time_at(self, j: int) -> int:
        return self.t[self._idx(j)]

    def lower(self, t: int) -> int:
        lo, hi = 0, self.n
        while lo < hi:
            m = (lo + hi) // 2
            if self.t[self._idx(m)] < t:
                lo = m + 1
            else:
                hi = m
        return lo

    def iter_range(self, t0: int, t1: int) -> Iterable[Sample]:
        j = self.lower(t0)
        while j < self.n:
            i = self._idx(j)
            t = self.t[i]
            if t > t1:
                break
            v = self.v[i]
            yield t, (None if math.isnan(v) else v), self.s[i]
            j += 1

    def first_time(self) -> int | None:
        return self.t[self.start] if self.n else None


@dataclass
class Stats:
    n: int
    mean: float | None
    sd: float | None
    min: float | None
    max: float | None
    rate_hz: float

    def as_dict(self) -> dict:
        return {"n": self.n, "mean": self.mean, "sd": self.sd, "min": self.min, "max": self.max,
                "rate": self.rate_hz}


def stats_of(samples: Iterable[Sample], window_s: float) -> Stats:
    # Welford's method: exact also for a small spread on a large offset (raw load-cell counts),
    # where "mean of squares minus square of the mean" loses every digit.
    n = 0
    mean = m2 = 0.0
    mn, mx = math.inf, -math.inf
    total = 0
    for _t, v, st in samples:
        total += 1
        if v is None or not is_valid(st):
            continue
        n += 1
        d = v - mean
        mean += d / n
        m2 += d * (v - mean)
        mn = min(mn, v)
        mx = max(mx, v)
    if not n:
        return Stats(0, None, None, None, None, total / window_s if window_s else 0.0)
    return Stats(n, mean, math.sqrt(m2 / n), mn, mx, total / window_s if window_s else 0.0)


Subscriber = Callable[[Channel, list[Sample]], None]


FUTURE_US = 1_000_000  # a sample more than 1 s ahead of the clock is not live data


class ChannelStore:
    """In-memory live data for all channels."""

    def __init__(self, buffer_seconds: int = 3600, max_rate_hz: int = 20) -> None:
        self.channels: dict[str, Channel] = {}
        self.latest: dict[str, Sample] = {}
        self.rings: dict[str, Ring] = {}
        self._subs: list[Subscriber] = []
        self._cap = buffer_seconds * max_rate_hz
        self._channel_listeners: list[Callable[[Channel], None]] = []
        # What people changed of a channel's appearance (D60), by key: label, name, digits, color,
        # show_unit. Applied whenever the channel is defined, e.g. each time its node connects.
        self.looks: dict[str, dict] = {}

    # --- channel registry -------------------------------------------------
    def define(self, ch: Channel, capacity_s: int | None = None, rate_hz: int | None = None) -> Channel:
        look = self.looks.get(ch.key) or {}
        for k in ("label", "name", "digits", "color", "show_unit"):
            if k in look:
                setattr(ch, k, look[k])
        if ch.show_unit and ch.show_unit not in show_units(ch.unit):
            ch.show_unit = ""  # its unit changed (e.g. a formula's) and the old choice no longer fits
        existing = self.channels.get(ch.key)
        if ch.color == "auto":  # a colour from PALETTE: the one it has, or the least used
            if existing and existing.color in PALETTE:
                ch.color = existing.color
            else:
                used = Counter(c.color for c in self.channels.values() if c.color in PALETTE)
                ch.color = min(PALETTE, key=lambda p: (used[p], PALETTE.index(p)))
        if existing:
            before = existing.meta()
            existing.label, existing.unit, existing.digits = ch.label, ch.unit, ch.digits
            existing.kind, existing.group, existing.origin = ch.kind, ch.group, ch.origin
            existing.max_age_ms, existing.color, existing.description = ch.max_age_ms, ch.color, ch.description
            existing.name, existing.show_unit = ch.name, ch.show_unit
            if existing.meta() != before:  # e.g. a formula's unit was edited: the stored metadata follows
                for fn in self._channel_listeners:
                    fn(existing)
            return existing
        self.channels[ch.key] = ch
        cap = self._cap if rate_hz is None else max(1000, (capacity_s or 3600) * rate_hz)
        self.rings[ch.key] = Ring(cap)
        for fn in self._channel_listeners:
            fn(ch)
        return ch

    def reset_live(self) -> None:
        """Forget the live buffers after the wall clock jumped back: their samples now lie in the
        future, would stay "fresh" and break the time order of the rings. Stored data is kept."""
        for key, ring in self.rings.items():
            self.rings[key] = Ring(ring.cap)
        self.latest.clear()

    def remove(self, key: str) -> None:
        self.channels.pop(key, None)
        self.latest.pop(key, None)
        self.rings.pop(key, None)

    def by_name(self, name: str) -> Channel | None:
        """The channel a formula means by `name`."""
        for c in self.channels.values():
            if (c.name or c.key) == name:
                return c
        return None

    def on_channel(self, fn: Callable[[Channel], None]) -> None:
        self._channel_listeners.append(fn)

    def subscribe(self, fn: Subscriber) -> None:
        self._subs.append(fn)

    # --- data -------------------------------------------------------------
    def add(self, key: str, samples: list[Sample]) -> None:
        ch = self.channels.get(key)
        if ch is None or not samples:
            return
        # NaN/inf is a sensor error everywhere: in the ring, in `latest` and for every subscriber
        # (the controller reads `latest`; min(100, nan) would be 100 % fan).
        samples = [(t, None, int(St.SENSOR_ERROR)) if v is not None and not math.isfinite(v) else (t, v, st)
                   for t, v, st in samples]
        ring = self.rings[key]
        for t, v, st in samples:
            ring.push(t, v, st)
        last = samples[-1]
        prev = self.latest.get(key)
        if prev is None or last[0] >= prev[0] or prev[0] > now_us() + FUTURE_US:
            self.latest[key] = last
        for fn in self._subs:
            fn(ch, samples)

    def add_one(self, key: str, value: float | None, st: int = 0, t: int | None = None) -> None:
        self.add(key, [(t if t is not None else now_us(), value, st)])

    def current(self, key: str, now: int | None = None) -> Sample | None:
        """Latest sample if it is fresh (younger than max_age_ms) and valid, else None."""
        ch = self.channels.get(key)
        s = self.latest.get(key)
        if ch is None or s is None:
            return None
        now = now if now is not None else now_us()
        age = now - s[0]
        if age > ch.max_age_ms * 1000 or age < -FUTURE_US or s[1] is None or not is_valid(s[2]):
            return None
        return s

    def value(self, key: str, now: int | None = None) -> float | None:
        s = self.current(key, now)
        return None if s is None else s[1]

    def stats(self, key: str, window_s: float = 5.0, t_end: int | None = None) -> Stats:
        ring = self.rings.get(key)
        if ring is None:
            return Stats(0, None, None, None, None, 0.0)
        t1 = t_end if t_end is not None else now_us()
        return stats_of(ring.iter_range(t1 - int(window_s * US), t1), window_s)

    def range(self, key: str, t0: int, t1: int, from_thread: bool = False) -> list[Sample]:
        """Samples in [t0, t1]. Outside the event loop pass from_thread=True: the buffer is then
        copied first (reading it while the loop pushes would skip or mix up samples)."""
        ring = self.rings.get(key)
        if ring is None:
            return []
        return ring.range_copy(t0, t1) if from_thread else list(ring.iter_range(t0, t1))

    def buffer_start(self, key: str) -> int | None:
        ring = self.rings.get(key)
        return ring.first_time() if ring else None
