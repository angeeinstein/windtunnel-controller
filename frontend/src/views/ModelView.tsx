/* Model screen (D51): what is mounted in the tunnel, how it sits, and what it does. The model
   from the library (or with its own values), its angle (drag the drawing or tap ±0.5°), the
   measured lift and drag drawn on it, its reference values, and the value cards. The fan is set
   on the Tunnel screen. */
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { Constants, ModelDims } from '../api/models';
import { fmt } from '../lib/format';
import { useLoad, useNow } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { KIND_NAME, modelTitle, reference } from '../lib/model';
import { onEvent, useLive } from '../store/live';
import { confirmDialog } from '../ui/dialogs';
import { ModelStage } from '../ui/ModelStage';
import { useAoa } from '../lib/outputs';
import { toast } from '../ui/overlay-store';
import { ValueCards, type Card } from '../ui/ValueCards';
import { NOMINAL_TEXT, nominalChannels, useBalance } from '../lib/balance';
import { openEditor, openLibrary, setConstants } from './Library';
import { HelpButton } from '../ui/HelpButton';

const CARDS: Card[] = [
  ['airspeed', false],
  ['lift', false],
  ['drag', false],
  ['moment', false],
  // with a balance that measures them (D65)
  ['side', true],
  ['roll', true],
  ['yaw', true],
  ['cl', true],
  ['cd', true],
  ['cm', true],
];

const fail = (e: unknown) => toast(errorMessage(e), 'err');

const dimsOf = (c: Constants): ModelDims => ({
  kind: c.kind,
  name: c.model,
  shape: c.shape,
  chord: c.chord,
  span: c.span,
  pivot: c.pivot,
  area: c.area,
  ref_offset: c.ref_offset,
});

export function ModelView() {
  const M = useLive((s) => s.constants);
  return (
    <div className="modelv">
      <div className="modelmain">{M ? <ModelPanel M={M} /> : <p className="muted">Loading…</p>}</div>
      <ValueCards cards={CARDS} />
    </div>
  );
}

