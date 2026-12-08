/* Sequences (D63, docs/spec/sequences.md): what the screens need around the program the server
   returns. The server parses, checks and formats the code; nothing here reads the language
   itself. These helpers name the outputs for the pickers, walk and change the program tree the
   block editor edits, and format what the screens show. */
import { api, errorMessage } from '../api/client';
import type { CheckResult, LoopRange, OutputInfo, Problem, Program, Run, SequenceEnded, SequenceStatus, Stmt } from '../api/models';
import { create } from 'zustand';
import { onEvent, useLive } from '../store/live';
import { toast } from '../ui/overlay-store';


const fail = (e: unknown) => toast(errorMessage(e), 'err');

// ---------------------------------------------------------------- running
export function pauseSequence(paused: boolean): void {
  void api.post('/api/sequences/pause', { body: { paused } }).catch(fail);
}

export function skipWait(): void {
  void api.post('/api/sequences/skip-wait').catch(fail);
}

/** Ends the sequence as stopped; the fan turns off and "at end" runs. */
export function stopSequence(): void {
  void api.post('/api/sequences/stop').then(() => toast('Sequence stopped: fan off'), fail);
}

/** How the last sequence ended on this server (event sequence.ended), for the running view and
    the Tunnel screen; cleared when the next one starts. `at`: browser time it arrived. */
export const useLastEnd = create<{ ended: (SequenceEnded & { at: number }) | null }>()(() => ({ ended: null }));
onEvent('sequence.ended', (d) => useLastEnd.setState({ ended: { ...(d as unknown as SequenceEnded), at: Date.now() } }));
onEvent('sequence.started', () => useLastEnd.setState({ ended: null }));

/** True when `run` is the run the running sequence records into (it ends with the sequence). */
export const isSequenceRun = (run: Run | null, seq: SequenceStatus | null): boolean =>
  !!run && !!seq && (seq.run_id != null ? run.id === seq.run_id : run.meta?.sequence === seq.name);

/** Share of the sequence done, 0–1. */
export const progressOf = (s: SequenceStatus): number => {
  const tot = s.elapsed_s + s.left_s;
  return tot > 0 ? Math.min(1, Math.max(0, s.elapsed_s / tot)) : 0;
};

/** The server's check of code or of a program tree: canonical code, tree, problems, plan. */
export const checkSequence = (body: { code: string } | { program: Program }): Promise<CheckResult> =>
  api.post('/api/sequences/check', { body: body as { code?: string; program?: Record<string, unknown> } });

// ---------------------------------------------------------------- formatting
/** A number as written in a block: no trailing zeros, a real minus sign. */
export function num(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '–';
  const s = String(Number(Number(n).toFixed(6)));
  const d = useLive.getState().display.decimal;
  return (d === ',' ? s.replace('.', ',') : s).replace('-', '−');
}

