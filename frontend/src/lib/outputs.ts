/* The outputs on the nodes, as the backend lists them (GET /api/outputs; D57). */
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { OutputInfo } from '../api/models';
import { useLive } from '../store/live';

/** The outputs of all adopted nodes, loaded again whenever one changes (outputs.changed). */
export function useOutputs(): { outputs: OutputInfo[] | null; roles: Record<string, string> } {
  const version = useLive((s) => s.outputsVersion);
  const nodesOnline = useLive((s) => s.nodes.filter((n) => n.online).map((n) => n.device_id).join(','));
  const [data, setData] = useState<{ outputs: OutputInfo[] | null; roles: Record<string, string> }>({ outputs: null, roles: {} });
  useEffect(() => {
    let live = true;
    api
      .get('/api/outputs')
      .then((r) => live && setData(r))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [version, nodesOnline]);
  return data;
}

