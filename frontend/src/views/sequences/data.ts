/* What the sequence screens read from elsewhere: the outputs and channels exactly as the language
   names them (GET /api/sequences/names: the server decides the names, also where two are alike
   or a name is the tunnel's own), loaded again when the outputs, nodes or channels change. */
import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import { api } from '../../api/client';
import type { SequenceNames } from '../../api/models';
import { seqOutputs, type SeqOutput } from '../../lib/sequences';
import { useLive } from '../../store/live';
import type { ChanName } from './pickers';

const useNamesStore = create<{ names: SequenceNames | null; key: string }>()(() => ({ names: null, key: '' }));
let loading = '';

function useNames(): SequenceNames | null {
  const version = useLive((s) => s.outputsVersion);
  const nodes = useLive((s) => s.nodes.map((n) => `${n.device_id}:${n.online}:${n.adopted}:${n.alias}:${n.name}:${JSON.stringify(n.config?.components ?? [])}`).join('|'));
  const chans = useLive((s) => s.channelOrder.map((k) => s.channels[k]?.name ?? k).join(','));
  const max = useLive((s) => s.control?.max_airspeed ?? 0);
  const key = `${version}|${nodes}|${chans}|${max}`;
  useEffect(() => {
    if (useNamesStore.getState().key === key || loading === key) return;
    loading = key;
    api
      .get('/api/sequences/names')
      .then((names) => useNamesStore.setState({ names, key }))
      .catch(() => (loading = ''));
  }, [key]);
  return useNamesStore((s) => s.names);
}

export function useSeqOutputs(): SeqOutput[] {
  const names = useNames();
  return useMemo(() => (names ? seqOutputs(names) : []), [names]);
}

/** The channels a condition can compare, by their names in code, with the label the Channels
    screen gives them. */
export function useChanNames(): ChanName[] {
  const names = useNames();
  const channels = useLive((s) => s.channels);
  return useMemo(
    () =>
      (names?.channels ?? [])
        .filter((c) => !c.key.endsWith('_cmd') && channels[c.key]?.kind !== 'system')
        .map((c) => ({ name: c.name, label: channels[c.key]?.label ?? c.name, unit: c.unit })),
    [names, channels],
  );
}
