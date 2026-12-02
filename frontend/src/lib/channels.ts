/* Which node a channel depends on, for the "node offline" pills. */
import { api } from '../api/client';
import type { ChannelMeta, NodeSummary } from '../api/models';

let sources: { dp: string; temp: string; cells: Record<string, string> } = {
  dp: 'pitot.sdp.dp',
  temp: 'pitot.sdp.temp',
  cells: { lift_front: 'balance.lift_front.raw', lift_rear: 'balance.lift_rear.raw', drag: 'balance.drag.raw' },
};
let loaded = false;

export function loadSources(): void {
  if (loaded) return;
  loaded = true;
  api
    .get('/api/calibrations')
    .then((c) => (sources = c.sources))
    .catch(() => (loaded = false));
}

export function getSources() {
  return sources;
}

const alias = (key: string) => key.split('.')[0];

function aliasesOf(key: string, channels: Record<string, ChannelMeta>, depth = 0): string[] {
  const c = channels[key];
  if (!c || depth > 4) return [];
  if (c.kind === 'node') return [alias(key)];
  if (c.group === 'Flow') return [alias(sources.dp)];
  if (c.group === 'Forces') return [...new Set(Object.values(sources.cells).map(alias))];
  if (c.kind === 'formula') {
    const names = c.description.match(/[A-Za-z_][A-Za-z0-9_.]*/g) ?? [];
    return [...new Set(names.flatMap((n) => aliasesOf(n, channels, depth + 1)))];
  }
  return [];
}

/** An adopted node this channel needs is offline. */
export function nodeDown(key: string, channels: Record<string, ChannelMeta>, nodes: NodeSummary[]): boolean {
  const need = aliasesOf(key, channels);
  return nodes.some((n) => n.adopted && !n.online && n.alias !== null && need.includes(n.alias));
}
