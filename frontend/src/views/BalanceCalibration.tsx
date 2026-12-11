/* The force balance on the Calibration screen (D50, D65, D67): its state (calibrated with weights,
   or nominal from its geometry), the cells now, tare, its setup, and the weight calibration. The
   calibration is a session kept on the Pi: a zero, then each known load (weights and pulls over a
   pulley at points in 3D, from the plan or not) followed by a zero, each reading settled and
   averaged on the Pi; then a least-squares fit and how far off each load it reads. */
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, errorMessage } from '../api/client';
import type { BalanceFit, BalanceInfo, CalCase, CalibrationsResponse, CalMethod, CalView, LoadDir, LoadName, PlanItem, Point3, Steadiness } from '../api/models';
import { LOAD_DIRS, LOAD_WORDS, loadDirText, loadUnit, NOMINAL_TEXT, pointText, STATE_WORDS, statesText, useBalance } from '../lib/balance';
import { fmt } from '../lib/format';
import { Icon } from '../lib/icons';
import { modelTitle } from '../lib/model';
import { onEvent, serverNow, useLive } from '../store/live';
import { BalanceTop, type LoadMark } from '../ui/BalanceDrawing';
import { adminAction, confirmDialog, keypad, requireAdmin } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { ModelDrawing, type Mark } from '../ui/ModelDrawing';
import { openOverlay, toast, type Close } from '../ui/overlay-store';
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
const STEPS = ['Kind', 'Settings', 'Known loads', 'Result'];
const optional = (it: PlanItem) => it.text.startsWith('Optional');
const METHOD_WORDS: Record<CalMethod, string> = { matrix: 'full calibration', scales: 'quick calibration', check: 'check' };
type LoadBody = { name: string; plan: number | null; grams: number; dir: LoadDir; point: Point3 };
const EXPORT_URL = '/api/balance/calibration/export.csv';
/** The touchscreen at the tunnel opens the UI on the Pi itself: a download or a file picked would be the Pi's. */
const onTouchscreen = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

/** The calibration session on the Pi, kept current by its event, and read again whenever the
    connection to the Pi opens (events missed while it was down: a capture that ended meanwhile). */
function useCalView(): [CalView | null, (v: CalView) => void] {
  const [view, setView] = useState<CalView | null>(null);
  const open = useLive((s) => s.conn === 'open');
  useEffect(() => onEvent('balance.calibration', (d) => setView(d as unknown as CalView)), []);
  useEffect(() => {
    if (!open) return;
    let on = true;
    void api.get('/api/balance/calibration').then((v) => on && setView(v), fail);
    return () => {
      on = false;
    };
  }, [open]);
  return [view, setView];
}

/** Each cell's steadiness over the last 5 s, asked for every second while `on`. */
function useSteadiness(on: boolean): Steadiness['cells'] | null {
  const [cells, setCells] = useState<Steadiness['cells'] | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    const tick = () => void api.get('/api/balance/calibration/steadiness').then((r) => live && setCells(r.cells), () => undefined);
    tick();
    const id = window.setInterval(tick, 1000);
    return () => {
      live = false;
      window.clearInterval(id);
    };
  }, [on]);
  return cells;
}

/** Re-renders every 250 ms while `on` (a countdown). */
function useTicker(on: boolean): void {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = window.setInterval(() => setN((n) => n + 1), 250);
    return () => window.clearInterval(id);
  }, [on]);
}

const caseText = (c: CalCase, mp: Point3) => loadText(c, mp);
/** How far the cells came back to zero after a case: the largest, in N (rated scale). */
const returnN = (c: CalCase) => (c.return_n ? Math.max(...Object.values(c.return_n).map(Math.abs)) : null);

