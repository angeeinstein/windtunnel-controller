/* Nodes screen (mockup WT.views.nodes): node cards with components, identify, configure,
   restart, firmware update, Add node over USB (serial port → flash → new node → adopt). */
import { useEffect, useMemo, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { DriverDesc, Job, NodeComponent, NodeSummary, NodesResponse, ParamDesc, SerialPort } from '../api/models';
import { dur, fmt } from '../lib/format';
import { useLoad } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { useLive } from '../store/live';
import { adminAction, confirmDialog, requireAdmin } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';

const fail = (e: unknown) => toast(errorMessage(e), 'err');
/** ESP32 strapping pins: they work, but are better avoided in new wiring. */
const STRAPPING = [0, 2, 5, 12, 15];
const GPIOS = [0, 1, 2, 3, 4, 5, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33, 34, 35, 36, 39];

const pinsText = (c: NodeComponent) => {
  const p = Object.entries(c.pins ?? {}).map(([k, v]) => `${k.toUpperCase()} ${v}`);
  const u = Object.entries(c.uses ?? {}).map(([k, v]) => `${k} ${v}`);
  return [...p, ...u].join(' · ') || '—';
};
const paramText = (k: string, v: unknown): string => {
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
const strapNote = (c: { pins?: Record<string, number> }) => {
  const s = Object.values(c.pins ?? {}).filter((p) => STRAPPING.includes(p));
  return s.length ? `GPIO${s.join(', GPIO')} ${s.length > 1 ? 'are strapping pins' : 'is a strapping pin'}` : '';
};

export function NodesView() {
  const nodes = useLive((s) => s.nodes);
  const [info, reload] = useLoad(() => api.get('/api/nodes'));
  const fw = info?.firmware.version;
  const outdated = nodes.filter((n) => n.adopted && n.online && fw && n.fw && n.fw !== fw);

  return (
    <div className="page">
      <div className="page-h">
        <div>
          <h1>Nodes</h1>
          <p>
            ESP32 sensor and actuator nodes on the tunnel network <span className="mono">windtunnel</span>. All run the same firmware; what each one does is set by
            its configuration.
          </p>
        </div>
        <span className="sp" />
        {outdated.length ? (
          <button className="btn" onClick={() => requireAdmin(() => openOta(outdated, info!), 'Firmware updates need the admin PIN.')}>
            <Icon name="refresh" />
            Update all nodes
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
          <dt>Firmware</dt>
          <dd>
            {n.fw ?? '—'}{' '}
            {n.ota ? (
              <span className="pill acc">updating {fmt(n.ota.percent, 0)} %</span>
            ) : fw && n.fw && n.fw !== fw && n.adopted ? (
              <button className="btn sm" style={{ minHeight: 28 }} disabled={!n.online} onClick={() => requireAdmin(() => openOta([n], info!), 'Firmware updates need the admin PIN.')}>
                <Icon name="lock" />
                Update to {fw}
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
        {n.config_error ? (
          <div className="note warn">
            The node did not accept its configuration and keeps running the previous one: <span className="mono">{n.config_error}</span>. Edit the
            configuration to fix it.
          </div>
        ) : null}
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
                      {c.status !== 'ok' && n.online ? <div style={{ color: 'var(--warn)', fontSize: 13 }}>{c.status}</div> : null}
                    </td>
                    <td className="mono">{c.driver}</td>
                    <td className="num">{pinsText(c)}</td>
                    <td>
                      {paramsText(c)}
                      {strapNote(c) ? <div style={{ color: 'var(--warn)', fontSize: 13 }}>{strapNote(c)}</div> : null}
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
                          onClick={() =>
                            void api
                              .post('/api/nodes/{device_id}/action', { path: { device_id: n.device_id }, body: { component: c.id, action: a, args: {} } })
                              .then(() => toast(`${n.name}: ${a} ${c.id} done`), fail)
                          }
                        >
                          {a.charAt(0).toUpperCase() + a.slice(1)}
                        </button>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted" style={{ margin: 0 }}>
              {n.adopted ? 'No components configured. Tap Configure to add some.' : 'Adopt this node to give it a name and a configuration.'}
            </p>
          )}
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
    <div className="log" style={{ height: 140 }} data-testid="job-log">
      {job.log.join('\n')}
      {job.state === 'failed' && job.error && !job.log.some((l) => l.includes(job.error!)) ? `\nError: ${job.error}` : ''}
    </div>
  );
}

function OtaDialog({ close, ids, info }: { close: Close; ids: string[]; info: NodesResponse }) {
  const allNodes = useLive((s) => s.nodes);
  const nodes = allNodes.filter((n) => ids.includes(n.device_id));
  const jobs = useLive((s) => s.jobs);
  const [jobId, setJobId] = useState<string | null>(null);
  const job = jobId ? jobs[jobId] : null;
  const fw = info.firmware.version;
  const start = () =>
    adminAction(async () => {
      const j = await api.post('/api/nodes/ota', { body: { ids } });
      useLive.setState((s) => ({ jobs: { ...s.jobs, [j.id]: s.jobs[j.id] ?? j } }));
      setJobId(j.id);
    }, 'Firmware updates need the admin PIN.');
  return (
    <Modal
      title="Update node firmware"
      close={close}
      footer={
        <>
          <button className="btn" onClick={close}>
            Close
          </button>
          <button className="btn pri" disabled={!!job && job.state === 'running'} onClick={start}>
            Start update
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>
          Firmware {fw}. Each node downloads the image from the Pi, restarts, and goes back to the old version by itself if the new one does not come up.
        </p>
        {nodes.map((n) => {
          const done = n.fw === fw;
          const pct = done ? 100 : (n.ota?.percent ?? 0);
          return (
            <div key={n.device_id}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <b>{n.name}</b>
                <span className="muted">
                  {done ? `running ${n.fw} ✓` : n.ota ? (pct >= 100 ? 'restarting…' : `downloading ${fmt(pct, 0)} %`) : !n.online ? 'offline' : job ? 'waiting' : `${n.fw} → ${fw}`}
                </span>
              </div>
              <div className="bar">
                <i style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })}
        <JobLog job={job} />
        {job?.state === 'done' ? <div className="note">All nodes updated.</div> : null}
      </div>
    </Modal>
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

function ConfigDialog({ close, n, onDone }: { close: Close; n: NodeSummary; onDone: () => void }) {
  const [drivers, setDrivers] = useState<DriverDesc[] | null>(null);
  const [name, setName] = useState(n.name);
  const [initial] = useState<EditComp[]>(() =>
    n.components.map((c) => ({ id: c.id, driver: c.driver, pins: { ...(c.pins ?? {}) }, params: { ...(c.params ?? {}) }, uses: { ...(c.uses ?? {}) }, failsafe: c.failsafe })),
  );
  const [comps, setComps] = useState<EditComp[]>(initial);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [newDrv, setNewDrv] = useState('');
  const [newId, setNewId] = useState('');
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
      return { id: c.id, driver: d, pins, params, uses: {} };
    });

  const send = () =>
    adminAction(async () => {
      setBusy(true);
      setErr('');
      try {
        if (name.trim() && name !== n.name) await api.patch('/api/nodes/{device_id}', { path: { device_id: n.device_id }, body: { name: name.trim() } });
        const components = comps.map((c) => {
          const out: Record<string, unknown> = { id: c.id, driver: c.driver, pins: c.pins, params: c.params };
          if (Object.keys(c.uses).length) out.uses = c.uses;
          if (c.failsafe) out.failsafe = c.failsafe;
          return out;
        });
        const r = await api.put('/api/nodes/{device_id}/config', {
          path: { device_id: n.device_id },
          body: { config: { schema: n.config?.schema ?? 1, batch_ms: n.config?.batch_ms ?? 100, components } },
        });
        close();
        onDone();
        toast(r.applied ? `${name}: configuration checked and applied` : `${name} is offline: the configuration is saved and goes to the node when it connects`);
      } catch (e) {
        setErr(errorMessage(e));
      } finally {
        setBusy(false);
      }
    }, 'Changing a node configuration needs the admin PIN.');

  const forget = () =>
    confirmDialog(`Remove ${n.name}`, 'The node is forgotten by the tunnel computer. Its recorded data stays. To use it again, adopt it again.', 'Remove', () =>
      adminAction(async () => {
        await api.delete('/api/nodes/{device_id}', { path: { device_id: n.device_id } });
        close();
        onDone();
        toast(`${n.name} removed`);
      }),
    'danger');

  const dismiss = useDismiss(close);
  const changed = name.trim() !== n.name || JSON.stringify(comps) !== JSON.stringify(initial) || !!newId;
  return (
    <Modal
      title={`Configure ${n.name}`}
      close={close}
      unsaved={changed ? `Discard your changes to ${n.name}? They have not been sent to the node.` : null}
      footer={
        <>
          <button className="btn danger" onClick={forget}>
            Remove node
          </button>
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          <button className="btn pri" disabled={busy || !drivers} onClick={send}>
            {busy ? 'Sending…' : 'Send to node'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>Components run on this node. Forms come from the driver descriptions the node reports, so new drivers need no UI changes.</p>
        <div className="field">
          <label className="label" htmlFor="node-name">
            Name
          </label>
          <input id="node-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </div>
        {!drivers ? <div className="muted">{err || 'Loading the driver list…'}</div> : null}
        {drivers
          ? comps.map((c, i) => {
              const desc = cat(c.driver);
              const note = strapNote(c);
              return (
                <div key={i} className="panel" style={{ boxShadow: 'none' }}>
                  <div className="ph">
                    <b className="mono">{c.id}</b>
                    <span className="sp" />
                    <select aria-label="Driver" value={c.driver} onChange={(e) => changeDriver(i, e.target.value)} style={{ minHeight: 36 }}>
                      {drivers.map((d) => (
                        <option key={d.driver} value={d.driver}>
                          {d.driver}
                        </option>
                      ))}
                    </select>
                    <button className="iconbtn" aria-label={`Remove ${c.id}`} onClick={() => setComps((cs) => cs.filter((_, j) => j !== i))}>
                      <Icon name="x" />
                    </button>
                  </div>
                  <div className="pb compedit">
                    {(desc?.pins ?? []).map((p) => (
                      <div className="field" key={`pin-${p.name}`}>
                        <label className="label">{p.name.toUpperCase()} pin</label>
                        <select value={c.pins[p.name] ?? ''} onChange={(e) => upd(i, (x) => ({ ...x, pins: { ...x.pins, [p.name]: Number(e.target.value) } }))}>
                          {c.pins[p.name] === undefined ? <option value="">—</option> : null}
                          {GPIOS.map((g) => (
                            <option key={g} value={g}>
                              {g}
                              {STRAPPING.includes(g) ? ' (strapping)' : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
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
                    {(desc?.params ?? []).map((p) => (
                      <ParamField key={`par-${p.name}`} p={p} value={c.params[p.name]} onChange={(v) => upd(i, (x) => ({ ...x, params: { ...x.params, [p.name]: v } }))} />
                    ))}
                    {note ? (
                      <div className="note warn" style={{ gridColumn: '1/-1', fontSize: 14 }}>
                        {note}: works, but avoid it in new wiring.
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })
          : null}
        {drivers ? (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div className="field" style={{ flex: '1 1 140px' }}>
              <label className="label" htmlFor="nc-drv">
                Add component
              </label>
              <select id="nc-drv" value={newDrv} onChange={(e) => setNewDrv(e.target.value)}>
                <option value="">Choose a driver (e.g. servo_pwm for an AoA servo)</option>
                {drivers.map((d) => (
                  <option key={d.driver} value={d.driver}>
                    {d.driver} · {d.title}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ flex: '1 1 120px' }}>
              <label className="label" htmlFor="nc-id">
                Component name
              </label>
              <input id="nc-id" className="mono" value={newId} placeholder="e.g. aoa" onChange={(e) => setNewId(e.target.value.replace(/[^a-z0-9_]/gi, '').toLowerCase())} />
            </div>
            <button
              className="btn"
              disabled={!newDrv || !newId || comps.some((c) => c.id === newId)}
              onClick={() => {
                const desc = cat(newDrv);
                const params: Record<string, unknown> = {};
                for (const p of desc?.params ?? []) params[p.name] = p.default;
                setComps((cs) => [...cs, { id: newId, driver: newDrv, pins: {}, params, uses: {} }]);
                setNewId('');
                setNewDrv('');
              }}
            >
              <Icon name="plus" />
              Add component
            </button>
          </div>
        ) : null}
        {err && drivers ? <div className="note warn">{err}</div> : null}
      </div>
    </Modal>
  );
}

function ParamField({ p, value, onChange }: { p: ParamDesc; value: unknown; onChange: (v: unknown) => void }) {
  const label = p.name.replace(/_/g, ' ');
  if (p.type === 'enum') {
    return (
      <div className="field">
        <label className="label">{label}</label>
        <select
          value={String(value ?? p.default ?? '')}
          onChange={(e) => {
            const raw = (p.values ?? []).find((x) => String(x) === e.target.value);
            onChange(raw ?? e.target.value);
          }}
        >
          {(p.values ?? []).map((v) => (
            <option key={String(v)} value={String(v)}>
              {String(v)}
            </option>
          ))}
        </select>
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
      </div>
    );
  }
  if (p.type === 'int' || p.type === 'float') {
    return (
      <div className="field">
        <label className="label">{label}</label>
        <input
          type="number"
          inputMode="decimal"
          min={p.min}
          max={p.max}
          step={p.type === 'int' ? 1 : 'any'}
          value={value === undefined || value === null ? '' : String(value)}
          onChange={(e) => onChange(e.target.value === '' ? p.default : p.type === 'int' ? parseInt(e.target.value, 10) : parseFloat(e.target.value))}
        />
      </div>
    );
  }
  return (
    <div className="field">
      <label className="label">{label}</label>
      <input value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

// ---------------------------------------------------------------- adopt / add
function AdoptForm({ deviceId, info, onAdopted }: { deviceId: string; info: NodesResponse | null; onAdopted: (name: string) => void }) {
  const tpls = Object.entries(info?.templates ?? {});
  const [name, setName] = useState('');
  const [tpl, setTpl] = useState(tpls.find(([k]) => k === 'empty')?.[0] ?? tpls[0]?.[0] ?? 'empty');
  const [busy, setBusy] = useState(false);
  const adopt = () =>
    adminAction(async () => {
      setBusy(true);
      try {
        await api.post('/api/nodes/{device_id}/adopt', { path: { device_id: deviceId }, body: { name: name.trim(), template: tpl } });
        onAdopted(name.trim());
      } finally {
        setBusy(false);
      }
    }, 'Adopting a node needs the admin PIN.');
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
          {tpls.map(([k, t]) => (
            <option key={k} value={k}>
              {t.title}
            </option>
          ))}
        </select>
      </div>
      <button className="btn pri" disabled={!name.trim() || busy} onClick={adopt}>
        {busy ? 'Adopting…' : 'Adopt node'}
      </button>
    </>
  );
}

function AdoptDialog({ close, deviceId, info, onDone }: { close: Close; deviceId: string; info: NodesResponse | null; onDone: () => void }) {
  return (
    <Modal title="Adopt node" close={close} form>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>
          Node <span className="mono">{deviceId}</span> is online but not adopted yet. Give it a name and a starting configuration.
        </p>
        <AdoptForm
          deviceId={deviceId}
          info={info}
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

function AddNode({ close, info, onDone }: { close: Close; info: NodesResponse | null; onDone: () => void }) {
  const [step, setStep] = useState(0);
  const [ports, setPorts] = useState<SerialPort[] | null>(null);
  const [port, setPort] = useState('');
  const [portErr, setPortErr] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useLive((s) => (jobId ? (s.jobs[jobId] ?? null) : null));
  const nodes = useLive((s) => s.nodes);
  const [known] = useState(() => new Set(useLive.getState().nodes.filter((n) => !n.adopted).map((n) => n.device_id)));
  const newNode = nodes.find((n) => !n.adopted && n.online && !known.has(n.device_id)) ?? null;
  const fw = info?.firmware.version;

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
  const phase = step === 0 ? 0 : job?.state !== 'done' ? 1 : newNode ? 3 : 2;

  const flash = () =>
    adminAction(async () => {
      const j = await api.post('/api/nodes/flash', { body: { port, name: '' } });
      useLive.setState((s) => ({ jobs: { ...s.jobs, [j.id]: s.jobs[j.id] ?? j } }));
      setJobId(j.id);
      setStep(1);
    }, 'Adding a node needs the admin PIN.');

  const sel = ports?.find((p) => p.port === port);
  return (
    <Modal title="Add node" close={close} form>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {phase === 0 ? (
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
            <p className="muted" style={{ margin: 0, fontSize: 14 }}>
              On a laptop with Chrome or Edge you can also flash over Web Serial instead.
            </p>
            <button className="btn pri" disabled={!port} onClick={flash}>
              Flash firmware {fw ?? ''}
            </button>
          </>
        ) : null}
        {phase === 1 ? (
          <>
            <p style={{ margin: 0 }}>
              <b>2. Flashing</b> firmware and network settings (tunnel network, Pi address, node key)…
            </p>
            <div className={`bar ${job?.state === 'running' ? 'ind' : ''}`}>
              <i style={{ width: job?.state === 'done' ? '100%' : '0%' }} />
            </div>
            <JobLog job={job} />
            {job?.state === 'failed' ? (
              <button className="btn" onClick={() => setStep(0)}>
                Try again
              </button>
            ) : null}
          </>
        ) : null}
        {phase === 2 ? (
          <>
            <p style={{ margin: 0 }}>
              <b>3. Waiting</b> for the node to join the network…
            </p>
            <div className="bar ind">
              <i />
            </div>
            <div className="muted" style={{ fontSize: 14 }}>
              This usually takes less than a minute. If it does not appear, check that the node is powered and within reach of the tunnel network, then
              press its reset button.
            </div>
          </>
        ) : null}
        {phase === 3 && newNode ? (
          <>
            <p style={{ margin: 0 }}>
              <b>4. Adopt</b> node <span className="mono">{newNode.device_id}</span>: it is online. You can unplug it from the Pi now.
            </p>
            <AdoptForm
              deviceId={newNode.device_id}
              info={info}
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
