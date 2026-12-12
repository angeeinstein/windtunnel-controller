/* Response shapes of the backend. The OpenAPI schema (schema.d.ts, generated) types the
   requests; the backend returns plain dicts, so the responses are written down here from
   backend/windtunnel/*.py. Times are Unix microseconds, values SI. */
import type { components } from './schema';

export type ChannelKind = 'node' | 'derived' | 'scaled' | 'formula' | 'system';

export interface ChannelMeta {
  /** identifies it for good (recordings, uses, formulas refer to it) */
  key: string;
  /** what formulas call it; can change (D60) */
  name: string;
  label: string;
  unit: string;
  /** shown in this unit (same quantity), with this factor; show_units: the choices */
  show_unit: string;
  show_factor: number;
  show_units: string[];
  digits: number;
  kind: ChannelKind;
  group: string;
  origin: { node?: string; component?: string; channel?: string; driver?: string };
  color: string;
  description: string;
  max_age_ms: number;
}

export interface Stats {
  n: number;
  mean: number | null;
  sd: number | null;
  min: number | null;
  max: number | null;
  rate: number;
}

/** Channel status codes (backend channels.St). */
export const St = {
  OK: 0,
  SIMULATED: 1,
  TIMEOUT: 2,
  SENSOR_ERROR: 3,
  OUT_OF_RANGE: 4,
  SATURATED: 5,
  STALE: 6,
  NOT_COMPUTABLE: 7,
} as const;

export interface LiveValue {
  v: number | null;
  st: number | null;
  t: number | null;
  fresh: boolean;
  stats: Stats | null;
}

export type ControllerStateName =
  | 'stopped'
  | 'manual'
  | 'ramping'
  | 'settling'
  | 'steady'
  | 'at_fan_limit'
  | 'signal_lost';

export interface Alarm {
  code: string;
  message: string;
  t: number;
}

export interface ControlState {
  mode: 'stopped' | 'manual' | 'airspeed';
  target: number;
  manual: number;
  output: number;
  setpoint: number | null;
  state: ControllerStateName;
  steady_for: number;
  alarm: Alarm | null;
  max_airspeed: number;
  ramp: number;
  sequence: string | null;
  started_at: number | null;
  /** Set while still-air readings are taken (zero, tare): the fan cannot start. */
  hold: string | null;
  /** Why the fan can't start: no output chosen for it, its node offline or not set up safely
      (D70), in plain words; null: it can. */
  fan_problem: string | null;
}

/** The controller's structure (D62): a PI, or a PI with a Smith predictor (a model of the tunnel
    that makes up for its dead time). */
export type ControllerStructure = 'pi' | 'smith';

export interface ControllerSettings {
  /** used for all speeds while gain_table is empty */
  kp: number;
  ki: number;
  feedforward: boolean;
  ramp: number;
  max_airspeed: number;
  tolerance: number;
  integ_band: number;
  slew_up: number;
  operator_timeout_s: number;
  structure: ControllerStructure;
  /** [airspeed m/s, Kp, Ki] sorted by airspeed: Kp and Ki interpolated at the setpoint, held flat
      beyond the ends; empty: kp and ki for all speeds */
  gain_table: [number, number, number][];
  /** the tunnel model of the Smith predictor (no points: none) */
  model: TunnelModel;
  /** `created` (µs) of the tuning report these settings came from, or null */
  tuned: number | null;
}

/** [airspeed m/s, gain m/s per %, dead time s, time constant s] per operating point */
export interface TunnelModel {
  points: [number, number, number, number][];
}

/** An output on a node (backend outputs.py, D57): kind decides the control (switch: on/off;
    level: 0-100 %, e.g. a dimmable LED; angle: a servo in degrees; value: a plain number). value:
    what was set here; the node's own report is the live channel `<key>_cmd`. */
export interface OutputInfo {
  key: string;
  node: string;
  node_name: string;
  component: string;
  channel: string;
  driver: string;
  /** hue and sat: the colour of RGB LEDs (driver rgb_led), shown with its level as one light */
  kind: 'switch' | 'level' | 'hue' | 'sat' | 'angle' | 'value' | 'motor';
  unit: string;
  min: number | null;
  max: number | null;
  online: boolean;
  value: number | null;
  reported: number | null;
  roles: string[];
  /** a control on the Tunnel screen too (chosen in Configure) */
  dashboard: boolean;
  /** a servo output that drives a motor controller (ESC): set in % throttle up to `max`, which
      is 0 % at the servo's lowest angle and 100 % at its highest; null for any other output */
  motor?: { max: number; min_deg: number; max_deg: number } | null;
  /** a motor's failsafe brings it to 0 % (and the node does not slow it down): only then can it
      be run above 0 % */
  failsafe_ok?: boolean | null;
  /** why a motor can't run (its failsafe, its rate limit, its node offline or not running its setup), in plain words */
  failsafe_note?: string | null;
  /** an output that can drive the fan (pwm_out, gp8403, D70): why it can't now (its failsafe, its
      value after start, its fade, its node), or null when it can; undefined for other outputs */
  fan_note?: string | null;
  /** how fast the node lets it move by itself, per s (a servo's rate limit; a motor's in %/s), or null */
  rate?: number | null;
}

