/* The force balance on the Calibration screen (D50, D65): its state (calibrated with weights, or
   nominal from its geometry), the cells now, tare, its setup, and the weight calibration: tare,
   then known loads one at a time (weights and pulls over a pulley at points in 3D, following the
   suggested plan or not), a least-squares fit and how far off each load it reads. */
import { useRef, useState } from 'react';
import { api, ApiError, errorMessage } from '../api/client';
import type { BalanceFit, BalanceInfo, BalanceMethod, BalancePoint, CalibrationsResponse, LoadDir, LoadName, PlanItem, Point3 } from '../api/models';
import { LOAD_DIRS, LOAD_WORDS, loadDirText, loadUnit, NOMINAL_TEXT, pointText, setupKey, STATE_WORDS, statesText, useBalance } from '../lib/balance';
import { fmt } from '../lib/format';
import { Icon } from '../lib/icons';
import { modelTitle } from '../lib/model';
import { useLive } from '../store/live';
import { BalanceTop, type LoadMark } from '../ui/BalanceDrawing';
import { adminAction, confirmDialog, keypad, requireAdmin } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { ModelDrawing, type Mark } from '../ui/ModelDrawing';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';
import { openBalanceSetup } from './channelOpen';
import { HelpButton } from '../ui/HelpButton';

const fail = (e: unknown) => toast(errorMessage(e), 'err');
const WHY = 'Calibrating the balance needs the admin PIN.';
/** Decimals for a load's differences: N to the mN, N·m a step finer. */
const digOf = (l: LoadName) => (l.startsWith('F') ? 3 : 4);

/** Along the model from its point (the rod at 0°): the distance behind it, or null when the
    point is elsewhere. */
function onModel(p: Point3, mp: Point3): number | null {
  return Math.abs(p[1] - mp[1]) < 0.05 && Math.abs(p[2] - mp[2]) < 0.05 ? p[0] - mp[0] : null;
}

/** "500 g weight, on the model 30 mm behind the rod" / "200 g pull downstream (+x), at (0, 0, 120) mm" */
function loadText(p: { grams: number; dir: LoadDir; point: Point3 }, mp: Point3): string {
  const what = p.dir === 'down' ? `${fmt(p.grams, 0)} g weight` : `${fmt(p.grams, 0)} g ${loadDirText(p.dir).toLowerCase()}`;
  const d = onModel(p.point, mp);
  const where =
    d === null ? `at ${pointText(p.point)}` : Math.abs(d) < 0.05 ? 'on the model at the rod' : `on the model ${fmt(Math.abs(d), 0)} mm ${d < 0 ? 'in front of' : 'behind'} the rod`;
  return `${what}, ${where}`;
}

