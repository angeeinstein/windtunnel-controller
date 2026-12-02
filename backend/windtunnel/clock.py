"""Time helpers. All timestamps in the system are Unix time in microseconds (int)."""

from __future__ import annotations

import time


def now_us() -> int:
    return time.time_ns() // 1000


def monotonic() -> float:
    return time.monotonic()


US = 1_000_000