/** A component as a configuration holds it (a template's, or a draft without pins). */
export interface ConfigComponent {
  id: string;
  driver: string;
  pins: Record<string, number>;
  params?: Record<string, unknown>;
  uses?: Record<string, string>;
  failsafe?: Record<string, unknown>;
}

export interface NodeComponent {
  id: string;
  driver: string;
  pins?: Record<string, number>;
  params?: Record<string, unknown>;
  uses?: Record<string, string>;
  failsafe?: Record<string, unknown>;
  channels: string[];
  actions: string[];
  status: string;
  /** what went wrong, in the node's words, while status is "error" */
  error?: string | null;
  /** something to know that is not a fault, e.g. "BMP280: no humidity sensor" */
  note?: string | null;
}

/** What a node's chip allows (firmware core/board.cpp, hello hw.pins): the GPIOs each pin role may
    use, and remarks ("is a strapping pin; …") with the pins they are about. */
export interface PinMap {
  input: number[];
  output: number[];
  io: number[];
  analog: number[];
  notes: { pins: number[]; text: string }[];
}

export interface NodeSummary {
  device_id: string;
  name: string;
  alias: string | null;
  template?: string | null;
  adopted: boolean;
  online: boolean;
  fw: string | null;
  /** the chip the node reported when it last connected (esp32, esp32s3, …) */
  chip?: string | null;
  /** the pins its chip allows per role, and remarks about some (firmware 1.0.5 on; null before) */
  pins?: PinMap | null;
  ip?: string | null;
  rssi?: number | null;
  uptime_s?: number | null;
  /** the running firmware: "pending_verify" until it has stayed connected for 45 s, then "valid" */
  fw_state?: string | null;
  time_synced?: boolean | null;
  simulated: boolean;
  components: NodeComponent[];
  config?: { schema?: number; batch_ms?: number; components?: unknown[] } | null;
  /** a template's components waiting for their pins (adopted from a template for another chip) */
  draft?: { title: string; components: ConfigComponent[] } | null;
  last_seen?: number | null;
  ota?: { percent: number | null; state: string } | null;
  /** the node rejected its stored config (it keeps running the previous one) */
  config_error?: string | null;
  /** what the node remarked when it took its configuration (it runs it all the same), e.g. a
      component on the status LED's pin; field "pins.<name>" for a pin */
  config_warnings?: { component: string | null; field: string; msg: string }[];
  /** the node crashed (3 times) or lost power (brownout, 5 times) in a row soon after starting
      and started without its config; `reason` is the firmware's sentence, e.g. "3 crashes in a
      row (panic)" or "the node lost power 5 times in a row soon after starting (brownout)";
      `brownouts` is missing from firmware before 1.0.3 */
  safe_mode?: { reason: string; crashes: number; brownouts?: number } | null;
  drops?: number;
}

/** An airfoil's section shape, for drawings (backend library.check_shape): a NACA 4- or 5-digit
    code, or coordinates in chord fractions; {} when none is set. */
export type SectionShape = { kind: 'naca'; code: string } | { kind: 'points'; name?: string; points: [number, number][] } | Record<string, never>;

export type ModelKind = 'airfoil' | 'other';

/** The dimensions that describe a model (lengths in m, area in m²). An airfoil: chord, span and
    the rod's distance from the leading edge (pivot). Another model: reference area, reference
    length (as `chord`) and the moment reference point's distance behind the mount (ref_offset). */
export interface ModelDims {
  kind: ModelKind;
  name: string;
  shape: SectionShape;
  chord: number;
  span: number;
  pivot: number;
  area: number;
  ref_offset: number;
}

/** The model in the test section (backend derive.py DEFAULT_CONSTANTS, D50, D51). */
export interface Constants extends Omit<ModelDims, 'name'> {
  model: string;
  /** its number in the model library; "" when the values are its own */
  model_tag: string;
  aoa: number;
  p_amb: number;
  /** the air temperature (°C) used while no sensor is chosen or it reports nothing plausible (D62) */
  t_air: number;
  /** a different model was mounted since the balance was last zeroed: tare (D51) */
  tare_needed?: boolean;
}

/** Channel setup (D60; backend derive.py): which channels feed the built-in values, what the
    tunnel uses, and the scaled sensors. */
export interface ChannelSetup {
  /** dp: pitot pressure; temp, pressure: air temperature and ambient pressure (null: the typed-in
      value); humidity (null: dry air). The balance's cells are in its own setup (BalanceSetup). */
  sources: { dp: string | null; temp: string | null; pressure: string | null; humidity: string | null };
  /** airspeed: what the fan controller holds; aoa: the measured model angle */
  roles: { airspeed: string | null; aoa: string | null };
  /** key → (input − x0) · k, in unit */
  scaled: Record<string, { input: string; x0: number; k: number; unit: string }>;
  /** the airspeed calibration was made with another sensor than the one chosen now: calibrate
      again (the balance's: BalanceInfo.calibration_mismatch) */
  recalibrate: { airspeed: boolean };
}

