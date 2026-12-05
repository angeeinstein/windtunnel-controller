/* The model's angle as the sensor chosen for it measures it (D60: a use of the tunnel). */
import { useLive } from '../store/live';

/** The measured model angle now, or null (none chosen, or it does not report). */
export function useMeasuredAoa(): number | null {
  return useLive((s) => {
    const key = s.setup?.roles.aoa;
    const v = key ? s.values[key] : undefined;
    return v?.fresh && v.v !== null ? v.v : null;
  });
}
