/* The force balance (D65): its setup as the server has it (GET /api/balance, kept current here),
   and what the screens work out from its geometry: which loads the cells can tell apart, the
   sign check's rules and a cell's nominal scale. The server does the real work (the loads, the
   checks when saving, the calibration); these are for drawing and for a draft not saved yet. */
import { create } from 'zustand';
import { api } from '../api/client';
import type { BalanceCell, BalanceInfo, BalanceState, ChannelMeta, BalanceSetup, CellDir, LoadDir, LoadName, LoadState, Point3 } from '../api/models';
import { fmt } from './format';

// ---------------------------------------------------------------- the server's setup
export const useBalance = create<{ info: BalanceInfo | null }>()(() => ({ info: null }));

let loading = 0;
/** Loads the balance's setup and state again (on connect, and when it or its calibration changed). */
export function refreshBalance(): void {
  const n = ++loading;
  void api
    .get('/api/balance')
    .then((info) => n === loading && useBalance.setState({ info }))
    .catch(() => undefined);
}
let soon = 0;
/** The same a moment later, once for a burst (channels appearing, nodes coming online): the
    setup's problems and state follow them. */
export function refreshBalanceSoon(): void {
  window.clearTimeout(soon);
  soon = window.setTimeout(refreshBalance, 500);
}
export const setBalance = (info: BalanceInfo) => {
  loading++; // an answer still on its way is older
  useBalance.setState({ info });
};

/** The balance's channels whose values are nominal now (their load is neither from the matrix
    nor from the cells' measured scales). */
export const nominalChannels = (info: BalanceInfo | null): string[] =>
  info ? LOADS.filter((l) => info.load_states[l] === 'nominal').map((l) => info.channels[l]).filter((k): k is string => !!k) : [];

/** The balance's state in words. */
export const STATE_WORDS: Record<BalanceState, string> = {
  calibrated: 'Calibrated with weights (measured matrix)',
  scales: 'Calibrated with weights (cell scales)',
  nominal: 'Nominal: not calibrated with weights',
  none: 'No forces: a cell has no channel',
};

/** "Fz, Mx, My: calibrated (cell scales) · Fx, Fy, Mz: still nominal" */
export function statesText(loads: LoadName[], states: Partial<Record<LoadName, LoadState>>): string {
  const words: Record<LoadState, string> = { matrix: 'calibrated (measured matrix)', scales: 'calibrated (cell scales)', nominal: 'still nominal' };
  return (['matrix', 'scales', 'nominal'] as LoadState[])
    .map((st) => [loads.filter((l) => states[l] === st), words[st]] as const)
    .filter(([ls]) => ls.length)
    .map(([ls, w]) => `${ls.join(', ')}: ${w}`)
    .join(' · ');
}

/** The channels the balance makes (lift, drag, moment, side, roll, yaw: the measured ones). */
export const useBalanceChannels = (): string[] => {
  const ch = useBalance((s) => s.info?.channels);
  return ch ? LOADS.map((l) => ch[l]).filter((k): k is string => !!k) : [];
};

/** The channel is the balance's, or a formula made from one (C_L, C_m …), through at most a few
    formulas. */
export function fromBalance(key: string, channels: Record<string, ChannelMeta>, balance: string[], depth = 0): boolean {
  if (balance.includes(key)) return true;
  const c = channels[key];
  if (!c || c.kind !== 'formula' || depth > 4) return false;
  // a formula's description is its expression, with channel names
  const byName = new Map(Object.values(channels).map((x) => [x.name, x.key]));
  return (c.description.match(/[A-Za-z_][A-Za-z0-9_.]*/g) ?? []).some((n) => {
    const k = byName.get(n);
    return !!k && k !== key && fromBalance(k, channels, balance, depth + 1);
  });
}

/** Its force values are nominal: from the geometry and the rated output, not calibrated. */
export const NOMINAL_TEXT = 'From the geometry and the cells’ rated output, about ±15 %, until the balance is calibrated with weights.';

// ---------------------------------------------------------------- loads
export const LOADS: LoadName[] = ['Fx', 'Fy', 'Fz', 'Mx', 'My', 'Mz'];
export const LOAD_WORDS: Record<LoadName, string> = {
  Fx: 'force along x (drag)',
  Fy: 'force along y (side force)',
  Fz: 'force along z (lift)',
  Mx: 'moment about x (roll)',
  My: 'moment about y (pitch)',
  Mz: 'moment about z (yaw)',
};
/** One word for each, for small labels. */
export const LOAD_SHORT: Record<LoadName, string> = { Fx: 'drag', Fy: 'side', Fz: 'lift', Mx: 'roll', My: 'pitch', Mz: 'yaw' };
export const loadUnit = (l: LoadName) => (l.startsWith('F') ? 'N' : 'N·m');

const AXES = { x: 0, y: 1, z: 2 } as const;
export type Axis = keyof typeof AXES;
export const axisOf = (d: CellDir): Axis => d[1] as Axis;
export const signOf = (d: CellDir): 1 | -1 => (d[0] === '-' ? -1 : 1);
export const DIRS: CellDir[] = ['+x', '-x', '+y', '-y', '+z', '-z'];
/** "−x" with a real minus sign, for showing. */
export const dirText = (d: string) => d.replace('-', '−');