/** A model in the library (backend library.py): `tag` is the number written on it. */
export interface LibModel extends ModelDims {
  id: number;
  tag: string;
  note: string;
}

export interface ModelsResponse {
  models: LibModel[];
  next_tag: string;
}

export interface Run {
  id: number;
  name: string;
  notes: string;
  t0: number;
  t1: number | null;
  keep: boolean;
  /** sequence: a sequence's run; tuning: the controller tuning's (its length) */
  meta: { constants?: Partial<Constants>; sequence?: string; tuning?: string };
}

// ---------------------------------------------------------------- sequences (D63)
/* A sequence is a small program (docs/spec/sequences.md). The server parses, checks, formats
   and runs it (backend sequence_lang.py); the screens show and edit the program tree it returns. */

export type TimeUnit = 's' | 'min';

interface StmtBase {
  /** kept by the block editor, so a selection survives a round trip; the server makes new ones where missing */
  id: string;
  /** the line in the canonical code */
  line?: number;
  /** a trailing comment, or null */
  note?: string | null;
}

export interface SetStmt extends StmtBase {
  t: 'set';
  out: string;
  /** an expression, or "on" / "off" / "cyan 80" */
  value: string;
  mode: 'step' | 'over' | 'rate';
  dur?: number | null;
  dur_unit?: TimeUnit | null;
  rate?: number | null;
  rate_unit?: string | null;
}

export interface WaitStmt extends StmtBase {
  t: 'wait';
  kind: 'time' | 'steady' | 'until';
  n?: number | null;
  unit?: TimeUnit | null;
  cond?: string | null;
  max?: number | null;
  max_unit?: TimeUnit | null;
}

export interface CaptureStmt extends StmtBase {
  t: 'capture';
  n: number;
  unit: TimeUnit;
  table: string;
}

export interface TextStmt extends StmtBase {
  t: 'mark' | 'stop' | 'note';
  text: string;
}

export type LoopRange = { kind: 'list'; values: number[] } | { kind: 'range'; from: number; step: number; to: number };

export interface ForStmt extends StmtBase {
  t: 'for';
  var: string;
  range: LoopRange;
  body: Stmt[];
}

export interface RepeatStmt extends StmtBase {
  t: 'repeat';
  n: number;
  body: Stmt[];
}

export interface WhileStmt extends StmtBase {
  t: 'while';
  cond: string;
  max: number | null;
  max_unit: 'times' | TimeUnit;
  body: Stmt[];
}

export interface IfStmt extends StmtBase {
  t: 'if';
  branches: { cond: string; body: Stmt[] }[];
  else: Stmt[] | null;
}

export type Stmt = SetStmt | WaitStmt | CaptureStmt | TextStmt | ForStmt | RepeatStmt | WhileStmt | IfStmt;

export interface Program {
  body: Stmt[];
  at_end: Stmt[];
  /** comments after the at end block, when there are any (kept as they are) */
  after?: Stmt[];
}

export interface Problem {
  line: number | null;
  /** the statement it is about, when the code could be read that far */
  id: string | null;
  severity: 'error' | 'warning';
  message: string;
  /** the word or value it is about, as written in the code */
  token: string | null;
  /** the code cannot be read there: the program tree is incomplete */
  syntax: boolean;
}

export interface PlanSpan {
  t0: number;
  t1: number;
  from: number | null;
  to: number | null;
  kind: 'step' | 'ramp' | 'hold' | 'estimate';
  /** the statement that makes the change */
  id: string | null;
}

export interface PlanLane {
  unit: string;
  kind: string;
  min: number | null;
  max: number | null;
}

/** A dry run with the tunnel's model: how long it takes, what it captures, what it sets. */
export interface Plan {
  duration_s: number;
  /** it contains estimates (waits until steady or until a condition) */
  estimated: boolean;
  /** captures per table */
  captures: Record<string, number>;
  outputs: string[];
  /** the plan stopped at 4 h or 5000 spans */
  truncated: boolean;
  /** per output (by its name in code): its unit, kind and limits */
  lanes: Record<string, PlanLane>;
  spans: Record<string, PlanSpan[]>;
  marks: { t: number; text: string; id: string }[];
}

export interface CheckResult {
  /** the code checked: as sent, or (for a program tree) read back from it */
  code: string;
  /** the canonical form, or null while a line cannot be read */
  formatted: string | null;
  /** as far as the code could be read: incomplete where a problem has `syntax` */
  program: Program;
  problems: Problem[];
  plan: Plan;
}

