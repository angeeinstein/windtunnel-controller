/* Channels screen (D60): what a channel is made from, what uses it, and the parts of its
   appearance people can change. Plain functions and hooks; the dialogs are in ChannelSetup.tsx
   and ChannelEdit.tsx, and channelOpen.ts opens them. */
import { useState } from 'react';
import { api } from '../api/client';
import type { ChannelMeta, ChannelSetup, LiveValue, NodeSummary } from '../api/models';
import { chanUnit, fmt } from '../lib/format';
import { setLive, useLive } from '../store/live';

export const PRESSURE_UNITS = ['Pa', 'hPa', 'kPa', 'mbar'];

/** Units a scaled sensor can be scaled to (backend units.py KNOWN), most used first. */
export const SCALED_UNITS = ['Pa', 'hPa', 'kPa', 'mbar', 'N', 'mN', 'N·m', 'N·mm', '°', '°C', 'K', '%', 'm/s', 'km/h', 'm', 'mm', 'kg', 'g', 'V', 'mV', 'A', 'mA', 'W', 'Hz', 'rpm', 'kg/m³'];

/** Units of the model constants as formulas see them (backend derive.py CONSTANT_UNITS). */
export const CONSTANT_UNITS: Record<string, string> = { aoa: '°', area: 'm²', chord: 'm', span: 'm', pivot: 'm', ref_offset: 'm', p_amb: 'hPa' };

/** Colours a channel can have (CSS tokens of styles/global.css). */
export const COLOURS = ['--accent', '--q', '--lift', '--drag', '--moment', '--temp', '--fan', '--set', '--c1', '--c2', '--c3', '--c4', '--c5', '--faint'];

/** A name chosen for formulas (backend derive.py NAME_RE): no dots, which node keys (a.b.c) have. */
export const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** A channel may keep its own key as its name, dots and all; any other name follows NAME_RE. */
export const nameOk = (name: string, key: string): boolean => name === key || NAME_RE.test(name);
export const NAME_RULE = 'Use letters, digits and _ only, starting with a letter (at most 64).';

export const WHY = 'Changing how channels are built needs the admin PIN.';

export type SourceWhat = 'dp' | 'temp' | 'pressure' | 'humidity';
export type Role = 'airspeed' | 'aoa';

/** The force balance's load cells by their place (backend derive.py SOURCES cells). */
export const CELLS: [cell: string, name: string][] = [
  ['lift_front', 'Front lift cell'],
  ['lift_rear', 'Rear lift cell'],
  ['drag', 'Drag cell'],
];

/** The built-in channels each setup makes. */
export const OUTPUTS = { airspeed: ['airspeed', 'q'], air: ['rho', 'tair'], balance: ['lift', 'drag', 'moment'] } as const;
export type Builtin = keyof typeof OUTPUTS;

export function builtinOf(key: string): Builtin | null {
  for (const [b, keys] of Object.entries(OUTPUTS) as [Builtin, readonly string[]][]) if (keys.includes(key)) return b;
  return null;
}

const listed = (channels: Record<string, ChannelMeta>, order: string[]) => order.map((k) => channels[k]).filter(Boolean);
const measurement = (c: ChannelMeta) => c.kind !== 'system' && !c.key.endsWith('_cmd');

/** Channels that can feed a built-in value: node or scaled sensors of the right quantity (the
    server checks the same and says why it refuses). */
export function sourceOptions(channels: Record<string, ChannelMeta>, order: string[], what: SourceWhat): ChannelMeta[] {
  const fits = (u: string) => (what === 'temp' ? u === '°C' : what === 'humidity' ? u === '%' : PRESSURE_UNITS.includes(u));
  return listed(channels, order).filter((c) => (c.kind === 'node' || c.kind === 'scaled') && fits(c.unit));
}

/** Channels a load cell or a scaled sensor can be made from: those of the nodes. */
export function nodeOptions(channels: Record<string, ChannelMeta>, order: string[]): ChannelMeta[] {
  return listed(channels, order).filter((c) => c.kind === 'node' && !c.key.endsWith('_cmd'));
}