function ModelPanel({ M }: { M: Constants }) {
  useNow(450);
  const { values } = useLive.getState();
  const control = useLive((s) => s.control);
  const nominal = useBalance((s) => nominalChannels(s.info).some((k) => k === 'lift' || k === 'drag'));
  const { servo, min: minA, max: maxA } = useAoa();
  const [lib, reload] = useLoad(() => api.get('/api/models'));
  useEffect(() => onEvent('models.changed', reload), [reload]);
  // While the model is dragged the drawing follows the finger; the angle is saved when it is let
  // go, and shown until the saved value is back (also for quick ±0.5° taps one after another).
  const [shown, setShown] = useState<number | null>(null);
  const pending = useRef(0);
  const aoa = shown ?? M.aoa;
  const setAngle = (a: number) => {
    const next = Math.max(minA, Math.min(maxA, Math.round(a * 10) / 10));
    if (Math.abs(next - M.aoa) < 1e-9 && pending.current === 0) {
      setShown(null);
      return;
    }
    setShown(next);
    pending.current += 1;
    void setConstants({ aoa: next }).finally(() => {
      pending.current -= 1;
      if (pending.current === 0) setShown(null);
    });
  };
  const mean = (k: string) => {
    const v = values[k];
    return v?.fresh && v.stats?.n && v.stats.mean !== null ? v.stats.mean : null;
  };
  const dims = dimsOf(M);
  const ref = reference(dims);
  const entry = M.model_tag ? lib?.models.find((x) => x.tag === M.model_tag) : undefined;
  const edit = () => {
    if (!M.model_tag) openEditor({ mode: 'own', draft: { ...dims, tag: '', note: '' } });
    else if (entry) openEditor({ mode: 'edit', id: entry.id, draft: entry });
    else toast('Loading the library…');
  };
  const addToLibrary = () => openEditor({ mode: 'new', draft: { ...dims, tag: lib?.next_tag ?? '', note: '' }, putInTunnel: true });
  const tare = () => {
    // the Pi checks the still air itself and says why it refuses
    if (control?.mode !== 'stopped') {
      toast('Stop the fan and wait for still air first');
      return;
    }
    confirmDialog('Tare balance', 'Averages 2 s of each load cell and stores the result as zero. Do not touch the model or the balance.', 'Tare now', () =>
      api.post('/api/calibration/tare-balance').then(() => toast('Balance tared'), fail),
    );
  };
  return (
    <>
      <section className="panel">
        <div className="ph">
          <h2>Model in the tunnel</h2>
          <HelpButton topic="balance/models" about="the Model screen" />
          <span className="sp" />
          <button className="btn sm pri" onClick={() => openLibrary()}>
            Change model
          </button>
          <button className="btn sm" onClick={edit}>
            <Icon name="edit" />
            Edit
          </button>
        </div>
        <div className="pb mpanel">
          <div className="mhead">
            <b className="mname">{modelTitle(M)}</b>
            <span className={`pill ${M.kind === 'airfoil' ? 'ok' : 'mom'}`}>{KIND_NAME[M.kind]}</span>
            {entry?.note ? <span className="muted">{entry.note}</span> : null}
            {!M.model_tag ? (
              <>
                <span className="pill">not in the library</span>
                <button className="btn sm" onClick={addToLibrary}>
                  <Icon name="plus" />
                  Add to library
                </button>
              </>
            ) : null}
          </div>
          <div className="mangle">
            <div className="big num">
              {fmt(aoa, 1)}
              <small>°</small>
            </div>
            <button className="btn" onClick={() => setAngle(aoa - 0.5)} aria-label="Angle 0.5 degrees down">
              −0.5°
            </button>
            <button className="btn" onClick={() => setAngle(aoa + 0.5)} aria-label="Angle 0.5 degrees up">
              +0.5°
            </button>
            <p className="hint">
              {servo
                ? `Angle of attack: drag the drawing (or tap ±0.5°) and the servo ${servo.component} on ${servo.node_name} turns the model to it (${fmt(minA, 0)} to ${fmt(maxA, 0)}°).`
                : `Angle of attack, set by hand: turn the model in the tunnel, then drag the drawing (or tap ±0.5°) to the same angle (${fmt(minA, 0)} to ${fmt(maxA, 0)}°).`}{' '}
              It is stored with the data and used for the coefficients.
            </p>
          </div>
          <ModelStage
            m={dims}
            aoa={aoa}
            lift={mean('lift')}
            drag={mean('drag')}
            onTurn={(a, done) => {
              if (a === null) setShown(pending.current ? shown : null);
              else if (done) setAngle(a);
              else setShown(a);
            }}
          />
          <p className="muted legend">
            {M.kind === 'airfoil'
              ? 'Dot: the rod. Cross: the quarter chord, where lift and drag are drawn (drag 10× longer) and the moment is taken.'
              : 'Dot: the mount. Cross: the moment reference point, where lift and drag are drawn (drag 10× longer). The outline only shows the idea.'}{' '}
            Lift and drag are the 5 s means of the balance.
            {nominal ? (
              <>
                {' '}
                <span className="pill warn" title={NOMINAL_TEXT}>
                  nominal
                </span>{' '}
                About ±15 % until the balance is calibrated with weights.
              </>
            ) : null}
          </p>
          {M.tare_needed ? (
            <div className="note warn mtare">
              <span>A different model is mounted. With the fan stopped and nothing touching the model, tare the balance: this model weighs differently.</span>
              <button className="btn sm" onClick={tare}>
                Tare balance
              </button>
            </div>
          ) : null}
        </div>
      </section>
      <section className="panel">
        <div className="ph">
          <h2>Reference values</h2>
        </div>
        <div className="pb">
          <dl className="kv">
            <dt>Reference area</dt>
            <dd className="num">
              {fmt(ref.area, 4)} m² <span className="muted">{M.kind === 'airfoil' ? '= chord · span' : 'entered'}</span>
            </dd>
            <dt>Reference length</dt>
            <dd className="num">
              {fmt(ref.length * 1000, 0)} mm <span className="muted">{M.kind === 'airfoil' ? '= chord' : 'entered'}</span>
            </dd>
            <dt>Moment about</dt>
            <dd>
              {M.kind === 'airfoil' ? 'the quarter chord' : 'the reference point'}, {fmt(Math.abs(ref.offset) * 1000, 1)} mm {ref.offset >= 0 ? 'behind' : 'in front of'} the{' '}
              {M.kind === 'airfoil' ? 'rod' : 'mount'}
            </dd>
            {M.kind === 'airfoil' ? (
              <>
                <dt>Section</dt>
                <dd>{'kind' in M.shape ? (M.shape.kind === 'naca' ? `NACA ${M.shape.code}` : `${M.shape.name || 'Coordinates'} (${M.shape.points.length} points)`) : 'not set'}</dd>
              </>
            ) : null}
          </dl>
          <p className="muted" style={{ fontSize: 13, margin: '10px 0 0' }}>
            The formulas use these as <span className="mono">area</span>, <span className="mono">chord</span> (the reference length) and{' '}
            <span className="mono">ref_offset</span>: C_L = lift / (q · area), C_m = moment / (q · area · chord). The moment is marked “rough” until the balance has
            been checked with a weight at a known place. A change of angle needs no tare.
          </p>
        </div>
      </section>
    </>
  );
}
