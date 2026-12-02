/* Data screen (mockup WT.views.data): recorded history timeline with run bands and drag
   selection, runs table, USB stick, storage. */
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { Bucket, Run, Storage } from '../api/models';
import { openPlot } from '../chart/PlotDialog';
import { bytes, cssVar, date, dateTime, dur, fmt, time } from '../lib/format';
import { useLoad, useNow } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { serverNow, useLive } from '../store/live';
import { confirmDialog } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';
import { openExport, UsbProblems, useUsb } from './ExportDialog';

const fail = (e: unknown) => toast(errorMessage(e), 'err');
const runEnd = (r: Run) => (r.t1 ?? serverNow() * 1e6) / 1e6;
const runAoa = (r: Run) => r.meta?.constants?.aoa;
const runModel = (r: Run) => r.meta?.constants?.model ?? '';

export function DataView() {
  const runsVersion = useLive((s) => s.runsVersion);
  const openRun = useLive((s) => s.run?.id ?? null);
  const [runs, reloadRuns] = useLoad(() => api.get('/api/runs'), [runsVersion, openRun]);
  const [storage] = useLoad(() => api.get('/api/storage'));
  const [selection, setSelection] = useState<[number, number] | null>(null);
  const clearRef = useRef<() => void>(() => undefined);
  useNow(1000);

  const first = storage?.first ? storage.first / 1e6 : null;
  const editRun = (r: Run, isNew = false) =>
    openOverlay((close) => <RunDialog close={close} run={r} isNew={isNew} onSaved={reloadRuns} />);

  return (
    <div className="page">
      <div className="page-h">
        <div>
          <h1>Data</h1>
          <p>Everything is recorded continuously. Runs are named time ranges you can open, compare and export.</p>
        </div>
        <span className="sp" />
        <button className="btn pri lg" onClick={() => openExport({ range: selection })}>
          <Icon name="export" />
          Export to USB
        </button>
      </div>
      <section className="panel">
        <div className="ph">
          <h2>Recorded history</h2>
          <span className="sp" />
          <span className="muted" style={{ fontSize: 14 }}>
            {first ? `${serverNow() - first > 86400 ? dateTime(first) : time(first, false)} – now` : ''}
          </span>
        </div>
        <div className="pb">
          <Timeline first={first} runs={runs ?? []} onSelect={setSelection} clearRef={clearRef} />
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginTop: 10 }}>
            {!selection ? (
              <span className="muted">Drag across the history to select a time range.</span>
            ) : (
              <>
                <span className="pill acc num">
                  {time(selection[0])} – {time(selection[1])} · {dur(selection[1] - selection[0])}
                </span>
                <button className="btn sm" onClick={() => openPlot(['airspeed', 'lift', 'drag'], selection)}>
                  <Icon name="expand" />
                  Open in plot
                </button>
                <button
                  className="btn sm"
                  onClick={() =>
                    editRun(
                      { id: 0, name: `Run ${time(selection[0], false)}`, notes: '', t0: selection[0] * 1e6, t1: selection[1] * 1e6, keep: false, meta: {} },
                      true,
                    )
                  }
                >
                  <Icon name="flag" />
                  Save as run
                </button>
                <button className="btn sm" onClick={() => openExport({ range: selection })}>
                  <Icon name="export" />
                  Export selection
                </button>
                <button className="btn sm" onClick={() => clearRef.current()}>
                  Clear
                </button>
              </>
            )}
          </div>
        </div>
      </section>
      <div className="cols">
        <section className="panel">
          <div className="ph">
            <h2>Runs</h2>
            <span className="sp" />
            <span className="muted" style={{ fontSize: 14 }}>
              {runs ? `${runs.length} runs` : ''}
            </span>
          </div>
          <div className="tw">
            <table className="t">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Time</th>
                  <th className="r">Length</th>
                  <th className="r">AoA</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {(runs ?? []).map((r) => (
                  <tr key={r.id}>
                    <td>
                      <b>{r.name}</b>
                      {r.t1 === null ? (
                        <>
                          {' '}
                          <span className="pill crit">recording</span>
                        </>
                      ) : null}
                      <div className="muted" style={{ fontSize: 13 }}>
                        {r.notes || runModel(r)}
                      </div>
                    </td>
                    <td className="num" style={{ whiteSpace: 'nowrap' }}>
                      {date(r.t0 / 1e6)}
                      <br />
                      {time(r.t0 / 1e6, false)}–{r.t1 ? time(r.t1 / 1e6, false) : 'now'}
                    </td>
                    <td className="r num">{dur(runEnd(r) - r.t0 / 1e6)}</td>
                    <td className="r num">{runAoa(r) === undefined ? '—' : `${fmt(runAoa(r), 1)}°`}</td>
                    <td className="r" style={{ whiteSpace: 'nowrap' }}>
                      <button className="btn sm" onClick={() => openPlot(['airspeed', 'control.setpoint', 'lift', 'drag'], [r.t0 / 1e6, runEnd(r)])}>
                        Open
                      </button>{' '}
                      <button className="btn sm" onClick={() => editRun(r)}>
                        Edit
                      </button>{' '}
                      <button className="btn sm" onClick={() => openExport({ run: r })}>
                        Export
                      </button>
                    </td>
                  </tr>
                ))}
                {runs && !runs.length ? (
                  <tr>
                    <td colSpan={5} className="muted">
                      No runs yet. Start one on the Tunnel screen, or select a range above and save it as a run.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </section>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <UsbPanel />
          <StoragePanel storage={storage} />
        </div>
      </div>
    </div>
  );
}