/** GET /api/sequences/names: the outputs and channels exactly as the language names them. */
export interface SequenceNames {
  outputs: {
    name: string;
    key: string;
    /** airspeed | fan | angle | level | hue | sat | switch | light | value */
    kind: string;
    unit: string;
    min: number | null;
    max: number | null;
    online: boolean;
    label: string;
    node: string | null;
    node_name: string | null;
    /** the tunnel's own (airspeed, fan) */
    builtin: boolean;
  }[];
  channels: { name: string; key: string; unit: string }[];
  /** names the tunnel keeps for itself */
  reserved: string[];
}

export interface SequenceRunInfo {
  run_id: number;
  started: number;
  ended: number | null;
  /** null while it runs */
  outcome: 'finished' | 'stopped' | 'failed' | null;
  message: string | null;
  line: number | null;
}

export interface Sequence {
  id: number;
  name: string;
  code: string;
  updated: number;
  /** checked without errors when it was saved */
  runnable: boolean;
  duration_s: number | null;
  estimated: boolean;
  outputs: string[];
  last_run: SequenceRunInfo | null;
  /** the nodes it sets outputs on that are offline now, by name */
  offline: string[];
}

export interface SequenceLoop {
  var: string | null;
  value: number | null;
  /** 1-based */
  index: number;
  count: number | null;
}

export interface SequenceStatus {
  id: number;
  name: string;
  state: 'running' | 'paused';
  line: number | null;
  stmt_id: string | null;
  loops: SequenceLoop[];
  elapsed_s: number;
  left_s: number;
  estimated: boolean;
  /** "Ramping airspeed to 15.0 m/s" */
  doing: string;
  started: number;
  run_id: number;
}

/** Event sequence.ended. */
export interface SequenceEnded {
  id: number;
  name: string;
  outcome: 'finished' | 'stopped' | 'failed';
  message: string | null;
  line: number | null;
  run_id: number;
}

export interface ResultColumn {
  /** unique: `set_airspeed` for a setting, `airspeed_loop` for a loop variable named like a channel */
  key: string;
  name: string;
  group: 'vars' | 'set' | 'values';
  unit: string;
}

/** One capture: its middle time (µs), the loop values, the outputs' settings, and per channel
    [mean, standard deviation, samples]. */
export interface ResultRow {
  id: number;
  t: number;
  t0: number;
  t1: number;
  vars: Record<string, number>;
  set: Record<string, number>;
  values: Record<string, [number, number, number]>;
}

export interface ResultTable {
  name: string;
  columns: ResultColumn[];
  rows: ResultRow[];
}

export interface ResultsResponse {
  run: { id: number; name: string; t0: number; t1: number | null } | null;
  sequence: { id: number; name: string } | null;
  tables: ResultTable[];
}

export interface ResultRun {
  run_id: number;
  run: string | null;
  sequence_id: number;
  sequence: string;
  t0: number;
  t1: number | null;
  tables: { name: string; rows: number }[];
}

/** A USB stick as backend/windtunnel/system.py normalize_usb shows it. `present` means it can
    be used for export: its file system is supported and it is not mounted somewhere else. */
export interface UsbDevice {
  present: boolean;
  device: string;
  disk: string | null;
  label: string;
  model: string;
  fstype: string;
  supported: boolean;
  mounted_elsewhere: boolean;
  size: string;
  free: string;
  mounted: boolean;
  path: string;
}

/** The agent's uplink.status: how the Pi reaches the internet (default route). */
export interface Uplink {
  state: 'none' | 'connected' | 'internet';
  device: string | null;
  /** NetworkManager device type, e.g. "wifi" or "ethernet" (USB tethering) */
  type: string | null;
  /** NetworkManager connection name, e.g. "uplink Phone hotspot" */
  connection: string | null;
  gateway?: string | null;
}

export interface UpdateCommit {
  commit: string;
  date: string;
  subject: string;
}

/** The agent's update.check. `behind` is null when the log could not be read. */
export interface UpdateInfo {
  branch: string;
  commit: string;
  behind: number | null;
  commits: UpdateCommit[];
  detached: boolean;
  previous: string | null;
  fetch_error: string | null;
}

export interface SystemFlags {
  /** where https:// answers (D54); null while it does not run (no certificate, port taken) */
  https_port: number | null;
  /** USB sticks are simulated here (a demo): the screens offer to pretend one is plugged in */
  usb_simulated: boolean;
  /** a demo: the System screen offers to press the simulated power button */
  power_simulated: boolean;
  uplink: Uplink | null;
  update: UpdateInfo | null;
  usb: UsbDevice[] | null;
  /** How the last update, repair or rollback ended (kept by the backend across its restart) */
  last_job: LastJob | null;
  writer_dropped: number;
  /** Why samples could not be stored (disk full, I/O error), or null */
  writer_error: string | null;
  clock_ok: boolean;
  /** the clock follows a time server (internet): it is not set by hand then */
  clock_synced: boolean;
}

export interface LastJob {
  kind: string;
  title: string;
  state: 'done' | 'failed';
  /** unix seconds */
  finished: number | null;
  error: string | null;
  /** The agent's job id: the same before and after the backend restarts */
  agent_job: string | null;
}