function BalanceWizard({ close, info: first, onSaved }: { close: Close; info: BalanceInfo; onSaved: () => void }) {
  const M = useLive((s) => s.constants);
  const values = useLive((s) => s.values);
  const info = useBalance((s) => s.info) ?? first;
  const { cells, model_point: mp } = info.setup;
  const [view, setView] = useCalView();
  const S = view?.session ?? null;
  const cases = view?.cases ?? [];
  const [step, setStep] = useState<Step>(0);
  // a new calibration's choices
  const [method, setMethod] = useState<CalMethod | null>(null);
  const [standing, setStanding] = useState<'up' | 'down'>(info.setup.mount === 'inverted' ? 'down' : 'up');
  const [settle, setSettle] = useState(10);
  const [average, setAverage] = useState(15);
  const [planFile, setPlanFile] = useState<{ name: string; text: string } | null>(null);
  const [offset, setOffset] = useState<Point3>([0, 0, 0]);
  const [startErr, setStartErr] = useState('');
  const [starting, setStarting] = useState(false);
  // the load set up by hand
  const [dir, setDir] = useState<LoadDir>('down');
  const [where, setWhere] = useState<'model' | 'point'>('point');
  const [front, setFront] = useState(false);
  const [dist, setDist] = useState<number | null>(null);
  const [xyz, setXyz] = useState<Point3>([0, 0, 0]);
  const [grams, setGrams] = useState<number | null>(null);
  // the result
  const [fit, setFit] = useState<BalanceFit | null>(null);
  const [fitErr, setFitErr] = useState('');
  const [saving, setSaving] = useState(false);

  const capturing = view?.capture ?? null;
  const steadiness = useSteadiness(step === 2);
  const running = !!S && !S.saved && !view?.stale; // a calibration that can go on
  // the kind shown: the one being set up (steps 1–2), else the session's
  const m: CalMethod = (step <= 1 ? method : null) ?? S?.method ?? method ?? 'matrix';
  const plan = S?.plan ?? [];
  const pending = cases.find((c) => c.reading === null) ?? null;
  const complete = cases.filter((c) => c.reading !== null);
  const [sending, setSending] = useState(false);
  const askable = running && !sending && !capturing; // captures can be asked for
  const canZero = askable;
  const canLoad = askable && (view?.readings ?? 0) > 0 && !pending;
  useTicker(!!capturing || (step === 2 && canLoad));
  // the last zero's age now (the view is sent only when something changes)
  const zeroAge = view?.zero_age_s == null || view.server_time == null ? null : view.zero_age_s + (serverNow() - view.server_time / 1e6);
  const zeroOld = canLoad && zeroAge !== null && zeroAge > (view?.chain_s ?? 120);
  const needed = m === 'matrix' ? cells.length + 2 : 1;
  // steady: every cell with data stays put (a cell without data shows — and does not count)
  const allSteady = !!steadiness && cells.every((c) => !steadiness[c.id] || steadiness[c.id]!.steady);
  const planOf = (k: CalMethod | null) => (k === 'scales' ? info.plan_quick : info.plan);
  const planCount = planFile ? planFile.text.split(/\r?\n/).filter((l) => l.replace(/[,;\s]/g, '')).length - 1 : planOf(method).length;
  // the session gone (discarded here or elsewhere): back to the start
  if (view && !S && step >= 2) setStep(0);
  const point: Point3 | null = where === 'model' ? (dist === null ? null : [mp[0] + (front ? -dist : dist), mp[1], mp[2]]) : xyz;

  const capture = (kind: 'zero' | 'load', load: LoadBody | null = null) =>
    adminAction(async () => {
      setSending(true);
      try {
        setView(await api.post('/api/balance/calibration/capture', { body: { kind, load } }));
      } finally {
        setSending(false);
      }
    }, WHY);
  const askGrams = (g: number, then: (g: number) => void) =>
    keypad({ title: 'Mass on it', unit: 'g', value: g, min: 0.1, max: 20000, dig: 1, hint: 'The mass you put on (weighed, if you can): it is used as it is entered.', onOk: then });

  // A new calibration (the plan file is checked first: a bad one changes nothing). One in
  // progress with captured cases is replaced only after saying how many are lost.
  const doStart = (replace: boolean) =>
    adminAction(async () => {
      setStartErr('');
      setStarting(true);
      try {
        const body = { method: method!, standing, settle_s: settle, average_s: average, replace, ...(planFile && method !== 'check' ? { csv: planFile.text, offset } : {}) };
        const v = await api.post('/api/balance/calibration', { body });
        if (v.warnings.length) toast(v.warnings.join(' '), 'info');
        setView(v);
        setStep(2);
      } catch (e) {
        if (e instanceof ApiError && e.code === 'admin_required') throw e;
        setStartErr(errorMessage(e));
      } finally {
        setStarting(false);
      }
    }, WHY);
  const start = () =>
    S && !S.saved && cases.length
      ? confirmDialog(
          'Replace the calibration in progress?',
          `The ${METHOD_WORDS[S.method]} in progress has ${cases.length} load case${cases.length === 1 ? '' : 's'} that were not saved. They are lost.`,
          'Replace it',
          () => doStart(true),
          'danger',
        )
      : doStart(true);

  const refit = () => {
    setFitErr('');
    setFit(null);
    adminAction(async () => {
      try {
        setFit(await api.post('/api/balance/calibration/fit', { body: {} }));
      } catch (e) {
        if (e instanceof ApiError && e.code === 'admin_required') throw e;
        setFitErr(errorMessage(e));
      }
    }, WHY);
  };
  const remove = (c: CalCase, again: boolean) =>
    confirmDialog('Remove this load case?', `${c.name ? `${c.name}: ` : ''}${caseText(c, mp)}. Its zeros stay. You can capture it again.`, 'Remove', () =>
      adminAction(async () => {
        setView(await api.delete('/api/balance/calibration/cases/{case_id}', { path: { case_id: c.id } }));
        if (again) refit();
      }, WHY),
    );
  const save = () => {
    if (saving) return;
    adminAction(async () => {
      setSaving(true);
      try {
        await api.post('/api/balance/calibration/fit', { body: { save: true, note: M ? `with ${modelTitle(M)}` : '' } });
      } finally {
        setSaving(false);
      }
      close();
      onSaved();
      toast('Balance calibration saved');
    }, WHY);
  };
  const discard = () =>
    confirmDialog('Discard this calibration?', `The ${cases.length} load cases captured are lost.`, 'Discard', () =>
      adminAction(async () => setView(await api.delete('/api/balance/calibration')), WHY), 'danger');
  const fileInput = useRef<HTMLInputElement>(null);
  const readFile = (input: HTMLInputElement) => {
    const f = input.files?.[0];
    input.value = ''; // the same file picked again (after fixing it) is read again
    if (!f) return;
    void f.text().then((text) => setPlanFile({ name: f.name, text }), fail);
  };

  const ask = (title: string, unit: string, value: number | null, min: number, max: number, hint: string, onOk: (v: number) => void, dig = 1) =>
    keypad({ title, unit, value, min, max, dig, hint, onOk });

  // the drawing: every captured load, and the one set up by hand
  const marks: LoadMark[] = cases.map((c) => ({ point: c.point, dir: c.dir }));
  if (step === 2 && point) marks.push({ point, dir, current: true });
  const sideKind = (d: LoadDir): Mark['kind'] | null => (d === 'down' ? 'mass' : d === '+x' ? 'pull' : null);
  const modelMarks: Mark[] = cases.flatMap((c) => {
    const d = onModel(c.point, mp);
    const kind = sideKind(c.dir);
    return d === null || !kind ? [] : [{ pos_mm: d, kind, label: `${fmt(c.grams, 0)} g` }];
  });
  const curKind = sideKind(dir);
  if (step === 2 && where === 'model' && dist !== null && curKind) modelMarks.push({ pos_mm: front ? -dist : dist, kind: curKind, label: grams ? `${fmt(grams, 0)} g` : 'here', current: true });
  const dims = M ? { kind: M.kind, name: M.model, shape: M.shape, chord: M.chord, span: M.span, pivot: M.pivot, area: M.area, ref_offset: M.ref_offset } : null;
  const reach = M && M.kind === 'airfoil' ? { front: M.pivot * 1000, behind: (M.chord - M.pivot) * 1000 } : null;
  const offModel = where === 'model' && dist !== null && reach !== null && (front ? dist > reach.front + 0.05 : dist > reach.behind + 0.05);
  const ready = point !== null && grams !== null && !offModel;

  const lastZero = view?.last_zero ?? null;
  const live = (
    <div className="tw">
      <table className="t">
        <thead>
          <tr>
            <th>Load cell</th>
            <th className="r">Now</th>
            {lastZero ? <th className="r">Change from the last zero</th> : null}
            <th className="r">Last 5 s</th>
          </tr>
        </thead>
        <tbody>
          {cells.map((c, i) => {
            const v = c.channel ? values[c.channel] : undefined;
            const st = steadiness?.[c.id];
            return (
              <tr key={c.id}>
                <td>
                  <b>{i + 1}</b> {c.label}
                </td>
                <td className="r num">{v?.fresh ? fmt(v.v, 0) : '—'}</td>
                {lastZero ? <td className="r num">{v?.fresh && v.v !== null && lastZero[c.id] !== undefined ? fmt(v.v - lastZero[c.id], 0) : '—'}</td> : null}
                <td className="r">{!st ? <span className="faint">—</span> : st.steady ? <span className="pill ok">steady</span> : <span className="pill warn">moving</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
  // A capture button: marked while a cell still moves (the capture works all the same; the case is flagged)
  const capLabel = (what: string) => (allSteady || !steadiness ? what : `${what} (still moving)`);
  const secs = capturing ? fmt(Math.max(0, capturing.until / 1e6 - serverNow()), 0) : '';
  const phase = capturing ? `${capturing.phase === 'settling' ? 'Settling' : 'Averaging'}… ${secs} s` : '';
  const capCls = (pri: boolean) => `btn ${allSteady || !steadiness ? (pri ? 'pri' : '') : 'warn'}`;

  const status = !view ? null : capturing ? (
    <div className="note bcap">
      <b>
        {capturing.phase === 'settling' ? 'Settling' : 'Averaging'} the {capturing.kind === 'zero' ? 'zero' : 'load'}… {secs} s
      </b>
      <span className="muted">{capturing.phase === 'settling' ? 'Waiting for the cells to settle; then they are averaged.' : 'Do not touch the balance.'}</span>
      <button className="btn sm" onClick={() => adminAction(async () => setView(await api.post('/api/balance/calibration/cancel')), WHY)}>
        Cancel
      </button>
    </div>
  ) : pending ? (
    <div className="note bcap">
      <b>Take the load off ({pending.name ? `${pending.name}, ` : ''}{caseText(pending, mp)}), then capture the zero.</b>
      <button className={capCls(true)} disabled={!canZero} onClick={() => capture('zero')}>
        {capLabel('Capture the zero')}
      </button>
    </div>
  ) : (view.readings ?? 0) === 0 ? (
    <div className="note bcap">
      <b>Take every load off the balance (the fixture stays on), then capture the first zero.</b>
      <button className={capCls(true)} disabled={!canZero} onClick={() => capture('zero')}>
        {capLabel('Capture the zero')}
      </button>
    </div>
  ) : zeroOld ? (
    <div className="note bcap warn">
      <b>The last zero is {fmt((zeroAge ?? 0) / 60, 0)} min old: with nothing on, capture a fresh one before the next load.</b>
      <button className={capCls(true)} disabled={!canZero} onClick={() => capture('zero')}>
        {capLabel('Capture a fresh zero')}
      </button>
    </div>
  ) : running ? (
    <div className="note bcap ok">
      <b>Put on the next load, wait until the cells are steady, then press its Capture.</b>
    </div>
  ) : null;
  // the same in a few words in the footer, always in sight (the plan is far down on the kiosk)
  const short = capturing
    ? `${capturing.kind === 'zero' ? 'Zero' : 'Load'}: ${phase}`
    : pending
      ? 'Take the load off, then capture the zero.'
      : zeroOld
        ? 'The last zero is old: capture a fresh one.'
        : '';

  const canNext = step === 0 ? running || !!method : step === 1 ? !!method : step === 2 ? complete.length >= needed && !capturing && !S?.saved : false;
  const why =
    step === 0 && !canNext
      ? 'Choose one.'
      : step === 2 && short
        ? short
        : step === 2 && complete.length < needed
          ? `Next: ${needed - complete.length} more load case${needed - complete.length === 1 ? '' : 's'}${m === 'matrix' ? ` (at least ${needed} for ${cells.length} cells)` : ''}.`
          : '';
  const goNext = () => {
    if (step === 0) setStep(running && !method ? 2 : 1);
    else if (step === 1) start();
    else if (step === 2) {
      refit();
      setStep(3);
    }
  };
  const exportLink = cases.length && !onTouchscreen ? (
    <a className="btn" href={EXPORT_URL} download>
      <Icon name="export" />
      Export CSV
    </a>
  ) : null;

  return (
    <Modal
      title={m === 'check' ? 'Check the balance calibration' : 'Calibrate force balance'}
      help={m === 'matrix' ? 'balance/full-calibration' : m === 'check' ? 'balance/full-calibration#check-mounted' : 'balance/quick-calibration'}
      close={close}
      wide
      footer={
        <>
          {step > 0 ? (
            <button
              className="btn"
              onClick={() => {
                if (step === 3) setStep(2);
                else {
                  setMethod(null); // back to the start: Next continues the calibration in progress
                  setStep(0);
                }
              }}
            >
              <Icon name="back" />
              Back
            </button>
          ) : (
            <button className="btn" onClick={close}>
              Close
            </button>
          )}
          {step >= 2 ? exportLink : null}
          <span className="muted" style={{ flex: 1, fontSize: 13, textAlign: 'right' }}>
            {why}
          </span>
          {step < 3 ? (
            <button className="btn pri" disabled={!canNext || starting} onClick={goNext}>
              {step === 1 ? (starting ? 'Starting…' : 'Start') : step === 2 ? (m === 'check' ? 'See the check' : 'Fit') : 'Next'}
              <Icon name="next" />
            </button>
          ) : m === 'check' ? (
            <button className="btn pri" onClick={close}>
              Done
            </button>
          ) : (
            <button className="btn pri" disabled={!fit || saving || !!S?.saved} onClick={save}>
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
            {S && view?.stale ? (
              <div className="note warn">The calibration in progress was made with the balance as it was set up before. Start a new one.</div>
            ) : S && S.saved ? (
              <div className="note ok bcap">
                <span>
                  The last {METHOD_WORDS[S.method]} was saved {S.saved} ({cases.length} load cases).
                </span>
                {exportLink}
              </div>
            ) : S ? (
              <div className="note bcap">
                <span>
                  <b>A {METHOD_WORDS[S.method]} is in progress</b>, started {new Date(S.started / 1000).toLocaleString()}: {complete.length} load case
                  {complete.length === 1 ? '' : 's'} captured{pending ? ', one waiting for its zero' : ''}. It is kept on the Pi.
                </span>
                <button
                  className="btn pri"
                  onClick={() => {
                    setMethod(null);
                    setStep(2);
                  }}
                >
                  Continue
                </button>
                <button className="btn danger" onClick={discard}>
                  Discard
                </button>
              </div>
            ) : null}
            {running ? <span className="cs-lab">Or start a new one (it replaces the one in progress):</span> : null}
            <div className="cs-types" role="radiogroup" aria-label="Which calibration">
              {(
                [
                  ['scales', 'Quick: cell scales', 'Weights on the platform are enough. Keeps the geometry and measures how much each cell reads per newton. For a balance on a desk, or a first calibration.'],
                  ['matrix', 'Full: measured matrix', `Needs the whole plan: weights and pulls along each direction, at least ${cells.length + 2} loads. Measures how every load shows on every cell, so the geometry need not be exact.`],
                  ['check', 'Check with known loads', 'A few known loads read with the calibration in use, nothing changed. After mounting the balance elsewhere (from the table to the ceiling), to see that the calibration still holds.'],
                ] as const
              ).map(([k, t, sub]) => (
                <button key={k} type="button" role="radio" aria-checked={method === k} className={`cs-type ${method === k ? 'on' : ''}`} onClick={() => setMethod(k)}>
                  <b>{t}</b>
                  <span>{sub}</span>
                </button>
              ))}
            </div>
          </>
        ) : null}

        {step === 1 ? (
          <>
            <div className="field">
              <span className="cs-lab">How does the balance stand during the calibration?</span>
              <div className="seg" role="radiogroup" aria-label="How the balance stands">
                <button role="radio" aria-checked={standing === 'up'} className={standing === 'up' ? 'on' : ''} onClick={() => setStanding('up')}>
                  Platform up (on a table or the floor)
                </button>
                <button role="radio" aria-checked={standing === 'down'} className={standing === 'down' ? 'on' : ''} onClick={() => setStanding('down')}>
                  Platform down (on the ceiling)
                </button>
              </div>
              <small className="hint faint">
                Sets which way a weight pulls. Calibrated one way, the calibration holds the other way too: tare after mounting.
              </small>
            </div>
            <div className="field">
              <span className="cs-lab">Times, the same for every reading</span>
              <div className="bload-row">
                <button className="btn" onClick={() => ask('Settling time', 's', settle, 0, 120, 'After pressing Capture, how long to wait before averaging: the cells settle after a load is put on or taken off.', setSettle, 0)}>
                  Settle <b className="num">{fmt(settle, 0)} s</b>
                </button>
                <button className="btn" onClick={() => ask('Averaging time', 's', average, 1, 120, 'How long each reading is averaged (outliers left out). Longer is less noisy; the zeros before and after each load take out slow drift.', setAverage, 0)}>
                  Average <b className="num">{fmt(average, 0)} s</b>
                </button>
                <span className="muted">
                  {fmt(settle + average, 0)} s per reading, two per load case
                  {planCount > 0 ? `: about ${fmt(((settle + average) * 2 + 60) * planCount / 60, 0)} min for ${planCount} cases with a minute per load to put it on` : ''}.
                </span>
              </div>
            </div>
            {method !== 'check' ? (
              <div className="field">
                <span className="cs-lab">Load plan</span>
                <div className="seg" role="radiogroup" aria-label="Load plan">
                  <button role="radio" aria-checked={!planFile} className={planFile ? '' : 'on'} onClick={() => setPlanFile(null)}>
                    {planOf(method).length ? `The suggested plan (${planOf(method).length} cases)` : 'No plan (enter each load)'}
                  </button>
                  {onTouchscreen ? null : (
                    <button role="radio" aria-checked={!!planFile} className={planFile ? 'on' : ''} onClick={() => fileInput.current?.click()}>
                      {planFile ? `From ${planFile.name}` : 'From a CSV file…'}
                    </button>
                  )}
                </div>
                <input ref={fileInput} type="file" accept=".csv,text/csv,text/plain" hidden onChange={(e) => readFile(e.currentTarget)} />
                {planFile ? (
                  <>
                    <small className="hint faint">
                      Columns: name, direction (down, +x, −x, +y, −y), grams, x_mm, y_mm, z_mm (from O, the centre of the platform’s top surface). Other columns are
                      ignored. Where the file’s points have their zero elsewhere (a fixture), add that offset:
                    </small>
                    <div className="bload-row">
                      {[0, 1, 2].map((a) => (
                        <button key={a} className="btn" onClick={() => ask(`Offset ${'xyz'[a]}`, 'mm', offset[a], -3000, 3000, 'Added to every point of the file.', (v) => setOffset((p) => p.map((u, k) => (k === a ? v : u)) as Point3))}>
                          {'xyz'[a]} <b className="num">{fmt(offset[a], 1)} mm</b>
                        </button>
                      ))}
                    </div>
                  </>
                ) : null}
              </div>
            ) : (
              <small className="muted">The check uses the suggested plan: capture any few loads of it (the repeat cases, for example).</small>
            )}
            {startErr ? <div className="note crit">{startErr}</div> : null}
          </>
        ) : null}

        {step === 2 && S ? (
          <div className="bwiz">
            <div className="bwiz-main">
              {view?.stale ? <div className="note crit">The balance’s cells were set up again since this calibration started: start a new one.</div> : null}
              {S.saved ? <div className="note ok">This calibration was saved {S.saved}. To capture more, start a new one.</div> : null}
              {view?.error ? <div className="note crit">{view.error}</div> : null}
              {status}
              {live}
              {plan.length ? (
                <div className="bplan">
                  <div className="cs-sh" style={{ margin: 0 }}>
                    <span>
                      <span className="cs-layer">{S.plan_source === 'file' ? 'Plan from the file' : 'Suggested plan'}</span>{' '}
                      <b>
                        {plan.filter((it, i) => !optional(it) && complete.some((c) => c.plan === i)).length} of {plan.filter((it) => !optional(it)).length} done
                        {plan.some(optional) ? ` (and ${plan.filter(optional).length} optional)` : ''}
                      </b>
                    </span>
                  </div>
                  <ol className="bplan-l">
                    {plan.map((it, i) => {
                      const done = complete.filter((c) => c.plan === i);
                      const flagged = done.some((c) => c.flags.length);
                      // this line's load on now: its capture running, or waiting for the zero after it
                      const busyHere = !!capturing && (capturing.load as { plan?: number } | null)?.plan === i;
                      const offHere = !capturing && pending?.plan === i;
                      return (
                        <li key={i} className={`${done.length ? 'done' : ''} ${optional(it) ? 'opt' : ''}`}>
                          <span className="bplan-ck">{done.length ? <Icon name="check" /> : it.name || i + 1}</span>
                          <span className="bplan-t">
                            {it.name ? <b>{it.name} </b> : null}
                            {it.text || loadText(it, mp)}
                            <small>
                              {loadDirText(it.dir)} · {fmt(it.grams, 0)} g · {pointText(it.point)}
                              {flagged ? ' · flagged' : ''}
                            </small>
                          </span>
                          {busyHere ? (
                            <button className="btn sm" disabled>
                              {phase}
                            </button>
                          ) : offHere ? (
                            <button className={`${capCls(true)} sm`} disabled={!canZero} title="Take the load off first" onClick={() => capture('zero')}>
                              {capLabel('Off: capture the zero')}
                            </button>
                          ) : (
                            <button
                              className={done.length || optional(it) ? 'btn sm' : `${capCls(true)} sm`}
                              disabled={!canLoad}
                              onClick={() => askGrams(it.grams, (g) => capture('load', { name: it.name, plan: i, grams: g, dir: it.dir, point: it.point }))}
                            >
                              {done.length ? 'Again' : capLabel('Capture')}
                            </button>
                          )}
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
                  <button role="radio" aria-checked={where === 'point'} className={where === 'point' ? 'on' : ''} onClick={() => setWhere('point')}>
                    At a point (x, y, z)
                  </button>
                  <button role="radio" aria-checked={where === 'model'} className={where === 'model' ? 'on' : ''} onClick={() => setWhere('model')}>
                    On the model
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
                          ask(`Where: ${'xyz'[a]}`, 'mm', xyz[a], -3000, 3000, 'From O, the balance’s origin (the platform balance: the centre of the platform’s top surface), in the balance’s axes.', (v) =>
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
                  <button className="btn" onClick={() => ask('Weight', 'g', grams, 0.1, 20000, 'The mass of the weight, in grams (on a string: the mass hanging on it).', setGrams)}>
                    Weight <b className="num">{grams === null ? '—' : `${fmt(grams, 0)} g`}</b>
                  </button>
                  <button
                    className={capCls(true)}
                    disabled={!canLoad || !ready}
                    onClick={() => capture('load', { name: '', plan: null, grams: grams!, dir, point: point! })}
                  >
                    <Icon name="plus" />
                    {!ready ? 'Enter the weight and where it is' : capLabel(`Capture: ${loadText({ grams: grams!, dir, point: point! }, mp)}`)}
                  </button>
                </div>
              </div>

              {cases.length ? (
                <div className="tw">
                  <table className="t">
                    <thead>
                      <tr>
                        <th>Captured ({complete.length})</th>
                        <th className="r" title="How far the cells came back to zero after the load: the largest, with the rated scale">
                          Back to zero
                        </th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {cases.map((c) => {
                        const r = returnN(c);
                        return (
                          <tr key={c.id}>
                            <td>
                              {c.name ? <b>{c.name} </b> : null}
                              {caseText(c, mp)}
                              {c.reading === null ? <small className="faint bflag"> waiting for the zero after it</small> : null}
                              {c.flags.map((f) => (
                                <small key={f.code} className="bflag">
                                  <span className="pill warn">⚑</span> {f.text}
                                </small>
                              ))}
                            </td>
                            <td className="r num">{r === null ? '—' : `${fmt(r, 3)} N`}</td>
                            <td className="r">
                              <button className="iconbtn" aria-label="Remove this load case" disabled={!running || !!capturing} onClick={() => remove(c, false)}>
                                <Icon name="x" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : null}
              <small className="muted">
                Kept on the Pi as it goes: you can close this and carry on later, here or on another screen. Settle {fmt(S.settle_s, 0)} s, average{' '}
                {fmt(S.average_s, 0)} s, platform {S.standing}.{' '}
                <button className="cs-link" onClick={discard}>
                  Discard this calibration
                </button>
              </small>
            </div>
            <figure className="bwiz-draw">
              <figcaption className="cs-layer">From above: the loads</figcaption>
              <BalanceTop cells={cells} modelPoint={mp} loads={marks} standing={S.standing} />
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
              <button className="btn" onClick={refit}>
                <Icon name="refresh" />
                Try again
              </button>
            </div>
          ) : (
            <>
              {fit.method === 'check' ? (
                <div className="note">
                  <b>Read with the calibration in use:</b> {statesText(fit.loads, fit.load_states)}. Nothing is changed; if a load reads far off, calibrate again
                  where the balance is mounted now.
                </div>
              ) : (
                <div className={`note ${fit.loads.some((l) => fit.load_states[l] === 'nominal') ? 'warn' : 'ok'}`}>
                  <b>With this calibration:</b> {statesText(fit.loads, fit.load_states)}.
                  {fit.loads.some((l) => fit.load_states[l] === 'nominal') ? ' Those stay at the cells’ rated output (about ±15 %).' : ''}
                </div>
              )}
              {pending ? <div className="note warn">One load case is still waiting for its zero after it: it is left out. Go back and capture the zero to include it.</div> : null}
              {fit.notes.length ? (
                <ul className="note bnotes">
                  {fit.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              ) : null}
              <p style={{ margin: 0 }}>How far off the known load the balance reads each load {fit.method === 'check' ? 'with the calibration in use' : 'with this calibration'}:</p>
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
                    {fit.case_ids.map((id, i) => {
                      const c = cases.find((x) => x.id === id);
                      return (
                        <tr key={id}>
                          <td style={{ minWidth: 200 }}>
                            {c?.name ? <b>{c.name} </b> : null}
                            {c ? caseText(c, mp) : `case ${id}`}
                            {c?.flags.length ? <span className="pill warn" title={c.flags.map((f) => f.text).join(' ')}> ⚑</span> : null}
                          </td>
                          {fit.loads.map((l, j) => {
                            const r = fit.residuals[i]?.[j] ?? null;
                            return (
                              <td key={l} className="r num">
                                {r === null ? '—' : fmt(Math.abs(r) < 0.5 * 10 ** -digOf(l) ? 0 : r, digOf(l))}
                              </td>
                            );
                          })}
                          <td className="r">
                            {c ? (
                              <button className="iconbtn" aria-label="Remove this load case" onClick={() => remove(c, true)}>
                                <Icon name="x" />
                              </button>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr>
                      <th>Typical (root mean square)</th>
                      {fit.loads.map((l) => (
                        <th key={l} className="r num">
                          {fmt(fit.rms[l] ?? null, digOf(l))}
                        </th>
                      ))}
                      <th />
                    </tr>
                  </tfoot>
                </table>
              </div>
              <div className="note">
                Largest differences: {fit.loads.map((l) => `${l} ${fmt(fit.worst[l], digOf(l))} ${loadUnit(l)}`).join(', ')} (1 g of weight is 0.0098 N). One load
                far off the others: it was probably not where you entered, or the balance was still moving (⚑). Remove it with ×, then capture it again.
              </div>
            </>
          )
        ) : null}
      </div>
    </Modal>
  );
}
