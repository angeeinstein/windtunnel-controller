/* Which node a channel depends on, for the "node offline" pills: through the channel setup
   (D60) — the sources of the built-in values, a scaled sensor's input, a formula's inputs. */
import type { ChannelMeta, ChannelSetup, NodeSummary } from '../api/models';
import { useLive } from '../store/live';

const alias = (key: string) => key.split('.')[0];

/** The inputs each built-in channel is made from. */
function inputsOf(key: string, setup: ChannelSetup): string[] {
  const s = setup.sources;
  const air = [s.temp, s.pressure, s.humidity];
  const made: Record<string, (string | null)[]> = {
    airspeed: [s.dp, ...air], q: [s.dp], rho: air, tair: [s.temp],
    lift: Object.values(s.cells), drag: Object.values(s.cells), moment: Object.values(s.cells),
  };
  return (made[key] ?? []).filter((k): k is string => !!k);
}

function aliasesOf(key: string, channels: Record<string, ChannelMeta>, setup: ChannelSetup | null, depth = 0): string[] {
  const c = channels[key];
  if (!c || depth > 6) return [];
  if (c.kind === 'node') return [alias(key)];
  const more = (keys: string[]) => [...new Set(keys.flatMap((k) => aliasesOf(k, channels, setup, depth + 1)))];
  if (c.kind === 'scaled') return setup?.scaled[key] ? more([setup.scaled[key].input]) : [];
  if (c.kind === 'formula') {
    // its description is the formula as written, with channel names
    const byName = new Map(Object.values(channels).map((x) => [x.name, x.key]));
    const names = c.description.match(/[A-Za-z_][A-Za-z0-9_.]*/g) ?? [];
    return more(names.map((n) => byName.get(n)).filter((k): k is string => !!k));
  }
  return setup ? more(inputsOf(key, setup)) : [];
}

/** An adopted node this channel needs is offline. */
export function nodeDown(key: string, channels: Record<string, ChannelMeta>, nodes: NodeSummary[]): boolean {
  const need = aliasesOf(key, channels, useLive.getState().setup);
  return nodes.some((n) => n.adopted && !n.online && n.alias !== null && need.includes(n.alias));
}