/** The node firmware on this system: one build per chip (esp32, esp32s3, esp32c3, …). */
export interface Firmware {
  version?: string | null;
  chips?: string[];
  simulated?: boolean;
}

export interface SystemInfo extends SystemFlags {
  mode: string;
  version: { backend: string; commit?: string; branch?: string; built?: string; [k: string]: unknown };
  firmware: Firmware;
  /** where the UI can be opened (D54): this machine's name, its IPv4 addresses per network
      interface and the HTTP port (https_port: SystemFlags) */
  hostname: string;
  addresses: { iface: string; ip: string }[];
  port: number;
}

/** The images a browser writes to a node it flashes itself (Web Serial, D54), data in base64. */
export interface BrowserFlashImages {
  version: string;
  chip: string;
  images: { offset: number; data: string }[];
}

export interface Display {
  theme: 'auto' | 'light' | 'dark';
  vunit: 'm/s' | 'km/h';
  decimal: '.' | ',';
}

export interface Job {
  id: string;
  kind: string;
  title: string;
  state: 'running' | 'done' | 'failed';
  progress: number | null;
  log: string[];
  /** how many lines the log has in all (events carry only the last ones) */
  lines?: number;
  result: unknown;
  error: string | null;
  started: number;
  /** what the job is about, for its screen (a tuning: its length and current phase) */
  meta?: Record<string, unknown>;
}

export interface ParamDesc {
  name: string;
  type: 'int' | 'float' | 'enum' | 'bool' | 'string';
  min?: number;
  max?: number;
  values?: (string | number)[];
  default?: unknown;
  /** what it does, in the driver's words (the node's catalog) */
  help?: string;
}

export interface DriverDesc {
  driver: string;
  version: number;
  title: string;
  pins: { name: string; role: string; required: boolean }[];
  params: ParamDesc[];
  uses?: { name: string; driver: string }[];
  channels: { name: string; dir: 'in' | 'out'; unit: string; type: string; nominal_rate_hz?: number }[];
  actions: { name: string; args: unknown[]; help?: string }[];
}

export interface NodesResponse {
  nodes: NodeSummary[];
  firmware: Firmware;
  /** the Wi-Fi newly flashed nodes join: the access point's, or the owner's in a bench test */
  network: { ssid: string; bench: boolean };
  /** chips: the chips whose pins the template uses (the tunnel's are classic ESP32); null for any */
  /** chips: the chips whose pins the template uses (built in: classic ESP32; saved: the chip it
      was saved from); null for any. user: saved from a node (can be deleted). */
  templates: Record<string, { title: string; chips?: string[] | null; user?: boolean }>;
}

export interface AirspeedCalibration {
  coeffs: number[];
  /** when and how it was calibrated, in words */
  calibrated: string;
  zero_offset: number;
  points: [number, number][];
  reference: string;
  tubing: string;
  note: string;
}

// ---------------------------------------------------------------- force balance (D65)
/** A load in the balance's frame: forces along x (downstream), y and z (out of the platform), and
    the moments about them, about O (the platform balance: the centre of the platform's top surface). */
export type LoadName = 'Fx' | 'Fy' | 'Fz' | 'Mx' | 'My' | 'Mz';

/* The setup as PUT /api/balance takes it (schema.d.ts); GET returns it with every field filled in. */
type Schemas = components['schemas'];

/** One load cell: its node channel with the raw counts (null: not chosen yet, the balance gives no
    forces), its line of action (dir: ±x ±y ±z; point: a point on it, mm, the coordinate along dir
    does not matter), capacity, rated output and the HX711's gain (for the nominal scale), and
    invert (the sign check found it reversed). */
export type BalanceCell = Required<Schemas['BalanceCellBody']>;
export type CellDir = BalanceCell['dir'];
/** The HX711's gain: 128 or 64 on its channel A, 32 on B. */
export type HxGain = BalanceCell['gain'];
/** A point in the balance's frame, mm: [x, y, z]. */
export type Point3 = BalanceCell['point'];

/** The force balance: its cells, how it is mounted (upright: platform up, under the floor or on
    a table; inverted: platform down, on the ceiling), where the model is held (its rod or pivot at
    0°, mm), and the preset it was filled from (platform6, floor3, or custom). */
export type BalanceSetup = Omit<Schemas['BalanceSetupBody'], 'cells'> & { cells: BalanceCell[] };
export type BalancePresetKey = BalanceSetup['preset'];

export interface BalancePreset {
  key: BalancePresetKey;
  title: string;
  description: string;
  setup: BalanceSetup;
}

/** How a calibration load acts: a weight (down: gravity), or a pull over a pulley, level. */
export type LoadDir = Schemas['CalLoad']['dir'];

/** A load case of the plan. */
export interface PlanItem {
  /** its short name, e.g. A01 */
  name: string;
  /** what to do, in words (empty for a plan from a file) */
  text: string;
  dir: LoadDir;
  point: Point3;
  grams: number;
}