/** "6 min 41 s", "45 s", "1 h 5 min". */
export function durText(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s)) return '–';
  s = Math.round(s);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return r ? `${m} min ${r} s` : `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** m:ss */
export function clock(s: number): string {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** A value with its unit: 12° but 10 m/s. */
export const withUnit = (v: string, u: string | null | undefined): string => (!u ? v : u === '°' || u === 'deg' ? `${v}°` : `${v} ${u}`);

/** A condition as people read it: ≤ ≥ ≠, "and", "or". Only the operators change. */
export function condText(c: string | null | undefined): string {
  if (!c) return '…';
  return c
    .replace(/\s*~=\s*/g, ' ≠ ')
    .replace(/\s*<=\s*/g, ' ≤ ')
    .replace(/\s*>=\s*/g, ' ≥ ')
    .replace(/\s*==\s*/g, ' = ')
    .replace(/\s*&&\s*/g, ' and ')
    .replace(/\s*\|\|\s*/g, ' or ');
}

/** The values a loop runs through (at most 1001, which is already too many). */
export function rangeValues(r: LoopRange): number[] {
  if (r.kind === 'list') return r.values;
  const out: number[] = [];
  if (!(r.step !== 0) || !Number.isFinite(r.from) || !Number.isFinite(r.to)) return out;
  if ((r.to - r.from) / r.step < 0) return out;
  for (let i = 0; out.length <= 1000; i++) {
    const v = r.from + i * r.step;
    if (r.step > 0 ? v > r.to + 1e-9 : v < r.to - 1e-9) break;
    out.push(Number(v.toFixed(9)));
  }
  return out;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------- outputs
export type OutKind = 'speed' | 'level' | 'angle' | 'switch' | 'light' | 'value';

/** An output as the pickers show it (spec "Outputs"): its name in the language, what it is,
    its limits. The server checks the names; these follow the same rule. */
export interface SeqOutput {
  name: string;
  /** the node output's key (a light's brightness), or null for the tunnel's own */
  key: string | null;
  label: string;
  desc: string;
  /** "Tunnel" or the node's name */
  group: string;
  node: string | null;
  /** the node's name, for messages ("Smoke node online") */
  nodeName: string | null;
  online: boolean;
  kind: OutKind;
  unit: string;
  min: number | null;
  max: number | null;
  /** a sensible ramp rate per second, as the "at a rate" default */
  rate: number;
  /** cannot be chosen (e.g. no output has the AoA role), and why */
  missing?: string;
}

export const COLOURS: Record<string, string> = {
  red: '#ff3b30',
  orange: '#ff9500',
  yellow: '#ffd60a',
  green: '#34c759',
  cyan: '#32d2f5',
  blue: '#0a84ff',
  purple: '#af52de',
  magenta: '#ff2d92',
  white: '#ffffff',
};

const kindOf = (o: OutputInfo): OutKind => (o.kind === 'switch' ? 'switch' : o.kind === 'angle' ? 'angle' : o.kind === 'level' ? 'level' : 'value');

const LABEL: Record<OutKind, string> = { speed: 'Airspeed', level: 'Level', angle: 'Servo', switch: 'Switch', light: 'Light', value: 'Output' };

const DESC: Record<OutKind, string> = {
  speed: 'The fan controller holds this airspeed',
  level: 'Level (0 to 100 %)',
  angle: 'Servo angle',
  switch: 'Switch: on or off',
  light: 'RGB light: brightness and colour',
  value: 'A value',
};

/** The tunnel's outputs and every node output, named as the language names them. */
export function seqOutputs(outputs: OutputInfo[], roles: Record<string, string>, maxAirspeed: number): SeqOutput[] {
  const aoaKey = roles.aoa ?? Object.entries(roles).find(([, r]) => r === 'aoa')?.[0];
  const aoaOut = outputs.find((o) => o.key === aoaKey || o.roles?.includes('aoa'));
  const list: SeqOutput[] = [
    { name: 'airspeed', key: null, label: 'Airspeed', desc: DESC.speed, group: 'Tunnel', node: null, nodeName: null, online: true, kind: 'speed', unit: 'm/s', min: 0, max: maxAirspeed, rate: 1 },
    { name: 'fan', key: null, label: 'Fan power', desc: 'Fan power by hand, without airspeed control', group: 'Tunnel', node: null, nodeName: null, online: true, kind: 'level', unit: '%', min: 0, max: 100, rate: 5 },
    aoaOut
      ? {
          name: 'aoa',
          key: aoaOut.key,
          label: 'Angle of attack',
          desc: `The AoA servo (${aoaOut.node_name} · ${aoaOut.component}.${aoaOut.channel})`,
          group: 'Tunnel',
          node: aoaOut.node,
          nodeName: aoaOut.node_name,
          online: aoaOut.online,
          kind: 'angle',
          unit: '°',
          min: aoaOut.min,
          max: aoaOut.max,
          rate: 10,
        }
      : { name: 'aoa', key: null, label: 'Angle of attack', desc: 'No output moves the model yet', group: 'Tunnel', node: null, nodeName: null, online: false, kind: 'angle', unit: '°', min: null, max: null, rate: 10, missing: 'No output has the AoA role: choose one on the Nodes screen.' },
  ];
  // one entry per light (rgb_led), else one per output
  type Entry = { o: OutputInfo; light: boolean; base: string; parts: number };
  const groups = new Map<string, OutputInfo[]>();
  for (const o of outputs) {
    if (aoaOut && o.key === aoaOut.key) continue; // named aoa, in the tunnel's group
    const g = `${o.node}|${o.component}`;
    groups.set(g, [...(groups.get(g) ?? []), o]);
  }
  const entries: Entry[] = [];
  for (const os of groups.values()) {
    if (os[0].driver === 'rgb_led') {
      const lvl = os.find((o) => o.channel === 'level') ?? os[0];
      entries.push({ o: lvl, light: true, base: lvl.component, parts: 1 });
    } else for (const o of os) entries.push({ o, light: false, base: os.length === 1 ? o.component : `${o.component}.${o.channel}`, parts: os.length });
  }
  const nodesOf = new Map<string, Set<string>>();
  for (const e of entries) nodesOf.set(e.base, (nodesOf.get(e.base) ?? new Set()).add(e.o.node));
  for (const e of entries) {
    const alias = e.o.key.split('.')[0];
    const name = (nodesOf.get(e.base)?.size ?? 0) > 1 ? `${alias}.${e.base}` : e.base;
    const kind: OutKind = e.light ? 'light' : kindOf(e.o);
    list.push({
      name,
      key: e.o.key,
      label: LABEL[kind],
      desc: kind === 'angle' && e.o.channel ? `${DESC.angle} (${e.o.component}.${e.o.channel})` : DESC[kind],
      group: e.o.node_name,
      node: e.o.node,
      nodeName: e.o.node_name,
      online: e.o.online,
      kind,
      unit: kind === 'light' ? '%' : e.o.unit || (kind === 'angle' ? '°' : ''),
      min: kind === 'light' ? 0 : e.o.min,
      max: kind === 'light' ? 100 : e.o.max,
      rate: kind === 'angle' ? 10 : 5,
    });
  }
  return list;
}

export const canRamp = (o: SeqOutput | undefined) => !o || !['switch', 'light'].includes(o.kind);

/** The output a block names: by its name, or its full name when the name is shortened. */
export const findOutput = (list: SeqOutput[], name: string): SeqOutput | undefined => list.find((o) => o.name === name);

/** What an output's limits read as in a picker. */
export function rangeText(o: SeqOutput): string {
  if (o.missing) return 'not set up';
  if (o.kind === 'switch') return 'on or off';
  if (o.kind === 'light') return 'brightness, colour';
  if (o.min === null || o.max === null) return o.unit;
  return `${num(o.min)} to ${withUnit(num(o.max), o.unit)}`;
}

/** A light's value as text in the language: "off", "80", "cyan 80". */
export interface LightValue {
  on: boolean;
  colour: string | null;
  level: number | null;
}

/** Reads the light values the block editor writes; anything else stays text. */
export function lightOf(v: string): LightValue | null {
  const t = v.trim();
  if (t === 'off' || t === '0') return { on: false, colour: null, level: 0 };
  if (t === 'on') return { on: true, colour: null, level: null };
  const m = /^(?:([a-z]+)\s*)?(\d+(?:\.\d+)?)?$/.exec(t);
  if (!m || (!m[1] && !m[2]) || (m[1] && !COLOURS[m[1]])) return null;
  return { on: true, colour: m[1] ?? null, level: m[2] !== undefined ? Number(m[2]) : null };
}

export const lightText = (l: LightValue): string => (!l.on ? 'off' : [l.colour, l.level !== null ? String(l.level) : null].filter(Boolean).join(' ') || 'on');

// ---------------------------------------------------------------- the program tree
/** Where a list of blocks sits: the program, "at end", or inside a block (`id#0` a loop's body,
    `id#k` an if's k-th branch, `id#e` its else). */
