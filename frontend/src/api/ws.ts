/* WebSocket messages of /api/ui/ws (backend ui_hub.py, spec backend §10). Hand-written. */
import type { ChannelMeta, ChannelSetup, Constants, ControlState, ControllerSettings, Display, Job, LiveValue, NodeSummary, PinInfo, Run, SequenceStatus, SystemFlags } from './models';

export interface SnapshotMsg {
  t: 'snapshot';
  server_time: number;
  mode: string;
  simulated: boolean;
  channels: ChannelMeta[];
  values: Record<string, LiveValue>;
  control: ControlState;
  controller: ControllerSettings;
  nodes: NodeSummary[];
  run: Run | null;
  sequence: SequenceStatus | null;
  constants: Constants;
  setup: ChannelSetup;
  admin_remaining: number;
  pin: PinInfo;
  display: Display;
  system: SystemFlags;
  /** backend version and BUILD_INFO (commit): the page reloads when it changes */
  version: Record<string, unknown>;
  /** the backend's jobs (a restarted backend has none of the earlier ones) */
  jobs: Job[];
  /** the question after a press of the Pi's power button (event power.button the same) */
  power_button: { open: boolean; left_s: number; refused: string | null };
}

/** 10 Hz. `nodes`, `run` and `system` only on every 10th frame; `admin_remaining` is null on the others. */
export interface StateMsg {
  t: 'state';
  server_time: number;
  values: Record<string, LiveValue>;
  control: ControlState;
  sequence: SequenceStatus | null;
  nodes?: NodeSummary[];
  run?: Run | null;
  system?: SystemFlags;
  admin_remaining: number | null;
}

/** [t_us, value, status] */
export type WsSample = [number, number | null, number];

export interface SamplesMsg {
  t: 'samples';
  ch: Record<string, WsSample[]>;
}

export interface EventMsg {
  t: 'event';
  kind: string;
  data: Record<string, unknown>;
}

export interface PongMsg {
  t: 'pong';
  server_time: number;
}

export type ServerMsg = SnapshotMsg | StateMsg | SamplesMsg | EventMsg | PongMsg;

export type ClientMsg =
  | { t: 'subscribe'; channels: string[] }
  | { t: 'stop' }
  | { t: 'target'; axis: 'airspeed' | 'fan'; value: number }
  | { t: 'ping' };