/** calibrated: from a full weight calibration (a measured matrix); scales: the geometry with
    each cell's scale measured with weights (the quick calibration); nominal: from the geometry and
    the cells' rated output (about ±15 %); none: a cell has no channel, no forces. */
export type BalanceState = 'calibrated' | 'scales' | 'nominal' | 'none';

/** How a weight calibration is made: the full one (a matrix measured from load cases along every
    load) or the quick one (each cell's scale, weights on the platform are enough). */
export type BalanceMethod = 'matrix' | 'scales';

/** Where each measured load comes from: the matrix, the cells' measured scales, or nominal. */
export type LoadState = BalanceMethod | 'nominal';

/** GET /api/balance (and PUT's answer). */
export interface BalanceInfo {
  setup: BalanceSetup;
  presets: BalancePreset[];
  /** the loads it measures, in the order Fx Fy Fz Mx My Mz */
  loads: LoadName[];
  /** the channel each measured load is shown as (Fx: drag, Fz: lift, My: moment, …) */
  channels: Partial<Record<LoadName, string>>;
  state: BalanceState;
  /** per measured load */
  load_states: Partial<Record<LoadName, LoadState>>;
  /** a calibration exists, but it was made with other cells */
  calibration_mismatch: boolean;
  /** the suggested load cases for the full weight calibration, and for the quick one */
  plan: PlanItem[];
  plan_quick: PlanItem[];
  /** the tare by cell id (counts with nothing on the balance); null: not tared yet */
  zero: Record<string, number | null>;
  /** what is wrong with the setup, in words */
  problems: string[];
}

/** A load case kept with a saved calibration: its reading (counts per cell, its own zeros
    removed) under a known load. */
export interface BalancePoint {
  id: number;
  name: string;
  reading: Record<string, number>;
  grams: number;
  dir: LoadDir;
  point: Point3;
  /** the codes of the flags it had (unsteady, return, rejected, old_zero) */
  flags: string[];
}

/** The stored weight calibration: measured loads = matrix · (raw − zero), about O (matrix); or
    the geometry with each fitted cell's scale (scales). */
export interface BalanceCalibration {
  method: BalanceMethod;
  /** cell ids, the matrix's columns */
  inputs: string[];
  /** the measured loads, the matrix's rows */
  loads: LoadName[];
  zero: Record<string, number>;
  /** matrix: loads × cells (empty for scales) */
  matrix: number[][];
  /** scales: N per count of the cells the loads moved (`fitted`); the others keep their rated value */
  scales?: Record<string, number>;
  fitted?: string[];
  points: BalancePoint[];
  /** reading − known load per point and load: N, N·m */
  residuals: number[][];
  frame: 'balance';
  /** how the platform stood while it was made */
  standing: 'up' | 'down';
  /** cell id → channel when it was made */
  made_with: Record<string, string | null>;
  /** how many loads, and with which model, in words */
  note: string;
  calibrated: string;
}

export interface BalanceFit {
  ok: boolean;
  method: CalMethod;
  /** cell ids and measured loads: the matrix's columns and rows */
  inputs: string[];
  loads: LoadName[];
  matrix?: number[][];
  scales?: Record<string, number>;
  fitted?: string[];
  /** what the loads would come from with this calibration */
  load_states: Partial<Record<LoadName, LoadState>>;
  /** things to know, in words (not refusals) */
  notes: string[];
  /** the load cases fitted (their ids), in the order of `residuals` */
  case_ids: number[];
  /** per case, per load (as `loads`): reading − known load (check: read with the calibration in use) */
  residuals: number[][];
  worst: Partial<Record<LoadName, number>>;
  /** the typical difference per load (root mean square) */
  rms: Partial<Record<LoadName, number>>;
}

/** How a calibration session goes: the full or the quick calibration, or a check of the one in
    use with known loads (nothing fitted). */
export type CalMethod = BalanceMethod | 'check';

/** A reading of one cell: averaged robustly over the averaging time. */
export interface CellStats {
  mean: number;
  sd: number;
  n: number;
  /** samples left out as outliers */
  rejected: number;
  /** counts per second while it was averaged */
  slope: number;
}

export interface CaseFlag {
  code: 'unsteady' | 'return' | 'rejected' | 'old_zero' | 'few';
  text: string;
}

/** A load case of the session: its loaded reading with the zeros before and after it. */
export interface CalCase {
  id: number;
  name: string;
  /** its place in the plan, when it is one of it */
  plan: number | null;
  dir: LoadDir;
  grams: number;
  point: Point3;
  zero_before: Record<string, CellStats>;
  loaded: Record<string, CellStats>;
  zero_after: Record<string, CellStats> | null;
  /** counts per cell, its zeros removed; null until its zero after is captured */
  reading: Record<string, number> | null;
  /** zero after − zero before per cell (counts, and N with the rated scale) */
  return: Record<string, number> | null;
  return_n: Record<string, number> | null;
  flags: CaseFlag[];
}

