/* Calibration screen (mockup WT.views.calibration): airspeed curve, zero, new airspeed
   calibration, force balance cells, tare, weight calibration, controller tuning. */
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, errorMessage } from '../api/client';
import type { AirspeedCalibration, BalanceFit, BalanceLoad, BalancePoint, CalibrationsResponse, ControllerSettings, LiveValue } from '../api/models';
import { cssVar, dateTime, fmt, vconv, vunit } from '../lib/format';
import { useLoad, useNow } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { newestJob, noteStop, onEvent, setLive, stopsSoFar, useLive } from '../store/live';
import { adminAction, confirmDialog, keypad, requireAdmin } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';
import { ModelDrawing, type Mark } from '../ui/ModelDrawing';
import { modelTitle } from '../lib/model';
import { GainTable, STRUCTURE, structureOf, TuningPanel } from './Tuning';

const fail = (e: unknown) => toast(errorMessage(e), 'err');
const cellName = (c: string) => (c.charAt(0).toUpperCase() + c.slice(1)).replace(/_/g, ' ');
const poly = (coeffs: number[], s: number) => coeffs.reduce((a, c, i) => a + c * Math.pow(s, i), 0);
const RHO = 1.2;
const vOf = (dp: number) => Math.sqrt((2 * Math.max(0, dp)) / RHO);
/** An airspeed in the selected unit, e.g. "10.8 km/h". */
const speed = (v: number, dig: number) => `${fmt(vconv(v), dig)} ${vunit()}`;
const PIN_TUNE = 'Controller tuning needs the admin PIN.';
const discardPoints = (n: number) => (n ? `Discard ${n} captured ${n === 1 ? 'point' : 'points'}?` : null);

/** Least squares y = a·x + b·x² (through the origin), as the backend fits it. */
function fitQuad(pts: [number, number][]): [number, number] | null {
  let s11 = 0;
  let s12 = 0;
  let s22 = 0;
  let y1 = 0;
  let y2 = 0;
  for (const [x, y] of pts) {
    s11 += x * x;
    s12 += x * x * x;
    s22 += x * x * x * x;
    y1 += x * y;
    y2 += x * x * y;
  }
  const det = s11 * s22 - s12 * s12;
  if (Math.abs(det) < 1e-12) return null;
  return [(y1 * s22 - y2 * s12) / det, (s11 * y2 - s12 * y1) / det];
}

/** Largest airspeed deviation of the points from the curve above 3 m/s. */
function accuracy(cal: AirspeedCalibration): number | null {
  let worst: number | null = null;
  for (const [s, p] of cal.points) {
    const vr = vOf(p);
    if (vr < 3) continue;
    const d = Math.abs(vOf(poly(cal.coeffs, s - cal.zero_offset)) - vr);
    worst = worst === null ? d : Math.max(worst, d);
  }
  return worst;
}

/** Pa per unit of a pressure channel: the pitot source may be a scaled sensor in hPa, kPa or mbar. */
const TO_PA: Record<string, number> = { Pa: 1, hPa: 100, kPa: 1000, mbar: 100 };

/** The pitot pressure now in Pa (the curve is in Pa), or null. */
function pitotPa(key: string, values: Record<string, LiveValue>): number | null {
  const v = values[key];
  const f = TO_PA[useLive.getState().channels[key]?.unit ?? 'Pa'];
  return v?.fresh && v.v !== null && f !== undefined ? v.v * f : null;
}

