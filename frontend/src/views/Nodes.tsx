/* Nodes screen (mockup WT.views.nodes): node cards with components, identify, configure,
   restart, firmware update, Add node over USB (serial port → flash → new node → adopt). */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { api, ApiError, errorMessage } from '../api/client';
import type { ConfigComponent, DriverDesc, Job, NodeComponent, NodeSummary, NodesResponse, ParamDesc, PinMap, SerialPort } from '../api/models';
import { chipName, dur, fmt } from '../lib/format';
import { useLoad } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { useLive } from '../store/live';
import { ConsoleWatch, diagnosis, type StepState } from '../lib/nodeconsole';
import { BrowserConsole, flashFromBrowser, webSerialProblem, type FlashedBoard } from '../lib/webflash';
import { adminAction, confirmDialog, infoDialog, promptText, requireAdmin } from '../ui/dialogs';
import { LogBox } from '../ui/LogBox';
import { OutputControl } from '../ui/OutputControl';
import { LIGHT_PARTS, controlsOf, useOutputs } from '../lib/outputs';
import { Modal } from '../ui/Modal';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';
import {
  FailsafeEdit,
  failsafeOf,
  failsafeProblem,
  failsafeText,
  hasOutputs,
  MOTOR_MAX_MS,
  MotorFailsafe,
  motorFailsafe,
  motorFailsafeProblem,
  motorMapping,
  openAddComponent,
  FAN_DRIVERS,
  FAN_FAILSAFE_MS,
  FanChoice,
  fanSetupProblem,
} from './NodeParts';
import { HelpButton } from '../ui/HelpButton';