export interface CalSession {
  id: string;
  method: CalMethod;
  standing: 'up' | 'down';
  settle_s: number;
  average_s: number;
  /** mm added to every point of a plan from a file */
  offset: Point3;
  plan: PlanItem[];
  plan_source: 'builtin' | 'file';
  /** µs */
  started: number;
  /** when it was saved as the calibration, or null */
  saved: string | null;
}

/** GET /api/balance/calibration, and event balance.calibration. */
export interface CalView {
  session: CalSession | null;
  cases?: CalCase[];
  /** how many readings (zeros and loads) */
  readings?: number;
  /** what to capture next */
  next?: 'zero' | 'load';
  /** the cells' last zero (counts by cell id) */
  last_zero?: Record<string, number> | null;
  /** s since the last zero (null: none yet) */
  zero_age_s?: number | null;
  capture?: { kind: 'zero' | 'load'; phase: 'settling' | 'averaging'; until: number; load: unknown } | null;
  server_time?: number;
  /** why the last capture failed */
  error: string | null;
  /** the balance was set up again since it started */
  stale?: boolean;
  /** s: an older zero before a load is better taken again */
  chain_s?: number;
  /** POST's answer only: remarks on the plan file */
  warnings?: string[];
}

/** GET /api/balance/calibration/steadiness: per cell over the last 5 s (null: no data). */
export interface Steadiness {
  cells: Record<string, { steady: boolean; sd: number; slope: number } | null>;
  window_s: number;
}

export interface CalibrationsResponse {
  airspeed: AirspeedCalibration;
  /** null: no weight calibration */
  balance: BalanceCalibration | null;
  balance_state: BalanceState;
  history: { id: number; kind: string; created: number; active: number }[];
  sources: { dp: string; temp: string | null };
}

export interface Storage {
  db_bytes: number;
  disk_total: number;
  disk_free: number;
  first: number | null;
  last: number | null;
  idle_compaction: boolean;
  dropped: number;
}

export interface NetworkInfo {
  ap: {
    ssid: string;
    channel: number;
    address: string;
    active: boolean;
    interface: string | null;
    /** an unconfirmed change: the old settings come back after revert_in s */
    pending: { revert_in: number } | null;
    /** only for the admin */
    psk?: string;
  };
  uplink: Uplink;
  saved: { ssid: string; active: boolean }[];
  /** the Wi-Fi adapters for the uplink besides the access point's: the USB stick; empty without one */
  adapters: string[];
  /** a bench test: the network the nodes join instead of the access point (config/local.yml) */
  bench: { ssid: string; server: string } | null;
  clients: NodeSummary[];
}

export interface SerialPort {
  port: string;
  by_id: string | null;
  description: string;
  usb_id?: string;
}

export interface ExportPreview {
  text: string;
  file: string;
  rows: number;
  /** the sample count reached its cap: there are more rows than `rows` */
  more?: boolean;
  columns: number;
  bytes: number;
}

export interface ExportResult {
  file: string;
  rows: number;
  device: string | null;
}

/** [t_us, min, mean, max] */
export type Bucket = [number, number | null, number | null, number | null];

export interface HistoryResponse {
  t0: number;
  t1: number;
  series: Record<string, Bucket[]>;
}

/** A formula (D60): stored by channel keys, shown and written with channel names. Its label,
    digits and colour are the channel's (ChannelMeta). */
export interface FormulaRow {
  key: string;
  /** what other formulas call it */
  name: string;
  /** the unit its values are in: the worked-out one, or one of the same quantity */
  unit: string;
  expression: string;
  /** the unit worked out from its inputs; null when they do not fit (unit_error) or are in
      units of different scale (Pa and hPa: the unit is chosen) */
  unit_found: string | null;
  /** the SI unit of its quantity (e.g. "Pa"), when the inputs fit */
  quantity?: string | null;
  unit_error: string | null;
}

export interface FormulasResponse {
  formulas: FormulaRow[];
  names: string[];
}

/** unit: the worked-out unit, or null when the inputs are in units of different scale (Pa and
    hPa): then one of show_units must be chosen. quantity: the SI unit of the quantity. note: why
    there is no value now (a formula of the flow or the forces without flow). */
export type FormulaTestResult = { ok: true; value: number | null; unit: string | null; quantity?: string; show_units: string[]; note?: string } | { ok: false; error: string };

/** What the PIN dialog may know about the admin PIN (D46). */
export interface PinInfo {
  /** number of digits: the dialog shows as many dots and unlocks on the last one */
  length: number;
  /** the PIN itself, only in a demo while it is still the demo PIN */
  demo_pin: string | null;
}

/** GET /api/control/fan: the fan curve the feedforward uses and the output linearisation. */
export interface FanInfo {
  /** [fan %, settled airspeed m/s] */
  curve: [number, number][];
  /** µs when the curve was measured on the tunnel; null: the model's curve */
  measured: number | null;
  /** [% of 10 V, the fan node's output %]; empty: output = fan power */
  linearisation: [number, number][];
  linearisation_measured: number | null;
  /** Last change of the correction, a removal included (µs). */
  linearisation_changed: number | null;
}