export type ListRef = string;

export interface Found {
  s: Stmt;
  list: Stmt[];
  index: number;
  ref: ListRef;
}

/** Every list inside a statement, with its ref. */
export function innerLists(s: Stmt): [ListRef, Stmt[]][] {
  if (s.t === 'if') {
    const out: [ListRef, Stmt[]][] = s.branches.map((b, k) => [`${s.id}#${k}`, b.body]);
    if (s.else) out.push([`${s.id}#e`, s.else]);
    return out;
  }
  if (s.t === 'for' || s.t === 'while' || s.t === 'repeat') return [[`${s.id}#0`, s.body]];
  return [];
}

export function findStmt(p: Program, id: string): Found | null {
  const go = (list: Stmt[], ref: ListRef): Found | null => {
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (s.id === id) return { s, list, index: i, ref };
      for (const [r, l] of innerLists(s)) {
        const f = go(l, r);
        if (f) return f;
      }
    }
    return null;
  };
  return go(p.body, 'root') ?? go(p.at_end, 'atend');
}

export function getList(p: Program, ref: ListRef): Stmt[] | null {
  if (ref === 'root') return p.body;
  if (ref === 'atend') return p.at_end;
  const [id, br] = ref.split('#');
  const f = findStmt(p, id);
  if (!f) return null;
  return innerLists(f.s).find(([r]) => r === `${id}#${br}`)?.[1] ?? null;
}

