/* What the sensors chosen in the Constants panel measure now (D59). */
import type { Measurable } from '../api/models';
import { useLive } from '../store/live';

/** Readings outside these are not used (backend derive.py PLAUSIBLE). */
const PLAUSIBLE: Partial<Record<Measurable, [number, number]>> = { p_amb: [500, 1200], humidity: [0, 100] };

/** The value a chosen sensor measures now, or null (none chosen, or it does not report). */
export function useMeasured(what: Measurable): number | null {
  return useLive((s) => {
    const key = s.constants?.measured_by?.[what];
    const v = key ? s.values[key] : undefined;
    if (!v?.fresh || v.v === null) return null;
    const [lo, hi] = PLAUSIBLE[what] ?? [-Infinity, Infinity];
    return v.v >= lo && v.v <= hi ? v.v : null;
  });
}