function unit(d: CellDir): Point3 {
  const e: Point3 = [0, 0, 0];
  e[AXES[axisOf(d)]] = signOf(d);
  return e;
}
const cross = (a: Point3, b: Point3): Point3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** The nominal matrix's column of a cell: its force direction and its moment about O (p in m). */
function column(c: BalanceCell): number[] {
  const e = unit(c.dir);
  const p = c.point.map((v) => v / 1000) as Point3;
  return [...e, ...cross(p, e)];
}

/** The loads the cells reach at all (the rows of the nominal matrix that are not zero). Whether
    they can be told apart the server checks when saving, and says so in words. */
export function reachedLoads(cells: BalanceCell[]): LoadName[] {
  const cols = cells.map(column);
  return LOADS.filter((_, r) => cols.some((col) => Math.abs(col[r]) > 1e-9));
}

// ---------------------------------------------------------------- one cell
/** HX711 counts at the cell's capacity: rated output × 2 × gain × 2²³ (bridge fed from the
    HX711's own supply, ratiometric), as the server's nominal scale. */
export const countsAtCapacity = (c: BalanceCell) => c.rated_mv_v * 1e-3 * 2 * c.gain * 2 ** 23;

/** A change of the reading in counts as kg on the cell (nominal), its sign turned by `invert`. */
export const nominalKg = (c: BalanceCell, counts: number) => ((c.invert ? -counts : counts) / countsAtCapacity(c)) * c.capacity_kg;

// ---------------------------------------------------------------- sign check
export interface SignRule {
  axis: Axis;
  /** the push, short (for the choice of what is pushed now) and in a sentence */
  short: string;
  push: string;
  /** cells (as their place in the list, from 0) that should rise, and that should fall */
  rise: number[];
  fall: number[];
}

/** The push along each axis, and its sign. Along z it is a push towards the base (−z), which is
    easier than lifting: pressing down on a balance standing platform up, pushing up towards the
    ceiling on one hanging from it. */
function pushOf(axis: Axis, mount: BalanceSetup['mount']): [string, string, 1 | -1] {
  if (axis === 'x') return ['Downstream (+x)', 'Push the platform downstream (+x)', 1];
  if (axis === 'y') return ['Towards +y', 'Push the platform towards +y', 1];
  return mount === 'inverted'
    ? ['Up, towards the ceiling (−z)', 'Push the platform up, towards the ceiling it hangs from (−z)', -1]
    : ['Down (−z)', 'Press the platform down (−z)', -1];
}

/** For a push along each axis: the cells along it should rise (or fall, for those pointing the
    other way). Only axes some cell measures along. */
export function signRules(cells: BalanceCell[], mount: BalanceSetup['mount']): SignRule[] {
  const out: SignRule[] = [];
  for (const axis of ['x', 'y', 'z'] as Axis[]) {
    const [short, push, s] = pushOf(axis, mount);
    const rise: number[] = [];
    const fall: number[] = [];
    cells.forEach((c, i) => {
      if (axisOf(c.dir) !== axis) return;
      (signOf(c.dir) * s > 0 ? rise : fall).push(i);
    });
    if (rise.length || fall.length) out.push({ axis, short, push, rise, fall });
  }
  return out;
}

/** "cell 4", "cells 5 and 6", "cells 1, 2 and 3" */
export function cellList(idx: number[]): string {
  const n = idx.map((i) => String(i + 1));
  if (n.length === 1) return `cell ${n[0]}`;
  return `cells ${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
}

/** The rule in one sentence: "Push the platform downstream (+x): cell 4 should rise." */
export function ruleText(r: SignRule): string {
  const parts: string[] = [];
  if (r.rise.length) parts.push(`${cellList(r.rise)} should rise`);
  if (r.fall.length) parts.push(`${cellList(r.fall)} should fall`);
  return `${r.push}: ${parts.join(', ')}.`;
}

// ---------------------------------------------------------------- calibration loads
export const LOAD_DIRS: [LoadDir, string][] = [
  ['down', 'Weight (down)'],
  ['+x', 'Pull downstream (+x)'],
  ['-x', 'Pull upstream (−x)'],
  ['+y', 'Pull towards +y'],
  ['-y', 'Pull towards −y'],
];
export const loadDirText = (d: LoadDir) => LOAD_DIRS.find(([k]) => k === d)?.[1] ?? d;

/** "(−80, 0, 120) mm" */
export const pointText = (p: Point3) => `(${p.map((v) => fmt(v, Math.abs(v - Math.round(v)) < 0.05 ? 0 : 1)).join(', ')}) mm`;

export const samePoint = (a: Point3, b: Point3) => a.every((v, i) => Math.abs(v - b[i]) < 0.05);

/** The setup's content in a fixed order, for comparing a draft with the saved one (the server's
    JSON may list the fields in another order). */
export const setupKey = (s: BalanceSetup) =>
  JSON.stringify([
    s.preset,
    s.name,
    s.mount,
    s.model_point,
    s.cells.map((c) => [c.id, c.label, c.channel, c.dir, c.point, c.capacity_kg, c.rated_mv_v, c.gain, c.invert]),
  ]);