function UsbPanel() {
  const { devices, refresh } = useUsb();
  const simulated = useLive((s) => s.simulated);
  const usable = devices.filter((d) => d.present);
  const unusable = devices.filter((d) => !d.present);
  return (
    <section className="panel">
      <div className="ph">
        <h2>USB stick</h2>
      </div>
      <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {usable.map((u) => (
          <div key={u.device} style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <span style={{ width: 40, height: 40, color: 'var(--accent)', display: 'block' }}>
              <Icon name="usb" />
            </span>
            <div style={{ flex: 1 }}>
              <b>{u.label}</b>
              <div className="muted" style={{ fontSize: 14 }}>
                {u.size} · {u.free} free
              </div>
            </div>
            <button
              className="btn"
              onClick={() =>
                void api.post('/api/usb/eject', { body: { device: u.device } }).then(() => {
                  refresh();
                  toast('You can remove the USB stick now');
                }, fail)
              }
            >
              Eject
            </button>
          </div>
        ))}
        <UsbProblems devices={unusable} />
        {!usable.length ? (
          <div>
            {!unusable.length ? (
              <p className="muted" style={{ margin: '0 0 10px' }}>
                Plug a USB stick into the touchscreen&apos;s USB port.
              </p>
            ) : null}
            {simulated ? (
              <button className="btn sm" onClick={() => void api.post('/api/usb/simulate-insert').then(refresh, fail)}>
                Simulate inserting a stick
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function StoragePanel({ storage }: { storage: Storage | null }) {
  if (!storage) {
    return (
      <section className="panel">
        <div className="ph">
          <h2>Storage</h2>
        </div>
        <div className="pb muted">Loading…</div>
      </section>
    );
  }
  const used = storage.disk_total - storage.disk_free;
  const hours = storage.first && storage.last ? (storage.last - storage.first) / 3.6e9 : 0;
  const perHour = hours > 0.05 ? storage.db_bytes / hours : null;
  return (
    <section className="panel">
      <div className="ph">
        <h2>Storage</h2>
      </div>
      <div className="pb">
        <div className="bar">
          <i style={{ width: `${(used / storage.disk_total) * 100}%` }} />
        </div>
        <dl className="kv" style={{ marginTop: 10 }}>
          <dt>Disk</dt>
          <dd>
            {bytes(used)} of {bytes(storage.disk_total)} used
          </dd>
          <dt>Measurement data</dt>
          <dd>
            {bytes(storage.db_bytes)}
            {perHour ? ` · about ${bytes(perHour)} per hour of recording` : ''}
          </dd>
          <dt>Retention</dt>
          <dd>Keep everything; the oldest data is deleted only when less than 10 % of the disk is free</dd>
          {storage.idle_compaction ? (
            <>
              <dt>Idle</dt>
              <dd>Nothing running for 10 min: raw node values are stored as 1 s means</dd>
            </>
          ) : null}
          {storage.dropped ? (
            <>
              <dt>Lost</dt>
              <dd className="err-text">{storage.dropped} samples could not be written</dd>
            </>
          ) : null}
        </dl>
      </div>
    </section>
  );
}

function RunDialog({ close, run, isNew, onSaved }: { close: Close; run: Run; isNew: boolean; onSaved: () => void }) {
  const [name, setName] = useState(run.name);
  const [notes, setNotes] = useState(run.notes);
  const [keep, setKeep] = useState(run.keep);
  const save = async () => {
    try {
      if (isNew) {
        await api.post('/api/runs', { body: { name: name || run.name, notes, t0: Math.round(run.t0), t1: Math.round(run.t1 ?? 0) } });
      } else {
        await api.patch('/api/runs/{run_id}', { path: { run_id: run.id }, body: { name: name || run.name, notes, keep } });
      }
      close();
      onSaved();
      toast('Run saved');
    } catch (e) {
      fail(e);
    }
  };
  const del = () => {
    close();
    confirmDialog(
      'Delete run',
      'Deletes the run label only. The recorded data stays.',
      'Delete',
      () =>
        void api.delete('/api/runs/{run_id}', { path: { run_id: run.id } }).then(() => {
          onSaved();
          useLive.setState((s) => ({ runsVersion: s.runsVersion + 1, run: s.run?.id === run.id ? null : s.run }));
          toast('Run deleted');
        }, fail),
      'danger',
    );
  };
  const aoa = runAoa(run);
  const dismiss = useDismiss(close);
  const changed = name !== run.name || notes !== run.notes || keep !== run.keep;
  return (
    <Modal
      title={isNew ? 'Save selection as run' : 'Edit run'}
      close={close}
      unsaved={changed ? (isNew ? 'Discard the name and notes you entered? The selection is not saved as a run.' : 'Discard your changes to this run?') : null}
      footer={
        <>
          {!isNew ? (
            <button className="btn danger" onClick={del}>
              Delete run
            </button>
          ) : null}
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          <button className="btn pri" onClick={() => void save()}>
            {isNew ? 'Save run' : 'Save'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="field">
          <label className="label" htmlFor="run-name">
            Name
          </label>
          <input id="run-name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field">
          <label className="label" htmlFor="run-notes">
            Notes
          </label>
          <textarea id="run-notes" value={notes} maxLength={4000} onChange={(e) => setNotes(e.target.value)} />
        </div>
        {!isNew ? (
          <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} style={{ width: 20, height: 20 }} /> Keep this run when old data
            is deleted to free space
          </label>
        ) : null}
        <div className="muted num" style={{ fontSize: 14 }}>
          {date(run.t0 / 1e6)} {time(run.t0 / 1e6)} – {run.t1 ? time(run.t1 / 1e6) : 'now'}
          {runModel(run) ? ` · model ${runModel(run)}` : ''}
          {aoa !== undefined ? ` · AoA ${fmt(aoa, 1)}°` : ''}
        </div>
        <div className="note" style={{ fontSize: 14 }}>
          The touchscreen shows its on-screen keyboard for text fields.
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- timeline
const TSTEPS = [10, 30, 60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400, 7 * 86400];

function Timeline({
  first,
  runs,
  onSelect,
  clearRef,
}: {
  first: number | null;
  runs: Run[];
  onSelect: (s: [number, number] | null) => void;
  clearRef: React.MutableRefObject<() => void>;
}) {
  const box = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const st = useRef({ w: 0, h: 0, sel: null as [number, number] | null, drag: null as number | null, data: [] as Bucket[], t0: 0, t1: 1, runs: [] as Run[] });
  const theme = useLive((s) => s.display.theme);
  const onSel = useRef(onSelect);
  onSel.current = onSelect;

  const draw = () => {
    const c = cv.current;
    if (!c) return;
    const ctx = c.getContext('2d')!;
    const S = st.current;
    const { w, h } = S;
    const t0 = S.t0;
    const t1 = Math.max(S.t0 + 1, serverNow());
    S.t1 = t1;
    const xOf = (t: number) => ((t - t0) / (t1 - t0)) * w;
    ctx.clearRect(0, 0, w, h);
    const B = 20;
    const ph = h - B;
    ctx.fillStyle = cssVar('--accent-soft');
    for (const r of S.runs) {
      const a = xOf(r.t0 / 1e6);
      const b = xOf(runEnd(r));
      ctx.fillRect(a, 0, Math.max(2, b - a), ph);
    }
    // airspeed: max per pixel column, scaled to 30 m/s like the mockup
    const cols = new Float32Array(Math.max(1, Math.floor(w))).fill(NaN);
    for (const [t, , , mx] of S.data) {
      if (mx === null) continue;
      const x = Math.floor(xOf(t / 1e6));
      if (x < 0 || x >= cols.length) continue;
      if (!(cols[x] >= mx)) cols[x] = mx;
    }
    ctx.strokeStyle = cssVar('--accent');
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    let pen = false;
    for (let x = 0; x < cols.length; x++) {
      const v = cols[x];
      if (v !== v) continue;
      const y = ph - (Math.max(0, Math.min(30, v)) / 30) * (ph - 6);
      if (pen) ctx.lineTo(x, y);
      else {
        ctx.moveTo(x, y);
        pen = true;
      }
    }
    ctx.stroke();
    ctx.fillStyle = cssVar('--muted');
    ctx.font = '12px Barlow, system-ui';
    ctx.textBaseline = 'top';
    ctx.textAlign = 'center';
    const span = t1 - t0;
    const step = TSTEPS.find((s) => (w / span) * s >= 70) ?? 7 * 86400;
    const tz = new Date().getTimezoneOffset() * -60;
    for (let t = Math.ceil((t0 + tz) / step) * step - tz; t < t1; t += step) {
      const x = xOf(t);
      if (x < 16 || x > w - 16) continue;
      ctx.fillText(step >= 86400 ? date(t).slice(5) : time(t, step < 60), x, ph + 4);
    }
    if (S.sel) {
      const a = xOf(Math.min(...S.sel));
      const b = xOf(Math.max(...S.sel));
      ctx.fillStyle = cssVar('--set');
      ctx.globalAlpha = 0.18;
      ctx.fillRect(a, 0, b - a, ph);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = cssVar('--set');
      ctx.strokeRect(a + 0.5, 0.5, b - a, ph - 1);
    }
  };
  const drawRef = useRef(draw);
  drawRef.current = draw;

  useEffect(() => {
    st.current.runs = runs;
    drawRef.current();
  }, [runs, theme]);

  // overview data, refreshed every 10 s
  useEffect(() => {
    if (first === null) return;
    st.current.t0 = first;
    let alive = true;
    const load = () => {
      const now = serverNow();
      api
        .get('/api/overview', { query: { t0: Math.floor(first * 1e6), t1: Math.ceil(now * 1e6), points: Math.min(4000, Math.max(50, Math.floor(st.current.w || 800))) } })
        .then((r) => {
          if (!alive) return;
          st.current.data = r.airspeed;
          drawRef.current();
        })
        .catch(() => undefined);
    };
    load();
    const iv = window.setInterval(load, 10_000);
    const iv2 = window.setInterval(() => drawRef.current(), 2000);
    return () => {
      alive = false;
      window.clearInterval(iv);
      window.clearInterval(iv2);
    };
  }, [first]);

  useEffect(() => {
    const c = cv.current!;
    const b = box.current!;
    const size = () => {
      const r = b.getBoundingClientRect();
      const d = window.devicePixelRatio || 1;
      st.current.w = r.width;
      st.current.h = r.height;
      c.width = Math.round(r.width * d);
      c.height = Math.round(r.height * d);
      c.getContext('2d')!.setTransform(d, 0, 0, d, 0, 0);
      drawRef.current();
    };
    const ro = new ResizeObserver(size);
    ro.observe(b);
    const S = st.current;
    const tOf = (x: number) => S.t0 + (x / S.w) * (S.t1 - S.t0);
    const down = (e: PointerEvent) => {
      c.setPointerCapture(e.pointerId);
      S.drag = tOf(e.offsetX);
      S.sel = [S.drag, S.drag];
      drawRef.current();
    };
    const move = (e: PointerEvent) => {
      if (S.drag === null) return;
      S.sel = [S.drag, tOf(e.offsetX)];
      drawRef.current();
    };
    const up = () => {
      if (S.drag === null) return;
      S.drag = null;
      if (S.sel && Math.abs(S.sel[1] - S.sel[0]) < 3) S.sel = null;
      drawRef.current();
      onSel.current(S.sel ? [Math.min(...S.sel), Math.max(...S.sel)] : null);
    };
    c.addEventListener('pointerdown', down);
    c.addEventListener('pointermove', move);
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    clearRef.current = () => {
      S.sel = null;
      drawRef.current();
      onSel.current(null);
    };
    return () => {
      ro.disconnect();
      c.removeEventListener('pointerdown', down);
      c.removeEventListener('pointermove', move);
      c.removeEventListener('pointerup', up);
      c.removeEventListener('pointercancel', up);
    };
  }, [clearRef]);

  return (
    <div className="timeline" ref={box}>
      <canvas ref={cv} aria-label="Recorded airspeed over time; drag to select a range" />
    </div>
  );
}
