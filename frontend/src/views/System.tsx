/* System screen (mockup WT.views.system): software update with job log, tunnel network and
   internet uplink, display settings, time, admin lock / PIN, restart and shutdown. */
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { Display, Job, NetworkInfo, SystemInfo, UpdateInfo } from '../api/models';
import { uplinkName } from '../ui/uplink';
import { useAdmin, useLoad, useNow } from '../lib/hooks';
import { chipName } from '../lib/format';
import { Icon } from '../lib/icons';
import { newestJob, setLive, useLive } from '../store/live';
import { adminAction, changePin, confirmDialog, infoDialog, lockAdmin, requireAdmin } from '../ui/dialogs';
import { LogBox } from '../ui/LogBox';
import { Modal } from '../ui/Modal';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';
import { HelpButton } from '../ui/HelpButton';

const fail = (e: unknown) => toast(errorMessage(e), 'err');

export function SystemView() {
  const [sys, reloadSys] = useLoad(() => api.get('/api/system'));
  const admin = useAdmin();
  const [net, reloadNet] = useLoad(() => api.get('/api/system/network'), [admin]);
  return (
    <div className="page">
      <div className="page-h">
        <div>
          <div className="ttl">
            <h1>System</h1>
            <HelpButton topic="start/screens#system" about="the System screen" />
          </div>
          <p>Calibration, software updates, network, time and display. Changes to the software, network, time and power need the admin PIN.</p>
        </div>
      </div>
      <div className="cols">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <CalibrationPanel />
          <UpdatePanel sys={sys} reload={reloadSys} />
          <NetworkPanel net={net} reload={reloadNet} />
          <OpenPanel sys={sys} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <DisplayPanel />
          <TimePanel />
          <AdminPanel />
        </div>
      </div>
    </div>
  );
}

/** The way to the Calibration screen: calibrating is rare, so it has no navigation item. */
function CalibrationPanel() {
  return (
    <section className="panel">
      <div className="ph">
        <h2>Calibration</h2>
      </div>
      <a className="navrow" href="#calibration">
        <Icon name="calib" />
        <span>
          <b>Sensors and controller</b>
          <small>Airspeed sensor curve, force balance, fan measurement and controller tuning.</small>
        </span>
        <Icon name="next" />
      </a>
    </section>
  );
}