// ---------------------------------------------------------------- the panel
export function BalancePanel({ cal, onSaved }: { cal: CalibrationsResponse; onSaved: () => void }) {
  const info = useBalance((s) => s.info);
  const control = useLive((s) => s.control);
  const values = useLive.getState().values;
  const B = cal.balance;
  const state = info?.state ?? cal.balance_state;
  const tared = !!info && Object.values(info.zero).some((z) => z !== null);
  const tare = () =>
    control?.mode !== 'stopped'
      ? toast('Stop the fan first')
      : confirmDialog('Tare balance', 'Averages 2 s of each load cell and stores it as zero. Do not touch the model.', 'Tare now', () =>
          void api.post('/api/calibration/tare-balance').then(() => {
            toast('Balance tared');
            onSaved();
          }, fail),
        );
  const calibrate = () => requireAdmin(() => info && openOverlay((close) => <BalanceWizard close={close} info={info} onSaved={onSaved} />), WHY);
  return (
    <section className="panel">
      <div className="ph">
        <h2>Force balance</h2>
        <HelpButton topic="balance/nominal-and-accuracy" about="the force balance's calibration" />
        {state === 'nominal' ? (
          <span className="pill warn" title={NOMINAL_TEXT}>
            nominal
          </span>
        ) : state === 'calibrated' ? (
          <span className="pill ok">calibrated</span>
        ) : state === 'scales' ? (
          <span className="pill ok" title={STATE_WORDS.scales}>
            cell scales
          </span>
        ) : null}
        <span className="sp" />
        {state !== 'none' ? (
          <button className="btn sm" onClick={tare}>
            Tare
          </button>
        ) : null}
        <button className="btn sm" onClick={openBalanceSetup}>
          <Icon name="lock" />
          Setup
        </button>
        <button className={`btn sm ${state === 'calibrated' ? '' : 'pri'}`} disabled={!info || state === 'none'} onClick={calibrate}>
          <Icon name="lock" />
          Calibrate
        </button>
      </div>
      <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingBottom: 0 }}>
        {info ? (
          <span className="muted">
            {info.setup.name} · {info.setup.cells.length} cells · {info.setup.mount === 'inverted' ? 'platform down, on the ceiling' : 'platform up'} · measures{' '}
            {info.loads.join(' ') || 'nothing'}
          </span>
        ) : null}
        {info?.problems.map((p) => (
          <div key={p} className="note crit">
            {p}
          </div>
        ))}
        {state === 'none' ? (
          <div className="note warn">Not every cell has a channel yet: the balance gives no forces. Choose them in Setup.</div>
        ) : info?.calibration_mismatch ? (
          <div className="note warn">
            The weight calibration was made with other cells than the ones set up now. The forces are nominal (about ±15 %) until you tare and calibrate again.
          </div>
        ) : state === 'nominal' ? (
          <div className="note warn">
            Not calibrated with weights yet. The forces are nominal: from the geometry and the cells’ rated output, about ±15 %. Do the sign check in Setup,
            then calibrate with known weights.
          </div>
        ) : state === 'scales' && info ? (
          <div className={`note ${info.loads.some((l) => info.load_states[l] === 'nominal') ? 'warn' : ''}`}>
            Quick calibration with weights (cell scales). {statesText(info.loads, info.load_states)}. A full calibration (measured matrix) also measures how
            the loads mix.
          </div>
        ) : null}
      </div>
      <div className="tw">
        <table className="t">
          <thead>
            <tr>
              <th>Load cell</th>
              {tared ? <th className="r">Zero (tare)</th> : null}
              <th className="r">Now</th>
              {tared ? <th className="r">Change</th> : null}
            </tr>
          </thead>
          <tbody>
            {(info?.setup.cells ?? []).map((c, i) => {
              const v = c.channel ? values[c.channel] : undefined;
              const z = info?.zero[c.id] ?? null;
              return (
                <tr key={c.id}>
                  <td>
                    <b>{i + 1}</b> {c.label}
                  </td>
                  {tared ? <td className="r num">{fmt(z, 0)}</td> : null}
                  <td className="r num">{!c.channel ? <span className="faint">no channel</span> : v?.fresh ? fmt(v.v, 0) : '—'}</td>
                  {tared ? <td className="r num">{v?.fresh && v.v !== null && z !== null ? fmt(v.v - z, 0) : '—'}</td> : null}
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
              {B.calibrated} · {B.method === 'scales' ? 'cell scales' : 'measured matrix'} · {B.note}
              {info?.calibration_mismatch ? <span className="pill warn">not used: made with other cells</span> : null}
            </dd>
            <dt>Fit</dt>
            <dd className="num">
              {B.residuals.length
                ? `largest difference from the known loads: ${B.loads
                    .map((l, i) => `${l} ${fmt(Math.max(...B.residuals.map((r) => Math.abs(r[i]))), digOf(l))} ${loadUnit(l)}`)
                    .join(' · ')}`
                : 'no calibration points stored'}
            </dd>
            <dt>Moments</dt>
            <dd>about the model’s moment reference point (measured about O, moved there with the model’s point, its rod position and angle)</dd>
          </dl>
        </div>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------- the wizard
type Step = 0 | 1 | 2 | 3;
const STEPS = ['Quick or full', 'Tare', 'Known loads', 'Check and save'];
const optional = (it: PlanItem) => it.text.startsWith('Optional');

type Captured = BalancePoint & { plan?: number };

function BalanceWizard({ close, info: first, onSaved }: { close: Close; info: BalanceInfo; onSaved: () => void }) {
  const M = useLive((s) => s.constants);
  const values = useLive((s) => s.values);
  const info = useBalance((s) => s.info) ?? first;
  const { cells, model_point: mp } = info.setup;
  const [step, setStep] = useState<Step>(0);
  // quick: each cell's scale (weights on the platform are enough); full: the measured matrix
  const [method, setMethod] = useState<BalanceMethod | null>(null);
  const plan = method === 'scales' ? info.plan_quick : info.plan;
  const [standing, setStanding] = useState<'up' | 'down'>(info.setup.mount === 'inverted' ? 'down' : 'up');
  const [zero, setZero] = useState<Record<string, number> | null>(null);
  // Turned over, the platform's own weight acts the other way: a tare taken before is no longer
  // the zero, so it is dropped and taken again.
  const changeStanding = (s: 'up' | 'down') => {
    if (s === standing) return;
    setStanding(s);
    setZero(null);
    setSensors(null);
  };
  const [points, setPoints] = useState<Captured[]>([]);
  // the cells the tare was read from: the Pi refuses a fit when they were changed since
  const [sensors, setSensors] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  // The balance set up again meanwhile (on another screen): what was captured belongs to the old
  // cells, so the calibration starts again.
  const [setupOf, setSetupOf] = useState(() => setupKey(first.setup));
  const [restarted, setRestarted] = useState(false);
  if (setupKey(info.setup) !== setupOf) {
    setSetupOf(setupKey(info.setup));
    setStep(method ? 1 : 0);
    setZero(null);
    setPoints([]);
    setSensors(null);
    setRestarted(true);
  }
  // the load being set up by hand
  const [dir, setDir] = useState<LoadDir>('down');
  const [where, setWhere] = useState<'model' | 'point'>('model');
  const [front, setFront] = useState(false);
  const [dist, setDist] = useState<number | null>(null);
  const [xyz, setXyz] = useState<Point3>([0, 0, 0]);
  const [grams, setGrams] = useState<number | null>(null);

  // The fit with the points it was made from: shown only while those are still the points.
  const [fitOf, setFitOf] = useState<{ points: Captured[]; fit: BalanceFit } | null>(null);
  const fit = fitOf && fitOf.points === points ? fitOf.fit : null;
  const [fitErr, setFitErr] = useState('');
  const dismiss = useDismiss(close);
  // as the server checks: at least two loads more than there are cells, so the check can show a
  // load that was not where it was entered
  // (the quick one has no minimum: one weight at the centre may be enough)
  const needed = method === 'scales' ? 1 : cells.length + 2;
  const point: Point3 | null = where === 'model' ? (dist === null ? null : [mp[0] + (front ? -dist : dist), mp[1], mp[2]]) : xyz;

  const capture = (load: { grams: number; dir: LoadDir; point: Point3 } | null, then: (raw: Record<string, number>, sensors: string) => void) =>
    adminAction(async () => {
      setBusy(true);
      try {
        const r = await api.post('/api/calibration/capture', { body: { kind: 'balance', seconds: 5, load: load ? { ...load, standing } : null } });
        if (r.raw) then(r.raw, r.sensors);
      } finally {
        setBusy(false);
      }
    }, WHY);
  const add = (load: { grams: number; dir: LoadDir; point: Point3 }, plan?: number) => capture(load, (raw) => setPoints((p) => [...p, { ...load, raw, plan }]));
  const body = (pts: Captured[]) => ({ method: method ?? 'matrix', zero: zero!, standing, points: pts.map(({ raw, grams, dir, point }) => ({ raw, grams, dir, point })), sensors: sensors ?? '' });

  // The fit for these points (shown in the last step). An expired PIN goes back to adminAction,
  // which asks for it again; other errors are shown with a way to try again.
  // Only the latest request's answer counts (loads removed one after another).
  const fitReq = useRef(0);
  const refit = (pts: Captured[]) => {
    if (!zero) return;
    setFitErr('');
    const n = ++fitReq.current;
    adminAction(async () => {
      try {
        const f = await api.post('/api/calibrations/balance', { body: body(pts) });
        if (n === fitReq.current) setFitOf({ points: pts, fit: f });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'admin_required') throw e;
        if (n === fitReq.current) setFitErr(errorMessage(e));
      }
    }, WHY);
  };
  const remove = (p: Captured, again: boolean) => {
    const next = points.filter((q) => q !== p);
    setPoints(next);
    if (again) refit(next);
  };
  const save = () => {
    if (saving) return;
    adminAction(async () => {
      setSaving(true);
      try {
        await api.post('/api/calibrations/balance', { body: { ...body(points), save: true, note: M ? `with ${modelTitle(M)}` : '' } });
      } finally {
        setSaving(false);
      }
      close();
      onSaved();
      toast('Balance calibration saved');
    }, WHY);
  };

  // An airfoil's extent is known (another model is drawn as an outline only): weights must be on it.
  const reach = M && M.kind === 'airfoil' ? { front: M.pivot * 1000, behind: (M.chord - M.pivot) * 1000 } : null;
  const offModel = where === 'model' && dist !== null && reach !== null && (front ? dist > reach.front + 0.05 : dist > reach.behind + 0.05);
  const marks: LoadMark[] = points.map((p) => ({ point: p.point, dir: p.dir }));
  if (step === 2 && point) marks.push({ point, dir, current: true });
  // The model's drawing (from the side, flow from the left) shows weights and downstream pulls;
  // pulls upstream or across are on the top view only.
  const sideKind = (d: LoadDir): Mark['kind'] | null => (d === 'down' ? 'mass' : d === '+x' ? 'pull' : null);
  const modelMarks: Mark[] = points.flatMap((p) => {
    const d = onModel(p.point, mp);
    const kind = sideKind(p.dir);
    return d === null || !kind ? [] : [{ pos_mm: d, kind, label: `${fmt(p.grams, 0)} g` }];
  });
  const curKind = sideKind(dir);
  if (step === 2 && where === 'model' && dist !== null && curKind) modelMarks.push({ pos_mm: front ? -dist : dist, kind: curKind, label: grams ? `${fmt(grams, 0)} g` : 'here', current: true });

  const canNext = step === 0 ? !!method : step === 1 ? !!zero : step === 2 ? points.length >= needed : false;
  const why =
    step === 0 && !method
      ? 'Choose one.'
      : step === 1 && !zero
        ? 'Tare first.'
        : step === 2 && points.length < needed
          ? method === 'scales'
            ? 'Next: capture a weight.'
            : `Next: ${needed - points.length} more load${needed - points.length === 1 ? '' : 's'} (at least ${needed} for ${cells.length} cells).`
        : '';
  const ask = (title: string, unit: string, value: number | null, min: number, max: number, hint: string, onOk: (v: number) => void) =>
    keypad({ title, unit, value, min, max, dig: 1, hint, onOk });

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
          {cells.map((c, i) => {
            const v = c.channel ? values[c.channel] : undefined;
            return (
              <tr key={c.id}>
                <td>
                  <b>{i + 1}</b> {c.label}
                </td>
                <td className="r num">{v?.fresh ? fmt(v.v, 0) : '—'}</td>
                {zero ? <td className="r num">{v?.fresh && v.v !== null && zero[c.id] !== undefined ? fmt(v.v - zero[c.id], 0) : '—'}</td> : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  const dims = M ? { kind: M.kind, name: M.model, shape: M.shape, chord: M.chord, span: M.span, pivot: M.pivot, area: M.area, ref_offset: M.ref_offset } : null;
  const ready = point !== null && grams !== null && !offModel;

  return (
    <Modal
      title="Calibrate force balance"
      help={method === 'matrix' ? 'balance/full-calibration' : 'balance/quick-calibration'}
      close={close}
      wide
      unsaved={zero || points.length ? 'Discard this calibration? The captured loads are lost.' : null}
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
            <button className="btn pri" disabled={!fit || saving} onClick={save}>
              {saving ? 'Saving…' : 'Save calibration'}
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
            <div className="cs-types" role="radiogroup" aria-label="Which calibration">
              {(
                [
                  ['scales', 'Quick: cell scales', 'Weights on the platform are enough. Keeps the geometry and measures how much each cell reads per newton. For a balance on a desk, or a first calibration.'],
                  ['matrix', 'Full: measured matrix', `Needs the whole plan: weights and pulls along each direction, at least ${cells.length + 2} loads. Measures how every load shows on every cell, so the geometry need not be exact. For the balance in the tunnel.`],
                ] as const
              ).map(([k, t, sub]) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={method === k}
                  className={`cs-type ${method === k ? 'on' : ''}`}
                  disabled={!!points.length}
                  onClick={() => {
                    setMethod(k);
                    setWhere(k === 'scales' ? 'point' : 'model'); // the quick one is often on a desk, without the model
                  }}
                >
                  <b>{t}</b>
                  <span>{sub}</span>
                </button>
              ))}
            </div>
            {points.length ? <small className="cs-used">To change this, tare again (the loads captured so far are discarded).</small> : null}
          </>
        ) : null}

        {step === 1 ? (
          <>
            {restarted ? <div className="note warn">The balance was set up again meanwhile: the calibration starts again with its cells. Tare first.</div> : null}
            <div className="field">
              <span className="cs-lab">How does the balance stand now?</span>
              <div className="seg" role="radiogroup" aria-label="How the balance stands">
                <button role="radio" aria-checked={standing === 'up'} className={standing === 'up' ? 'on' : ''} onClick={() => changeStanding('up')} disabled={!!points.length}>
                  Platform up (on a table)
                </button>
                <button role="radio" aria-checked={standing === 'down'} className={standing === 'down' ? 'on' : ''} onClick={() => changeStanding('down')} disabled={!!points.length}>
                  Platform down (mounted on the ceiling)
                </button>
              </div>
              <small className="hint faint">A weight pulls down: towards the platform or away from it depending on this. The same for the whole calibration.</small>
            </div>
            <ol style={{ margin: 0, paddingLeft: 20 }}>
              <li>Stop the fan.</li>
              <li>
                If the model is on the balance, set it to <b>0°</b>: places on the model are measured from its rod.
              </li>
              <li>Take everything off the model and the balance, then tare.</li>
            </ol>
            {live}
            <button
              className="btn pri"
              disabled={busy}
              onClick={() => {
                const tare = () =>
                  capture(null, (raw, sensors) => {
                    setZero(raw);
                    setSensors(sensors); // the cells this zero was read from: the fit is refused for others
                    setPoints([]); // they were measured against the old zero
                    setRestarted(false);
                  });
                if (points.length)
                  confirmDialog('Tare again?', `The ${points.length} loads captured so far were measured against the old zero and are discarded.`, 'Tare again', tare);
                else tare();
              }}
            >
              {busy ? 'Averaging 5 s…' : zero ? 'Tare again (average 5 s)' : 'Tare (average 5 s)'}
            </button>
            {zero ? <div className="note ok">Tared. Next: the known loads.</div> : null}
          </>
        ) : null}

        {step === 2 ? (
          <div className="bwiz">
            <div className="bwiz-main">
              <p style={{ margin: 0 }}>
                {method === 'scales'
                  ? 'One weight at a time: put it on, wait until the readings are calm, capture, take it off. Each weight once is enough; any other loads work too.'
                  : 'One load at a time: put the weight on, or hang it on a string led level over a pulley; wait until the readings are calm; capture; take it off. The plan below covers every load the balance measures; any other loads work too.'}
              </p>
              {plan.length ? (
                <div className="bplan">
                  <div className="cs-sh" style={{ margin: 0 }}>
                    <span>
                      <span className="cs-layer">Suggested plan</span>{' '}
                      <b>
                        {plan.filter((it, i) => !optional(it) && points.some((p) => p.plan === i)).length} of {plan.filter((it) => !optional(it)).length} done
                        {plan.some(optional) ? ` (and ${plan.filter(optional).length} optional)` : ''}
                      </b>
                    </span>
                  </div>
                  <ol className="bplan-l">
                    {plan.map((it, i) => {
                      const done = points.filter((p) => p.plan === i).length;
                      return (
                        <li key={i} className={`${done ? 'done' : ''} ${optional(it) ? 'opt' : ''}`}>
                          <span className="bplan-ck">{done ? <Icon name="check" /> : i + 1}</span>
                          <span className="bplan-t">
                            {it.text}
                            <small>
                              {loadDirText(it.dir)} · {fmt(it.grams, 0)} g · {pointText(it.point)}
                            </small>
                          </span>
                          <button
                            className={`btn sm ${done || optional(it) ? '' : 'pri'}`}
                            disabled={busy}
                            onClick={() =>
                              ask('Weight used', 'g', it.grams, 1, 20000, `About ${fmt(it.grams, 0)} g is suggested; enter the mass you used.`, (g) =>
                                add({ grams: g, dir: it.dir, point: it.point }, i),
                              )
                            }
                          >
                            {busy ? 'Averaging…' : done ? 'Again' : 'Capture'}
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              ) : null}

              <div className="bload-f">
                <div className="cs-sh" style={{ margin: 0 }}>
                  <span>
                    <span className="cs-layer">{plan.length ? 'Another load' : 'A load'}</span>
                  </span>
                </div>
                <div className="seg sm bwrap" role="radiogroup" aria-label="Direction">
                  {LOAD_DIRS.map(([k, t]) => (
                    <button key={k} role="radio" aria-checked={dir === k} className={dir === k ? 'on' : ''} onClick={() => setDir(k)}>
                      {t}
                    </button>
                  ))}
                </div>
                <div className="seg sm" role="radiogroup" aria-label="Where it acts">
                  <button role="radio" aria-checked={where === 'model'} className={where === 'model' ? 'on' : ''} onClick={() => setWhere('model')}>
                    On the model
                  </button>
                  <button role="radio" aria-checked={where === 'point'} className={where === 'point' ? 'on' : ''} onClick={() => setWhere('point')}>
                    At a point (x, y, z)
                  </button>
                </div>
                {where === 'model' ? (
                  <>
                    <div className="bload-row">
                      <div className="seg sm" role="radiogroup" aria-label="Which side of the rod">
                        <button role="radio" aria-checked={front} className={front ? 'on' : ''} onClick={() => setFront(true)}>
                          In front of the rod
                        </button>
                        <button role="radio" aria-checked={!front} className={front ? '' : 'on'} onClick={() => setFront(false)}>
                          Behind the rod
                        </button>
                      </div>
                      <button
                        className="btn"
                        onClick={() => ask('Distance from the rod', 'mm', null, 0, 1000, 'Along the chord, from the middle of the rod to the middle of the weight (or where the string is tied).', setDist)}
                      >
                        Distance <b className="num">{dist === null ? '—' : `${fmt(dist, 0)} mm`}</b>
                      </button>
                    </div>
                    {dims ? <ModelDrawing m={dims} marks={modelMarks} /> : null}
                    <small className="cs-used">
                      The model at 0°, its rod at the model’s point {pointText(mp)}: {dist === null ? 'enter the distance.' : `this load acts at ${pointText(point!)}.`}
                    </small>
                    {offModel && reach && M ? (
                      <div className="note warn">
                        That is off the model: with the rod {fmt(M.pivot * 1000, 1)} mm from the leading edge, the model reaches {fmt(reach.front, 0)} mm in
                        front of the rod and {fmt(reach.behind, 0)} mm behind it. Check the distance, or the model’s chord and rod position.
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="bload-row">
                    {[0, 1, 2].map((a) => (
                      <button
                        key={a}
                        className="btn"
                        onClick={() =>
                          ask(`Where: ${'xyz'[a]}`, 'mm', xyz[a], -3000, 3000, 'From O, the centre of the platform’s underside, in the balance’s axes.', (v) =>
                            setXyz((p) => p.map((u, k) => (k === a ? v : u)) as Point3),
                          )
                        }
                      >
                        {'xyz'[a]} <b className="num">{fmt(xyz[a], 0)} mm</b>
                      </button>
                    ))}
                  </div>
                )}
                <div className="bload-row">
                  <button className="btn" onClick={() => ask('Weight', 'g', null, 1, 20000, 'The mass of the weight, in grams (on a string: the mass hanging on it).', setGrams)}>
                    Weight <b className="num">{grams === null ? '—' : `${fmt(grams, 0)} g`}</b>
                  </button>
                  <button className="btn pri" disabled={busy || !ready} onClick={() => add({ grams: grams!, dir, point: point! })}>
                    <Icon name="plus" />
                    {busy ? 'Averaging 5 s…' : !ready ? 'Enter the weight and where it is' : `Capture: ${loadText({ grams: grams!, dir, point: point! }, mp)}`}
                  </button>
                </div>
              </div>

              {points.length ? (
                <div className="tw">
                  <table className="t">
                    <thead>
                      <tr>
                        <th>Captured ({points.length})</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {points.map((p, i) => (
                        <tr key={i}>
                          <td>{loadText(p, mp)}</td>
                          <td className="r">
                            <button className="iconbtn" aria-label="Remove this load" onClick={() => remove(p, false)}>
                              <Icon name="x" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
              {live}
            </div>
            <figure className="bwiz-draw">
              <figcaption className="cs-layer">From above: the loads</figcaption>
              <BalanceTop cells={cells} modelPoint={mp} loads={marks} standing={standing} />
              <small className="cs-used">
                Ring: a weight, with a cross when it pushes into the page (platform up), with a dot when out of it (platform down). Arrow: a pull. Blue: the one
                set up now.
              </small>
            </figure>
          </div>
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
              <div className={`note ${fit.loads.some((l) => fit.load_states[l] === 'nominal') ? 'warn' : 'ok'}`}>
                <b>With this calibration:</b> {statesText(fit.loads, fit.load_states)}.
                {fit.loads.some((l) => fit.load_states[l] === 'nominal') ? ' Those stay at the cells’ rated output (about ±15 %).' : ''}
              </div>
              {fit.notes.length ? (
                <ul className="note bnotes">
                  {fit.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              ) : null}
              <p style={{ margin: 0 }}>How far off the known load the balance reads each load with this calibration:</p>
              <div className="tw">
                <table className="t">
                  <thead>
                    <tr>
                      <th>Load</th>
                      {fit.loads.map((l) => (
                        <th key={l} className="r nc" title={LOAD_WORDS[l]}>
                          {l} [{loadUnit(l)}]
                        </th>
                      ))}
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {points.map((p, i) => (
                      <tr key={i}>
                        <td style={{ minWidth: 200 }}>{loadText(p, mp)}</td>
                        {fit.loads.map((l, j) => {
                          const r = fit.residuals[i]?.[j] ?? null;
                          return (
                            <td key={l} className="r num">
                              {r === null ? '—' : fmt(Math.abs(r) < 0.5 * 10 ** -digOf(l) ? 0 : r, digOf(l))}
                            </td>
                          );
                        })}
                        <td className="r">
                          <button className="iconbtn" aria-label="Remove this load" onClick={() => remove(p, true)}>
                            <Icon name="x" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="note">
                Largest differences: {fit.loads.map((l) => `${l} ${fmt(fit.worst[l], digOf(l))} ${loadUnit(l)}`).join(', ')} (1 g of weight is 0.0098 N). One load
                far off the others: it was probably not where you entered, or the balance was still moving. Remove it, or go back and capture it again.
              </div>
            </>
          )
        ) : null}
      </div>
    </Modal>
  );
}