/** Channels the tunnel can use for a role: any measured speed, any angle in degrees. */
export function roleOptions(channels: Record<string, ChannelMeta>, order: string[], role: Role): ChannelMeta[] {
  return listed(channels, order).filter((c) => measurement(c) && (role === 'airspeed' ? c.unit === 'm/s' : c.unit === '°'));
}

/** Names in a formula as people write it (channel names and constants; functions are not
    channel names, so they find nothing). */
export function namesIn(expression: string): string[] {
  return expression.match(/[A-Za-z_][A-Za-z0-9_.]*/g) ?? [];
}

export function byName(channels: Record<string, ChannelMeta>): Record<string, ChannelMeta> {
  const out: Record<string, ChannelMeta> = {};
  for (const c of Object.values(channels)) out[c.name || c.key] = c;
  return out;
}

/** What uses each channel: the tunnel's uses, the built-in values, scaled sensors and formulas. */
export function usesOf(channels: Record<string, ChannelMeta>, setup: ChannelSetup | null): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (k: string | null | undefined, what: string) => {
    if (!k) return;
    const l = (out[k] ??= []);
    if (!l.includes(what)) l.push(what);
  };
  const lab = (k: string) => channels[k]?.label ?? k;
  if (setup) {
    add(setup.roles.airspeed, 'Fan controller');
    add(setup.roles.aoa, 'Model angle');
    add(setup.sources.dp, lab('airspeed'));
    add(setup.sources.dp, lab('q'));
    add(setup.sources.temp, lab('rho'));
    add(setup.sources.temp, lab('tair'));
    add(setup.sources.pressure, lab('rho'));
    add(setup.sources.humidity, lab('rho'));
    for (const k of Object.values(setup.sources.cells)) for (const o of OUTPUTS.balance) add(k, lab(o));
    for (const [k, sc] of Object.entries(setup.scaled)) add(sc.input, lab(k));
  }
  add('rho', lab('airspeed'));
  const names = byName(channels);
  for (const c of Object.values(channels)) {
    if (c.kind !== 'formula') continue;
    for (const n of namesIn(c.description)) if (names[n] && names[n].key !== c.key) add(names[n].key, c.label);
  }
  return out;
}

/** Labels for a list of channels in a dropdown: the label, with the key where two look alike. */
export function optionText(list: ChannelMeta[]): (c: ChannelMeta) => string {
  const count: Record<string, number> = {};
  for (const c of list) count[c.label] = (count[c.label] ?? 0) + 1;
  return (c) => (count[c.label] > 1 ? `${c.label} (${c.name})` : c.label);
}

export function nodeName(nodes: NodeSummary[], c: ChannelMeta): string {
  const n = nodes.find((x) => x.device_id === c.origin.node);
  return n?.name ?? c.key.split('.')[0];
}

/** "sdp8xx on node Pitot": where a node channel comes from. */
export function sensorText(nodes: NodeSummary[], c: ChannelMeta): string {
  return c.origin.driver ? `${c.origin.driver} on node ${nodeName(nodes, c)}` : c.description;
}

/** A value as the channel shows it (its display unit and decimals), or a dash. */
export function shown(c: ChannelMeta | undefined, v: LiveValue | undefined, extraDigits = 0): string {
  if (!c || !v?.fresh || v.v === null) return '—';
  const t = fmt(v.v * chanUnit(c).factor, c.digits + extraDigits);
  return /^-0([.,]0*)?$/.test(t) ? t.slice(1) : t; // no "-0.000" for a value that rounds to 0
}

/** A key for formulas made from a label: "Pressure tap 1" → pressure_tap_1. */
export function nameFromLabel(label: string): string {
  const s = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return /^[a-z_]/.test(s) ? s : s ? `c_${s}`.slice(0, 64) : '';
}

/** A number written in scientific notation, with the decimal sign of the display settings. */
export function sci(v: number): string {
  const s = v.toExponential(2);
  return useLive.getState().display.decimal === ',' ? s.replace('.', ',') : s;
}