function UpdatePanel({ sys, reload }: { sys: SystemInfo | null; reload: () => void }) {
  const uplink = useLive((s) => s.system?.uplink ?? sys?.uplink ?? null);
  const flagUpdate = useLive((s) => s.system?.update ?? null);
  const jobs = useLive((s) => s.jobs);
  const [checked, setChecked] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  // The whole log of a job that ended (events carry its last 20 lines), with that job's id.
  const [fullLog, setFullLog] = useState<{ id: string; lines: string[] } | null>(null);
  // The newest update, repair or rollback the tunnel computer knows, whichever screen started it:
  // after its restart the backend follows the job again under a new id (an update reloads the
  // page; a repair without a new version only reconnects it).
  const job = newestJob(jobs, Object.keys(JOB_KIND));
  const conn = useLive((s) => s.conn);
  const lastJob = useLive((s) => s.system?.last_job ?? null);
  const [dismissed, setDismissed] = useState<string | null>(() => {
    try {
      return localStorage.getItem('wt.update.dismissed');
    } catch {
      return null;
    }
  });
  const upd = checked ?? flagUpdate ?? sys?.update ?? null;

  // the event carries the last 20 lines; fetch the whole log when the job ends
  useEffect(() => {
    if (!job || job.state === 'running') return;
    api
      .get('/api/jobs/{job_id}', { path: { job_id: job.id } })
      .then((j) => {
        setFullLog({ id: j.id, lines: j.log });
        setChecked(null); // an earlier "updates available" is out of date now
      })
      .catch(() => undefined);
    reload();
  }, [job?.state, job?.id, job, reload]);

  const check = () =>
    adminAction(async () => {
      setChecking(true);
      try {
        const r = await api.post('/api/system/update/check');
        setChecked(r);
        toast(r.behind ? `${r.behind} updates available` : 'Up to date');
      } finally {
        setChecking(false);
      }
    }, 'Checking for updates needs the admin PIN.');

  /** Install, Repair and Roll back restart the tunnel software, which stops the fan and ends an
      open run: refused while the fan or a program runs, confirmed otherwise. */
  const runJob = (kind: JobKind) => {
    const [title, text, ok, path, why] = JOBS[kind];
    requireAdmin(() => {
      const blocked = restartBlocked();
      if (blocked) {
        infoDialog(title, blocked);
        return;
      }
      const run = useLive.getState().run;
      confirmDialog(
        title,
        <>
          {text}
          {run ? (
            <>
              {' '}
              <b>The run “{run.name}” ends.</b>
            </>
          ) : null}
        </>,
        ok,
        () => {
          const now = restartBlocked();
          if (now) {
            infoDialog(title, now);
            return;
          }
          adminAction(async () => {
            try {
              sessionStorage.setItem('wt.update.before', JSON.stringify({ commit: sys?.version?.commit ?? null, firmware: sys?.firmware?.version ?? null }));
            } catch {
              /* only for the "before" in the message */
            }
            const j: Job = await api.post(path);
            useLive.setState((s) => ({ jobs: { ...s.jobs, [j.id]: s.jobs[j.id] ?? j } }));
            setFullLog(null);
          }, why);
        },
      );
    }, why);
  };

  const v = sys?.version;
  const log = (fullLog && fullLog.id === job?.id ? fullLog.lines : null) ?? job?.log ?? [];
  const now = Date.now() / 1000;
  // How the last update, repair or rollback ended: from the job on this page, or else from the
  // backend (the job ended while no page followed it), for a few hours unless dismissed.
  // The backend's record of the newest one that ended (set when it ends, kept across a restart),
  // known by the agent's job id, so OK stays pressed across a restart. Not while one runs.
  const outcome: { key: string; kind: string; title: string; ok: boolean; error: string | null } | null =
    job?.state !== 'running' && lastJob?.finished && now - lastJob.finished < 6 * 3600
      ? { key: lastJob.agent_job ?? String(lastJob.finished), kind: lastJob.kind, title: lastJob.title, ok: lastJob.state === 'done', error: lastJob.error }
      : null;
  const showOutcome = outcome && outcome.key !== dismissed;
  const dismiss = () => {
    if (!outcome) return;
    setDismissed(outcome.key);
    try {
      localStorage.setItem('wt.update.dismissed', outcome.key);
    } catch {
      /* shown again after a reload */
    }
  };
  const before = beforeUpdate();
  const here = v?.commit ? `${v.branch ?? ''} @ ${v.commit.slice(0, 7)}` : (v?.backend ?? '');
  const was = before?.commit && before.commit !== v?.commit ? ` (before: ${before.commit.slice(0, 7)})` : '';
  const fw = sys?.firmware?.version ? ` Node firmware ${sys.firmware.version}${before?.firmware && before.firmware !== sys.firmware.version ? ` (before: ${before.firmware})` : ''}.` : '';
  const upToDate = upd && !upd.fetch_error && !upd.behind ? ' Up to date.' : '';
  return (
    <section className="panel">
      <div className="ph">
        <h2>Software update</h2>
      </div>
      <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <dl className="kv" style={{ margin: 0 }}>
          <dt>Installed</dt>
          <dd>
            <b>{v?.backend ?? '…'}</b>{' '}
            <span className="mono muted">
              {v?.branch ?? upd?.branch ?? ''}
              {v?.commit || upd?.commit ? ` @ ${(v?.commit ?? upd?.commit ?? '').slice(0, 7)}` : ''}
            </span>
            {sys?.mode && sys.mode !== 'hardware' ? <span className="pill warn" style={{ marginLeft: 8 }}>{sys.mode} mode</span> : null}
          </dd>
          <dt>Node firmware</dt>
          <dd>{sys?.firmware?.version ? `${sys.firmware.version} bundled, for ${(sys.firmware.chips ?? []).map(chipName).join(', ')}` : 'no image installed'}</dd>
          <dt>Internet</dt>
          <dd>
            {uplink?.state === 'internet' ? (
              <>
                <span className="pill ok">connected</span> {uplinkName(uplink)}
              </>
            ) : uplink?.state === 'connected' ? (
              <>
                <span className="pill warn">no internet</span> {uplinkName(uplink)} is connected, but GitHub cannot be reached.
              </>
            ) : (
              <>
                <span className="pill">offline</span> Turn on the phone hotspot (saved network) or plug in the phone for USB tethering.
              </>
            )}
          </dd>
        </dl>
        {showOutcome && outcome ? (
          <div className={`note ${outcome.ok ? 'ok' : 'crit'}`} role="status" style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
            <span style={{ flex: 1 }}>
              {outcome.ok ? (
                <>
                  <b>✓ {DONE_TEXT[outcome.kind] ?? `${outcome.title} finished`}.</b> Running version {here}
                  {outcome.kind === 'rollback' ? '' : was}.{fw}
                  {outcome.kind === 'update.install' ? upToDate : ''}
                </>
              ) : (
                <>
                  <b>✗ {outcome.title} failed</b>
                  {outcome.error ? `: ${outcome.error}` : ''}. The log shows where it stopped; Repair sets the installed version up again.
                </>
              )}
            </span>
            <button className="btn sm" onClick={dismiss}>
              OK
            </button>
          </div>
        ) : null}
        {job?.state === 'running' ? (
          <div className="note" role="status" style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <span className="spin" />
            <span>
              {conn === 'open' ? (
                <>
                  <b>{RUNNING_TEXT[job.kind] ?? `${job.title}…`}</b> Near the end the tunnel software restarts; this page reconnects and reloads by
                  itself. The fan cannot be started meanwhile.
                </>
              ) : (
                <>
                  <b>Restarting the tunnel software…</b> This page reconnects and reloads by itself.
                </>
              )}
            </span>
          </div>
        ) : null}
        {upd?.fetch_error ? (
          <div className="note warn">
            Could not check for updates: <span className="mono">{upd.fetch_error}</span>
          </div>
        ) : upd && upd.behind ? (
          <div className="note">
            <b>
              {upd.behind} {upd.behind === 1 ? 'update' : 'updates'} available
            </b>
            {upd.commits.length ? (
              <ul style={{ margin: '6px 0 0', paddingLeft: 20 }}>
                {upd.commits.map((c) => (
                  <li key={c.commit}>
                    {c.subject} <span className="muted">· {new Date(c.date).toLocaleDateString('en-GB')}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : upd && !(showOutcome && outcome?.kind === 'update.install') ? (
          <div className="note">Up to date.</div>
        ) : null}
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button className="btn" disabled={checking} onClick={check}>
            <Icon name="lock" />
            {checking ? 'Checking…' : 'Check for updates'}
          </button>
          <button
            className="btn pri"
            disabled={!upd?.behind || job?.state === 'running'}
            onClick={() => runJob('install')}
          >
            <Icon name="lock" />
            Install update
          </button>
          <button
            className="btn"
            disabled={job?.state === 'running'}
            onClick={() => runJob('rollback')}
          >
            <Icon name="lock" />
            Roll back
          </button>
          <button className="btn" disabled={job?.state === 'running'} onClick={() => runJob('repair')}>
            <Icon name="lock" />
            Repair
          </button>
        </div>
        {job ? (
          <>
            <LogBox
              testId="job-log"
              text={`$ ${job.title}\n${log.join('\n')}${job.state === 'done' ? '\n✓ Finished' : job.state === 'failed' ? `\n✗ ${job.error ?? 'Failed'}` : ''}`}
            />
          </>
        ) : null}
      </div>
    </section>
  );
}

/** The version before the job started on this device (for "before: …" in its message). */
function beforeUpdate(): { commit: string | null; firmware: string | null } | null {
  try {
    return JSON.parse(sessionStorage.getItem('wt.update.before') ?? 'null');
  } catch {
    return null;
  }
}

/** The backend's kinds of update, repair and rollback jobs (the page picks them up after a reload). */
const JOB_KIND: Record<string, true> = { 'update.install': true, apply: true, rollback: true };
const RUNNING_TEXT: Record<string, string> = { 'update.install': 'Installing the update…', apply: 'Repairing…', rollback: 'Rolling back…' };
const DONE_TEXT: Record<string, string> = { 'update.install': 'Update installed', apply: 'Repair finished', rollback: 'Rolled back' };

type JobKind = 'install' | 'repair' | 'rollback';
type JobPath = '/api/system/update/install' | '/api/system/repair' | '/api/system/rollback';
const RESTART = 'The tunnel software restarts at the end; the screens reconnect by themselves. Measurement data and settings stay.';
const JOBS: Record<JobKind, [title: string, text: string, ok: string, path: JobPath, why: string]> = {
  install: ['Install update', `Installs the update. ${RESTART}`, 'Install', '/api/system/update/install', 'Installing updates needs the admin PIN.'],
  repair: ['Repair', `Sets up the installed version again, as the installer does. ${RESTART}`, 'Repair', '/api/system/repair', 'Repair needs the admin PIN.'],
  rollback: [
    'Roll back',
    `Returns to the version that was installed before the last update and applies it. ${RESTART}`,
    'Roll back',
    '/api/system/rollback',
    'Rolling back needs the admin PIN.',
  ],
};

/** Why the tunnel software must not restart now, or null. */
function restartBlocked(): string | null {
  const { control, sequence } = useLive.getState();
  if (sequence) return `Stop the sequence “${sequence.name}” first: the tunnel software restarts, and that stops the fan in the middle of the sequence.`;
  if (control && control.mode !== 'stopped') return 'Stop the fan first: the tunnel software restarts, and that stops the fan.';
  return null;
}

/** Where else this page can be opened (D54): the machine's name and each address, by network, over
    http:// and https://. Full control from any of them, as on the tunnel's own network. */
function OpenPanel({ sys }: { sys: SystemInfo | null }) {
  const uplink = useLive((s) => s.system?.uplink ?? null);
  if (!sys) return null;
  const http = (host: string) => `http://${host}${sys.port === 80 ? '' : `:${sys.port}`}`;
  const https = (host: string) => (sys.https_port ? `https://${host}${sys.https_port === 443 ? '' : `:${sys.https_port}`}` : null);
  const where = (a: { iface: string; ip: string }) =>
    a.ip === '10.42.0.1' ? 'Tunnel network' : uplink?.device === a.iface ? uplinkName(uplink) : a.iface;
  const rows = [{ key: 'name', label: 'By name', host: `${sys.hostname}.local` }, ...sys.addresses.map((a) => ({ key: a.ip, label: where(a), host: a.ip }))];
  return (
    <section className="panel">
      <div className="ph">
        <h2>Open on other devices</h2>
      </div>
      <div className="pb">
        <dl className="kv" style={{ margin: 0 }}>
          {rows.map((r) => (
            <div key={r.key} style={{ display: 'contents' }}>
              <dt>{r.label}</dt>
              <dd className="mono">
                {http(r.host)}
                {https(r.host) ? <span className="muted"> · {https(r.host)}</span> : null}
              </dd>
            </div>
          ))}
        </dl>
        <p className="muted" style={{ fontSize: 13, margin: '10px 0 0' }}>
          A laptop or phone on any of these networks can open the tunnel and run it, as on the touchscreen.
          {sys.https_port
            ? ' https:// is only needed to flash nodes plugged into a laptop (Chrome or Edge): the browser warns once about the Pi’s own certificate; choose “Advanced”, then “Proceed”.'
            : ''}{' '}
          If a name ending in .local does not open (some phones and company networks), use the address.
        </p>
      </div>
    </section>
  );
}

function NetworkPanel({ net, reload }: { net: NetworkInfo | null; reload: () => void }) {
  const admin = useAdmin();
  if (!net) {
    return (
      <section className="panel">
        <div className="ph">
          <h2>Tunnel network</h2>
        </div>
        <div className="pb muted">Loading…</div>
      </section>
    );
  }
  const a = net.ap;
  const bench = net.bench;
  return (
    <section className="panel">
      <div className="ph">
        <h2>{bench ? 'Node network' : 'Tunnel network'}</h2>
      </div>
      <div className="pb">
        {bench ? (
          <>
            <dl className="kv" style={{ margin: 0 }}>
              <dt>Nodes join</dt>
              <dd className="mono">{bench.ssid}</dd>
              <dt>Server</dt>
              <dd className="mono">{bench.server}</dd>
            </dl>
            <p className="muted" style={{ fontSize: 13, margin: '10px 0 0' }}>
              A bench test: nodes flashed here join this Wi-Fi, set in config/local.yml. To change it, edit that file,
              run <span className="mono">./windtunnel apply</span> and flash the nodes again. The tunnel’s own network
              exists only on the Pi.
            </p>
          </>
        ) : (
          <dl className="kv" style={{ margin: 0 }}>
            <dt>Network name</dt>
            <dd className="mono">{a.ssid}</dd>
            <dt>Password</dt>
            <dd className="mono">{admin && a.psk ? a.psk : '•••••••• (admin)'}</dd>
            <dt>Pi address</dt>
            <dd className="mono">{a.address} · windtunnel.local</dd>
            <dt>Channel</dt>
            <dd>{a.channel} (2.4 GHz)</dd>
            <dt>USB WiFi stick</dt>
            <dd>
              <StickState net={net} />
            </dd>
          </dl>
        )}
        <div className="tw">
          <table className="t" style={{ marginTop: 12 }}>
            <thead>
              <tr>
                <th>Connected</th>
                <th>Address</th>
                <th className="r">Signal</th>
              </tr>
            </thead>
            <tbody>
              {net.clients.map((n) => (
                <tr key={n.device_id}>
                  <td>
                    {n.name} <span className="muted mono">{n.device_id}</span>
                  </td>
                  <td className="mono">{n.ip ?? '—'}</td>
                  <td className="r num">{n.rssi !== null && n.rssi !== undefined ? `${n.rssi} dBm` : '—'}</td>
                </tr>
              ))}
              {!net.clients.length ? (
                <tr>
                  <td colSpan={3} className="muted">
                    No nodes connected.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <div style={{ display: 'flex', gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
          {bench ? null : (
            <button className="btn" onClick={() => requireAdmin(() => openOverlay((c) => <ApDialog close={c} net={net} onDone={reload} />), 'Changing the network needs the admin PIN.')}>
              <Icon name="lock" />
              Change network
            </button>
          )}
          <button className="btn" onClick={() => requireAdmin(() => openOverlay((c) => <UplinkDialog close={c} net={net} onDone={reload} />), 'Changing uplink networks needs the admin PIN.')}>
            <Icon name="lock" />
            Internet uplink networks
          </button>
        </div>
      </div>
    </section>
  );
}

function ApDialog({ close, net, onDone }: { close: Close; net: NetworkInfo; onDone: () => void }) {
  const [ssid, setSsid] = useState(net.ap.ssid);
  const [psk, setPsk] = useState('');
  const [channel, setChannel] = useState(net.ap.channel);
  // an earlier change that is not confirmed yet: offer to keep it
  const pending = net.ap.pending;
  const [revert, setRevert] = useState<number | null>(pending ? Date.now() + pending.revert_in * 1000 : null);
  const [left, setLeft] = useState(pending?.revert_in ?? 0);
  useEffect(() => {
    if (revert === null) return;
    const iv = window.setInterval(() => setLeft(Math.max(0, Math.round((revert - Date.now()) / 1000))), 500);
    return () => window.clearInterval(iv);
  }, [revert]);
  const apply = () =>
    adminAction(async () => {
      // no password typed: the Pi keeps the current one
      const r = await api.put('/api/system/ap', { body: { ssid, channel, ...(psk ? { psk } : {}) } });
      if (!r.changed) {
        toast('Nothing changed');
        close();
        return;
      }
      const s = r.revert_in ?? 180;
      setRevert(Date.now() + s * 1000);
      setLeft(s);
      onDone();
    }, 'Changing the network needs the admin PIN.');
  const confirm = () =>
    adminAction(async () => {
      await api.post('/api/system/ap/confirm');
      close();
      onDone();
      toast('New network settings kept');
    }, 'Changing the network needs the admin PIN.');
  const dismiss = useDismiss(close);
  const changed = revert === null && (ssid !== net.ap.ssid || psk !== '' || channel !== net.ap.channel);
  return (
    <Modal
      title="Tunnel network"
      help="system/network#change"
      close={close}
      unsaved={changed ? 'Discard the network settings you entered?' : null}
      footer={
        revert === null ? (
          <>
            <button className="btn" onClick={dismiss}>
              Cancel
            </button>
            <button className="btn pri" disabled={!ssid.trim() || (psk !== '' && psk.length < 8)} onClick={apply}>
              Apply
            </button>
          </>
        ) : (
          <>
            <button className="btn" onClick={close}>
              Close
            </button>
            <button className="btn pri" onClick={confirm}>
              Keep new settings
            </button>
          </>
        )
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>
          Name, password and channel of the access point. Nodes are told the new settings first, so they follow automatically. If the touchscreen loses the
          connection, the old settings come back after 3 minutes unless you confirm.
        </p>
        {revert === null ? (
          <>
            <div className="field">
              <label className="label" htmlFor="ap-ssid">
                Network name
              </label>
              <input id="ap-ssid" value={ssid} maxLength={32} onChange={(e) => setSsid(e.target.value)} />
            </div>
            <div className="field">
              <label className="label" htmlFor="ap-psk">
                New password
              </label>
              <input
                id="ap-psk"
                value={psk}
                maxLength={63}
                placeholder="Empty: keep the current password"
                onChange={(e) => setPsk(e.target.value)}
                autoComplete="off"
              />
              <span className={`hint ${psk !== '' && psk.length < 8 ? 'err-text' : 'muted'}`}>
                8 to 63 characters. Leave it empty to change only the name or the channel.
              </span>
            </div>
            <div className="field">
              <label className="label" htmlFor="ap-ch">
                Channel
              </label>
              <select id="ap-ch" value={channel} onChange={(e) => setChannel(Number(e.target.value))}>
                {Array.from({ length: 11 }, (_, i) => i + 1).map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
          </>
        ) : (
          <div className="note warn">
            New settings are active. Reconnect your devices to <b className="mono">{ssid}</b> if needed, then tap Keep new settings. Otherwise the old settings
            come back in <b className="num">{left}</b> s.
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Whether the USB WiFi stick for the internet uplink is plugged in, and which network it is on. */
function StickState({ net }: { net: NetworkInfo }) {
  if (!net.adapters.length) return <span className="muted">not plugged in</span>;
  // Its own connection, also when the internet goes another way (cable, USB tethering).
  const on = net.saved.find((s) => s.active);
  return (
    <>
      <span className="pill ok">found</span> <span className="mono">{net.adapters.join(', ')}</span>
      {on ? ` · connected to ${on.ssid}` : net.saved.length ? ' · not connected' : ' · no network saved yet'}
    </>
  );
}

type Seen = { ssid: string; signal: number; security: string; in_use: boolean };

function UplinkDialog({ close, net, onDone }: { close: Close; net: NetworkInfo; onDone: () => void }) {
  const [saved, setSaved] = useState(net.saved);
  const [current, setCurrent] = useState(net);
  const [ssid, setSsid] = useState('');
  const [psk, setPsk] = useState('');
  const [seen, setSeen] = useState<Seen[] | null>(null);
  const [scanning, setScanning] = useState(net.adapters.length > 0); // it looks once when it opens
  const pw = useRef<HTMLInputElement>(null);
  const refresh = async () => {
    const n = await api.get('/api/system/network');
    setSaved(n.saved);
    setCurrent(n as NetworkInfo);
    onDone();
  };
  const look = () =>
    api
      .get('/api/system/uplink/scan')
      .then((r) => setSeen((r.visible as Seen[]).filter((n) => n.ssid !== net.ap.ssid)))
      .catch((e) => toast(errorMessage(e), 'err'))
      .finally(() => setScanning(false));
  const scan = () => {
    setScanning(true);
    void look();
  };
  const stick = current.adapters.length > 0;
  // Look once when the dialog opens, as a phone's WiFi settings do.
  useEffect(() => {
    if (net.adapters.length) void look();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const dismiss = useDismiss(close);
  return (
    <Modal
      title="Internet uplink"
      help="system/network#uplink"
      close={close}
      unsaved={ssid.trim() || psk ? 'Discard the network you typed? It has not been added.' : null}
      footer={
        <button className="btn pri" onClick={dismiss}>
          Close
        </button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>
          Saved networks for the USB WiFi stick. The Pi joins them by itself when they appear, e.g. your phone hotspot. USB tethering needs no setup.
        </p>
        <p style={{ margin: 0 }}>
          USB WiFi stick: <StickState net={current} />
        </p>
        <table className="t">
          <tbody>
            {saved.map(({ ssid: s, active }) => (
              <tr key={s}>
                <td>{s}</td>
                <td className="r">
                  <span className={`pill ${active ? 'ok' : ''}`}>{active ? 'connected' : 'saved'}</span>{' '}
                  <button
                    className="btn sm danger"
                    onClick={() =>
                      adminAction(async () => {
                        await api.delete('/api/system/uplink/{ssid}', { path: { ssid: s } });
                        await refresh();
                      })
                    }
                  >
                    Forget
                  </button>
                </td>
              </tr>
            ))}
            {!saved.length ? (
              <tr>
                <td className="muted">No saved networks.</td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {stick ? (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
              <strong style={{ flex: 1 }}>Networks in range</strong>
              <button className="btn sm" disabled={scanning} onClick={scan}>
                {scanning ? 'Looking…' : 'Look again'}
              </button>
            </div>
            <div className="tw">
              <table className="t">
                <tbody>
                  {(seen ?? []).map((n) => (
                    <tr key={n.ssid}>
                      <td>
                        {n.ssid}
                        {n.security ? '' : <span className="muted"> · open</span>}
                      </td>
                      <td className="r num">{n.signal} %</td>
                      <td className="r">
                        {saved.some((s) => s.ssid === n.ssid) ? (
                          <span className="pill">saved</span>
                        ) : (
                          <button
                            className="btn sm"
                            onClick={() => {
                              setSsid(n.ssid);
                              setPsk('');
                              pw.current?.focus();
                            }}
                          >
                            Choose
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                  {seen && !seen.length ? (
                    <tr>
                      <td className="muted">No networks found. Is the phone hotspot on?</td>
                    </tr>
                  ) : null}
                  {!seen && scanning ? (
                    <tr>
                      <td className="muted">Looking for networks…</td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <p className="note warn" style={{ margin: 0 }}>
            No USB WiFi stick found. Plug it into the Pi, wait a few seconds and open this again. You can still save a network now; the Pi joins it once the
            stick is in.
          </p>
        )}
        <div className="grid2">
          <div className="field">
            <label className="label" htmlFor="up-ssid">
              Network name
            </label>
            <input id="up-ssid" value={ssid} maxLength={32} onChange={(e) => setSsid(e.target.value)} />
          </div>
          <div className="field">
            <label className="label" htmlFor="up-psk">
              Password
            </label>
            <input id="up-psk" ref={pw} value={psk} maxLength={63} onChange={(e) => setPsk(e.target.value)} autoComplete="off" />
          </div>
        </div>
        <button
          className="btn"
          style={{ alignSelf: 'flex-start' }}
          disabled={!ssid.trim()}
          onClick={() =>
            adminAction(async () => {
              const r = await api.post('/api/system/uplink', { body: { ssid: ssid.trim(), psk } });
              setSsid('');
              setPsk('');
              await refresh();
              toast(
                r.connected
                  ? 'Network saved and connected'
                  : stick
                    ? 'Network saved. The Pi joins it when it is in range.'
                    : 'Network saved. The Pi joins it once the USB WiFi stick is plugged in.',
              );
            }, 'Changing uplink networks needs the admin PIN.')
          }
        >
          <Icon name="plus" />
          Add network
        </button>
      </div>
    </Modal>
  );
}

function DisplayPanel() {
  const D = useLive((s) => s.display);
  const set = (p: Partial<Display>) => {
    const next = { ...D, ...p };
    setLive({ display: next });
    void api.put('/api/display', { body: next }).then((d) => setLive({ display: d }), fail);
  };
  const seg = <K extends keyof Display>(k: K, opts: [Display[K], string][]) => (
    <div className="seg" role="group">
      {opts.map(([v, l]) => (
        <button key={String(v)} className={D[k] === v ? 'on' : ''} onClick={() => set({ [k]: v } as Partial<Display>)}>
          {l}
        </button>
      ))}
    </div>
  );
  return (
    <section className="panel">
      <div className="ph">
        <h2>Display</h2>
        <span className="sp" />
        <span className="muted" style={{ fontSize: 13 }}>
          anyone can change
        </span>
      </div>
      <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <div className="label">Theme</div>
          {seg('theme', [
            ['auto', 'Automatic'],
            ['light', 'Light'],
            ['dark', 'Dark'],
          ])}
        </div>
        <div>
          <div className="label">Airspeed unit</div>
          {seg('vunit', [
            ['m/s', 'm/s'],
            ['km/h', 'km/h'],
          ])}
        </div>
        <div>
          <div className="label">Decimal separator</div>
          {seg('decimal', [
            ['.', '12.5'],
            [',', '12,5'],
          ])}
        </div>
      </div>
    </section>
  );
}

function TimePanel() {
  const now = useNow(1000);
  const off = useLive((s) => s.clockOffset);
  const ok = useLive((s) => s.system?.clock_ok ?? true);
  // the Pi refuses a time set by hand while the clock follows a time server
  const synced = useLive((s) => s.system?.clock_synced ?? false);
  const nodes = useLive((s) => s.nodes);
  const unsynced = nodes.filter((n) => n.online && n.time_synced === false);
  return (
    <section className="panel">
      <div className="ph">
        <h2>Time</h2>
      </div>
      <div className="pb">
        <dl className="kv" style={{ margin: 0 }}>
          <dt>Now</dt>
          <dd className="num">{new Date(now + off).toLocaleString('en-GB')}</dd>
          <dt>Clock</dt>
          <dd>
            {synced ? (
              'Synced from the internet'
            ) : ok ? (
              'Set (battery-backed clock, synced from the internet when available)'
            ) : (
              <span className="err-text">Not set: set the time by hand</span>
            )}
          </dd>
          <dt>Nodes</dt>
          <dd>{unsynced.length ? <span className="err-text">{unsynced.map((n) => n.name).join(', ')} not synced yet</span> : 'get their time from the Pi'}</dd>
        </dl>
        <button
          className="btn"
          style={{ marginTop: 10 }}
          disabled={synced}
          onClick={() => requireAdmin(() => openOverlay((c) => <TimeDialog close={c} />), 'Setting the clock needs the admin PIN.')}
        >
          <Icon name="lock" />
          Set time by hand
        </button>
        {synced ? (
          <p className="hint muted" style={{ margin: '6px 0 0' }}>
            Not needed now: the clock follows a time server on the internet, so the Pi does not take a time set by hand.
          </p>
        ) : null}
      </div>
    </section>
  );
}

function TimeDialog({ close }: { close: Close }) {
  const off = useLive.getState().clockOffset;
  const [v, setV] = useState(() => {
    const d = new Date(Date.now() + off);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  });
  return (
    <Modal
      title="Set time by hand"
      help="system/clock-and-power#set-time"
      close={close}
      form
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button
            className="btn pri"
            disabled={!v}
            onClick={() =>
              adminAction(async () => {
                await api.put('/api/system/time', { body: { iso: new Date(v).toISOString() } });
                close();
                toast('Time set');
              }, 'Setting the clock needs the admin PIN.')
            }
          >
            Set time
          </button>
        </>
      }
    >
      <div className="field">
        <label className="label" htmlFor="t-dt">
          Date and time (local)
        </label>
        <input id="t-dt" type="datetime-local" value={v} onChange={(e) => setV(e.target.value)} />
      </div>
      <div className="muted" style={{ fontSize: 14 }}>
        Only needed without internet and with an empty clock battery. Recorded data keeps the times it was stored with.
      </div>
    </Modal>
  );
}

function AdminPanel() {
  const admin = useAdmin();
  const powerSimulated = useLive((s) => s.system?.power_simulated ?? false);
  const until = useLive((s) => s.adminUntil);
  useNow(1000);
  const left = Math.max(0, Math.round((until - Date.now()) / 1000));
  const power = (action: 'restart' | 'shutdown') =>
    adminAction(async () => {
      await api.post('/api/system/power', { body: { action } });
      toast(action === 'restart' ? 'Restarting…' : 'Shutting down…');
    });
  return (
    <section className="panel">
      <div className="ph">
        <h2>Admin &amp; power</h2>
        {admin ? (
          <>
            <span className="sp" />
            <span className="pill warn num">
              unlocked · {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
            </span>
          </>
        ) : null}
      </div>
      <div className="pb" style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        {admin ? (
          <button className="btn" onClick={() => void lockAdmin()}>
            <Icon name="lock" />
            Lock admin now
          </button>
        ) : (
          <button className="btn" onClick={() => requireAdmin(() => undefined, 'Unlock admin settings.')}>
            <Icon name="unlock" />
            Unlock admin
          </button>
        )}
        <button className="btn" onClick={changePin}>
          <Icon name="lock" />
          Change PIN
        </button>
        <button
          className="btn"
          onClick={() =>
            requireAdmin(
              () => confirmDialog('Restart Pi', 'The fan stops, the touchscreen goes dark for about 40 s, nodes reconnect by themselves.', 'Restart', () => power('restart')),
              'Restarting needs the admin PIN.',
            )
          }
        >
          <Icon name="lock" />
          Restart Pi
        </button>
        <button
          className="btn danger"
          onClick={() =>
            requireAdmin(
              () => confirmDialog('Shut down', 'The fan stops and the Pi powers off. Press its power button to switch it back on.', 'Shut down', () => power('shutdown'), 'danger'),
              'Shutting down needs the admin PIN.',
            )
          }
        >
          <Icon name="lock" />
          Shut down
        </button>
        {powerSimulated ? (
          <button className="btn" onClick={() => void api.post('/api/system/power/button', { body: { action: 'press' } }).catch((e) => toast(errorMessage(e), 'err'))}>
            Press the power button (demo)
          </button>
        ) : null}
      </div>
    </section>
  );
}
