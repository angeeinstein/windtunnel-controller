/* The single live-state store, fed by the UI WebSocket (connection.ts). On (re)connect the
   snapshot replaces everything; `state` frames update it at 10 Hz. */
import { create } from 'zustand';
import type { ChannelMeta, ChannelSetup, Constants, ControlState, ControllerSettings, Display, Job, LiveValue, NodeSummary, PinInfo, Run, SequenceStatus, SystemFlags } from '../api/models';

export type ConnState = 'connecting' | 'open' | 'closed';

export interface LiveState {
  conn: ConnState;
  /** Browser time (ms) of the last change of `conn`. */
  connSince: number;
  /** True once the first snapshot arrived (before that the screens show a loading state). */
  ready: boolean;
  /** server clock minus browser clock, in ms */
  clockOffset: number;
  mode: string;
  simulated: boolean;
  channels: Record<string, ChannelMeta>;
  channelOrder: string[];
  values: Record<string, LiveValue>;
  control: ControlState | null;
  controller: ControllerSettings | null;
  nodes: NodeSummary[];
  run: Run | null;
  sequence: SequenceStatus | null;
  constants: Constants | null;
  /** which channels feed the built-in values, what the tunnel uses, the scaled sensors (D60) */
  setup: ChannelSetup | null;
  display: Display;
  system: SystemFlags | null;
  /** Browser time (ms) until which the admin unlock is valid. */
  adminUntil: number;
  pin: PinInfo | null;
  jobs: Record<string, Job>;
  /** Bumped when runs change (events), so lists reload. */
  runsVersion: number;
  /** goes up when an output, its role or its place on the Tunnel screen changed (outputs.changed) */
  outputsVersion: number;
  /** the question after a press of the Pi's power button: open, until (browser ms); refused: why
      a shutdown by the button did not happen (an update running), for a few seconds */
  powerButton: { open: boolean; until: number; refused: string | null; refusedAt: number };
}

export const DEFAULT_DISPLAY: Display = { theme: 'auto', vunit: 'm/s', decimal: '.' };

export const useLive = create<LiveState>()(() => ({
  conn: 'connecting',
  connSince: Date.now(),
  ready: false,
  clockOffset: 0,
  mode: '',
  simulated: false,
  channels: {},
  channelOrder: [],
  values: {},
  control: null,
  controller: null,
  nodes: [],
  run: null,
  sequence: null,
  constants: null,
  setup: null,
  display: DEFAULT_DISPLAY,
  system: null,
  adminUntil: 0,
  pin: null,
  jobs: {},
  runsVersion: 0,
  outputsVersion: 0,
  powerButton: { open: false, until: 0, refused: null, refusedAt: 0 },
}));

export const live = () => useLive.getState();

/** The power button's question from the backend's answer: `left_s` as a time on this browser's clock. */
export const powerButtonState = (r: PowerButtonMsg) => ({
  open: r.open,
  until: Date.now() + r.left_s * 1000,
  refused: r.refused ?? null,
  // when this message brought the refusal: each one is shown once, also with the same reason
  refusedAt: r.refused ? Date.now() : 0,
});
export interface PowerButtonMsg {
  open: boolean;
  left_s: number;
  refused?: string | null;
}
export const setLive = (p: Partial<LiveState> | ((s: LiveState) => Partial<LiveState>)) => useLive.setState(p);

/** The newest job of these kinds, by its start time (not by object order: JavaScript lists
    all-digit keys such as the job id "12345678" first). */
export function newestJob(jobs: Record<string, Job>, kinds: string[]): Job | null {
  let best: Job | null = null;
  for (const j of Object.values(jobs)) if (kinds.includes(j.kind) && (!best || j.started > best.started)) best = j;
  return best;
}

export function setConn(conn: ConnState): void {
  const cur = useLive.getState().conn;
  if (cur === conn) return;
  // connSince marks the change between connected and not connected (for the banner delay)
  if ((cur === 'open') !== (conn === 'open')) useLive.setState({ conn, connSince: Date.now() });
  else useLive.setState({ conn });
}

/** Server time now, in seconds (Unix). */
export function serverNow(): number {
  return (Date.now() + useLive.getState().clockOffset) / 1000;
}

export function isAdmin(s: LiveState = useLive.getState()): boolean {
  return s.adminUntil > Date.now();
}

export function setChannels(list: ChannelMeta[]): void {
  const channels: Record<string, ChannelMeta> = {};
  for (const c of list) channels[c.key] = c;
  setLive({ channels, channelOrder: list.map((c) => c.key) });
}

// ---------------------------------------------------------------- events
type EventFn = (data: Record<string, unknown>, kind: string) => void;
const eventSubs = new Map<string, Set<EventFn>>();

/** Subscribe to WebSocket events by kind ('*' for all). Returns the unsubscribe function. */
export function onEvent(kind: string, fn: EventFn): () => void {
  let set = eventSubs.get(kind);
  if (!set) eventSubs.set(kind, (set = new Set()));
  set.add(fn);
  return () => set.delete(fn);
}

export function emitEvent(kind: string, data: Record<string, unknown>): void {
  eventSubs.get(kind)?.forEach((f) => f(data, kind));
  eventSubs.get('*')?.forEach((f) => f(data, kind));
}

/** Counts STOPs sent from this page: a start still on its way (e.g. waiting for its target to be
    stored) checks it was not overtaken by a STOP before it sends the start itself. */
let stops = 0;
export const noteStop = (): void => {
  stops++;
};
export const stopsSoFar = (): number => stops;
