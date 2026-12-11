/* Export (mockup WT.openExport): range, channels, layout, preview from the backend, then to the
   USB stick (a job with progress) or as a download to the device in use (a laptop or phone on
   the Wi-Fi; the CSV is written while it is sent, nothing is stored on the Pi). */
import { useEffect, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { ExportPreview, ExportResult, Run, UsbDevice } from '../api/models';
import { Icon } from '../lib/icons';
import { bytes, time } from '../lib/format';
import { useLive } from '../store/live';
import { keypad } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { openOverlay, toast, type Close } from '../ui/overlay-store';

export function openExport(o: { range?: [number, number] | null; run?: Run } = {}): void {
  openOverlay((close) => <ExportDialog close={close} range={o.range ?? null} run={o.run ?? null} />);
}

type Mode = 'run' | 'last' | 'range' | 'all';
type Layout = 'frames' | 'samples';

/** The touchscreen at the tunnel opens the UI on the Pi itself: a download would land on the Pi. */
const onTouchscreen = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

export function useUsb(): { devices: UsbDevice[]; refresh: () => void } {
  const flags = useLive((s) => s.system?.usb);
  const [devices, setDevices] = useState<UsbDevice[] | null>(null);
  const refresh = () => {
    api
      .get('/api/usb')
      .then((r) => setDevices(r.devices))
      .catch(() => setDevices(null));
  };
  useEffect(refresh, []);
  // The backend refreshes the USB flags in the live state every 10 s; a fresh answer from
  // GET /api/usb (after insert / eject) wins until the next flags arrive.
  const [seenFlags, setSeenFlags] = useState(flags);
  if (flags !== seenFlags) {
    setSeenFlags(flags);
    if (flags) setDevices(flags);
  }
  return { devices: devices ?? flags ?? [], refresh };
}

const FS_NAMES: Record<string, string> = {
  apfs: 'APFS (Mac)',
  hfsplus: 'Mac OS Extended (HFS+)',
  ext2: 'ext2 (Linux)',
  ext3: 'ext3 (Linux)',
  ext4: 'ext4 (Linux)',
  btrfs: 'Btrfs (Linux)',
  xfs: 'XFS (Linux)',
  iso9660: 'a disc image (ISO 9660)',
  udf: 'UDF',
};

/** Why a stick cannot be used for export, in plain words, or null when it can. */
export function usbProblem(d: UsbDevice): string | null {
  if (!d.supported) {
    const fs = d.fstype ? (FS_NAMES[d.fstype] ?? d.fstype) : 'a file system the Pi cannot write';
    return `This stick is formatted as ${fs}. Use a stick formatted as FAT32, exFAT or NTFS.`;
  }
  if (d.mounted_elsewhere) return 'The Pi has already opened this stick somewhere else, so the export cannot use it. Unplug it and plug it in again.';
  if (!d.present) return 'This stick cannot be used. Unplug it and plug it in again.';
  return null;
}

/** The sticks that cannot be used, each with the reason. */
export function UsbProblems({ devices }: { devices: UsbDevice[] }) {
  if (!devices.length) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {devices.map((d) => (
        <div key={d.device} className="note warn" data-testid="usb-problem">
          <b>{d.label}</b>
          {d.size && d.size !== '—' ? ` (${d.size})` : ''}: {usbProblem(d)}
        </div>
      ))}
    </div>
  );
}

