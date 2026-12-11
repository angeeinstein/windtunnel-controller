/* Small typed fetch wrapper. Paths, path/query parameters and request bodies are checked against
   the generated OpenAPI types (schema.d.ts, `npm run gen:api`); response types come from
   ResponseMap below because the backend returns untyped dicts. */
import type { paths } from './schema';
import type * as M from './models';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Op<P extends keyof paths, Me extends Method> = NonNullable<paths[P][Me]>;
export type PathsFor<Me extends Method> = {
  [P in keyof paths]: [Op<P, Me>] extends [never] ? never : P;
}[keyof paths];

type JsonBody<O> = O extends { requestBody: { content: { 'application/json': infer B } } } ? B : never;
type PathParams<O> = O extends { parameters: { path: infer PP } } ? PP : never;
type QueryParams<O> = O extends { parameters: { query: infer Q } } ? Q : never;

type Opts<O> = ([JsonBody<O>] extends [never] ? { body?: undefined } : { body: JsonBody<O> }) &
  ([PathParams<O>] extends [never] ? { path?: undefined } : { path: PathParams<O> }) &
  ([QueryParams<O>] extends [never] ? { query?: undefined } : { query: QueryParams<O> });
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type Args<O> = {} extends Opts<O> ? [opts?: Opts<O>] : [opts: Opts<O>];

/** What each endpoint returns (backend/windtunnel/api.py). */
interface ResponseMap {
  'get /api/state': import('./ws').SnapshotMsg;
  'post /api/control/start': M.ControlState;
  'post /api/control/stop': M.ControlState;
  'put /api/control/target': M.ControlState;
  'put /api/control/mode': M.ControlState;
  'get /api/control/settings': M.ControllerSettings;
  'get /api/control/fan': M.FanInfo;
  'put /api/control/linearisation': M.FanInfo;
  'post /api/control/tuning': M.Job;
  'get /api/control/tuning': { reports: M.TuningListItem[] };
  'get /api/control/tuning/{report_id}': M.TuningReport;
  'post /api/control/tuning/{report_id}/apply': M.ControllerSettings;
  'put /api/control/settings': M.ControllerSettings;
  'get /api/channels': M.ChannelMeta[];
  'get /api/history': M.HistoryResponse;
  'get /api/storage': M.Storage;
  'get /api/overview': { airspeed: M.Bucket[] };
  'get /api/runs': M.Run[];
  'post /api/runs': M.Run;
  'post /api/runs/end': { ended: M.Run | null };
  'patch /api/runs/{run_id}': M.Run;
  'get /api/constants': M.Constants;
  'patch /api/constants': M.Constants;
  'get /api/formulas': M.FormulasResponse;
  'post /api/formulas/test': M.FormulaTestResult;
  'post /api/formulas': M.FormulasResponse & { key: string };
  'put /api/formulas/{key}': M.FormulasResponse & { key: string };
  'delete /api/formulas/{key}': M.FormulasResponse;
  'get /api/calibrations': M.CalibrationsResponse;
  'post /api/calibrations': { coeffs: number[]; residuals: number[] };
  'get /api/balance/calibration': M.CalView;
  'post /api/balance/calibration': M.CalView;
  'patch /api/balance/calibration': M.CalView;
  'delete /api/balance/calibration': M.CalView;
  'put /api/balance/calibration/plan': M.CalView & { warnings: string[] };
  'post /api/balance/calibration/capture': M.CalView;
  'post /api/balance/calibration/cancel': M.CalView;
  'delete /api/balance/calibration/cases/{case_id}': M.CalView;
  'get /api/balance/calibration/steadiness': M.Steadiness;
  'post /api/balance/calibration/fit': M.BalanceFit;
  'get /api/balance': M.BalanceInfo;
  'put /api/balance': M.BalanceInfo;
  'post /api/calibration/zero-airspeed': { zero_offset: number };
  'post /api/calibration/tare-balance': { zero: Record<string, number> };
  'post /api/calibration/capture': { mean: number; sd: number; n: number; sensors: string };
  'get /api/models': M.ModelsResponse;
  'post /api/models': M.ModelsResponse;
  'put /api/models/{model_id}': M.ModelsResponse;
  'delete /api/models/{model_id}': M.ModelsResponse;
  'get /api/sequences': { sequences: M.Sequence[]; status: M.SequenceStatus | null };
  'post /api/sequences': M.Sequence;
  'put /api/sequences/{seq_id}': M.Sequence;
  'post /api/sequences/check': M.CheckResult;
  'get /api/sequences/names': M.SequenceNames;
  'post /api/sequences/{seq_id}/start': { status: M.SequenceStatus };
  'post /api/sequences/pause': { status: M.SequenceStatus | null };
  'post /api/sequences/skip-wait': { status: M.SequenceStatus | null };
  'post /api/sequences/stop': { status: M.SequenceStatus | null };
  'get /api/sequences/results': M.ResultsResponse;
  'get /api/sequences/results/runs': { runs: M.ResultRun[] };
  'get /api/nodes': M.NodesResponse;
  'get /api/nodes/{device_id}/catalog': { drivers: M.DriverDesc[] };
  'post /api/nodes/ota': M.Job;
  'get /api/serial-ports': { ports: M.SerialPort[] };
  'put /api/nodes/{device_id}/config': { ok: boolean; applied: boolean };
  'post /api/nodes/flash': M.Job;
  'post /api/nodes/flash-images': M.BrowserFlashImages;
  'post /api/nodes/console': M.Job;
  /** draft: the template's components without pins when it was made for another chip */
  'post /api/nodes/{device_id}/adopt': { alias: string; draft: M.ConfigComponent[] | null };
  'post /api/node-templates': { key: string };
  'get /api/outputs': { outputs: M.OutputInfo[]; roles: Record<string, string> };
  'put /api/outputs': { outputs: M.OutputInfo[] };
  'get /api/setup': M.ChannelSetup;
  'put /api/setup/sources/{what}': M.ChannelSetup;
  'put /api/setup/roles/{role}': M.ChannelSetup;
  'post /api/setup/scaled': M.ChannelSetup & { key: string };
  'put /api/setup/scaled/{key}': M.ChannelSetup & { key: string };
  'delete /api/setup/scaled/{key}': M.ChannelSetup;
  'post /api/setup/scaled/{key}/zero': { x0: number };
  'put /api/channels/{key}/look': M.ChannelMeta;
  'put /api/outputs/{key}/dashboard': { key: string; dashboard: boolean };
  'put /api/output-roles/{role}': { roles: Record<string, string> };
  'delete /api/node-templates/{key}': { deleted: string };
  'post /api/nodes/console/stop': { stopped: boolean };
  'get /api/system': M.SystemInfo;
  'post /api/system/update/check': M.UpdateInfo;
  'post /api/system/update/install': M.Job;
  'post /api/system/rollback': M.Job;
  'post /api/system/power/button': { open: boolean; left_s: number; refused: string | null };
  'post /api/system/repair': M.Job;
  'get /api/system/network': M.NetworkInfo;
  'put /api/system/ap': { changed: boolean; revert_in?: number };
  'post /api/system/uplink': { saved: boolean; connected: boolean; message: string };
  'get /api/display': M.Display;
  'put /api/display': M.Display;
  'get /api/usb': { devices: M.UsbDevice[] };
  'post /api/usb/simulate-insert': { devices: M.UsbDevice[] };
  'post /api/export/preview': M.ExportPreview;
  'post /api/export': M.Job;
  'post /api/auth/unlock': { remaining: number };
  'post /api/auth/lock': { remaining: number };
  'get /api/auth/status': { remaining: number };
  'get /api/jobs': M.Job[];
  'get /api/jobs/{job_id}': M.Job;
}

