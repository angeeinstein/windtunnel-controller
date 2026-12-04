/* What the sensors chosen in the Constants panel measure now (D59). */
import type { Measurable } from '../api/models';
import { useLive } from '../store/live';

/** The value a chosen sensor measures now, or null (none chosen, or it does not report). */
export function useMeasured(what: Measurable): number | null {
  return useLive((s) => {
    const key = s.constants?.measured_by?.[what];
    const v = key ? s.values[key] : undefined;
    return v?.fresh ? v.v : null;
  });
}