// ---------------------------------------------------------------- automatic tuning (D62)
/** docs/spec/tuning.md: times in s from the start of the run, speeds in m/s, fan power in %. */
export type TuningLength = 'quick' | 'standard' | 'thorough';
/** pi: one Kp/Ki; pi_scheduled: Kp/Ki per speed; smith: Smith predictor with Kp/Ki per speed */
export type TuningStructure = 'pi' | 'pi_scheduled' | 'smith';

/** GET /api/control/tuning: one past tuning, newest first */
export interface TuningListItem {
  id: number;
  created: number;
  length: TuningLength;
  completed: boolean;
  applied: boolean;
  summary: TuningSummary;
}

/** null where a stopped run did not get that far */
export interface TuningSummary {
  duration_s: number;
  structure: TuningStructure | null;
  kp: number | null;
  ki: number | null;
  dead_time_s: [number, number] | null;
  time_constant_s: [number, number] | null;
  v_range: [number, number] | null;
}

export interface TuningSteady {
  fan: number;
  v_mean: number;
  v_std: number;
  /** 1st to 99th percentile */
  v_p2p: number;
  drift_per_min: number;
  /** dominant frequency of the fluctuation; null: no clear peak */
  peak_hz: number | null;
  t: number[];
  v: number[];
}

/** a small step fitted with first order plus dead time; the fit's fields are null (and the series
    empty) when it could not be fitted */
export interface TuningStep {
  fan_from: number;
  fan_to: number;
  direction: 'up' | 'down';
  v_from: number | null;
  v_to: number | null;
  /** m/s per % */
  gain: number | null;
  dead_time_s: number | null;
  time_constant_s: number | null;
  fit_rmse: number | null;
  t: number[];
  v: number[];
  v_fit: number[];
}

export interface TuningParams {
  gain: number;
  dead_time_s: number;
  time_constant_s: number;
  /** how many steps were combined */
  n: number;
  spread: { gain: number; dead_time_s: number; time_constant_s: number };
}

export interface TuningOperatingPoint {
  v: number;
  fan: number;
  up: TuningParams | null;
  down: TuningParams | null;
}

export interface TuningLargeStep {
  fan_from: number;
  fan_to: number;
  /** m/s² */
  max_accel: number | null;
  max_decel: number | null;
  /** 10–90 % */
  rise_s: number | null;
  t: number[];
  v: number[];
  fan: number[];
}

export interface TuningRecommendation {
  structure: TuningStructure;
  kp: number;
  ki: number;
  /** [airspeed m/s, Kp, Ki] */
  gain_table: [number, number, number][];
  model: TunnelModel | null;
  tolerance: number;
  ramp: number;
  notes: string[];
}

/** a closed-loop run along target steps: simulated (comparison) or real (verification) */
export interface TuningResponse {
  overshoot_pct: number | null;
  /** null: did not settle */
  settle_s: number | null;
  /** integral of the absolute error, m/s · s */
  iae: number | null;
  t: number[];
  target: number[];
  v: number[];
  fan: number[];
}

/** a trial on the tunnel (verification) */
export interface TuningTrial extends TuningResponse {
  /** "overshoot": ended early because the airspeed passed the tuning's limit (then settle_s and iae are null) */
  stopped: 'overshoot' | null;
  /** the highest airspeed in the trial, m/s */
  v_peak: number | null;
}

export interface TuningCandidate extends TuningResponse {
  name: string;
  structure: TuningStructure;
  settings: { kp?: number; ki?: number; [k: string]: unknown };
  /** stays stable with overshoot under 15 % with the dead time and gain 30 % off */
  robust: boolean;
  /** this candidate is the recommendation (never the current settings) */
  chosen: boolean;
}

/** GET /api/control/tuning/{id} */
export interface TuningReport {
  id: number;
  created: number;
  length: TuningLength;
  completed: boolean;
  /** why it ended early, in words; null when completed */
  stopped_reason: string | null;
  duration_s: number;
  run_id: number | null;
  conditions: {
    tair: [number, number] | null;
    rho: [number, number] | null;
    max_fan: number;
    v_limit: number | null;
    /** the usable airspeed range the fan curve found */
    v_range: [number, number] | null;
  };
  steady: TuningSteady[];
  steps: TuningStep[];
  operating_points: TuningOperatingPoint[];
  large_steps: TuningLargeStep[];
  /** [fan %, airspeed m/s] */
  fan_curve: { up: [number, number][]; down: [number, number][] };
  model_check: { rmse: number; r2: number; t: number[]; v: number[]; v_model: number[] } | null;
  /** null: not enough was measured for one */
  recommendation: TuningRecommendation | null;
  /** the current settings first, then the best candidate of each structure */
  comparison: TuningCandidate[];
  /** null when the run stopped before it */
  verification: { current: TuningTrial; proposed: TuningTrial } | null;
}