type Res<Me extends Method, P> = `${Me} ${P & string}` extends keyof ResponseMap
  ? ResponseMap[`${Me} ${P & string}`]
  : Record<string, unknown>;

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Message for any thrown value, for toasts. */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

async function request(method: Method, path: string, opts?: { body?: unknown; path?: object; query?: object }): Promise<unknown> {
  let url = path;
  if (opts?.path) {
    for (const [k, v] of Object.entries(opts.path)) url = url.replace(`{${k}}`, encodeURIComponent(String(v)));
  }
  if (opts?.query) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) if (v !== undefined && v !== null) q.set(k, String(v));
    const s = q.toString();
    if (s) url += `?${s}`;
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method: method.toUpperCase(),
      credentials: 'same-origin',
      headers: opts?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError('Cannot reach the tunnel computer. Check the connection and try again.', 'network', 0);
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(err?.message || `Request failed (${res.status})`, err?.code || 'http', res.status);
  }
  return data;
}

function bind<Me extends Method>(method: Me) {
  return <P extends PathsFor<Me>>(path: P, ...args: Args<Op<P, Me>>): Promise<Res<Me, P>> =>
    request(method, path as string, args[0] as never) as Promise<Res<Me, P>>;
}

export const api = {
  get: bind('get'),
  post: bind('post'),
  put: bind('put'),
  patch: bind('patch'),
  delete: bind('delete'),
};
