/* Export to USB stick (mockup WT.openExport): range, channels, format, preview from the
   backend, destination, progress of the export job. In demo mode the file is offered as a
   download link instead. */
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
  const simulated = useLive((s) => s.simulated);
  const decimal = useLive((s) => s.display.decimal);
  const jobs = useLive((s) => s.jobs);
  const [runs, setRuns] = useState<Run[]>(run ? [run] : []);
  const [mode, setMode] = useState<Mode>(run ? 'run' : range ? 'range' : 'run');
  const [runId, setRunId] = useState<number | null>(run?.id ?? null);
  const [lastMin, setLastMin] = useState(30);
  const [raw, setRaw] = useState(false);
  const [iso, setIso] = useState(true);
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
      device?: string;
    } = { include_raw: raw, iso_time: iso, decimal };
    if (mode === 'run' && runId !== null) b.run_id = runId;
    else if (mode === 'last') b.last_minutes = lastMin;
    else if (mode === 'range' && range) {
      b.t0 = Math.floor(range[0] * 1e6);
      b.t1 = Math.ceil(range[1] * 1e6);
    } else b.everything = true;
    if (dev) b.device = dev.device;
    return b;
  };

  const key = JSON.stringify([mode, runId, lastMin, raw, iso, decimal]);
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
    ? `${prev.text.replace(/\n+$/, '')}\n… ${prev.rows.toLocaleString('en')} rows · ${prev.columns} columns · about ${bytes(prev.bytes)}`
    : prevErr || 'Loading preview…';

  const modes: [Mode, string][] = [
    ['run', 'A run'],
    ['last', 'Last minutes'],
    ...(range ? ([['range', 'Selection']] as [Mode, string][]) : []),
    ['all', 'Everything'],
  ];

  return (
    <Modal
      title="Export to USB stick"
      close={close}
      footer={
        <>
          <button className="btn" onClick={close}>
            Close
          </button>
          <button className="btn pri" onClick={() => void start()} disabled={job?.state === 'running' || (mode === 'run' && runId === null)}>
            <Icon name="export" /> Export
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
            <div className="label">Format</div>
            <div style={{ marginTop: 6, fontSize: 15 }}>CSV, one column per channel (same layout as before)</div>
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
              {simulated ? ' Demo mode: the file is offered as a download.' : ''}
            </div>
          ) : unusable.length ? (
            <UsbProblems devices={unusable} />
          ) : (
            <div className="note warn">
              No USB stick found. Plug one into the touchscreen&apos;s USB port.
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
                  <b className="ok-text">Saved {result?.file}</b> ({result?.rows.toLocaleString('en')} rows).{' '}
                  {result?.download ? (
                    <a href={result.download} download={result.file} data-testid="export-download">
                      Download {result.file}
                    </a>
                  ) : (
                    'Eject the stick on the Data screen before removing it.'
                  )}
                </>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