export function eachStmt(list: Stmt[], fn: (s: Stmt) => void): void {
  for (const s of list) {
    fn(s);
    for (const [, l] of innerLists(s)) eachStmt(l, fn);
  }
}

/** The loops around a statement, outermost first. */
export function loopsAround(p: Program, id: string): Stmt[] {
  const path: Stmt[] = [];
  const go = (list: Stmt[]): boolean => {
    for (const s of list) {
      if (s.id === id) return true;
      path.push(s);
      for (const [, l] of innerLists(s)) if (go(l)) return true;
      path.pop();
    }
    return false;
  };
  go(p.body);
  return path.filter((s) => s.t === 'for' || s.t === 'repeat' || s.t === 'while');
}

let idCounter = 0;
/** A new id for a block made here (the server keeps it). */
export const newId = (): string => `n${Date.now().toString(36)}${(idCounter++).toString(36)}`;

/** A copy with new ids, for Duplicate. */
export function withNewIds<T extends Stmt>(s: T): T {
  const c = structuredClone(s);
  const re = (x: Stmt) => {
    x.id = newId();
    for (const [, l] of innerLists(x)) l.forEach(re);
  };
  re(c);
  return c;
}

/** Words in an expression that look like names (letters, digits, _ and .). For display only. */
export const namesIn = (expr: string): string[] => expr.match(/[A-Za-z_][\w.]*/g) ?? [];

/** The unit a loop variable's values have, from the outputs it is set to inside the loop. */
export function loopUnit(s: Stmt, outs: SeqOutput[]): string {
  if (s.t !== 'for') return '';
  let u = '';
  eachStmt(s.body, (x) => {
    if (u || x.t !== 'set') return;
    const o = findOutput(outs, x.out);
    if (o && o.unit && namesIn(x.value).includes(s.var)) u = o.unit;
  });
  return u;
}

/** Problems by the statement they are about. */
export function problemsById(problems: Problem[]): Map<string, Problem[]> {
  const m = new Map<string, Problem[]>();
  for (const p of problems) if (p.id) m.set(p.id, [...(m.get(p.id) ?? []), p]);
  return m;
}

/** A problem's message without a leading "Line 3: ". */
export const problemText = (p: Problem): string => p.message.replace(/^Line \d+:\s*/, '');


