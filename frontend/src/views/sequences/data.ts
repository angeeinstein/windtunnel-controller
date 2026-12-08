/* What the sequence screens read from elsewhere: the outputs (named as the language names them)
   and the channels a condition can compare. */
import { useMemo } from 'react';
import { useOutputs } from '../../lib/outputs';
import { seqOutputs, type SeqOutput } from '../../lib/sequences';
import { useLive } from '../../store/live';
import type { ChanName } from './pickers';

export function useSeqOutputs(): SeqOutput[] {
  const { outputs, roles } = useOutputs();
  const max = useLive((s) => s.control?.max_airspeed ?? 30);
  return useMemo(() => seqOutputs(outputs ?? [], roles, max), [outputs, roles, max]);
}

/** The measured and derived channels, by the name formulas use (D60). */
export function useChanNames(): ChanName[] {
  const channels = useLive((s) => s.channels);
  const order = useLive((s) => s.channelOrder);
  return useMemo(
    () =>
      order
        .map((k) => channels[k])
        .filter((c) => c && c.kind !== 'system' && !c.key.endsWith('_cmd'))
        .map((c) => ({ name: c.name || c.key, label: c.label, unit: c.unit })),
    [channels, order],
  );
}