function ExportDialog({ close, range, run }: { close: Close; range: [number, number] | null; run: Run | null }) {
  const simulated = useLive((s) => !!s.system?.usb_simulated); // USB sticks simulated (a demo)
  const decimal = useLive((s) => s.display.decimal);
  const jobs = useLive((s) => s.jobs);
  const [runs, setRuns] = useState<Run[]>(run ? [run] : []);
  const [mode, setMode] = useState<Mode>(run ? 'run' : range ? 'range' : 'run');
  const [runId, setRunId] = useState<number | null>(run?.id ?? null);
  const [lastMin, setLastMin] = useState(30);
  const [raw, setRaw] = useState(false);
  const [iso, setIso] = useState(true);
  const [layout, setLayout] = useState<Layout>('frames');
  const [prev, setPrev] = useState<ExportPreview | null>(null);
  const [prevErr, setPrevErr] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const { devices, refresh } = useUsb();
  const dev = devices.find((d) => d.present);
  const unusable = devices.filter((d) => !d.present);

  useEffect(() => {
    api
      .get('/api/runs')
      .then((r) => {
        setRuns(r);
        setRunId((cur) => cur ?? r[0]?.id ?? null);
        if (!r.length && !run) setMode(range ? 'range' : 'last');
      })
      .catch((e: unknown) => toast(errorMessage(e), 'err'));
  }, [run, range]);

  const body = () => {
    const b: {
      run_id?: number;
      t0?: number;
      t1?: number;
      last_minutes?: number;
      everything?: boolean;
      include_raw: boolean;
      iso_time: boolean;
      decimal: '.' | ',';
      layout: Layout;
      device?: string;
    } = { include_raw: raw, iso_time: iso, decimal, layout };
    if (mode === 'run' && runId !== null) b.run_id = runId;
    else if (mode === 'last') b.last_minutes = lastMin;
    else if (mode === 'range' && range) {
      b.t0 = Math.floor(range[0] * 1e6);
      b.t1 = Math.ceil(range[1] * 1e6);
    } else b.everything = true;
    if (dev) b.device = dev.device;
    return b;
  };

  const key = JSON.stringify([mode, runId, lastMin, raw, iso, decimal, layout]);

  /** GET /api/export/download with the same choices: the browser saves the file as it arrives. */
  const downloadUrl = () => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(body())) if (k !== 'device' && v !== undefined) q.set(k, String(v));
    return `/api/export/download?${q.toString()}`;
  };
  useEffect(() => {
    if (mode === 'run' && runId === null) return;
    const tm = window.setTimeout(() => {
      api
        .post('/api/export/preview', { body: body() })
        .then((p) => {
          setPrev(p);
          setPrevErr('');
        })
        .catch((e: unknown) => setPrevErr(errorMessage(e)));
    }, 200);
    return () => window.clearTimeout(tm);
    // body() depends on exactly the values in `key`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const job = jobId ? jobs[jobId] : null;
  const result = job?.state === 'done' ? (job.result as ExportResult) : null;

  const start = async () => {
    if (!dev) {
      toast(unusable.length ? 'No USB stick that can be used: the note in this window says why' : 'Plug in a USB stick first');
      return;
    }
    try {
      const j = await api.post('/api/export', { body: body() });
      useLive.setState((s) => ({ jobs: { ...s.jobs, [j.id]: s.jobs[j.id] ?? j } }));
      setJobId(j.id);
    } catch (e) {
      toast(errorMessage(e), 'err');
    }
  };

  const insert = () => {
    api
      .post('/api/usb/simulate-insert')
      .then(refresh)
      .catch((e: unknown) => toast(errorMessage(e), 'err'));
  };

  const prevText = prev
    ? `${prev.text.replace(/\n+$/, '')}\n… ${prev.more ? 'more than ' : ''}${prev.rows.toLocaleString('en')} rows · ${prev.columns} columns · about ${prev.more ? 'more than ' : ''}${bytes(prev.bytes)}`
    : prevErr || 'Loading preview…';

  const modes: [Mode, string][] = [
    ['run', 'A run'],
    ['last', 'Last minutes'],
    ...(range ? ([['range', 'Selection']] as [Mode, string][]) : []),
    ['all', 'Everything'],
  ];

  return (
    <Modal
      title="Export"
      help="measuring/data-export"
      close={close}
      footer={
        <>
          <button className="btn" onClick={close}>
            Close
          </button>
          {onTouchscreen ? null : (
            <a
              className={`btn ${mode === 'run' && runId === null ? 'disabled' : ''}`}
              href={mode === 'run' && runId === null ? undefined : downloadUrl()}
              download={prev?.file}
              data-testid="export-download"
            >
              <Icon name="export" /> Download to this device
            </a>
          )}
          <button className="btn pri" onClick={() => void start()} disabled={job?.state === 'running' || (mode === 'run' && runId === null)}>
            <Icon name="usb" /> Save to USB stick
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <div className="label">Time range</div>
          <div className="seg" style={{ marginTop: 6 }}>
            {modes.map(([m, l]) => (
              <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>
                {l}
              </button>
            ))}
          </div>
          <div style={{ marginTop: 10 }}>
            {mode === 'run' ? (
              runs.length ? (
                <div className="field">
                  <label className="label" htmlFor="exp-run">
                    Run
                  </label>
                  <select id="exp-run" value={runId ?? ''} onChange={(e) => setRunId(Number(e.target.value))}>
                    {runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="muted">No runs yet. Start one on the Tunnel screen, or export the last minutes.</div>
              )
            ) : mode === 'last' ? (
              <button
                className="btn"
                onClick={() => keypad({ title: 'Last minutes', unit: 'min', value: lastMin, min: 1, max: 6000, dig: 0, onOk: (v) => setLastMin(Math.round(v)) })}
              >
                Last <b className="num">{lastMin}</b> minutes <Icon name="edit" />
              </button>
            ) : mode === 'range' && range ? (
              <span className="pill acc num">
                {time(range[0])} – {time(range[1])}
              </span>
            ) : null}
          </div>
        </div>
        <div className="grid2">
          <div>
            <div className="label">Channels</div>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 }}>
              <input type="checkbox" id="exp-raw" checked={raw} onChange={(e) => setRaw(e.target.checked)} style={{ width: 20, height: 20 }} /> Include raw node
              values (Δp raw, load-cell counts)
            </label>
          </div>
          <div>
            <div className="label">Layout (CSV)</div>
            <div className="seg" role="group" aria-label="Layout" style={{ marginTop: 6 }}>
              <button className={layout === 'frames' ? 'on' : ''} onClick={() => setLayout('frames')}>
                Every 0.1 s
              </button>
              <button className={layout === 'samples' ? 'on' : ''} onClick={() => setLayout('samples')}>
                Every sample
              </button>
            </div>
            <div className="muted" style={{ marginTop: 6, fontSize: 14 }}>
              {layout === 'frames'
                ? 'One row per 0.1 s with the mean of each channel, one column per channel (as before).'
                : 'Every stored sample at its full rate (up to 500 per second), one row each: time, channel, value, status. Larger files.'}
            </div>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
              <input type="checkbox" id="exp-iso" checked={iso} onChange={(e) => setIso(e.target.checked)} style={{ width: 20, height: 20 }} /> Add readable
              date/time column
            </label>
          </div>
        </div>
        <div>
          <div className="label">Preview</div>
          <div className="code" style={{ marginTop: 6 }} data-testid="export-preview">
            {prevText}
          </div>
        </div>
        <div>
          {dev ? (
            <div className="note">
              Saves <b className="mono">{prev?.file ?? '…'}</b> to the USB stick <b>{dev.label}</b> ({dev.free} free).
              {onTouchscreen ? '' : ' Or download it to this device.'}
            </div>
          ) : unusable.length ? (
            <UsbProblems devices={unusable} />
          ) : (
            <div className="note warn">
              No USB stick found. Plug one into the touchscreen&apos;s USB port{onTouchscreen ? '.' : ', or download the file to this device.'}
              {simulated ? (
                <button className="btn sm" style={{ marginLeft: 8 }} onClick={insert}>
                  Simulate inserting a stick
                </button>
              ) : null}
            </div>
          )}
        </div>
        {job ? (
          <div>
            <div className={`bar ${job.state === 'running' && job.progress === null ? 'ind' : ''}`}>
              <i style={{ width: `${Math.round((job.progress ?? 0) * 100)}%` }} />
            </div>
            <div className="muted" style={{ fontSize: 14, marginTop: 6 }} role="status">
              {job.state === 'running' ? (
                `Writing… ${Math.round((job.progress ?? 0) * 100)} %`
              ) : job.state === 'failed' ? (
                <span className="err-text">Export failed: {job.error}</span>
              ) : (
                <>
                  <b className="ok-text">Saved {result?.file}</b> ({result?.rows.toLocaleString('en')} rows). Eject the stick on the Data
                  screen before removing it.
                </>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