const fail = (e: unknown) => toast(errorMessage(e), 'err');
type PinRole = 'input' | 'output' | 'io' | 'analog';
const ROLE_TEXT: Record<PinRole, string> = { input: 'an input', output: 'an output', io: 'an input and output pin', analog: 'an analog input' };
/** The pins a role may use on the node's chip (the node's own list: hw.pins). */
const allowed = (pins: PinMap, role: string): number[] => pins[(role in ROLE_TEXT ? role : 'io') as PinRole];
/** A short form of a remark: "strapping pin", "serial console", "wired inside WROVER and PICO modules". */
const shortNote = (text: string) => text.split(/[;:(]/)[0].replace(/^is (a |an |the )?/, '').trim();
/** The remarks about a GPIO, short ("strapping pin, status LED"). */
const notesOf = (pins: PinMap | null | undefined, g: number) =>
  (pins?.notes ?? [])
    .filter((n) => n.pins.includes(g))
    .map((n) => shortNote(n.text))
    .join(', ');

/** a newer than b, for versions such as "1.0.10" (numbers compared part by part, as the Pi does). */
const newerThan = (a: string, b: string): boolean => {
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
};

/** A parameter that holds an I²C address (shown in hex, as datasheets write it). */
const isAddress = (name: string) => /(^|_)addr(ess)?$/.test(name);
const hex = (v: number) => `0x${v.toString(16).toUpperCase().padStart(2, '0')}`;
/** "0x26 (38)" */
const addressText = (v: number) => `${hex(v)} (${v})`;
/** "0x26", "26h" or "38" → 38; anything else → null. */
const parseAddress = (t: string): number | null => {
  const s = t.trim();
  const m = /^0x([0-9a-f]+)$/i.exec(s) ?? /^([0-9a-f]+)h$/i.exec(s);
  if (m) return parseInt(m[1], 16);
  return /^\d+$/.test(s) ? parseInt(s, 10) : null;
};

/** Runs a component's action (the node's catalog lists them). An I²C bus scan answers with the
    addresses that answered: shown with the sensors of the node's catalog that use each one. */
function runAction(n: NodeSummary, component: string, action: string): void {
  api
    .post('/api/nodes/{device_id}/action', { path: { device_id: n.device_id }, body: { component, action, args: {} } })
    .then(async (r: { addresses?: unknown }) => {
      if (!Array.isArray(r?.addresses)) {
        toast(`${n.name}: ${action} ${component} done`);
        return;
      }
      const found = r.addresses.filter((a): a is number => typeof a === 'number');
      const drivers = await api
        .get('/api/nodes/{device_id}/catalog', { path: { device_id: n.device_id } })
        .then((c) => c.drivers)
        .catch(() => [] as DriverDesc[]);
      const sensorsAt = (a: number) =>
        drivers.filter((d) => d.params.some((p) => isAddress(p.name) && p.values?.includes(a))).map((d) => d.title.replace(/ \(I2C\)$/, ''));
      infoDialog(
        `I²C scan of ${component}`,
        found.length ? (
          <>
            {found.length === 1 ? 'One device answered:' : `${found.length} devices answered:`}
            {found.map((a) => {
              const s = sensorsAt(a);
              return (
                <span key={a} style={{ display: 'block' }}>
                  <b className="mono">{hex(a)}</b>
                  {s.length ? <span className="muted"> · maybe {s.join(' or ')}</span> : null}
                </span>
              );
            })}
          </>
        ) : (
          'No device answered. Check the wiring (SDA, SCL, 3.3 V, GND) and that the sensor has power.'
        ),
      );
    }, fail);
}

const pinsText = (c: NodeComponent) => {
  const p = Object.entries(c.pins ?? {}).map(([k, v]) => `${k.toUpperCase()} ${v}`);
  const u = Object.entries(c.uses ?? {}).map(([k, v]) => `${k} ${v}`);
  return [...p, ...u].join(' · ') || '—';
};
const paramText = (k: string, v: unknown): string => {
  if (isAddress(k) && typeof v === 'number') return `${k.replace(/_/g, ' ')} ${addressText(v)}`;
  if (typeof v === 'boolean') return `${k.replace(/_/g, ' ')} ${v ? 'on' : 'off'}`;
  if (k.endsWith('_hz') && typeof v === 'number') return v >= 1000 ? `${fmt(v / 1000, 0)} kHz` : `${v} Hz`;
  const m = /^(.*)_(deg_s|us|ms|deg|s)$/.exec(k);
  if (m && typeof v === 'number') return `${m[1].replace(/_/g, ' ')} ${v} ${{ us: 'µs', ms: 'ms', s: 's', deg: '°', deg_s: '°/s' }[m[2]]}`;
  return `${k.replace(/_/g, ' ')} ${String(v)}`;
};
const paramsText = (c: NodeComponent) =>
  Object.entries(c.params ?? {})
    .map(([k, v]) => paramText(k, v))
    .join(' · ') || '—';
/** The node's remarks about the pins a component uses ("GPIO 15 is a strapping pin; …"); short:
    "GPIO 15: strapping pin", for the node's card. */
const pinNotes = (c: { pins?: Record<string, number> }, pins: PinMap | null | undefined, short = false): string[] =>
  (pins?.notes ?? []).flatMap((n) => {
    const used = [...new Set(Object.values(c.pins ?? {}).filter((g) => n.pins.includes(g)))];
    if (!used.length) return [];
    return [short ? `GPIO ${used.join(', ')}: ${shortNote(n.text)}` : `GPIO ${used.join(', ')} ${n.text}`];
  });

/** The pin remarks of the node's pin list for a component's pins, as the node words them when it
    takes a configuration ("GPIO 2 is the status LED; …"). */
const pinRemarks = (c: { pins?: Record<string, number> }, pins: PinMap | null | undefined): Set<string> =>
  new Set(Object.values(c.pins ?? {}).flatMap((g) => (pins?.notes ?? []).filter((n) => n.pins.includes(g)).map((n) => `GPIO ${g} ${n.text}`)));

/** What the node would refuse in this configuration, found while editing: keyed by
    "<component index>.pins.<pin>" or "<component index>.params.<param>". The pin rules are the
    firmware's for the node's chip, as the node reports them (pins); the server does not check pins. */
function configProblems(comps: EditComp[], cat: (d: string) => DriverDesc | undefined, pins: PinMap | null | undefined, chip: string): Map<string, string> {
  const out = new Map<string, string>();
  const users = new Map<number, string[]>(); // GPIO → the pins that use it ("bus SDA")
  comps.forEach((c, i) => {
    const desc = cat(c.driver);
    for (const p of desc?.pins ?? []) {
      const g = c.pins[p.name];
      const key = `${i}.pins.${p.name}`;
      if (g === undefined) {
        if (p.required) out.set(key, 'Choose the GPIO it is wired to.');
        continue;
      }
      if (pins && !allowed(pins, p.role).includes(g))
        out.set(key, `GPIO ${g} cannot be ${ROLE_TEXT[p.role as PinRole] ?? 'used for this'} on the ${chip}: choose one from the list.`);
      users.set(g, [...(users.get(g) ?? []), key]);
    }
    for (const p of desc?.params ?? []) {
      const v = c.params[p.name];
      if ((p.type !== 'int' && p.type !== 'float') || v === undefined) continue;
      const key = `${i}.params.${p.name}`;
      const num = (x: number) => (isAddress(p.name) ? addressText(x) : String(x));
      if (typeof v !== 'number' || !Number.isFinite(v)) out.set(key, isAddress(p.name) ? 'Enter the address in hex (0x26) or as a number (38).' : 'Enter a number.');
      else if ((p.min !== undefined && v < p.min) || (p.max !== undefined && v > p.max))
        out.set(
          key,
          p.min === undefined ? `At most ${num(p.max!)}.` : p.max === undefined ? `At least ${num(p.min)}.` : `Must be from ${num(p.min)} to ${num(p.max)}.`,
        );
    }
  });
  const pinName = (key: string) => {
    const [i, , pin] = key.split('.');
    return `${comps[Number(i)].id} ${pin.toUpperCase()}`;
  };
  for (const [g, keys] of users) {
    if (keys.length < 2) continue;
    for (const k of keys) {
      if (out.has(k)) continue;
      out.set(k, `GPIO ${g} is also used by ${keys.filter((o) => o !== k).map(pinName).join(', ')}.`);
    }
  }
  return out;
}

/** "Safe mode: 3 crashes in a row (panic)." */
const safeModeText = (sm: NonNullable<NodeSummary['safe_mode']>) =>
  `Safe mode: ${sm.reason || `${sm.crashes} crashes in a row`}.`; // the firmware's reason is the whole sentence

export function NodesView() {
  const nodes = useLive((s) => s.nodes);
  const [info, reload] = useLoad(() => api.get('/api/nodes'));
  const fw = info?.firmware.version;
  const outdated = nodes.filter((n) => n.adopted && n.online && fw && n.fw && n.fw !== fw);

  return (
    <div className="page">
      <div className="page-h">
        <div>
          <div className="ttl">
            <h1>Nodes</h1>
            <HelpButton topic="nodes/configuring#card" about="the Nodes screen" />
          </div>
          <p>
            ESP32 sensor and actuator nodes on {info?.network.bench ? 'the Wi-Fi' : 'the tunnel network'}{' '}
            <span className="mono">{info?.network.ssid ?? '…'}</span>
            {info?.network.bench ? ' (a bench test)' : ''}. All run the same firmware; what each one does is set by its configuration.
          </p>
        </div>
        <span className="sp" />
        {outdated.length ? (
          <button className="btn" onClick={() => requireAdmin(() => openOta(outdated, info!), 'Firmware updates need the admin PIN.')}>
            <Icon name="refresh" />
            {outdated.some((n) => newerThan(n.fw!, fw!)) ? `Install ${fw} on all nodes` : 'Update all nodes'}
          </button>
        ) : null}
        <button className="btn pri" onClick={() => requireAdmin(() => openOverlay((c) => <AddNode close={c} info={info} onDone={reload} />), 'Adding a node needs the admin PIN.')}>
          <Icon name="plus" />
          Add node
        </button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {nodes.map((n) => (
          <NodeCard key={n.device_id} n={n} info={info} reload={reload} />
        ))}
        {!nodes.length ? <div className="note">No nodes yet. Connect a new ESP32 with a USB cable and tap Add node.</div> : null}
      </div>
    </div>
  );
}

function NodeCard({ n, info, reload }: { n: NodeSummary; info: NodesResponse | null; reload: () => void }) {
  const channels = useLive((s) => s.channels);
  const values = useLive((s) => s.values);
  const fw = info?.firmware.version;
  const rates = useMemo(() => {
    const out = new Set<string>();
    for (const c of Object.values(channels)) {
      if (c.origin.node !== n.device_id) continue;
      const r = values[c.key]?.stats?.rate;
      if (r) out.add(`${fmt(r, 0)} Hz`);
    }
    return [...out].join(' · ');
  }, [channels, values, n.device_id]);

  const identify = () => void api.post('/api/nodes/{device_id}/identify', { path: { device_id: n.device_id }, body: { seconds: 10 } }).then(() => toast(`${n.name}: status LED blinks for 10 s`), fail);
  const restart = () =>
    requireAdmin(
      () =>
        confirmDialog(`Restart ${n.name}`, 'The node restarts and reconnects within about 10 s. Its data has a gap meanwhile.', 'Restart', () =>
          adminAction(async () => {
            await api.post('/api/nodes/{device_id}/reboot', { path: { device_id: n.device_id } });
            toast(`${n.name} is restarting`);
          }, 'Restarting a node needs the admin PIN.'),
        ),
      'Restarting a node needs the admin PIN.',
    );
  const configure = () =>
    requireAdmin(() => openOverlay((c) => <ConfigDialog close={c} n={n} onDone={reload} />), 'Changing a node configuration needs the admin PIN.');
  const adopt = () => requireAdmin(() => openOverlay((c) => <AdoptDialog close={c} deviceId={n.device_id} info={info} onDone={reload} />), 'Adopting a node needs the admin PIN.');

  return (
    <section className="panel">
      <div className="ph" style={{ flexWrap: 'wrap' }}>
        <span className={`dot ${n.online ? 'ok' : 'crit'}`} />
        <h2 style={{ color: 'var(--fg)', textTransform: 'none', letterSpacing: 0, fontSize: 19 }}>{n.name}</h2>
        <span className="mono muted">{n.device_id}</span>
        <span className={`pill ${n.online ? 'ok' : 'crit'}`}>{n.online ? 'online' : 'offline'}</span>
        {!n.adopted ? <span className="pill warn">new: not adopted</span> : null}
        {n.safe_mode ? <span className="pill crit">safe mode</span> : null}
        {n.simulated ? <span className="pill">simulated</span> : null}
        <span className="sp" />
        <button className="btn sm" disabled={!n.online} onClick={identify}>
          Identify
        </button>
        {n.adopted ? (
          <button className="btn sm" onClick={configure}>
            <Icon name="lock" />
            Configure
          </button>
        ) : (
          <button className="btn sm pri" onClick={adopt}>
            <Icon name="lock" />
            Adopt
          </button>
        )}
        <button className="btn sm" disabled={!n.online} onClick={restart}>
          <Icon name="lock" />
          Restart
        </button>
      </div>
      <div className="pb nodegrid">
        <dl className="kv" style={{ margin: 0, alignContent: 'start' }}>
          <dt>Template</dt>
          <dd>{n.template ? (info?.templates[n.template]?.title ?? n.template) : '—'}</dd>
          <dt>Chip</dt>
          <dd>{n.chip ? chipName(n.chip) : '—'}</dd>
          <dt>Firmware</dt>
          <dd>
            {n.fw ?? '—'}{' '}
            {n.ota ? (
              <span className="pill acc">updating {fmt(n.ota.percent, 0)} %</span>
            ) : fw && n.fw && n.fw !== fw && n.adopted ? (
              <button
                className="btn sm"
                disabled={!n.online}
                title={newerThan(n.fw, fw) ? `The node runs a newer firmware than the Pi has (${fw}): this goes back to ${fw}.` : undefined}
                onClick={() => requireAdmin(() => openOta([n], info!), 'Firmware updates need the admin PIN.')}
              >
                <Icon name="lock" />
                {newerThan(n.fw, fw) ? `Install ${fw} (older)` : `Update to ${fw}`}
              </button>
            ) : fw && n.fw === fw ? (
              <span className="pill ok">current</span>
            ) : null}
          </dd>
          <dt>Address</dt>
          <dd className="num">{n.ip ?? '—'}</dd>
          <dt>Signal</dt>
          <dd className="num">{n.online && n.rssi !== null && n.rssi !== undefined ? `${n.rssi} dBm` : '—'}</dd>
          <dt>Up for</dt>
          <dd className="num">{n.online && n.uptime_s ? dur(n.uptime_s).replace(/ \d+ s$/, '') : '—'}</dd>
          <dt>Data</dt>
          <dd>
            {rates || '—'}
            {n.drops ? <span className="muted"> · {n.drops} samples lost</span> : null}
          </dd>
          <dt>Clock</dt>
          <dd>{!n.online ? '—' : n.time_synced ? 'synced to Pi' : <span className="err-text">not synced</span>}</dd>
        </dl>
        {/* the notes go with the component table, in the second column */}
        <div className="nodemain">
          {n.draft ? (
            <div className="note warn">
              <b>Pins to set:</b> the components of “{n.draft.title}” are waiting for the GPIOs they are wired to on this {n.chip ? chipName(n.chip) : 'board'}.{' '}
              <button className="btn sm" onClick={configure}>
                <Icon name="lock" />
                Set the pins
              </button>
            </div>
          ) : null}
          {n.safe_mode ? (
            <div className="note crit">
              <b>{safeModeText(n.safe_mode)}</b> Its configuration was not applied — check it and send it again.{' '}
              <button className="btn sm" onClick={configure}>
                <Icon name="lock" />
                Check configuration
              </button>
            </div>
          ) : null}
          {n.config_error ? (
            <div className="note warn">
              The node did not accept its configuration and keeps running the previous one: <span className="mono">{n.config_error}</span>. Edit the
              configuration to fix it.
            </div>
          ) : null}
          {n.config_warnings?.some((w) => !w.component) ? (
            <div className="note warn">
              The node runs its configuration with remarks:{' '}
              {n.config_warnings
                .filter((w) => !w.component)
                .map((w) => w.msg)
                .join(' · ')}
            </div>
          ) : null}
          {n.adopted ? <NodeOutputs n={n} /> : null}
          <div className="tw">
            {n.components.length ? (
              <table className="t">
                <thead>
                  <tr>
                    <th>Component</th>
                    <th>Driver</th>
                    <th>Pins</th>
                    <th>Settings</th>
                    <th>Channels</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {n.components.map((c) => (
                    <tr key={c.id}>
                      <td>
                        <b className="mono">{c.id}</b>
                        {c.status !== 'ok' && n.online ? (
                          <div style={{ color: 'var(--warn)', fontSize: 13 }}>
                            {c.status === 'failsafe' ? 'in failsafe: no command arrived in time' : c.status}
                            {c.error ? `: ${c.error}` : ''}
                          </div>
                        ) : null}
                        {c.note && n.online ? <div className="muted" style={{ fontSize: 13 }}>{c.note}</div> : null}
                        {/* without the pins' remarks of the node's pin list: those are under its settings */}
                        {(n.config_warnings ?? [])
                          .filter((w) => w.component === c.id && !pinRemarks(c, n.pins).has(w.msg))
                          .map((w, i) => (
                            <div key={i} style={{ color: 'var(--warn)', fontSize: 13 }}>
                              {w.msg}
                            </div>
                          ))}
                      </td>
                      <td className="mono">{c.driver}</td>
                      <td className="num">{pinsText(c)}</td>
                      <td>
                        {paramsText(c)}
                        {failsafeText(c) ? <div className="muted" style={{ fontSize: 13 }}>{failsafeText(c)}</div> : null}
                        {pinNotes(c, n.pins, true).length ? (
                          <div style={{ color: 'var(--warn)', fontSize: 13 }}>{pinNotes(c, n.pins, true).join(' · ')}</div>
                        ) : null}
                      </td>
                      <td className="muted" style={{ fontSize: 14 }}>
                        {c.channels.map((ch) => {
                          const u = n.alias ? channels[`${n.alias}.${ch}`]?.unit : '';
                          return (
                            <div key={ch}>
                              {ch}
                              {u ? ` (${u})` : ''}
                            </div>
                          );
                        })}
                      </td>
                      <td className="r">
                        {c.actions.map((a) => (
                          <button
                            key={a}
                            className="btn sm"
                            disabled={!n.online}
                            onClick={() => runAction(n, c.id, a)}
                          >
                            {a.charAt(0).toUpperCase() + a.slice(1)}
                          </button>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : n.draft ? null : (
              <p className="muted" style={{ margin: 0 }}>
                {n.adopted ? 'No components configured. Tap Configure to add some.' : 'Adopt this node to give it a name and a configuration.'}
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- OTA
function openOta(list: NodeSummary[], info: NodesResponse): void {
  openOverlay((close) => <OtaDialog close={close} ids={list.map((n) => n.device_id)} info={info} />);
}

function JobLog({ job }: { job: Job | null }) {
  if (!job) return null;
  return (
    <LogBox
      height={140}
      testId="job-log"
      text={`${job.log.join('\n')}${job.state === 'failed' && job.error && !job.log.some((l) => l.includes(job.error!)) ? `\nError: ${job.error}` : ''}`}
    />
  );
}

function OtaDialog({ close, ids, info }: { close: Close; ids: string[]; info: NodesResponse }) {
  const allNodes = useLive((s) => s.nodes);
  const nodes = allNodes.filter((n) => ids.includes(n.device_id));
  const jobs = useLive((s) => s.jobs);
  const [jobId, setJobId] = useState<string | null>(null);
  const job = jobId ? jobs[jobId] : null;
  const fw = info.firmware.version;
  // nodes with a newer firmware than the Pi's: this takes them back to the Pi's (e.g. after a rollback)
  const newer = fw ? nodes.filter((n) => n.fw && newerThan(n.fw, fw)) : [];
  const start = () =>
    adminAction(async () => {
      const j = await api.post('/api/nodes/ota', { body: { ids } });
      useLive.setState((s) => ({ jobs: { ...s.jobs, [j.id]: s.jobs[j.id] ?? j } }));
      setJobId(j.id);
    }, 'Firmware updates need the admin PIN.');
  return (
    <Modal
      title="Update node firmware"
      help="nodes/firmware-updates"
      close={close}
      footer={
        <>
          <button className="btn" onClick={close}>
            Close
          </button>
          {job?.state === 'done' ? null : (
            <button className="btn pri" disabled={!!job && job.state === 'running'} onClick={start}>
              {job?.state === 'failed' ? 'Try again' : 'Start update'}
            </button>
          )}
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>
          Firmware {fw}. Each node downloads the image from the Pi, restarts, and goes back to the old version by itself if the new one does not come up.
        </p>
        {newer.length ? (
          <div className="note warn">
            {newer.map((n) => `${n.name} (${n.fw})`).join(', ')} {newer.length === 1 ? 'runs a newer firmware' : 'run a newer firmware'} than the Pi has: this
            installs the older {fw}, the version this software comes with.
          </div>
        ) : null}
        {nodes.map((n) => (
          <OtaSteps key={n.device_id} n={n} fw={fw ?? ''} started={!!job} />
        ))}
        {job?.state === 'done' ? (
          <div className="note ok bigok" role="status">
            <Icon name="check" />
            <span>
              <b>Updated.</b> {nodes.length === 1 ? `${nodes[0].name} runs` : nodes.length === 2 ? "Both nodes run" : `All ${nodes.length} nodes run`} firmware {fw}, and it has proved itself:
              {nodes.length === 1 ? ' the node' : ' each node'} stayed connected for 45 s with it.
            </span>
          </div>
        ) : job?.state === 'failed' ? (
          <div className="note crit" role="status">
            <b>The update did not finish.</b> {job.error ?? ''} A node that did not take the new firmware goes back to its old version by itself.
          </div>
        ) : null}
        <JobLog job={job} />
      </div>
    </Modal>
  );
}

/** How far one node's firmware update is: download, restart, then 45 s connected before the new
    firmware counts as good (it confirms itself then; otherwise it goes back to the old one). */
function OtaSteps({ n, fw, started }: { n: NodeSummary; fw: string; started: boolean }) {
  const running = n.online && n.fw === fw;
  const proved = running && n.fw_state !== 'pending_verify';
  const pct = n.ota?.percent ?? 0;
  const downloading = !!n.ota && pct < 100;
  const steps: { label: string; state: StepState; detail?: string }[] = [
    {
      label: 'Download',
      state: running || (n.ota && pct >= 100) ? 'ok' : downloading ? 'run' : 'wait',
      detail: downloading ? `${fmt(pct, 0)} %` : undefined,
    },
    { label: `Restart with ${fw}`, state: running ? 'ok' : n.ota && pct >= 100 ? 'run' : 'wait' },
    {
      label: 'Stay connected for 45 s',
      state: proved ? 'ok' : running ? 'run' : 'wait',
      detail:
        running && !proved
          ? `about ${Math.max(1, 45 - Math.round(n.uptime_s ?? 0))} s left; if it drops out, the node goes back to its old version by itself`
          : undefined,
    },
  ];
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
        <b>{n.name}</b>
        <span className="muted">{proved ? `runs ${fw}` : !n.online && !started ? 'offline' : !started && !running ? `${n.fw} → ${fw}` : ''}</span>
      </div>
      {started || running ? (
        <ul className="steps">
          {steps.map((s) => (
            <li key={s.label} className={s.state}>
              {STEP_ICON[s.state]}
              <span>
                {s.label}
                {s.detail ? <span className="muted"> · {s.detail}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- configure
interface EditComp {
  id: string;
  driver: string;
  pins: Record<string, number>;
  params: Record<string, unknown>;
  uses: Record<string, string>;
  failsafe?: Record<string, unknown>;
}

/** The node's outputs (D57, D58) with their controls: a switch, a slider, a light or an angle. */
function NodeOutputs({ n }: { n: NodeSummary }) {
  const { outputs, roles } = useOutputs();
  const mine = controlsOf((outputs ?? []).filter((o) => o.node === n.device_id));
  if (!mine.length) return null;
  return (
    <div className="outs">
      {mine.map((o) => (
        <div key={o.key} className="outrow">
          <span>
            <b className="mono">{o.component}</b>
            {roles.aoa === o.key ? <span className="pill">moves the AoA</span> : null}
            {roles.fan === o.key ? <span className="pill">drives the fan</span> : null}
            {o.dashboard ? <span className="faint"> · on the Tunnel screen</span> : null}
          </span>
          {roles.fan === o.key && 'fan_note' in o ? (
            // run from the Tunnel screen: here only what it drives, and why the fan can't run on it
            <span>
              <span className="num">{fmt(o.reported ?? o.value ?? 0, 0)} %</span>
              {o.fan_note ? <span className="hint" style={{ color: 'var(--warn)', display: 'block' }}>{o.fan_note}</span> : null}
            </span>
          ) : (
            <OutputControl o={o} />
          )}
        </div>
      ))}
    </div>
  );
}

const editComp = (c: ConfigComponent | NodeComponent): EditComp => ({
  id: c.id,
  driver: c.driver,
  pins: { ...(c.pins ?? {}) },
  params: { ...(c.params ?? {}) },
  uses: { ...(c.uses ?? {}) },
  failsafe: c.failsafe,
});

/** Configure a node. draft: components to start from instead of the node's (a template made for
    another chip, without pins: adopting opens this to set them). */
function ConfigDialog({
  close,
  n,
  onDone,
  draft: given,
}: {
  close: Close;
  n: NodeSummary;
  onDone: () => void;
  draft?: { title: string; components: ConfigComponent[] };
}) {
  // A template's components waiting for their pins: given right after adopting, else as the
  // server keeps them until a configuration is sent.
  const draft = given ?? n.draft ?? undefined;
  const [drivers, setDrivers] = useState<DriverDesc[] | null>(null);
  const [name, setName] = useState(n.name);
  const [initial] = useState<EditComp[]>(() => (draft ? draft.components : n.components).map(editComp));
  const [comps, setComps] = useState<EditComp[]>(initial);
  // Which outputs get a control on the Tunnel screen (kept on the server, not on the node).
  const { outputs, roles } = useOutputs();
  const [dash, setDash] = useState<Record<string, boolean>>({});
  const outKey = (c: EditComp, ch: string) => `${n.alias}.${c.id}.${ch}`;
  const onDash = (key: string) => dash[key] ?? outputs?.find((o) => o.key === key)?.dashboard ?? false;
  const dashChanged = Object.entries(dash).filter(([k, v]) => v !== (outputs?.find((o) => o.key === k)?.dashboard ?? false));
  // Servo outputs used as a motor (ESC), kept on the server too: on, and the highest throttle.
  const [motors, setMotors] = useState<Record<string, { on: boolean; max: number }>>({});
  const motorOf = (key: string) => {
    const o = outputs?.find((x) => x.key === key);
    return motors[key] ?? { on: !!o?.motor, max: o?.motor?.max ?? 100 };
  };
  const motorChanged = Object.entries(motors).filter(([k, m]) => {
    const o = outputs?.find((x) => x.key === k);
    return m.on !== !!o?.motor || (m.on && m.max !== (o?.motor?.max ?? 100));
  });
  /** The servo output of a servo component (its one output channel), or null. */
  const servoKey = (c: EditComp) => {
    if (c.driver !== 'servo_pwm') return null;
    const ch = cat(c.driver)?.channels.find((x) => x.dir === 'out');
    return ch ? outKey(c, ch.name) : null;
  };
  const isMotor = (c: EditComp) => {
    const k = servoKey(c);
    return !!k && motorOf(k).on;
  };
  // The output that drives the fan (D70), kept on the server: chosen here (undefined: unchanged).
  const [fanChoice, setFanChoice] = useState<string | null | undefined>(undefined);
  const fanKey = fanChoice !== undefined ? fanChoice : (roles.fan ?? null);
  const fanChanged = fanChoice !== undefined && fanChoice !== (roles.fan ?? null);
  /** The output of a component that can drive the fan (a PWM output or a 0–10 V DAC), or null. */
  const fanOutKey = (c: EditComp) => {
    if (!FAN_DRIVERS.includes(c.driver)) return null;
    const ch = cat(c.driver)?.channels.find((x) => x.dir === 'out');
    return ch ? outKey(c, ch.name) : null;
  };
  const isFan = (c: EditComp) => !!fanKey && fanOutKey(c) === fanKey;
  /** What drives the fan now, when another output does (choosing this one takes over), or null. */
  const fanOther = (c: EditComp): string | null => {
    if (!fanKey || fanKey === fanOutKey(c)) return null;
    if (comps.some((x) => fanOutKey(x) === fanKey)) return 'Another output of this node drives the fan; choosing this one takes over from it.';
    const o = outputs?.find((x) => x.key === fanKey);
    return o ? `Now ${o.component} on ${o.node_name} drives the fan; choosing this output takes over from it.` : null;
  };
  const fanRunning = useLive((s) => (s.control?.mode ?? 'stopped') !== 'stopped');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // A component just added: shown and marked, as it lands at the end of the list.
  const [added, setAdded] = useState<string | null>(null);
  useEffect(() => {
    if (added) document.getElementById(`comp-${added}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [added]);
  useEffect(() => {
    api
      .get('/api/nodes/{device_id}/catalog', { path: { device_id: n.device_id } })
      .then((r) => setDrivers(r.drivers))
      .catch((e: unknown) => setErr(errorMessage(e)));
  }, [n.device_id]);
  const cat = (d: string) => drivers?.find((x) => x.driver === d);
  const upd = (i: number, f: (c: EditComp) => EditComp) => setComps((cs) => cs.map((c, j) => (j === i ? f(c) : c)));

  const changeDriver = (i: number, d: string) =>
    upd(i, (c) => {
      const desc = cat(d);
      const params: Record<string, unknown> = {};
      for (const p of desc?.params ?? []) params[p.name] = p.default;
      const pins: Record<string, number> = {};
      for (const p of desc?.pins ?? []) pins[p.name] = c.pins[p.name] ?? 0;
      return { id: c.id, driver: d, pins, params, uses: {} }; // the failsafe goes back to the node's default
    });

  const addComponent = (driver: string, id: string) => {
    const params: Record<string, unknown> = {};
    for (const p of cat(driver)?.params ?? []) params[p.name] = p.default;
    setComps((cs) => [...cs, { id, driver, pins: {}, params, uses: {} }]);
    setAdded(id);
  };

  const send = () =>
    adminAction(async () => {
      setBusy(true);
      setErr('');
      try {
        if (name.trim() && name !== n.name) await api.patch('/api/nodes/{device_id}', { path: { device_id: n.device_id }, body: { name: name.trim() } });
        const components = configComponents();
        // An existing servo becomes a motor before its new setup goes out: it is at 0 % then, and the
        // server holds it while the node takes the setup (an angle kept could be throttle on a new
        // range). A servo that is new has no value yet: it becomes a motor after.
        const exists = (k: string) => !!outputs?.some((o) => o.key === k);
        const first = motorChanged.filter(([k, m]) => m.on && exists(k));
        for (const [key, m] of first) await api.put('/api/outputs/{key}/motor', { path: { key }, body: { on: true, max: m.max } });
        const r = await api.put('/api/nodes/{device_id}/config', {
          path: { device_id: n.device_id },
          body: { config: { schema: n.config?.schema ?? 1, batch_ms: n.config?.batch_ms ?? 100, components } },
        });
        if (fanChanged)
          await api.put('/api/output-roles/{role}', { path: { role: 'fan' }, body: { key: fanKey } }).catch((e: unknown) => {
            throw new Error(`The configuration was sent to the node, but the fan's output was not changed: ${errorMessage(e)}`);
          });
        for (const [key, on] of dashChanged) await api.put('/api/outputs/{key}/dashboard', { path: { key }, body: { on } });
        for (const [key, m] of motorChanged.filter((x) => !first.includes(x)))
          await api.put('/api/outputs/{key}/motor', { path: { key }, body: { on: m.on, max: m.max } });
        close();
        onDone();
        toast(r.applied ? `${name}: configuration checked and applied` : `${name} is offline: the configuration is saved and goes to the node when it connects`);
      } catch (e) {
        // also as a toast: the note is at the end of the dialog (e.g. "A sequence is running …")
        setErr(errorMessage(e));
        fail(e);
      } finally {
        setBusy(false);
      }
    }, 'Changing a node configuration needs the admin PIN.');

  // What the dialog holds now, as the node and a template take it.
  const configComponents = () =>
    comps.map((c) => {
      const out: Record<string, unknown> = { id: c.id, driver: c.driver, pins: c.pins, params: c.params };
      if (Object.keys(c.uses).length) out.uses = c.uses;
      // Every output says what it does without commands, even when it is the node's default.
      // a motor stops at 0 % throttle, the servo's lowest angle, at once (no rate limit on the node)
      if (isMotor(c)) {
        out.failsafe = motorFailsafe(c, cat(c.driver));
        out.params = { ...c.params, max_rate_deg_s: 0 };
      }
      else if (hasOutputs(cat(c.driver))) out.failsafe = failsafeOf(c);
      return out;
    });

  const saveTemplate = () =>
    promptText(
      'Save as template',
      'Template name',
      name.trim(),
      (title) => {
        const save = (replace: boolean) =>
          adminAction(async () => {
            try {
              await api.post('/api/node-templates', { body: { device_id: n.device_id, title: title.trim(), components: configComponents(), replace } });
              onDone(); // the Nodes screen loads the templates again, so Add node offers it at once
              toast(`Template “${title.trim()}” saved: Add node offers it for ${n.chip ? chipName(n.chip) : 'this kind of'} boards`);
            } catch (e) {
              if (e instanceof ApiError && e.code === 'exists' && !replace)
                confirmDialog('Replace the template?', `${errorMessage(e)} Replace it with this configuration?`, 'Replace', () => save(true));
              else fail(e);
            }
          }, 'Saving a template needs the admin PIN.');
        save(false);
      },
      'Its components, pins and settings, for further nodes with the same chip. On another chip its pins are left to choose.',
    );

  const forget = () =>
    confirmDialog(`Remove ${n.name}`, 'The node is forgotten by the tunnel computer. Its recorded data stays. To use it again, adopt it again.', 'Remove', () =>
      adminAction(async () => {
        await api.delete('/api/nodes/{device_id}', { path: { device_id: n.device_id } });
        close();
        onDone();
        toast(`${n.name} removed`);
      }),
    'danger');

  const chip = n.chip ? chipName(n.chip) : 'node';
  const problems = drivers ? configProblems(comps, cat, n.pins, chip) : new Map<string, string>();
  if (drivers)
    comps.forEach((c, i) => {
      const bad = isMotor(c) ? motorFailsafeProblem(c) : hasOutputs(cat(c.driver)) ? failsafeProblem(c, cat(c.driver)) : null;
      if (bad) problems.set(`${i}.failsafe`, bad);
      const k = servoKey(c);
      const m = k ? motorOf(k) : null;
      if (m?.on && !(m.max >= 1 && m.max <= 100)) problems.set(`${i}.motor`, 'The highest throttle must be between 1 and 100 %.');
      const fanBad = isFan(c) ? fanSetupProblem(c, cat(c.driver)) : null;
      if (fanBad) problems.set(`${i}.fan`, fanBad);
    });
  const dismiss = useDismiss(close);
  const changed =
    name.trim() !== n.name || JSON.stringify(comps) !== JSON.stringify(initial) || dashChanged.length > 0 || motorChanged.length > 0 || fanChanged;
  const unsaved = `Discard your changes to ${n.name}? They have not been sent to the node.`;
  return (
    <Modal
      title={`Configure ${n.name}`}
      help="nodes/configuring"
      className="nodecfg"
      close={close}
      unsaved={changed ? unsaved : null}
      footer={
        <>
          <button className="btn danger" onClick={forget}>
            Remove node
          </button>
          <button className="btn" disabled={!drivers || !comps.length || problems.size > 0} onClick={saveTemplate}>
            Save as template
          </button>
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          <button className="btn pri" disabled={busy || !drivers || problems.size > 0} onClick={send}>
            {busy ? 'Sending…' : 'Send to node'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {n.safe_mode ? (
          <div className="note crit">
            {safeModeText(n.safe_mode)} The node started without this configuration. Check it, for example the pins and the wiring, before sending it again.
          </div>
        ) : null}
        {(outputs ?? []).some((o) => o.node === n.device_id && o.kind === 'motor' && ((o.value ?? 0) > 0 || (o.reported ?? 0) > 0)) ? (
          <div className="note warn">A motor on this node is running. Sending stops its motors: they stay at 0 % until someone sets them again.</div>
        ) : null}
        {draft ? (
          <div className="note">
            <b>Started from “{draft.title}”</b>, made for another chip: its components, names and settings are here. Choose the GPIO each one is wired
            to on this {chip} (marked below), then send it to the node.
          </div>
        ) : (
          <p style={{ margin: 0 }}>Components run on this node. Forms come from the driver descriptions the node reports, so new drivers need no UI changes.</p>
        )}
        <div className="field">
          <label className="label" htmlFor="node-name">
            Name
          </label>
          <input id="node-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </div>
        {!drivers ? <div className="muted">{err || 'Loading the driver list…'}</div> : null}
        {drivers ? (
          <div className="comphead">
            <h3>
              Components <span className="muted">({comps.length})</span>
            </h3>
            <button
              className="btn sm pri"
              onClick={() =>
                openAddComponent(
                  drivers,
                  comps.map((c) => c.id),
                  addComponent,
                )
              }
            >
              <Icon name="plus" />
              Add component
            </button>
          </div>
        ) : null}
        {drivers && !comps.length ? <p className="muted" style={{ margin: 0 }}>No components yet: add the sensors and outputs wired to this node.</p> : null}
        {drivers
          ? comps.map((c, i) => {
              const desc = cat(c.driver);
              const notes = pinNotes(c, n.pins);
              return (
                <div key={i} id={`comp-${c.id}`} className={`compcard ${added === c.id ? 'added' : ''}`}>
                  <div className="ph">
                    <b className="mono">{c.id}</b>
                    <select
                      aria-label="Driver"
                      value={c.driver}
                      onChange={(e) => changeDriver(i, e.target.value)}
                      style={{ minHeight: 40, flex: '1 1 0', minWidth: 0, maxWidth: 440, marginLeft: 'auto' }}
                    >
                      {drivers.map((d) => (
                        <option key={d.driver} value={d.driver}>
                          {d.driver} · {d.title}
                        </option>
                      ))}
                    </select>
                    <button className="iconbtn" aria-label={`Remove ${c.id}`} onClick={() => setComps((cs) => cs.filter((_, j) => j !== i))}>
                      <Icon name="x" />
                    </button>
                  </div>
                  <div className="pb compedit">
                    {(desc?.pins ?? []).map((p) => {
                      const bad = problems.get(`${i}.pins.${p.name}`);
                      return (
                        <div className={`field ${bad ? 'bad' : ''}`} key={`pin-${p.name}`}>
                          <label className="label">{p.name === 'pin' ? 'GPIO pin' : `${p.name.toUpperCase()} pin`}</label>
                          {n.pins ? (
                            <select
                              value={c.pins[p.name] ?? ''}
                              aria-invalid={!!bad}
                              onChange={(e) => upd(i, (x) => ({ ...x, pins: { ...x.pins, [p.name]: Number(e.target.value) } }))}
                            >
                              {c.pins[p.name] === undefined ? <option value="">—</option> : null}
                              {[...new Set([...allowed(n.pins, p.role), ...(c.pins[p.name] === undefined ? [] : [c.pins[p.name]])])]
                                .sort((a, b) => a - b)
                                .map((g) => {
                                  const nt = notesOf(n.pins, g);
                                  return (
                                    <option key={g} value={g}>
                                      {g}
                                      {nt ? ` (${nt})` : ''}
                                    </option>
                                  );
                                })}
                            </select>
                          ) : (
                            // Firmware before 1.0.5 does not list its chip's pins: any number, the node checks it.
                            <input
                              type="number"
                              inputMode="numeric"
                              min={0}
                              max={63}
                              value={c.pins[p.name] ?? ''}
                              onChange={(e) => upd(i, (x) => ({ ...x, pins: { ...x.pins, [p.name]: Number(e.target.value) } }))}
                            />
                          )}
                          {bad ? <span className="hint err-text">{bad}</span> : null}
                        </div>
                      );
                    })}
                    {(desc?.uses ?? []).map((u) => (
                      <div className="field" key={`use-${u.name}`}>
                        <label className="label">{u.name}</label>
                        <select value={c.uses[u.name] ?? ''} onChange={(e) => upd(i, (x) => ({ ...x, uses: { ...x.uses, [u.name]: e.target.value } }))}>
                          <option value="">—</option>
                          {comps
                            .filter((o) => o.driver === u.driver)
                            .map((o) => (
                              <option key={o.id} value={o.id}>
                                {o.id}
                              </option>
                            ))}
                        </select>
                      </div>
                    ))}
                    {(desc?.params ?? []).map((p) =>
                      p.name === 'max_rate_deg_s' && isMotor(c) ? (
                        <div className="field" key={`par-${p.name}`}>
                          <span className="label">{p.name.replace(/_/g, ' ')}</span>
                          <span style={{ minHeight: 44, display: 'flex', alignItems: 'center', fontWeight: 600 }}>0 (no limit)</span>
                          <span className="hint muted">A motor stops at once; its controller (ESC) ramps by itself, and sequences can ramp.</span>
                        </div>
                      ) : (
                      <ParamField
                        key={`par-${p.name}`}
                        p={p}
                        value={c.params[p.name]}
                        problem={problems.get(`${i}.params.${p.name}`)}
                        onChange={(v) => upd(i, (x) => ({ ...x, params: { ...x.params, [p.name]: v } }))}
                      />
                      ),
                    )}
                    {(desc?.channels ?? [])
                      // RGB LEDs are one light on the screens: one choice for its three outputs
                      .filter((ch) => ch.dir === 'out' && (c.driver !== 'rgb_led' || ch.name === LIGHT_PARTS[0]) && !isFan(c))
                      .map((ch) => {
                        const keys = c.driver === 'rgb_led' ? LIGHT_PARTS.map((x) => outKey(c, x)) : [outKey(c, ch.name)];
                        const several = c.driver !== 'rgb_led' && !!desc && desc.channels.filter((x) => x.dir === 'out').length > 1;
                        return (
                          <label key={`dash-${ch.name}`} style={{ gridColumn: '1/-1', display: 'flex', gap: 8, alignItems: 'center', fontSize: 15 }}>
                            <input
                              type="checkbox"
                              style={{ width: 20, height: 20 }}
                              checked={onDash(keys[0])}
                              onChange={(e) => setDash((d) => ({ ...d, ...Object.fromEntries(keys.map((k) => [k, e.target.checked])) }))}
                            />{' '}
                            Show on the Tunnel screen{several ? ` (${ch.name})` : ''}:{' '}
                            {isMotor(c)
                              ? 'its throttle'
                              : c.driver === 'gpio_out'
                              ? 'a switch'
                              : c.driver === 'pwm_out' || c.driver === 'gp8403'
                                ? 'a slider'
                                : c.driver === 'rgb_led'
                                  ? 'its brightness and colour'
                                  : 'a control'}{' '}
                            beside the values
                          </label>
                        );
                      })}
                    {fanOutKey(c) ? (
                      <FanChoice
                        on={isFan(c)}
                        other={fanOther(c)}
                        locked={fanRunning}
                        problem={problems.get(`${i}.fan`)}
                        onChange={(on) => {
                          const key = fanOutKey(c)!;
                          // unticking gives back what the server has (the fan may be on another node)
                          setFanChoice(on ? key : roles.fan === key ? null : undefined);
                          if (on) {
                            // the fan starts at 0 %, follows at once and goes to 0 % within 1 s without commands
                            upd(i, (x) => ({
                              ...x,
                              params: { ...x.params, initial: 0, max_rate_pct_s: 0 },
                              failsafe: { timeout_ms: Math.min(failsafeOf(x).timeout_ms, FAN_FAILSAFE_MS), action: 'value', value: 0 },
                            }));
                            setDash((d) => ({ ...d, [key]: false }));
                          }
                        }}
                      />
                    ) : null}
                    {servoKey(c) ? (
                      <MotorEdit
                        id={c.id}
                        aoa={roles.aoa === servoKey(c)}
                        m={motorOf(servoKey(c)!)}
                        mapping={motorMapping(c.params, desc)}
                        problem={problems.get(`${i}.motor`)}
                        onChange={(m) => {
                          setMotors((ms) => ({ ...ms, [servoKey(c)!]: m }));
                          // a motor must stop within 1 s, and at once: no rate limit on the node
                          if (m.on)
                            upd(i, (x) => ({
                              ...x,
                              params: { ...x.params, max_rate_deg_s: 0 },
                              failsafe: { ...failsafeOf(x), timeout_ms: Math.min(failsafeOf(x).timeout_ms, MOTOR_MAX_MS) },
                            }));
                        }}
                      />
                    ) : null}
                    {isMotor(c) ? (
                      <MotorFailsafe c={c} onChange={(f) => upd(i, (x) => ({ ...x, failsafe: { ...f } }))} />
                    ) : hasOutputs(desc) ? (
                      <FailsafeEdit
                        c={c}
                        desc={desc}
                        onChange={(f) => upd(i, (x) => ({ ...x, failsafe: { ...f } }))}
                      />
                    ) : null}
                    {notes.length ? (
                      <div className="note warn" style={{ gridColumn: '1/-1', fontSize: 14 }}>
                        {notes.map((t) => (
                          <div key={t}>{t}.</div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })
          : null}
        {problems.size ? (
          <div className="note warn">
            {problems.size === 1 ? 'One setting is' : `${problems.size} settings are`} marked above: the node would refuse this configuration. Fix{' '}
            {problems.size === 1 ? 'it' : 'them'} to send it.
          </div>
        ) : null}
        {err && drivers ? <div className="note warn">{err}</div> : null}
      </div>
    </Modal>
  );
}

/** "Use as motor (ESC)" for a servo output: the same servo signal, read as throttle in %. */
function MotorEdit({ id, m, aoa, mapping, problem, onChange }: {
  id: string;
  /** it moves the angle of attack: it can't be a motor */
  aoa: boolean;
  m: { on: boolean; max: number };
  mapping: string;
  problem?: string;
  onChange: (m: { on: boolean; max: number }) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  return (
    <div className="fsedit">
      <label className="fs-title" style={{ cursor: 'pointer' }}>
        <input type="checkbox" checked={m.on} disabled={aoa && !m.on} onChange={(e) => onChange({ ...m, on: e.target.checked })} />
        <b>Use as motor (ESC)</b>
      </label>
      {aoa && !m.on ? <span className="hint muted">This servo moves the angle of attack. To use it as a motor, choose another output for the angle on the Tunnel screen first.</span> : null}
      <p className="hint muted" style={{ margin: 0 }}>
        The same servo signal, set as throttle: {mapping}. Motor controllers (ESCs) usually expect 1000 to 2000 µs: set min µs and max µs to that.
      </p>
      {m.on ? (
        <div className="fs-row">
          <div className={`field ${problem ? 'bad' : ''}`}>
            <label className="label" htmlFor={`motor-max-${id}`}>
              Highest throttle
            </label>
            <span className="fs-unit">
              <input
                id={`motor-max-${id}`}
                type="number"
                inputMode="numeric"
                min={1}
                max={100}
                step={1}
                aria-invalid={!!problem}
                value={text ?? String(m.max)}
                onChange={(e) => {
                  setText(e.target.value);
                  const v = parseFloat(e.target.value);
                  if (Number.isFinite(v)) onChange({ ...m, max: v });
                }}
                onBlur={() => setText(null)}
              />
              <span>%</span>
            </span>
            {problem ? <span className="hint err-text">{problem}</span> : <span className="hint muted">The screens and sequences can't set more.</span>}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ParamField({ p, value: stored, problem, onChange }: { p: ParamDesc; value: unknown; problem?: string; onChange: (v: unknown) => void }) {
  const label = p.name.replace(/_/g, ' ');
  // A parameter the stored configuration leaves out runs with the driver's default on the node:
  // show that value (an untouched field is still not sent).
  const value = stored === undefined || stored === null ? p.default : stored;
  // What the setting does, as the driver on the node describes it.
  const help = p.help ? <span className="hint muted">{p.help}</span> : null;
  if (p.type === 'int' && isAddress(p.name)) return <AddressField label={label} value={value} problem={problem} onChange={onChange} />;
  if (p.type === 'enum') {
    return (
      <div className="field">
        <label className="label">{label}</label>
        <select
          value={String(value ?? '')}
          onChange={(e) => {
            const raw = (p.values ?? []).find((x) => String(x) === e.target.value);
            onChange(raw ?? e.target.value);
          }}
        >
          {(p.values ?? []).map((v) => (
            <option key={String(v)} value={String(v)}>
              {isAddress(p.name) && typeof v === 'number' ? addressText(v) : String(v)}
            </option>
          ))}
        </select>
        {help}
      </div>
    );
  }
  if (p.type === 'bool') {
    return (
      <div className="field">
        <label className="label">{label}</label>
        <select value={value ? 'on' : 'off'} onChange={(e) => onChange(e.target.value === 'on')}>
          <option value="on">on</option>
          <option value="off">off</option>
        </select>
        {help}
      </div>
    );
  }
  if (p.type === 'int' || p.type === 'float') {
    return (
      <div className={`field ${problem ? 'bad' : ''}`}>
        <label className="label">{label}</label>
        <input
          type="number"
          aria-invalid={!!problem}
          inputMode="decimal"
          min={p.min}
          max={p.max}
          step={p.type === 'int' ? 1 : 'any'}
          value={value === undefined || value === null ? '' : String(value)}
          onChange={(e) => onChange(e.target.value === '' ? p.default : p.type === 'int' ? parseInt(e.target.value, 10) : parseFloat(e.target.value))}
        />
        {problem ? <span className="hint err-text">{problem}</span> : help}
      </div>
    );
  }
  return (
    <div className="field">
      <label className="label">{label}</label>
      <input value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
      {help}
    </div>
  );
}

/** An I²C address typed as on the datasheet ("0x26") or as a number ("38"). What cannot be
    read is passed on as text, so the dialog marks it (configProblems) and does not send it. */
function AddressField({ label, value, problem, onChange }: { label: string; value: unknown; problem?: string; onChange: (v: unknown) => void }) {
  const [text, setText] = useState(typeof value === 'number' ? hex(value) : String(value ?? ''));
  const n = parseAddress(text);
  return (
    <div className={`field ${problem ? 'bad' : ''}`}>
      <label className="label">{label}</label>
      <input
        className="mono"
        value={text}
        placeholder="e.g. 0x26"
        autoCapitalize="off"
        aria-invalid={!!problem}
        onChange={(e) => {
          setText(e.target.value);
          onChange(parseAddress(e.target.value) ?? e.target.value);
        }}
      />
      <span className={`hint ${problem ? 'err-text' : 'muted'}`}>{problem ?? (n !== null ? addressText(n) : '')}</span>
    </div>
  );
}

// ---------------------------------------------------------------- adopt / add
/** After adopting with a template made for another chip: Configure opens with its components
    and no pins, to choose them (the node itself starts empty). */
function openDraft(deviceId: string, name: string, draft: { title: string; components: ConfigComponent[] }, onDone: () => void): void {
  const node = useLive.getState().nodes.find((x) => x.device_id === deviceId);
  if (!node) return;
  const n: NodeSummary = { ...node, name, adopted: true, components: [] };
  openOverlay((c) => <ConfigDialog close={c} n={n} draft={draft} onDone={onDone} />);
}

function AdoptForm({
  deviceId,
  info,
  onAdopted,
  reload,
}: {
  deviceId: string;
  info: NodesResponse | null;
  onAdopted: (name: string) => void;
  reload: () => void;
}) {
  // Every template: one made for another chip brings its components and settings, and the pins
  // are chosen in Configure right after. From the live list: a node flashed just now was not
  // there when this dialog opened.
  const chip = useLive((s) => s.nodes.find((x) => x.device_id === deviceId)?.chip);
  const [removed, setRemoved] = useState<string[]>([]);
  const tpls = Object.entries(info?.templates ?? {}).filter(([k]) => !removed.includes(k));
  const otherChip = (t: { chips?: string[] | null }) => !!(t.chips && chip && !t.chips.includes(chip));
  const [name, setName] = useState('');
  const [tpl, setTpl] = useState('empty');
  const [busy, setBusy] = useState(false);
  const sel = info?.templates[tpl];
  const adopt = () =>
    adminAction(async () => {
      setBusy(true);
      try {
        const r = await api.post('/api/nodes/{device_id}/adopt', { path: { device_id: deviceId }, body: { name: name.trim(), template: tpl } });
        onAdopted(name.trim());
        if (r.draft) openDraft(deviceId, name.trim(), { title: sel?.title ?? tpl, components: r.draft }, reload);
      } finally {
        setBusy(false);
      }
    }, 'Adopting a node needs the admin PIN.');
  const remove = () =>
    confirmDialog(`Delete “${sel?.title}”`, 'The template is deleted. Nodes adopted from it keep their configuration.', 'Delete', () =>
      adminAction(async () => {
        await api.delete('/api/node-templates/{key}', { path: { key: tpl } });
        setRemoved((r) => [...r, tpl]);
        setTpl('empty');
        reload(); // later dialogs get the list without it
        toast('Template deleted');
      }),
    'danger');
  const option = ([k, t]: [string, { title: string; chips?: string[] | null }]) => (
    <option key={k} value={k}>
      {t.title}
      {otherChip(t) ? ` · pins to set (made for ${(t.chips ?? []).map(chipName).join(', ')})` : ''}
    </option>
  );
  const builtIn = tpls.filter(([, t]) => !t.user);
  const saved = tpls.filter(([, t]) => t.user);
  return (
    <>
      <div className="field">
        <label className="label" htmlFor="nn">
          Name
        </label>
        <input id="nn" value={name} placeholder="e.g. AoA servo" maxLength={60} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="field">
        <label className="label" htmlFor="nt">
          Start from template
        </label>
        <select id="nt" value={tpl} onChange={(e) => setTpl(e.target.value)}>
          {saved.length ? (
            <>
              <optgroup label="Built in">{builtIn.map(option)}</optgroup>
              <optgroup label="Saved from a node">{saved.map(option)}</optgroup>
            </>
          ) : (
            builtIn.map(option)
          )}
        </select>
        {sel && otherChip(sel) ? (
          <span className="hint muted">
            Made for the {(sel.chips ?? []).map(chipName).join(', ')}: its components, names and settings are taken, and you choose the pins for this{' '}
            {chip ? chipName(chip) : 'board'} right after adopting.
          </span>
        ) : null}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button className="btn pri" style={{ flex: 1 }} disabled={!name.trim() || busy} onClick={adopt}>
          {busy ? 'Adopting…' : 'Adopt node'}
        </button>
        {sel?.user ? (
          <button className="btn" onClick={remove}>
            <Icon name="trash" />
            Delete template
          </button>
        ) : null}
      </div>
    </>
  );
}

function AdoptDialog({ close, deviceId, info, onDone }: { close: Close; deviceId: string; info: NodesResponse | null; onDone: () => void }) {
  return (
    <Modal title="Adopt node" help="nodes/adding-a-node#adopt" close={close} form>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>
          Node <span className="mono">{deviceId}</span> is online but not adopted yet. Give it a name and a starting configuration.
        </p>
        <AdoptForm
          deviceId={deviceId}
          info={info}
          reload={onDone}
          onAdopted={(name) => {
            close();
            onDone();
            toast(`${name} adopted`);
          }}
        />
      </div>
    </Modal>
  );
}

type ConsoleSource = { kind: 'pi'; port: string } | { kind: 'here'; board: FlashedBoard } | null;

/** Lines of the agent's console job that are its own, not the node's. */
const AGENT_LINE = /^(\$ |Finished\.$|Failed \(exit code|Reading the node's console\.$|The board left USB)/;

const STEP_ICON: Record<StepState, ReactElement> = {
  ok: <Icon name="check" className="ok" />,
  bad: <Icon name="x" className="bad" />,
  run: <span className="spin" />,
  wait: <span className="dot" />,
};

/** Step 3 of Add node: reads the console of the node just flashed (through the Pi's agent, or in
    the browser for one plugged into this computer) and shows how far it got, and when a step does
    not move on, why and what to do (lib/nodeconsole.ts). A board in its download mode, or one
    that says nothing, is restarted once by itself. */
function JoinWatch({ source, online, onDevice }: { source: ConsoleSource; online: boolean; onDevice: (id: string) => void }) {
  const watch = useRef(new ConsoleWatch()).current;
  const startedAt = useRef(performance.now());
  const [, setTick] = useState(0);
  const bump = () => setTick((t) => t + 1);
  const [note, setNote] = useState('');
  const restartRef = useRef<(() => Promise<void>) | null>(null);
  const autoRestarted = useRef(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useLive((s) => (jobId ? (s.jobs[jobId] ?? null) : null));
  const seen = useRef(0);
  const [hereDone, setHereDone] = useState(false); // the browser's reading has ended (three minutes)

  const feed = (line: string) => {
    if (AGENT_LINE.test(line)) return;
    const id = watch.deviceId;
    watch.feed(line);
    if (watch.deviceId && watch.deviceId !== id) onDevice(watch.deviceId);
  };

  // Reading: the agent's console job (Pi), or the browser's own reader (this computer).
  const kind = source?.kind;
  useEffect(() => {
    if (!source) return;
    if (source.kind === 'here') {
      const onLine = (line: string) => {
        feed(line);
        bump();
      };
      let con = new BrowserConsole(source.board, onLine);
      void con.run().finally(() => setHereDone(true));
      // After its three minutes the reading has ended and the port is closed: Restart reads the
      // board once more, and restarts it as soon as the port is open.
      restartRef.current = async () => {
        if (con.ended) {
          con = new BrowserConsole(con.board, onLine);
          setHereDone(false);
          const again = con;
          void again.run().finally(() => setHereDone(true));
        }
        await con.restart();
      };
      return () => void con.stop();
    }
    const start = (restart: boolean) =>
      api
        .post('/api/nodes/console', { body: { port: source.port, restart } })
        .then((j) => {
          useLive.setState((s) => ({ jobs: { ...s.jobs, [j.id]: s.jobs[j.id] ?? j } }));
          seen.current = 0;
          setJobId(j.id);
        })
        .catch((e) => setNote(`The console cannot be read: ${errorMessage(e)}`));
    // A new reading on the Pi, with the board restarted first.
    restartRef.current = () => start(true);
    void start(false);
    return () => void api.post('/api/nodes/console/stop').catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  // New lines of the agent's job (its events carry only the last ones, with the count of all).
  useEffect(() => {
    if (!job) return;
    const total = job.lines ?? job.log.length;
    const fresh = Math.min(total - seen.current, job.log.length);
    if (fresh > 0) job.log.slice(-fresh).forEach(feed);
    seen.current = total; // shown with the next tick (below), within a second
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job]);

  // Once a second: the advice depends on how long the node has been quiet.
  useEffect(() => {
    const t = window.setInterval(bump, 1000);
    return () => window.clearInterval(t);
  }, []);

  const quietS = (performance.now() - (watch.lastLine || startedAt.current)) / 1000;
  const elapsedS = (performance.now() - startedAt.current) / 1000;
  // Automatic first aid: a board left in its download mode, or one silent for 8 s, is restarted once.
  useEffect(() => {
    if (autoRestarted.current || online || !restartRef.current) return;
    if (watch.download || (!watch.started && elapsedS > 8)) {
      autoRestarted.current = true;
      setNote(
        `${watch.download ? 'It waited in its download mode' : 'Nothing came from its firmware'}, so it was restarted once by itself. ` +
          'If it still does not start, press its RESET (EN) button.',
      );
      void restartRef.current().catch(() => undefined);
    }
  }, [online, watch.download, watch.started, elapsedS]);

  const reading = source?.kind === 'here' ? !hereDone : job ? job.state === 'running' : !!jobId || !note;
  // Silence only means something while the console is read.
  const d = diagnosis(watch, online, reading ? quietS : 0);
  return (
    <>
      <ul className="steps" data-testid="join-steps">
        {d.steps.map((s) => (
          <li key={s.label} className={s.state}>
            {STEP_ICON[s.state]}
            <span>
              {s.label}
              {s.detail ? <span className="muted"> · {s.detail}</span> : null}
            </span>
          </li>
        ))}
      </ul>
      {d.problem ? (
        <div className="note warn" role="status">
          <b>{d.problem.title}.</b> {d.problem.text}
        </div>
      ) : null}
      {note ? <div className="muted" style={{ fontSize: 14 }}>{note}</div> : null}
      {!source ? (
        <div className="muted" style={{ fontSize: 14 }}>
          The console of this board cannot be read here. If it does not appear within a minute, press its RESET (EN) button.
        </div>
      ) : null}
      <details>
        <summary className="muted" style={{ fontSize: 14 }}>
          The node&apos;s console ({watch.lines.length} lines{reading ? '' : ', no longer read'})
        </summary>
        <LogBox height={160} testId="node-console" text={watch.lines.join('\n')} />
      </details>
      {source ? (
        <button
          className="btn sm"
          style={{ alignSelf: 'flex-start' }}
          onClick={() => void restartRef.current?.().catch((e) => setNote(`The node could not be restarted: ${errorMessage(e)}. Press its RESET (EN) button.`))}
        >
          <Icon name="refresh" />
          Restart the node
        </button>
      ) : null}
    </>
  );
}

function AddNode({ close, info, onDone }: { close: Close; info: NodesResponse | null; onDone: () => void }) {
  const [step, setStep] = useState(0);
  const [ports, setPorts] = useState<SerialPort[] | null>(null);
  const [port, setPort] = useState('');
  const [portErr, setPortErr] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useLive((s) => (jobId ? (s.jobs[jobId] ?? null) : null));
  const nodes = useLive((s) => s.nodes);
  const [known] = useState(() => new Set(useLive.getState().nodes.filter((n) => !n.adopted).map((n) => n.device_id)));
  // The node's id as its console tells it (step 3): a board flashed before is known already, and
  // one that was adopted comes back adopted.
  const [consoleId, setConsoleId] = useState('');
  const newNode = nodes.find((n) => !n.adopted && n.online && (!known.has(n.device_id) || n.device_id === consoleId)) ?? null;
  const backAdopted = nodes.find((n) => n.adopted && n.online && n.device_id === consoleId) ?? null;
  const fw = info?.firmware.version;
  // Where the ESP32 is plugged in: the Pi (its agent flashes it), or the computer showing this page
  // (the browser flashes it with Web Serial, D54). Not offered on the touchscreen: that is the Pi.
  const onPi = ['localhost', '127.0.0.1'].includes(location.hostname);
  const [where, setWhere] = useState<'pi' | 'here'>('pi');
  const [local, setLocal] = useState<{ state: 'running' | 'done' | 'failed'; lines: string[]; pct: number; error?: string } | null>(null);
  const [herePort, setHerePort] = useState<FlashedBoard | null>(null);
  const hereProblem = webSerialProblem();
  const httpsPort = useLive((s) => s.system?.https_port ?? null);

  const load = () =>
    adminAction(async () => {
      try {
        const r = await api.get('/api/serial-ports');
        setPorts(r.ports);
        setPort((p) => p || r.ports[0]?.port || '');
      } catch (e) {
        setPortErr(errorMessage(e));
        setPorts([]);
      }
    }, 'Adding a node needs the admin PIN.');
  const scan = () => {
    setPortErr('');
    setPorts(null);
    load();
  };
  useEffect(load, []);

  // 0 port · 1 flashing · 2 waiting for the node · 3 adopt
  const flashed = where === 'pi' ? job?.state === 'done' : local?.state === 'done';
  const phase = step === 0 ? 0 : !flashed ? 1 : newNode ? 3 : 2;

  const flashHere = () =>
    adminAction(async () => {
      setLocal({ state: 'running', lines: [], pct: 0 });
      setStep(1);
      try {
        const flashed = await flashFromBrowser('', {
          line: (t) => setLocal((l) => l && { ...l, lines: [...l.lines.slice(-300), t] }),
          percent: (pct) => setLocal((l) => l && { ...l, pct }),
        });
        setHerePort(flashed);
        setLocal((l) => l && { ...l, state: 'done', pct: 100 });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'admin_required') {
          setLocal(null); // the PIN ran out: adminAction asks for it again, then this starts over
          setStep(0);
          throw e;
        }
        setLocal((l) => l && { ...l, state: 'failed', error: errorMessage(e) });
      }
    }, 'Adding a node needs the admin PIN.');

  const flash = () =>
    adminAction(async () => {
      const j = await api.post('/api/nodes/flash', { body: { port, name: '' } });
      useLive.setState((s) => ({ jobs: { ...s.jobs, [j.id]: s.jobs[j.id] ?? j } }));
      setJobId(j.id);
      setStep(1);
    }, 'Adding a node needs the admin PIN.');

  const sel = ports?.find((p) => p.port === port);
  return (
    <Modal title="Add node" help="nodes/adding-a-node" close={close} form>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {phase === 0 && !onPi ? (
          <div className="seg" role="group" aria-label="Where the ESP32 is plugged in">
            <button className={where === 'pi' ? 'on' : ''} onClick={() => setWhere('pi')}>
              Plugged into the Pi
            </button>
            <button className={where === 'here' ? 'on' : ''} onClick={() => setWhere('here')}>
              Plugged into this computer
            </button>
          </div>
        ) : null}
        {phase === 0 && where === 'here' ? (
          <>
            <p style={{ margin: 0 }}>
              <b>1. Connect</b> the new ESP32 with a USB cable (a data cable: some only charge) to this computer. The browser then lists its serial
              ports: choose the ESP32.
            </p>
            {hereProblem ? (
              <div className="note warn">
                {hereProblem}
                {!window.isSecureContext && httpsPort ? (
                  <>
                    {' '}
                    Open{' '}
                    <a href={`https://${location.hostname}${httpsPort === 443 ? '' : `:${httpsPort}`}${location.pathname}#nodes`}>
                      {`https://${location.hostname}${httpsPort === 443 ? '' : `:${httpsPort}`}`}
                    </a>{' '}
                    and accept the browser&apos;s warning once (the Pi&apos;s own certificate).
                  </>
                ) : !window.isSecureContext ? (
                  ' HTTPS is not running on this system: see the log of the backend (./windtunnel logs).'
                ) : null}
              </div>
            ) : null}
            <button className="btn pri" disabled={!!hereProblem} onClick={flashHere}>
              Choose the port and flash {fw ?? ''}
            </button>
          </>
        ) : null}
        {phase === 0 && where === 'pi' ? (
          <>
            <p style={{ margin: 0 }}>
              <b>1. Connect</b> the new ESP32 with a USB cable to one of the Pi&apos;s USB ports.
            </p>
            {ports === null ? (
              <div className="muted">Looking for USB serial ports…</div>
            ) : ports.length ? (
              <>
                {ports.length > 1 ? (
                  <div className="field">
                    <label className="label" htmlFor="port">
                      Port
                    </label>
                    <select id="port" value={port} onChange={(e) => setPort(e.target.value)}>
                      {ports.map((p) => (
                        <option key={p.port} value={p.port}>
                          {p.port} · {p.description}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}
                <div className="note">
                  Found <span className="mono">{sel?.port}</span>
                  {sel?.usb_id ? ` · USB ${sel.usb_id}` : ''}
                  {sel?.description ? ` · ${sel.description}` : ''}
                </div>
              </>
            ) : (
              <div className="note warn">
                {portErr || 'No ESP32 found. Check the cable (some cables only charge) and try again.'}{' '}
                <button className="btn sm" style={{ marginLeft: 8 }} onClick={scan}>
                  Search again
                </button>
              </div>
            )}
            <button className="btn pri" disabled={!port} onClick={flash}>
              Flash firmware {fw ?? ''}
            </button>
          </>
        ) : null}
        {phase === 1 ? (
          <>
            <p style={{ margin: 0 }}>
              <b>2. Flashing:</b> it finds out which chip the board has (ESP32, ESP32-S3, ESP32-C3, …), then writes the firmware for it and the network
              settings (tunnel network, Pi address, node key)…
            </p>
            {where === 'pi' ? (
              <>
                <div className={`bar ${job?.state === 'running' ? 'ind' : ''}`}>
                  <i style={{ width: job?.state === 'done' ? '100%' : '0%' }} />
                </div>
                <JobLog job={job} />
              </>
            ) : (
              <>
                <div className="bar">
                  <i style={{ width: `${local?.pct ?? 0}%` }} />
                </div>
                <LogBox height={140} testId="job-log" text={`${(local?.lines ?? []).join('\n')}${local?.error ? `\nError: ${local.error}` : ''}`} />
              </>
            )}
            {(where === 'pi' ? job?.state : local?.state) === 'failed' ? (
              <button className="btn" onClick={() => setStep(0)}>
                Try again
              </button>
            ) : null}
          </>
        ) : null}
        {phase === 2 && backAdopted ? (
          <>
            <div className="note ok">
              This board is <b>{backAdopted.name}</b>, adopted before: it is back online with the new firmware and keeps its settings.
            </div>
            <button className="btn pri" onClick={close}>
              Close
            </button>
          </>
        ) : phase === 2 ? (
          <>
            <p style={{ margin: 0 }}>
              <b>3. Joining</b> the network: what the node reports on its USB console. This usually takes less than a minute.
            </p>
            <JoinWatch
              key={where === 'pi' ? `pi-${jobId}` : 'here'}
              source={where === 'pi' ? { kind: 'pi', port } : herePort ? { kind: 'here', board: herePort } : null}
              online={!!newNode}
              onDevice={setConsoleId}
            />
          </>
        ) : null}
        {phase === 3 && newNode ? (
          <>
            <p style={{ margin: 0 }}>
              <b>4. Adopt</b> node <span className="mono">{newNode.device_id}</span>: it is online. You can unplug it from{' '}
              {where === 'pi' ? 'the Pi' : 'this computer'} now.
            </p>
            <AdoptForm
              deviceId={newNode.device_id}
              info={info}
              reload={onDone}
              onAdopted={(name) => {
                close();
                onDone();
                toast(`${name} adopted`);
              }}
            />
          </>
        ) : null}
      </div>
    </Modal>
  );
}