export function CalibrationView() {
  const [cal, reload] = useLoad(() => api.get('/api/calibrations'));
  const recal = useLive((s) => s.setup?.recalibrate);
  const [ctl, reloadCtl] = useLoad(() => api.get('/api/control/settings'));
  useEffect(() => onEvent('calibration.changed', reload), [reload]);
  useEffect(() => onEvent('controller.changed', reloadCtl), [reloadCtl]);
  useNow(500);
  const values = useLive.getState().values;

  if (!cal) {
    return (
      <div className="page">
        <p className="muted">Loading calibration…</p>
      </div>
    );
  }
  const A = cal.airspeed;
  const airspeedDate = () => {
    if (A.calibrated) return A.calibrated;
    const h = cal.history.find((x) => x.kind === 'airspeed' && x.active);
    return h ? dateTime(h.created / 1e6) : '—';
  };
  const acc = accuracy(A);
  const c1 = A.coeffs[1] ?? 0;
  const c2 = A.coeffs[2] ?? 0;
  return (
    <div className="page">
      <div className="page-h">
        <div>
          <h1>Calibration</h1>
          <p>Zeroing and taring are part of normal use. New calibrations and controller tuning need the admin PIN.</p>
        </div>
      </div>
      <div className="cols">
        <section className="panel">
          <div className="ph">
            <h2>Airspeed (pitot + SDP811)</h2>
            <span className="sp" />
            <button
              className="btn sm"
              onClick={() => requireAdmin(() => openOverlay((close) => <AirspeedWizard close={close} cal={cal} onSaved={reload} />), 'A new airspeed calibration needs the admin PIN.')}
            >
              <Icon name="lock" />
              New calibration
            </button>
          </div>
          <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {recal?.airspeed ? (
              <div className="note warn">
                This calibration was made with another pressure sensor than the one the airspeed uses now (Channels screen): make a new calibration.
              </div>
            ) : null}
            <Curve cal={A} now={pitotPa(cal.sources.dp, values)} />
            <div className="code">
              {`Δp_true = ${fmt(c1, 3)} · s ${c2 < 0 ? '−' : '+'} ${fmt(Math.abs(c2), 5)} · s²      (s = sensor reading in Pa, after zero)\nv = √(2 · Δp_true / ρ)      (v in m/s)\nρ = 100 · p_amb / (287.05 · T)      (p_amb in hPa, measured or typed in; × 100 gives Pa; T: air temperature in K, measured or typed in; moist air with a humidity sensor)`}
            </div>
            <dl className="kv">
              <dt>Calibrated</dt>
              <dd>
                {airspeedDate()} · {A.note}
              </dd>
              <dt>Reference</dt>
              <dd>{A.reference}</dd>
              <dt>Tubing</dt>
              <dd>{A.tubing}. Changing tubes or the Prandtl tube needs a new calibration.</dd>
              <dt>Accuracy</dt>
              <dd>
                {acc === null
                  ? `not enough points above ${speed(3, vunit() === 'km/h' ? 1 : 0)}`
                  : `±${speed(acc, 2)} above ${speed(3, vunit() === 'km/h' ? 1 : 0)} (fit residuals); below that low confidence`}
              </dd>
              <dt>Zero offset</dt>
              <dd className="num">{fmt(A.zero_offset, 3)} Pa (zero with the fan stopped on the Tunnel screen)</dd>
            </dl>
          </div>
        </section>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <BalancePanel cal={cal} onSaved={reload} />
          <FanPanel />
          <ControllerPanel ctl={ctl} reloadCtl={reloadCtl} />
          <TuningPanel ctl={ctl} />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- airspeed controller
/** The controller's settings, the automatic tuning (D62) and the tuning by hand. */
function ControllerPanel({ ctl, reloadCtl }: { ctl: ControllerSettings | null; reloadCtl: () => void }) {
  const structure = ctl ? structureOf(ctl) : null;
  return (
    <section className="panel">
      <div className="ph">
        <h2>Airspeed controller</h2>
        <span className="sp" />
        <button className="btn sm" onClick={() => requireAdmin(() => openOverlay((close) => <TuneDialog close={close} initial={ctl} onChanged={reloadCtl} />), PIN_TUNE)}>
          <Icon name="lock" />
          Tune by hand
        </button>
      </div>
      <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {ctl && structure ? (
          <>
            <dl className="kv">
              <dt>Structure</dt>
              <dd>
                {STRUCTURE[structure][0]}
                <div className="muted" style={{ fontSize: 14 }}>
                  {STRUCTURE[structure][1]} Anti-windup and a limited rate of change, as always.
                </div>
              </dd>
              <dt>Gains</dt>
              <dd className="num">
                {ctl.gain_table.length ? 'per speed, below' : `Kp ${fmt(ctl.kp, 2)} %/(m/s) · Ki ${fmt(ctl.ki, 2)} %/(m·s⁻¹·s)`}
              </dd>
              <dt>Feedforward</dt>
              <dd>{ctl.feedforward ? 'on' : 'off'}</dd>
              <dt>Setpoint ramp</dt>
              <dd className="num">{speed(ctl.ramp, 1)} per s</dd>
              <dt>Max airspeed</dt>
              <dd className="num">{speed(ctl.max_airspeed, 1)}</dd>
              <dt>Steady within</dt>
              <dd className="num">±{speed(ctl.tolerance, 2)}</dd>
              <dt>No screen</dt>
              <dd>{ctl.operator_timeout_s > 0 ? `the fan stops after ${fmt(ctl.operator_timeout_s, 0)} s without a connected screen` : 'the fan keeps running'}</dd>
              <dt>Tuned</dt>
              <dd>{ctl.tuned ? `automatically, on ${dateTime(ctl.tuned / 1e6)}` : 'by hand, or not yet'}</dd>
            </dl>
            {ctl.gain_table.length ? <GainTable table={ctl.gain_table} /> : null}
          </>
        ) : (
          <span className="muted">Loading…</span>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- fan curve and output voltage
/** The fan as the controller knows it: the curve its feedforward uses (fan % → airspeed) and the
    correction that makes "x %" give x % of 10 V at the drive's setpoint input. Both are measured
    once on the tunnel; until then the curve comes from a model. */
function FanPanel() {
  const [fan, reload] = useLoad(() => api.get('/api/control/fan'));
  const curveText = (c: [number, number][]) => c.map(([u, v]) => `${fmt(u, 0)} % → ${fmt(vconv(v), 1)}`).join(' · ');
  return (
    <section className="panel">
      <div className="ph">
        <h2>Fan</h2>
      </div>
      <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {fan ? (
          <dl className="kv">
            <dt>Fan curve</dt>
            <dd>
              {fan.measured ? `measured ${dateTime(fan.measured / 1e6)}` : 'from the model, not measured on this tunnel yet'}
              <div className="muted num" style={{ fontSize: 13 }}>
                {curveText(fan.curve)} {vunit()}
              </div>
            </dd>
            <dt>Output voltage</dt>
            <dd>
              {fan.linearisation.length
                ? `corrected (measured ${fan.linearisation_measured ? dateTime(fan.linearisation_measured / 1e6) : ''}): x % fan power gives x % of 10 V`
                : 'not corrected: x % fan power is x % PWM duty'}
            </dd>
          </dl>
        ) : (
          <span className="muted">Loading…</span>
        )}
        {fan?.measured && fan.linearisation_changed && fan.linearisation_changed > fan.measured ? (
          <div className="note warn">The output voltage correction was changed after the fan curve was measured, so the curve is out of date. Measure the fan curve again.</div>
        ) : null}
        <div className="muted" style={{ fontSize: 14 }}>
          Done once on the tunnel, and again after a change to the fan or the drive. The airspeed controller uses the fan curve to know roughly
          which power gives which speed; measure the output voltage first, if at all. The automatic tuning (Airspeed controller) measures the fan
          curve too, so measuring it on its own is only needed without a tuning.
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            className="btn"
            onClick={() =>
              requireAdmin(
                () => openOverlay((close) => <VoltageWizard close={close} onSaved={reload} corrected={!!fan?.linearisation.length} curveMeasured={!!fan?.measured} />),
                'Measuring the output voltage needs the admin PIN.',
              )
            }
          >
            <Icon name="lock" />
            Measure output voltage
          </button>
          <button
            className="btn"
            onClick={() => requireAdmin(() => openOverlay((close) => <MeasureFanDialog close={close} onSaved={reload} />), 'Measuring the fan needs the admin PIN.')}
          >
            <Icon name="lock" />
            Measure the fan curve only
          </button>
          {fan?.measured ? (
            <button
              className="btn"
              onClick={() =>
                confirmDialog('Use the model’s fan curve?', 'The measured fan curve is replaced by the curve from the model.', 'Use the model’s curve', () =>
                  adminAction(async () => {
                    await api.put('/api/control/fan', { body: { points: null } });
                    reload();
                    toast('The fan curve is the model’s again');
                  }, 'Changing the fan curve needs the admin PIN.'),
                )
              }
            >
              Back to the model’s curve
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}

/** Measures the fan curve as a job on the tunnel computer: the fan steps from 10 to 90 % and the
    settled airspeed of each step is recorded. Nothing changes until "Use this curve". */
/** Which measured points the controller uses: the same rule as the backend's set_fan_curve,
    where the airspeed must keep rising (the tunnel's limit near 20 m/s is left out). */
function usedPoints(points: [number, number][]): boolean[] {
  let last = -Infinity;
  return points.map(([, v]) => {
    const ok = v > 0.2 && v > last + 0.1;
    if (ok) last = v;
    return ok;
  });
}

/** Measurements whose curve was used or discarded: not offered again when the dialog reopens. */
const settledMeasurements = new Set<string>();

function MeasureFanDialog({ close, onSaved }: { close: Close; onSaved: () => void }) {
  const jobs = useLive((s) => s.jobs);
  // A measurement started earlier (the dialog was closed, or the page reloaded) is picked up again.
  const [jobId, setJobId] = useState<string | null>(() => {
    const last = newestJob(useLive.getState().jobs, ['fan_measure']);
    return last && last.state !== 'failed' && !settledMeasurements.has(last.id) ? last.id : null;
  });
  const [saved, setSaved] = useState(false);
  const job = jobId ? jobs[jobId] : null;
  const running = job?.state === 'running';
  const points = job?.state === 'done' ? ((job.result as { points: [number, number][] }).points ?? []) : [];
  const used = usedPoints(points);
  // Closing the dialog while the fan is being stepped stops the measurement (and the fan). The
  // job is looked up in the store, not in the last render: a start that has just answered may
  // not be rendered yet.
  const jobRef = useRef(jobId);
  if (jobId) jobRef.current = jobId;
  const pointsRef = useRef(points.length);
  pointsRef.current = points.length;
  const startingRef = useRef(false); // a start still on its way: stopped as soon as its job exists
  const closedRef = useRef(false);
  const stopMeasurement = () => void api.post('/api/control/stop').then((c) => setLive({ control: c }), () => undefined);
  useEffect(() => {
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      // StrictMode (development) unmounts and mounts again at once: only act on a real close
      queueMicrotask(() => {
        if (!closedRef.current) return;
        const id = jobRef.current;
        const state = id ? useLive.getState().jobs[id]?.state : undefined;
        // fail safe: unless the measurement is known to be over, STOP
        if (startingRef.current || (id && state !== 'done' && state !== 'failed')) stopMeasurement();
        // a finished result closed with Discard (or after Use) is not offered again
        else if (id && pointsRef.current) settledMeasurements.add(id);
      });
    };
  }, []);
  const start = () =>
    adminAction(async () => {
      startingRef.current = true;
      try {
        const j = await api.post('/api/control/fan/measure');
        useLive.setState((s) => ({ jobs: { ...s.jobs, [j.id]: s.jobs[j.id] ?? j } }));
        jobRef.current = j.id; // before the render, so a close right now finds it
        if (closedRef.current) {
          settledMeasurements.add(j.id); // closed meanwhile: stop it, and don't offer it again
          stopMeasurement();
          return;
        }
        setJobId(j.id);
      } finally {
        startingRef.current = false;
      }
    }, 'Measuring the fan needs the admin PIN.');
  const stopNow = () => void api.post('/api/control/stop').then((c) => setLive({ control: c }), fail);
  const use = () =>
    adminAction(async () => {
      await api.put('/api/control/fan', { body: { points } });
      setSaved(true);
      close();
      onSaved();
      toast('The airspeed controller now uses the measured fan curve');
    }, 'Changing the fan curve needs the admin PIN.');
  const dismiss = useDismiss(close);
  return (
    <Modal
      title="Measure the fan curve"
      close={close}
      unsaved={running ? 'The measurement is still running. Stop it and close?' : points.length && !saved ? 'Discard the measured fan curve?' : null}
      footer={
        <>
          <button className="btn" onClick={dismiss}>
            {points.length ? 'Discard' : 'Close'}
          </button>
          {running ? (
            <button className="btn danger" onClick={stopNow}>
              <Icon name="stop" />
              Stop measurement
            </button>
          ) : points.length ? (
            <button className="btn pri" onClick={use}>
              Use this curve
            </button>
          ) : (
            <button className="btn pri" onClick={start}>
              <Icon name="play" />
              {job ? 'Measure again' : 'Start'}
            </button>
          )}
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>
          The fan runs at 10, 20 … 90 % in turn (it stops earlier where the next step could pass the maximum airspeed). At each step the tunnel computer
          waits until the airspeed has settled and averages it for 3 s. This takes about 2–4 minutes. The test section must be empty or hold a model that
          may see full speed; STOP ends the measurement at any time. Where the airspeed stops rising (the tunnel's limit), the points are kept for
          reference but not used by the controller.
        </p>
        {job ? (
          <div>
            <div className={`bar ${running && !job.progress ? 'ind' : ''}`}>
              <i style={{ width: `${Math.round((job.progress ?? 0) * 100)}%` }} />
            </div>
            <div className="muted" style={{ fontSize: 14, marginTop: 6 }} role="status">
              {job.state === 'failed' ? <span className="err-text">{job.error}</span> : (job.log[job.log.length - 1] ?? 'Starting…')}
            </div>
          </div>
        ) : null}
        {points.length ? (
          <table className="t">
            <thead>
              <tr>
                <th className="r">Fan power</th>
                <th className="r">Airspeed</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {points.map(([u, v], i) => (
                <tr key={u} className={used[i] ? '' : 'muted'}>
                  <td className="r num">{fmt(u, 0)} %</td>
                  <td className="r num">{speed(v, 1)}</td>
                  <td>{used[i] ? '' : 'not used: the airspeed no longer rises'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>
    </Modal>
  );
}

/** The output voltage at the drive's setpoint input (the BNC socket), measured with a multimeter
    at a few fan powers: from it the PWM is corrected so that x % gives x % of 10 V. */
function VoltageWizard({ close, onSaved, corrected, curveMeasured }: { close: Close; onSaved: () => void; corrected: boolean; curveMeasured: boolean }) {
  const [pts, setPts] = useState<[number, number][]>([]);
  const output = useLive((s) => s.control?.output ?? 0);
  const manual = useLive((s) => s.control?.manual ?? 0);
  const mode = useLive((s) => s.control?.mode ?? 'stopped');
  const program = useLive((s) => s.sequence?.name ?? null);
  // The reading belongs to the power the fan has reached, not to one it is still ramping to.
  const reached = mode === 'manual' && output >= 1 && Math.abs(output - manual) < 0.5;
  // The wizard started the fan: closing it stops the fan again.
  const startedFan = useRef(false);
  useEffect(
    () => () => {
      // also when a start is still on its way: fanAt(0) counts as a STOP, which that start checks
      // A program started from elsewhere meanwhile is not the wizard's to stop.
      if (startedFan.current && !useLive.getState().sequence) fanAt(0);
    },
    [],
  );
  const save = (points: [number, number][] | null) =>
    adminAction(async () => {
      // stopped first: the backend refuses a new correction while the fan runs (its duty would jump)
      setLive({ control: await api.post('/api/control/stop') });
      await api.put('/api/control/linearisation', { body: { points } });
      close();
      onSaved();
      toast(points ? 'Output voltage corrected' : 'Output voltage correction removed');
    }, 'Changing the output voltage needs the admin PIN.');
  const dismiss = useDismiss(close);
  const add = (u: number) =>
    keypad({
      title: `Voltage at ${fmt(u, 0)} % fan power`,
      unit: 'V',
      value: null,
      min: 0,
      max: 10.5,
      dig: 2,
      hint: 'Read the multimeter at the setpoint input (BNC) of the drive cabinet.',
      onOk: (v) => setPts((p) => [...p.filter(([x]) => x !== u), [u, v] as [number, number]].sort((a, b) => a[0] - b[0])),
    });
  return (
    <Modal
      title="Measure the output voltage"
      close={close}
      unsaved={discardPoints(pts.length)}
      footer={
        <>
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          {corrected ? (
            <button className="btn" onClick={() => confirmDialog('Remove the correction?', 'Fan power then drives the PWM duty directly again.', 'Remove', () => save(null))}>
              Remove correction
            </button>
          ) : null}
          <button className="btn pri" disabled={pts.length < 2} onClick={() => save(pts)}>
            Save correction
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>
          Connect a multimeter to the setpoint input (BNC) of the drive cabinet. Set a fan power with the buttons, read the voltage and enter it. Two
          points are enough; four over the range are better. The fan runs while you measure.
        </p>
        {curveMeasured ? (
          <div className="note warn">Saving or removing a correction changes which fan power gives which airspeed: measure the fan curve again afterwards.</div>
        ) : null}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {[20, 40, 60, 80].map((u) => (
            <button
              key={u}
              className={`btn sm ${mode === 'manual' && Math.abs(output - u) < 0.5 ? 'pri' : ''}`}
              disabled={!!program}
              onClick={() => {
                startedFan.current = true;
                fanAt(u);
              }}
            >
              Fan {u} %
            </button>
          ))}
          <button className="btn sm" onClick={() => fanAt(0)}>
            Stop
          </button>
          <span className="muted num" style={{ fontSize: 14 }}>
            now {fmt(output, 0)} %
          </span>
        </div>
        <button className="btn pri" disabled={!reached} onClick={() => add(Math.round(manual))}>
          <Icon name="plus" />
          {reached || mode !== 'manual' ? `Enter the voltage at ${fmt(manual, 0)} %` : `Wait: the fan is reaching ${fmt(manual, 0)} %…`}
        </button>
        {pts.length ? (
          <table className="t">
            <thead>
              <tr>
                <th className="r">Fan power</th>
                <th className="r">Voltage</th>
                <th className="r">Should be</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {pts.map(([u, v]) => (
                <tr key={u}>
                  <td className="r num">{fmt(u, 0)} %</td>
                  <td className="r num">{fmt(v, 2)} V</td>
                  <td className="r num">{fmt(u / 10, 2)} V</td>
                  <td className="r">
                    <button className="btn sm" aria-label={`Remove ${u} %`} onClick={() => setPts((p) => p.filter(([x]) => x !== u))}>
                      <Icon name="trash" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>
    </Modal>
  );
}

function Curve({ cal, now }: { cal: AirspeedCalibration; now: number | null }) {
  const box = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const theme = useLive((s) => s.display.theme);
  const drawRef = useRef<() => void>(() => undefined);
  drawRef.current = () => {
    const b = box.current;
    const c = cv.current;
    if (!b || !c) return;
    const r = b.getBoundingClientRect();
    const d = window.devicePixelRatio || 1;
    if (c.width !== Math.round(r.width * d) || c.height !== Math.round(r.height * d)) {
      c.width = Math.round(r.width * d);
      c.height = Math.round(r.height * d);
    }
    const ctx = c.getContext('2d')!;
    ctx.setTransform(d, 0, 0, d, 0, 0);
    const w = r.width;
    const hh = r.height;
    ctx.clearRect(0, 0, w, hh);
    const sMax = Math.max(14, Math.ceil(Math.max(0, ...cal.points.map((p) => p[0])) / 2) * 2);
    const pMax = Math.max(250, Math.ceil(Math.max(0, ...cal.points.map((p) => p[1])) / 50) * 50);
    const L = 60; // room for the tick numbers and, left of them, the axis title
    const Bm = 34;
    const pw = w - L - 12;
    const ph = hh - Bm - 10;
    const X = (s: number) => L + (s / sMax) * pw;
    const Y = (p: number) => 10 + ph - (p / pMax) * ph;
    ctx.strokeStyle = cssVar('--line-2');
    ctx.fillStyle = cssVar('--muted');
    ctx.font = '12px Barlow, system-ui';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    ctx.lineWidth = 1;
    for (let p = 0; p <= pMax; p += 50) {
      ctx.beginPath();
      ctx.moveTo(L, Y(p));
      ctx.lineTo(L + pw, Y(p));
      ctx.stroke();
      ctx.fillText(String(p), L - 6, Y(p));
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let s = 0; s <= sMax; s += 2) ctx.fillText(String(s), X(s), 10 + ph + 4);
    ctx.fillText('SDP811 reading s [Pa]', L + pw / 2, 10 + ph + 18);
    ctx.save();
    ctx.translate(10, 10 + ph / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText('Reference Δp [Pa]', 0, 0);
    ctx.restore();
    ctx.strokeStyle = cssVar('--faint');
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(X(0), Y(0));
    ctx.lineTo(X(sMax), Y(sMax * 17.5));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = cssVar('--accent');
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    // As the backend (physics.dp): above the highest point a straight line with the slope there.
    const hi = Math.max(...cal.points.map(([x]) => x)) - cal.zero_offset;
    const slope = (x: number) => cal.coeffs.reduce((acc, c, i) => (i ? acc + i * c * x ** (i - 1) : acc), 0);
    const curve = (x: number) => (cal.points.length && hi > 0 && x > hi ? poly(cal.coeffs, hi) + Math.max(slope(hi), 0) * (x - hi) : poly(cal.coeffs, x));
    for (let s = 0; s <= sMax - 0.1; s += 0.1) {
      const p = curve(s);
      if (s) ctx.lineTo(X(s + cal.zero_offset), Y(p));
      else ctx.moveTo(X(s + cal.zero_offset), Y(p));
    }
    ctx.stroke();
    ctx.fillStyle = cssVar('--set');
    for (const [s, p] of cal.points) {
      ctx.beginPath();
      ctx.arc(X(s), Y(p), 4.5, 0, 7);
      ctx.fill();
    }
    if (now !== null) {
      ctx.strokeStyle = cssVar('--fg');
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(X(now), 10);
      ctx.lineTo(X(now), 10 + ph);
      ctx.stroke();
    }
  };
  useEffect(() => {
    drawRef.current();
  });
  useEffect(() => {
    const ro = new ResizeObserver(() => drawRef.current());
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, [theme]);
  // the legend as a line that wraps on narrow screens, above the chart rather than over it
  return (
    <div>
      <div className="legend" style={{ padding: '0 0 6px' }}>
        <span>
          <i style={{ width: 9, height: 9, borderRadius: '50%', background: 'var(--set)' }} />
          measured points
        </span>
        <span>
          <i style={{ background: 'var(--accent)' }} />
          fitted curve
        </span>
        <span>
          <i style={{ background: 'repeating-linear-gradient(90deg,var(--faint) 0 5px,transparent 5px 9px)' }} />
          old factor 17.5
        </span>
        {now !== null ? (
          <span>
            <i style={{ width: 2, height: 12, background: 'var(--fg)' }} />
            now
          </span>
        ) : null}
      </div>
      <div style={{ height: 260, position: 'relative' }} ref={box}>
        <canvas ref={cv} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} aria-label="Airspeed calibration curve" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- wizards
function fanAt(u: number): void {
  const c = useLive.getState().control;
  if (u === 0) noteStop();
  const stopsBefore = stopsSoFar();
  void (async () => {
    try {
      if (u === 0) {
        setLive({ control: await api.post('/api/control/stop') });
        return;
      }
      if (!c || c.mode === 'stopped') {
        await api.put('/api/control/target', { body: { fan: u } });
        // a STOP (or a wizard closing) while the target was stored wins: no start after it
        if (stopsSoFar() !== stopsBefore) return;
        setLive({ control: await api.post('/api/control/start', { body: { mode: 'manual' } }) });
        return;
      }
      // Switch first: the bumpless switch to manual takes over the current output as the target.
      if (c.mode !== 'manual') await api.put('/api/control/mode', { body: { mode: 'manual' } });
      setLive({ control: await api.put('/api/control/target', { body: { fan: u } }) });
    } catch (e) {
      fail(e);
    }
  })();
}

/** Captures pitot readings; `sensors` is the pitot sensor the first one was read from (the Pi
    refuses a curve when it was changed before saving). */
function useCapture() {
  const [busy, setBusy] = useState(false);
  const [sensors, setSensors] = useState<string | null>(null);
  const capture = (then: (mean: number) => void) =>
    adminAction(async () => {
      setBusy(true);
      try {
        const r = await api.post('/api/calibration/capture', { body: { kind: 'airspeed', seconds: 5 } });
        setSensors((s) => s ?? r.sensors);
        if (r.mean !== undefined) then(r.mean);
      } finally {
        setBusy(false);
      }
    }, 'Capturing calibration points needs the admin PIN.');
  return { busy, capture, sensors };
}

function AirspeedWizard({ close, cal, onSaved }: { close: Close; cal: CalibrationsResponse; onSaved: () => void }) {
  const [pts, setPts] = useState<[number, number][]>([]);
  const [reference, setReference] = useState(cal.airspeed.reference);
  const [tubing, setTubing] = useState(cal.airspeed.tubing);
  const output = useLive((s) => s.control?.output ?? 0);
  const program = useLive((s) => s.sequence?.name ?? null);
  const { busy, capture, sensors } = useCapture();
  const z = cal.airspeed.zero_offset;
  const fit = pts.length >= 3 ? fitQuad(pts.map(([s, p]) => [s - z, p])) : null;
  const maxRes = fit ? Math.max(...pts.map(([s, p]) => Math.abs(p - (fit[0] * (s - z) + fit[1] * (s - z) ** 2)))) : null;
  const save = () => {
    if (pts.length < 3) {
      toast('Capture at least 3 points');
      return;
    }
    adminAction(async () => {
      const r = await api.post('/api/calibrations', {
        body: { kind: 'airspeed', points: pts, reference, tubing, note: 'Calibrated in the UI', sensors: sensors ?? '' },
      });
      close();
      onSaved();
      const res = r.residuals ?? [];
      toast(`Airspeed calibration saved (largest residual ${fmt(Math.max(0, ...res.map(Math.abs)), 1)} Pa)`);
    }, 'A new airspeed calibration needs the admin PIN.');
  };
  const dismiss = useDismiss(close);
  const edited = reference !== cal.airspeed.reference || tubing !== cal.airspeed.tubing;
  return (
    <Modal
      title="New airspeed calibration"
      close={close}
      unsaved={discardPoints(pts.length) ?? (edited ? 'Discard the reference and tubing you entered?' : null)}
      footer={
        <>
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          <button className="btn pri" onClick={save}>
            Save calibration
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>
          Set a steady airspeed (Tunnel screen or the buttons below), hold the reference instrument next to the Prandtl tube, then capture. Repeat over the
          whole range; 8–15 points recommended.
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {[20, 35, 50, 65, 80].map((u) => (
            <button key={u} className={`btn sm ${Math.abs(output - u) < 0.5 ? 'pri' : ''}`} disabled={!!program} onClick={() => fanAt(u)}>
              Fan {u} %
            </button>
          ))}
          <button className="btn sm" onClick={() => fanAt(0)}>
            Stop
          </button>
          <span className="muted num" style={{ fontSize: 14 }}>
            now {fmt(output, 0)} %{program ? ` · program “${program}” is running` : ''}
          </span>
        </div>
        <PointTable pts={pts} setPts={setPts} xHead="Sensor s [Pa]" yHead="Reference [Pa]" xDig={2} />
        <button
          className="btn pri"
          disabled={busy}
          onClick={() =>
            capture((x) =>
              keypad({
                title: 'Reference reading',
                unit: 'Pa',
                value: null,
                min: 0,
                max: 2000,
                dig: 1,
                hint: `Sensor average ${fmt(x, 2)} Pa. Enter the value shown by the handheld instrument.`,
                onOk: (v) => setPts((p) => [...p, [x, v]]),
              }),
            )
          }
        >
          <Icon name="plus" />
          {busy ? 'Averaging 5 s…' : 'Capture point (average 5 s)'}
        </button>
        <div className="note">
          {fit
            ? `Fit: Δp = ${fmt(fit[0], 3)} · s ${fit[1] < 0 ? '−' : '+'} ${fmt(Math.abs(fit[1]), 5)} · s² · largest residual ${fmt(maxRes, 1)} Pa (old curve ≈ ${fmt(cal.airspeed.coeffs[1], 1)} · s).`
            : 'Capture at least 3 points to see the fit.'}
        </div>
        <div className="grid2">
          <div className="field">
            <label className="label" htmlFor="cal-ref">
              Reference instrument
            </label>
            <input id="cal-ref" value={reference} onChange={(e) => setReference(e.target.value)} />
          </div>
          <div className="field">
            <label className="label" htmlFor="cal-tube">
              Tubing
            </label>
            <input id="cal-tube" value={tubing} onChange={(e) => setTubing(e.target.value)} />
          </div>
        </div>
      </div>
    </Modal>
  );
}

function PointTable({
  pts,
  setPts,
  xHead,
  yHead,
  xDig,
}: {
  pts: [number, number][];
  setPts: (f: (p: [number, number][]) => [number, number][]) => void;
  xHead: string;
  yHead: string;
  xDig: number;
}) {
  return (
    <div className="tw">
      <table className="t">
        <thead>
          <tr>
            <th>#</th>
            <th className="r">{xHead}</th>
            <th className="r">{yHead}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {pts.map((p, i) => (
            <tr key={i}>
              <td>{i + 1}</td>
              <td className="r num">{fmt(p[0], xDig)}</td>
              <td className="r num">{fmt(p[1], 1)}</td>
              <td className="r">
                <button className="iconbtn" aria-label="Remove point" onClick={() => setPts((x) => x.filter((_, j) => j !== i))}>
                  <Icon name="x" />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- force balance (D50)
const OUT = [
  ['lift', 'Lift', 'N', 3],
  ['drag', 'Drag', 'N', 3],
  ['moment', 'Moment', 'N·m', 4],
] as const;

/** "500 g, 30 mm in front of the rod" / "500 g over the pulley" */
function loadText(p: BalanceLoad): string {
  if (p.kind === 'pull') return `${fmt(p.grams, 0)} g over the pulley`;
  const d = Math.abs(p.position_mm);
  return `${fmt(p.grams, 0)} g, ${d < 0.05 ? 'on the rod' : `${fmt(d, 0)} mm ${p.position_mm < 0 ? 'in front of' : 'behind'} the rod`}`;
}

function BalancePanel({ cal, onSaved }: { cal: CalibrationsResponse; onSaved: () => void }) {
  const B = cal.balance;
  const control = useLive((s) => s.control);
  const recal = useLive((s) => s.setup?.recalibrate?.balance ?? false);
  const values = useLive.getState().values;
  const tare = () =>
    control?.mode !== 'stopped'
      ? toast('Stop the fan first')
      : confirmDialog('Tare balance', 'Averages 2 s of each load cell and stores it as zero. Do not touch the model.', 'Tare now', () =>
          void api.post('/api/calibration/tare-balance').then(() => {
            toast('Balance tared');
            onSaved();
          }, fail),
        );
  const worst = B && B.residuals.length ? OUT.map((_, i) => Math.max(...B.residuals.map((r) => Math.abs(r[i])))) : null;
  return (
    <section className="panel">
      <div className="ph">
        <h2>Force balance</h2>
        <span className="sp" />
        {B ? (
          <button className="btn sm" onClick={tare}>
            Tare
          </button>
        ) : null}
        <button
          className={`btn sm ${B ? '' : 'pri'}`}
          onClick={() => requireAdmin(() => openOverlay((close) => <BalanceWizard close={close} cal={cal} onSaved={onSaved} />), 'Calibrating the balance needs the admin PIN.')}
        >
          <Icon name="lock" />
          Calibrate
        </button>
      </div>
      {B && recal ? (
        <div className="pb" style={{ paddingBottom: 0 }}>
          <div className="note warn">
            This calibration was made with other load cells than the ones the balance uses now (Channels screen): tare and calibrate again.
          </div>
        </div>
      ) : null}
      {B ? null : (
        <div className="pb" style={{ paddingBottom: 0 }}>
          <div className="note warn">
            Not calibrated yet: lift, drag and moment are not computed. Calibrate the balance with known weights; it takes about 5 minutes.
          </div>
        </div>
      )}
      <div className="tw">
        <table className="t">
          <thead>
            <tr>
              <th>Load cell</th>
              {B ? <th className="r">Zero</th> : null}
              <th className="r">Now</th>
              {B ? <th className="r">Change</th> : null}
            </tr>
          </thead>
          <tbody>
            {Object.entries(cal.sources.cells).map(([cell, key]) => {
              const v = values[key];
              const z = B?.zero[cell];
              return (
                <tr key={cell}>
                  <td>{cellName(cell)}</td>
                  {B ? <td className="r num">{fmt(z, 0)}</td> : null}
                  <td className="r num">{v?.fresh ? fmt(v.v, 0) : '—'}</td>
                  {B ? <td className="r num">{v?.fresh && v.v !== null && z !== undefined ? fmt(v.v - z, 0) : '—'}</td> : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {B ? (
        <div className="pb">
          <dl className="kv">
            <dt>Calibrated</dt>
            <dd>
              {B.calibrated} · {B.method}
            </dd>
            <dt>Fit</dt>
            <dd className="num">
              {worst
                ? `largest difference from the known weights: lift ${fmt(worst[0], 3)} N · drag ${fmt(worst[1], 3)} N · moment ${fmt(worst[2], 4)} N·m`
                : 'no calibration points stored'}
            </dd>
            <dt>Moment</dt>
            <dd>about the quarter chord, nose-up positive (measured about the rod, moved with the model’s chord, rod position and angle)</dd>
          </dl>
        </div>
      ) : null}
    </section>
  );
}

type Step = 0 | 1 | 2 | 3;
const STEPS = ['Tare', 'Weights on the model', 'Pull over the pulley', 'Check and save'];

function BalanceWizard({ close, cal, onSaved }: { close: Close; cal: CalibrationsResponse; onSaved: () => void }) {
  const M = useLive((s) => s.constants);
  const values = useLive((s) => s.values);
  const [step, setStep] = useState<Step>(0);
  const [zero, setZero] = useState<Record<string, number> | null>(null);
  const [points, setPoints] = useState<BalancePoint[]>([]);
  const [grams, setGrams] = useState<number | null>(null);
  const [front, setFront] = useState(false);
  const [dist, setDist] = useState<number | null>(null);
  const [pullGrams, setPullGrams] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  // The cells the first capture was read from: the Pi refuses a fit when they were changed since.
  const [sensors, setSensors] = useState<string | null>(null);
  // The fit with the points it was made from: shown only while those are still the points.
  const [fitOf, setFitOf] = useState<{ points: BalancePoint[]; fit: BalanceFit } | null>(null);
  const fit = fitOf && fitOf.points === points ? fitOf.fit : null;
  const [fitErr, setFitErr] = useState('');
  const dismiss = useDismiss(close);
  const masses = points.filter((p) => p.kind === 'mass');
  const pulls = points.filter((p) => p.kind === 'pull');
  // As the backend checks (physics.fit_balance): two places at least 20 mm apart, and at least
  // two points more than there are cells, so the check can show a misplaced weight.
  const spread = masses.length ? Math.max(...masses.map((p) => p.position_mm)) - Math.min(...masses.map((p) => p.position_mm)) : 0;
  const needed = Object.keys(cal.sources.cells).length + 2;
  const position = dist === null ? null : front ? -dist : dist;

  const capture = (load: BalanceLoad | null, then: (raw: Record<string, number>) => void) =>
    adminAction(async () => {
      setBusy(true);
      try {
        const r = await api.post('/api/calibration/capture', { body: { kind: 'balance', seconds: 5, load: load ?? { kind: 'none' } } });
        setSensors((s) => s ?? r.sensors);
        if (r.raw) then(r.raw);
      } finally {
        setBusy(false);
      }
    }, 'Calibrating the balance needs the admin PIN.');
  const add = (load: BalanceLoad) => capture(load, (raw) => setPoints((p) => [...p, { ...load, raw }]));
  // Each weight is typed afresh (the button shows the last one; Cancel keeps it).
  const ask = (title: string, unit: string, value: null, max: number, hint: string, onOk: (v: number) => void) =>
    keypad({ title, unit, value, min: unit === 'g' ? 1 : 0, max, dig: 1, hint, onOk });

  // The fit for these points (shown in step 4). An expired PIN goes back to adminAction, which
  // asks for it again; other errors are shown with a way to try again.
  const refit = (pts: BalancePoint[]) => {
    if (!zero) return;
    setFitErr('');
    adminAction(async () => {
      try {
        const f = await api.post('/api/calibrations/balance', { body: { zero, points: pts, sensors: sensors ?? '' } });
        setFitOf({ points: pts, fit: f });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'admin_required') throw e;
        setFitErr(errorMessage(e));
      }
    }, 'Calibrating the balance needs the admin PIN.');
  };
  const removeAndRefit = (p: BalancePoint) => {
    const next = points.filter((q) => q !== p);
    setPoints(next);
    refit(next);
  };
  // An airfoil's extent is known (another model is drawn as an outline only): weights must be on it.
  const reach = M && M.kind === 'airfoil' ? { front: M.pivot * 1000, behind: (M.chord - M.pivot) * 1000 } : null;
  const offModel = position !== null && reach !== null && (position < -reach.front - 0.05 || position > reach.behind + 0.05);

  const save = () =>
    adminAction(async () => {
      await api.post('/api/calibrations/balance', { body: { zero: zero!, points, save: true, note: M ? `with ${modelTitle(M)}` : '', sensors: sensors ?? '' } });
      close();
      onSaved();
      toast('Balance calibration saved');
    }, 'Calibrating the balance needs the admin PIN.');

  // The weights on the drawing: one mark per place, the one being set up highlighted.
  const byPlace = new Map<number, number[]>();
  for (const p of masses) byPlace.set(p.position_mm, [...(byPlace.get(p.position_mm) ?? []), p.grams]);
  const marks: Mark[] = [...byPlace].map(([pos, gs]) => ({ pos_mm: pos, kind: 'mass', label: gs.map((g) => fmt(g, 0)).join(' · ') + ' g' }));
  if (step === 1 && position !== null) marks.push({ pos_mm: position, kind: 'mass', label: grams ? `${fmt(grams, 0)} g` : 'here', current: true });
  if (step === 2) marks.push({ pos_mm: 0, kind: 'pull', label: pullGrams ? `${fmt(pullGrams, 0)} g` : 'string', current: true });

  const canNext = step === 0 ? !!zero : step === 1 ? spread >= 20 && masses.length >= 2 : step === 2 ? pulls.length >= 1 && points.length >= needed : false;
  const why =
    step === 0 && !zero
      ? 'Tare first.'
      : step === 1 && !canNext
        ? 'Next: weights at two places at least 20 mm apart.'
        : step === 2 && !pulls.length
          ? 'Next: at least one pull.'
          : step === 2 && points.length < needed
            ? `Next: ${needed - points.length} more weight${needed - points.length === 1 ? '' : 's'} (on the model or the string), so the check can show a mistake.`
            : '';
  const live = (
    <div className="tw">
      <table className="t">
        <thead>
          <tr>
            <th>Load cell</th>
            <th className="r">Now</th>
            {zero ? <th className="r">Change from zero</th> : null}
          </tr>
        </thead>
        <tbody>
          {Object.entries(cal.sources.cells).map(([cell, key]) => {
            const v = values[key];
            return (
              <tr key={cell}>
                <td>{cellName(cell)}</td>
                <td className="r num">{v?.fresh ? fmt(v.v, 0) : '—'}</td>
                {zero ? <td className="r num">{v?.fresh && v.v !== null ? fmt(v.v - zero[cell], 0) : '—'}</td> : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
  const table = (pts: BalancePoint[]) =>
    pts.length ? (
      <div className="tw">
        <table className="t">
          <tbody>
            {pts.map((p) => (
              <tr key={points.indexOf(p)}>
                <td>{loadText(p)}</td>
                <td className="r">
                  <button className="iconbtn" aria-label="Remove this point" onClick={() => setPoints((x) => x.filter((q) => q !== p))}>
                    <Icon name="x" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    ) : null;

  return (
    <Modal
      title="Calibrate force balance"
      close={close}
      wide
      unsaved={zero || points.length ? 'Discard this calibration? The captured points are lost.' : null}
      footer={
        <>
          {step > 0 ? (
            <button className="btn" onClick={() => setStep((step - 1) as Step)}>
              <Icon name="back" />
              Back
            </button>
          ) : (
            <button className="btn" onClick={dismiss}>
              Cancel
            </button>
          )}
          <span className="muted" style={{ flex: 1, fontSize: 13, textAlign: 'right' }}>
            {why}
          </span>
          {step < 3 ? (
            <button
              className="btn pri"
              disabled={!canNext || busy}
              onClick={() => {
                if (step === 2) refit(points);
                setStep((step + 1) as Step);
              }}
            >
              Next
              <Icon name="next" />
            </button>
          ) : (
            <button className="btn pri" disabled={!fit} onClick={save}>
              Save calibration
            </button>
          )}
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <ol className="wsteps">
          {STEPS.map((t, i) => (
            <li key={t} className={i === step ? 'cur' : i < step ? 'done' : ''}>
              <b>{i + 1}</b> {t}
            </li>
          ))}
        </ol>
        {step === 0 ? (
          <>
            <ol style={{ margin: 0, paddingLeft: 20 }}>
              <li>Stop the fan.</li>
              <li>
                Mount the model at <b>0°</b> angle of attack: the weights’ places are measured along the chord.
              </li>
              <li>Take everything off the model and the balance, then tare.</li>
            </ol>
            {live}
            <button
              className="btn pri"
              disabled={busy}
              onClick={() => {
                const tare = () => capture(null, (raw) => {
                  setZero(raw);
                  setPoints([]); // they were measured against the old zero
                });
                if (points.length)
                  confirmDialog('Tare again?', `The ${points.length} weights captured so far were measured against the old zero and are discarded.`, 'Tare again', tare);
                else tare();
              }}
            >
              {busy ? 'Averaging 5 s…' : zero ? 'Tare again (average 5 s)' : 'Tare (average 5 s)'}
            </button>
            {zero ? <div className="note ok">Tared. Next: weights on the model.</div> : null}
          </>
        ) : null}
        {step === 1 && M ? (
          <>
            <p style={{ margin: 0 }}>
              One weight at a time: set it up below, put it on the model at that place, wait until the readings are calm, capture, take it off. Use two
              places as far apart as the model allows (one in front of the rod, one behind it), with two different weights at each.
            </p>
            <ModelDrawing m={{ kind: M.kind, name: M.model, shape: M.shape, chord: M.chord, span: M.span, pivot: M.pivot, area: M.area, ref_offset: M.ref_offset }} marks={marks} />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <button className="btn" onClick={() => ask('Weight', 'g', null, 5000, 'The mass of the weight, in grams.', setGrams)}>
                Weight <b className="num">{grams === null ? '—' : `${fmt(grams, 0)} g`}</b>
              </button>
              <div className="seg sm">
                <button className={front ? 'on' : ''} onClick={() => setFront(true)}>
                  In front of the rod
                </button>
                <button className={front ? '' : 'on'} onClick={() => setFront(false)}>
                  Behind the rod
                </button>
              </div>
              <button
                className="btn"
                onClick={() => ask('Distance from the rod', 'mm', null, 500, 'Along the chord, from the middle of the rod to the middle of the weight.', setDist)}
              >
                Distance <b className="num">{dist === null ? '—' : `${fmt(dist, 0)} mm`}</b>
              </button>
            </div>
            {offModel && reach ? (
              <div className="note warn">
                That is off the model: with the rod {fmt(M.pivot * 1000, 1)} mm from the leading edge, the model reaches {fmt(reach.front, 0)} mm in front of the
                rod and {fmt(reach.behind, 0)} mm behind it. Check the distance, or the model’s chord and rod position.
              </div>
            ) : null}
            <button
              className="btn pri"
              disabled={busy || grams === null || position === null || offModel}
              onClick={() => add({ kind: 'mass', grams: grams!, position_mm: position! })}
            >
              <Icon name="plus" />
              {busy ? 'Averaging 5 s…' : grams === null || position === null ? 'Enter the weight and where it is' : `Capture: ${loadText({ kind: 'mass', grams, position_mm: position })}`}
            </button>
            {table(masses)}
            {live}
          </>
        ) : null}
        {step === 2 && M ? (
          <>
            <p style={{ margin: 0 }}>
              Tie the string around the model at the height of the rod and lead it straight downstream, level, over the pulley. Hang the weight on it,
              wait until the readings are calm, capture. One or two weights are enough.
            </p>
            <ModelDrawing m={{ kind: M.kind, name: M.model, shape: M.shape, chord: M.chord, span: M.span, pivot: M.pivot, area: M.area, ref_offset: M.ref_offset }} marks={marks} />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn" onClick={() => ask('Weight on the string', 'g', null, 5000, 'The mass hanging on the string, in grams.', setPullGrams)}>
                Weight <b className="num">{pullGrams === null ? '—' : `${fmt(pullGrams, 0)} g`}</b>
              </button>
              <button className="btn pri" disabled={busy || pullGrams === null} onClick={() => add({ kind: 'pull', grams: pullGrams!, position_mm: 0 })}>
                <Icon name="plus" />
                {busy ? 'Averaging 5 s…' : pullGrams === null ? 'Enter the weight' : `Capture: ${fmt(pullGrams, 0)} g over the pulley`}
              </button>
            </div>
            {table(pulls)}
            {live}
          </>
        ) : null}
        {step === 3 ? (
          fitErr || !fit ? (
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              {fitErr ? <div className="note crit" style={{ flex: 1 }}>{fitErr}</div> : <span className="muted" style={{ flex: 1 }}>Computing…</span>}
              <button className="btn" onClick={() => refit(points)}>
                <Icon name="refresh" />
                Try again
              </button>
            </div>
          ) : (
            <>
              <p style={{ margin: 0 }}>How far off the known load the balance reads each weight with this calibration:</p>
              <div className="tw">
                <table className="t">
                  <thead>
                    <tr>
                      <th>Weight</th>
                      {OUT.map(([k, label, unit]) => (
                        <th key={k} className="r">
                          {label} [{unit}]
                        </th>
                      ))}
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {points.map((p, i) => (
                      <tr key={i}>
                        <td style={{ minWidth: 150 }}>{loadText(p)}</td>
                        {OUT.map(([k, , , dig], j) => (
                          <td key={k} className="r num">
                            {fmt(Math.abs(fit.residuals[i][j]) < 0.5 * 10 ** -dig ? 0 : fit.residuals[i][j], dig)}
                          </td>
                        ))}
                        <td className="r">
                          <button className="iconbtn" aria-label="Remove this point" onClick={() => removeAndRefit(p)}>
                            <Icon name="x" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="note">
                Largest differences: lift {fmt(fit.worst.lift, 3)} N, drag {fmt(fit.worst.drag, 3)} N, moment {fmt(fit.worst.moment, 4)} N·m (1 g of weight is
                0.0098 N). One point far off the others: that weight was probably not where you entered, or the model was still moving. Remove it, or go
                back and capture it again.
              </div>
            </>
          )
        ) : null}
      </div>
    </Modal>
  );
}

type TuneKey = 'kp' | 'ki' | 'ramp' | 'max_airspeed' | 'tolerance';

function TuneDialog({ close, initial, onChanged }: { close: Close; initial: ControllerSettings | null; onChanged: () => void }) {
  const [s, setS] = useState<ControllerSettings | null>(initial);
  useEffect(() => {
    if (!initial) void api.get('/api/control/settings').then(setS, fail);
  }, [initial]);
  const put = (body: Partial<ControllerSettings>) =>
    adminAction(async () => {
      const r = await api.put('/api/control/settings', { body });
      setS(r);
      onChanged();
    }, PIN_TUNE);
  // [key, name, unit, min, max, decimals, an airspeed (m/s, shown in the selected unit)]
  const rows: [TuneKey, string, string, number, number, number, boolean][] = [
    ['kp', 'Kp', '%/(m/s)', 0, 50, 2, false],
    ['ki', 'Ki', '%/(m·s⁻¹·s)', 0, 20, 2, false],
    ['ramp', 'Setpoint ramp', `${vunit()} per s`, 0.2, 20, 1, true],
    ['max_airspeed', 'Max airspeed', vunit(), 5, 40, 1, true],
    ['tolerance', 'Steady within ±', vunit(), 0.05, 5, 2, true],
  ];
  return (
    <Modal
      title="Tune airspeed controller"
      close={close}
      footer={
        <button className="btn pri" onClick={close}>
          Done
        </button>
      }
    >
      {s ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {rows.map(([k, n, u, mn, mx, dg, sp]) => (
            <div key={k} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ flex: 1 }}>
                {n} <span className="muted">{u}</span>
              </span>
              <button
                className="btn num"
                onClick={() =>
                  keypad({ title: n, unit: u, speed: sp, value: s[k], min: mn, max: mx, dig: dg, onOk: (v) => put({ [k]: sp ? Math.round(v * 1e4) / 1e4 : v }) })
                }
              >
                {fmt(sp ? vconv(s[k]) : s[k], dg)}
              </button>
            </div>
          ))}
          <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={s.feedforward} onChange={(e) => put({ feedforward: e.target.checked })} style={{ width: 20, height: 20 }} /> Feedforward
            from fan map
          </label>
          {s.gain_table.length ? (
            <div className="note warn" style={{ fontSize: 14 }}>
              <p style={{ margin: '0 0 8px' }}>
                {s.structure === 'smith' ? 'The Smith predictor and Kp and Ki per speed' : 'Kp and Ki per speed'} from the automatic tuning are in use, so Kp
                and Ki here have no effect. To tune by hand, use one Kp and Ki for all speeds (a plain PI).
              </p>
              <button className="btn sm" onClick={() => put({ structure: 'pi', gain_table: [] })}>
                Use one Kp and Ki for all speeds
              </button>
            </div>
          ) : s.structure === 'smith' ? (
            <div className="note" style={{ fontSize: 14 }}>
              The Smith predictor from the automatic tuning is in use: it changes how Kp and Ki act. To tune by hand, a plain PI is easier.{' '}
              <button className="btn sm" onClick={() => put({ structure: 'pi' })}>
                Use a plain PI
              </button>
            </div>
          ) : null}
          <div className="note" style={{ fontSize: 14 }}>
            Tip: change one gain at a time and watch the airspeed plot after a setpoint step. Changes apply immediately.
            {vunit() !== 'm/s' ? ' Kp and Ki are per m/s, whatever airspeed unit is selected.' : ''}
          </div>
        </div>
      ) : (
        <span className="muted">Loading…</span>
      )}
    </Modal>
  );
}
