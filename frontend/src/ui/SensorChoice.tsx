/* Which sensor measures the ambient pressure, the humidity or the model's angle (D59): a choice
   among the node channels in the right unit, made with the admin PIN. */
import { api, errorMessage } from '../api/client';
import type { Measurable } from '../api/models';
import { setLive, useLive } from '../store/live';
import { requireAdmin } from './dialogs';
import { toast } from './overlay-store';

const UNIT: Record<Measurable, string> = { p_amb: 'hPa', humidity: '%', aoa: '°' };

export function SensorChoice({ what, none, label }: { what: Measurable; none: string; label: string }) {
  const chosen = useLive((s) => s.constants?.measured_by?.[what] ?? null);
  const channels = useLive((s) => s.channels);
  const options = Object.values(channels)
    .filter((c) => c.kind === 'node' && c.unit === UNIT[what])
    .sort((a, b) => a.label.localeCompare(b.label));
  const choose = (key: string) =>
    requireAdmin(
      () =>
        void api.put('/api/measured-by/{what}', { path: { what }, body: { key: key || null } }).then(
          (c) => {
            setLive({ constants: c });
            toast(key ? `${label}: measured by ${channels[key]?.label ?? key}` : `${label}: ${none}`);
          },
          (e: unknown) => toast(errorMessage(e), 'err'),
        ),
      'Choosing a sensor needs the admin PIN.',
    );
  return (
    <select aria-label={`${label} measured by`} value={chosen ?? ''} onChange={(e) => choose(e.target.value)} style={{ minHeight: 36 }}>
      <option value="">{none}</option>
      {chosen && !channels[chosen] ? <option value={chosen}>{chosen} (not there now)</option> : null}
      {options.map((c) => (
        <option key={c.key} value={c.key}>
          {c.label}
        </option>
      ))}
    </select>
  );
}
