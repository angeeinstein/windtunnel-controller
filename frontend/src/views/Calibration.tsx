/* Calibration screen (mockup WT.views.calibration): airspeed curve, zero, new airspeed
   calibration, the force balance (BalanceCalibration.tsx), controller tuning. */
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { AirspeedCalibration, CalibrationsResponse, ControllerSettings, LiveValue } from '../api/models';
import { cssVar, dateTime, fmt, vconv, vunit } from '../lib/format';
import { useLoad, useNow } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { noteStop, onEvent, setLive, stopsSoFar, useLive } from '../store/live';
import { adminAction, confirmDialog, keypad, requireAdmin } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';
import { BalancePanel } from './BalanceCalibration';
import { GainTable, STRUCTURE, structureOf, TuningPanel } from './Tuning';
import { HelpButton } from '../ui/HelpButton';

const fail = (e: unknown) => toast(errorMessage(e), 'err');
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
          <div className="ttl">
            <h1>Calibration</h1>
            <HelpButton topic="start/screens#calibration" about="the Calibration screen" />
          </div>
          <p>Zeroing and taring are part of normal use. New calibrations and controller tuning need the admin PIN.</p>
        </div>
      </div>
      <div className="cols">
        <section className="panel">
          <div className="ph">
            <h2>Airspeed (pitot + SDP811)</h2>
            <HelpButton topic="calibration/airspeed" about="the airspeed calibration" />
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
        <HelpButton topic="calibration/controller-tuning#by-hand" about="the controller settings" />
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
        <HelpButton topic="calibration/fan-output" about="the fan output" />
      </div>
      <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {fan ? (
          <dl className="kv">
            <dt>Fan curve</dt>
            <dd>
              {fan.measured ? `measured ${dateTime(fan.measured / 1e6)}` : 'from the model: not measured on this tunnel yet (the automatic tuning measures it)'}
              <div className="muted num" style={{ fontSize: 13 }}>
                {curveText(fan.curve)} {vunit()}
              </div>
            </dd>
            <dt>Output voltage</dt>
            <dd>
              {fan.linearisation.length
                ? `corrected (measured ${fan.linearisation_measured ? dateTime(fan.linearisation_measured / 1e6) : ''}): x % fan power gives x % of 10 V`
                : 'not corrected: x % fan power is x % on the fan node\'s output'}
            </dd>
          </dl>
        ) : (
          <span className="muted">Loading…</span>
        )}
        {fan?.measured && fan.linearisation_changed && fan.linearisation_changed > fan.measured ? (
          <div className="note warn">The output voltage correction was changed after the fan curve was measured, so the curve is out of date. Run the automatic tuning again and apply its report.</div>
        ) : null}
        <div className="muted" style={{ fontSize: 14 }}>
          The airspeed controller uses the fan curve to know roughly which power gives which speed. The automatic tuning (below) measures it,
          and applying a tuning report makes it the controller’s. Measure the output voltage before the tuning, if at all.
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
        </div>
      </div>
    </section>
  );
}

/** The output voltage at the drive's setpoint input (the BNC socket), measured with a multimeter
    at a few fan powers: from it the fan node's output is corrected so that x % gives x % of 10 V. */
function VoltageWizard({ close, onSaved, corrected, curveMeasured }: { close: Close; onSaved: () => void; corrected: boolean; curveMeasured: boolean }) {
  const [pts, setPts] = useState<[number, number][]>([]);
  const output = useLive((s) => s.control?.output ?? 0);
  const manual = useLive((s) => s.control?.manual ?? 0);
  const mode = useLive((s) => s.control?.mode ?? 'stopped');
  const program = useLive((s) => s.sequence?.name ?? null);
  // The reading belongs to the power the fan has reached, not to one it is still ramping to.
  const reached = mode === 'manual' && output >= 1 && Math.abs(output - manual) < 0.5;
  const runFan = useWizardFan();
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
      help="calibration/fan-output#measure"
      close={close}
      unsaved={discardPoints(pts.length)}
      footer={
        <>
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          {corrected ? (
            <button className="btn" onClick={() => confirmDialog('Remove the correction?', 'Fan power then goes to the fan node\'s output directly again.', 'Remove', () => save(null))}>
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
          <div className="note warn">Saving or removing a correction changes which fan power gives which airspeed: run the automatic tuning again afterwards.</div>
        ) : null}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {[20, 40, 60, 80].map((u) => (
            <button
              key={u}
              className={`btn sm ${mode === 'manual' && Math.abs(output - u) < 0.5 ? 'pri' : ''}`}
              disabled={!!program}
              onClick={() => runFan(u)}
            >
              Fan {u} %
            </button>
          ))}
          <button className="btn sm" onClick={() => runFan(0)}>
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

/** fanAt for a wizard: once the wizard has started the fan, closing it stops the fan again. */
function useWizardFan(): (u: number) => void {
  const started = useRef(false);
  useEffect(
    () => () => {
      // also when a start is still on its way: fanAt(0) counts as a STOP, which that start checks
      // A sequence started from elsewhere meanwhile is not the wizard's to stop.
      if (started.current && !useLive.getState().sequence) fanAt(0);
    },
    [],
  );
  return (u: number) => {
    // stopped by hand: closing it afterwards must not stop a fan someone else started since
    started.current = u > 0;
    fanAt(u);
  };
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
        const r = await api.post('/api/calibration/capture', { body: { seconds: 5 } });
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
  const runFan = useWizardFan();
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
      help="calibration/airspeed#calibrate"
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
            <button key={u} className={`btn sm ${Math.abs(output - u) < 0.5 ? 'pri' : ''}`} disabled={!!program} onClick={() => runFan(u)}>
              Fan {u} %
            </button>
          ))}
          <button className="btn sm" onClick={() => runFan(0)}>
            Stop
          </button>
          <span className="muted num" style={{ fontSize: 14 }}>
            now {fmt(output, 0)} %{program ? ` · sequence “${program}” is running` : ''}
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
      help="calibration/controller-tuning#by-hand"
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