// ---------------------------------------------------------------- appearance
export interface Look {
  label: string;
  name: string;
  digits: number;
  color: string;
  show_unit: string;
}

export const lookOf = (c: ChannelMeta): Look => ({ label: c.label, name: c.name || c.key, digits: c.digits, color: c.color, show_unit: c.show_unit || c.unit });

/** Why a look cannot be saved, or '' (the server checks the same). */
export function lookProblem(l: Look, key: string): string {
  if (!l.label.trim()) return 'Every channel needs a name.';
  if (!nameOk(l.name, key)) return NAME_RULE;
  return '';
}

/** Draft appearance of the channels a dialog shows, by key: what changed, and saving it. */
export function useLooks(initial: Record<string, Look>) {
  const [start] = useState(initial);
  const [looks, setLooks] = useState(initial);
  const patch = (k: string, fields?: (keyof Look)[]) => {
    const out: Partial<Look> = {};
    for (const f of fields ?? (Object.keys(looks[k]) as (keyof Look)[])) {
      if (looks[k][f] !== start[k]?.[f] && looks[k][f] !== '') (out as Record<string, unknown>)[f] = f === 'label' ? looks[k].label.trim() : looks[k][f];
    }
    return out;
  };
  const changed = Object.keys(looks).some((k) => Object.keys(patch(k)).length > 0);
  const problem = Object.entries(looks).map(([k, l]) => lookProblem(l, k)).find(Boolean) ?? '';
  return {
    looks,
    changed,
    problem,
    set: (k: string, p: Partial<Look>) => setLooks((cur) => ({ ...cur, [k]: { ...cur[k], ...p } })),
    /** Saves what changed (of `fields`, else all) of each channel; `as` maps a draft to its key. */
    save: async (fields?: (keyof Look)[], as: Record<string, string> = {}) => {
      for (const k of Object.keys(looks)) {
        const p = patch(k, fields);
        if (Object.keys(p).length) await saveLook(as[k] ?? k, p);
      }
    },
  };
}

export async function saveLook(key: string, body: Partial<Look>): Promise<void> {
  const meta = await api.put('/api/channels/{key}/look', { path: { key }, body });
  setLive((s) => ({ channels: { ...s.channels, [key]: meta } }));
}

// ---------------------------------------------------------------- setup
/** Drafts of a dialog's choices (sources) by name. An untouched choice follows `live` (a change
    made elsewhere shows); a touched one keeps what the person chose and counts as changed only
    against what the dialog showed when it was touched, so Save sends only what was changed here. */
export function useDrafts<K extends string>(live: Record<K, string | null>) {
  const [drafts, setDrafts] = useState<Partial<Record<K, { v: string | null; from: string | null }>>>({});
  const value = (k: K): string | null => (drafts[k] ? drafts[k].v : live[k]);
  const changed = (k: K): boolean => !!drafts[k] && drafts[k].v !== drafts[k].from;
  const keys = Object.keys(live) as K[];
  return {
    value,
    changed,
    any: keys.some(changed),
    set: (k: K, v: string | null) => setDrafts((d) => ({ ...d, [k]: { v, from: d[k] ? d[k].from : live[k] } })),
  };
}

export async function putSource(what: SourceWhat | 'cells', key: string | null | Record<string, string>): Promise<void> {
  setLive({ setup: await api.put('/api/setup/sources/{what}', { path: { what }, body: { key } }) });
}

export async function putRole(role: Role, key: string | null): Promise<void> {
  setLive({ setup: await api.put('/api/setup/roles/{role}', { path: { role }, body: { key } }) });
}

/** The channels and setup a dialog shows, kept current. */
export function useChannelState() {
  const channels = useLive((s) => s.channels);
  const order = useLive((s) => s.channelOrder);
  const setup = useLive((s) => s.setup);
  const nodes = useLive((s) => s.nodes);
  return { channels, order, setup, nodes };
}
