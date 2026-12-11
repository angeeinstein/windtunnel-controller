/* The force balance's setup (D65; System → Calibration → Force balance → Setup, admin PIN): a
   preset to start from, how it is mounted, its load cells (channel, the line each one measures
   along, capacity and rated output for the nominal forces, invert), where the model is held, a
   drawing of all of it that follows each change (as force-sensor and robot-tool setups show their
   frames next to the numbers), what it measures, and the sign check: push the platform along
   each axis and see that the right cells rise. */
import { useState, type ReactNode } from 'react';
import { api, ApiError, errorMessage } from '../api/client';
import type { BalanceCell, BalancePreset, BalanceSetup, CellDir, HxGain, Point3 } from '../api/models';
import {
  axisOf,
  countsAtCapacity,
  dirText,
  DIRS,
  LOAD_SHORT,
  LOAD_WORDS,
  LOADS,
  loadUnit,
  nominalKg,
  reachedLoads,
  ruleText,
  samePoint,
  setBalance,
  setupKey,
  signRules,
  useBalance,
  type Axis,
  type SignRule,
} from '../lib/balance';
import { fmt } from '../lib/format';
import { useLoad, useNow } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { useLive } from '../store/live';
import { BalanceSide, BalanceTop } from '../ui/BalanceDrawing';
import { adminAction, confirmDialog, keypad } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { toast, useDismiss, type Close } from '../ui/overlay-store';
import { ChannelSelect } from './ChannelParts';
import { nodeOptions } from './channelSetup';

export const BALANCE_WHY = 'Setting up the force balance needs the admin PIN.';
const MAX_CELLS = 12;
const GAINS: HxGain[] = [128, 64, 32];

const copy = (s: BalanceSetup): BalanceSetup => JSON.parse(JSON.stringify(s)) as BalanceSetup;

function newCell(cells: BalanceCell[]): BalanceCell {
  let n = cells.length + 1;
  while (cells.some((c) => c.id === `c${n}`)) n++;
  return { id: `c${n}`, label: `Cell ${cells.length + 1}`, channel: null, dir: '+z', point: [0, 0, 0], capacity_kg: 5, rated_mv_v: 1, gain: 128, invert: false };
}

/** A number as a button that opens the keypad. */
function NumBtn({ value, title, unit, min, max, dig, hint, set, label }: {
  value: number;
  title: string;
  unit: string;
  min: number;
  max: number;
  dig: number;
  hint?: string;
  set: (v: number) => void;
  label: string;
}) {
  return (
    <button type="button" className="btn sm num bnum" aria-label={label} onClick={() => keypad({ title, unit, value, min, max, dig, hint, onOk: set })}>
      {fmt(value, Math.abs(value - Math.round(value)) < 10 ** -dig / 2 ? 0 : dig)}
    </button>
  );
}

export function BalanceSetupDialog({ close }: { close: Close }) {
  const info = useBalance((s) => s.info);
  if (!info) {
    return (
      <Modal title="Force balance setup" close={close}>
        <p className="muted" style={{ margin: 0 }}>
          Loading…
        </p>
      </Modal>
    );
  }
  return <SetupForm close={close} saved={info.setup} presets={info.presets} />;
}

function SetupForm({ close, saved, presets }: { close: Close; saved: BalanceSetup; presets: BalancePreset[] }) {
  const info = useBalance((s) => s.info)!;
  const channels = useLive((s) => s.channels);
  const order = useLive((s) => s.channelOrder);
  const [cal] = useLoad(() => api.get('/api/calibrations'));
  const [d, setD] = useState<BalanceSetup>(() => copy(saved));
  // the saved setup the draft started from: one saved elsewhere meanwhile replaces an untouched
  // draft; a draft with changes stays, with a note
  const [base, setBase] = useState(saved);
  const [elsewhere, setElsewhere] = useState(false);
  if (setupKey(saved) !== setupKey(base)) {
    setBase(saved);
    if (setupKey(d) === setupKey(base)) setD(copy(saved));
    else setElsewhere(true);
  }
  const [hi, setHi] = useState<number | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const dismiss = useDismiss(close);
  const changed = setupKey(d) !== setupKey(saved);
  const set = (p: Partial<BalanceSetup>) => setD((x) => ({ ...x, ...p }));
  const setCell = (i: number, p: Partial<BalanceCell>) => setD((x) => ({ ...x, cells: x.cells.map((c, j) => (j === i ? { ...c, ...p } : c)) }));
  const setCoord = (i: number, a: number, v: number) => setCell(i, { point: d.cells[i].point.map((u, k) => (k === a ? v : u)) as Point3 });
  const options = nodeOptions(channels, order);

  // a preset fills in everything below (Custom: the setup in use, to start from)
  const choose = (p: BalancePreset) => {
    const apply = () => {
      setErr('');
      setD(copy(p.setup));
    };
    if (changed && setupKey(p.setup) !== setupKey(d)) {
      confirmDialog(`Use “${p.title}”?`, 'It replaces the cells, the mounting and the model’s point below with the preset’s. Your changes here are lost.', 'Use the preset', apply);
    } else apply();
  };

  // what the cells measure: the server's answer for the saved setup; for a draft, worked out here
  // (whether the cells can tell the loads apart is checked when saving)
  const loads = changed ? reachedLoads(d.cells) : info.loads;
  const noChannel = d.cells.map((c, i) => (c.channel ? -1 : i)).filter((i) => i >= 0);
  const twice = d.cells.some((c, i) => c.channel && d.cells.findIndex((x) => x.channel === c.channel) !== i);
  const preset = presets.find((p) => p.key === d.preset);
  const placeholder = d.preset !== 'custom' && preset && samePoint(preset.setup.model_point, d.model_point);
  // the stored weight calibration, and whether these cells are the ones it was made with
  const B = cal?.balance;
  const usable = (cells: BalanceCell[]) =>
    !!B &&
    cells.map((c) => c.id).join('\n') === B.inputs.join('\n') &&
    cells.every((c) => B.made_with[c.id] === c.channel) &&
    reachedLoads(cells).join() === B.loads.join();
  const losesCal = changed && usable(saved.cells) && !usable(d.cells);
  // the tare by channel: it belongs to the channels the saved cells read
  const tare: Record<string, number> = {};
  for (const c of saved.cells) {
    const z = info.zero[c.id];
    if (c.channel && z !== null && z !== undefined) tare[c.channel] = z;
  }

  const save = () =>
    adminAction(async () => {
      setErr('');
      setBusy(true);
      try {
        const r = await api.put('/api/balance', { body: { setup: d } });
        setBalance(r);
        close();
        toast(r.state === 'nominal' ? 'Force balance saved. Its forces are nominal until it is calibrated with weights.' : 'Force balance saved');
      } catch (e) {
        if (e instanceof ApiError && e.code === 'admin_required') throw e;
        setErr(errorMessage(e));
      } finally {
        setBusy(false);
      }
    }, BALANCE_WHY);

  return (
    <Modal
      title={
        <>
          Force balance setup
          <small className="cs-sub">The load cells, where each one sits and which way it measures. Lengths in mm from O, the balance’s origin (the platform balance: the centre of the platform’s top surface).</small>
        </>
      }
      help="balance/balance-setup"
      close={close}
      wide
      unsaved={changed ? 'Discard your changes to the force balance?' : null}
      footer={
        <>
          <button className="btn" onClick={dismiss}>
            {changed ? 'Cancel' : 'Close'}
          </button>
          <button className="btn pri" disabled={!changed || busy} onClick={save}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <div className="bset">
        <div className="bset-main">
          <Section title="Balance" sub="Start from one of these; everything below can be changed after.">
            <div className="bpresets" role="radiogroup" aria-label="Start from">
              {presets.map((p) => (
                <button key={p.key} type="button" role="radio" aria-checked={d.preset === p.key} className={`cs-type ${d.preset === p.key ? 'on' : ''}`} onClick={() => choose(p)}>
                  <b>{p.title}</b>
                  <span>{p.description}</span>
                </button>
              ))}
            </div>
            <div className="field" style={{ marginTop: 10 }}>
              <label htmlFor="bal-name">Name</label>
              <input id="bal-name" value={d.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} />
            </div>
          </Section>

          <Section title="Mounting" sub="Loads are turned into the tunnel’s axes by this.">
            <div className="seg" role="radiogroup" aria-label="Mounting">
              {(
                [
                  ['upright', 'Platform up', 'under the floor or on a table'],
                  ['inverted', 'Platform down', 'on the ceiling of the test section'],
                ] as const
              ).map(([k, t, sub]) => (
                <button key={k} role="radio" aria-checked={d.mount === k} className={`bmount ${d.mount === k ? 'on' : ''}`} onClick={() => set({ mount: k })}>
                  {t}
                  <small>{sub}</small>
                </button>
              ))}
            </div>
          </Section>

          <Section
            title="Load cells"
            sub="Each cell measures the force along one line: its direction, and a point it passes through. The coordinate along that direction does not matter (any)."
            right={
              <button className="btn sm" disabled={d.cells.length >= MAX_CELLS} onClick={() => set({ cells: [...d.cells, newCell(d.cells)] })}>
                <Icon name="plus" />
                Add a cell
              </button>
            }
          >
            <div className="tw">
              <table className="t bcells">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Name</th>
                    <th>Channel</th>
                    <th>Direction</th>
                    <th className="r">x mm</th>
                    <th className="r">y mm</th>
                    <th className="r">z mm</th>
                    <th className="r">Capacity kg</th>
                    <th className="r">Rated mV/V</th>
                    <th>Gain</th>
                    <th>Invert</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {d.cells.map((c, i) => {
                    const along = 'xyz'.indexOf(axisOf(c.dir));
                    const n = i + 1;
                    return (
                      <tr key={c.id} className={hi === i ? 'hi' : ''} onPointerEnter={(e) => e.pointerType === 'mouse' && setHi(i)} onPointerLeave={() => setHi(null)} onFocus={() => setHi(i)} onBlur={() => setHi(null)}>
                        <td data-l="#">
                          <span className={`bnum-badge ${axisOf(c.dir) === 'z' ? 'z' : ''}`}>{n}</span>
                        </td>
                        <td data-l="Name" className="bc-name">
                          <input aria-label={`Name of cell ${n}`} value={c.label} maxLength={60} onChange={(e) => setCell(i, { label: e.target.value })} />
                        </td>
                        <td data-l="Channel" className="bc-ch">
                          <ChannelSelect id={`bc-${c.id}-ch`} label={`Channel of cell ${n}`} value={c.channel} options={options} none="No channel yet" disabled={false} onChange={(k) => setCell(i, { channel: k })} />
                        </td>
                        <td data-l="Direction">
                          <select aria-label={`Direction of cell ${n}`} value={c.dir} onChange={(e) => setCell(i, { dir: e.target.value as CellDir })}>
                            {DIRS.map((x) => (
                              <option key={x} value={x}>
                                {dirText(x)}
                              </option>
                            ))}
                          </select>
                        </td>
                        {[0, 1, 2].map((a) => (
                          <td key={a} data-l={`${'xyz'[a]} mm`} className="r">
                            {a === along ? (
                              <span className="bany" title="Along the cell’s direction: does not matter">
                                any
                              </span>
                            ) : (
                              <NumBtn
                                value={c.point[a]}
                                title={`Cell ${n}: ${'xyz'[a]}`}
                                unit="mm"
                                min={-2000}
                                max={2000}
                                dig={1}
                                hint={`From O, along ${'xyz'[a]}. A point on the line the cell measures along.`}
                                label={`Cell ${n} ${'xyz'[a]} in mm`}
                                set={(v) => setCoord(i, a, v)}
                              />
                            )}
                          </td>
                        ))}
                        <td data-l="Capacity kg" className="r">
                          <NumBtn value={c.capacity_kg} title={`Cell ${n}: capacity`} unit="kg" min={0.01} max={1000} dig={2} hint="As on the cell’s label." label={`Capacity of cell ${n} in kg`} set={(v) => setCell(i, { capacity_kg: v })} />
                        </td>
                        <td data-l="Rated mV/V" className="r">
                          <NumBtn value={c.rated_mv_v} title={`Cell ${n}: rated output`} unit="mV/V" min={0.01} max={10} dig={2} hint="The output at capacity, from the cell’s datasheet (often 1.0 or 2.0)." label={`Rated output of cell ${n} in mV/V`} set={(v) => setCell(i, { rated_mv_v: v })} />
                        </td>
                        <td data-l="Gain">
                          <select aria-label={`HX711 gain of cell ${n}`} value={c.gain} onChange={(e) => setCell(i, { gain: Number(e.target.value) as HxGain })}>
                            {GAINS.map((g) => (
                              <option key={g} value={g}>
                                {g}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td data-l="Invert">
                          <input type="checkbox" aria-label={`Invert cell ${n}`} checked={c.invert} onChange={(e) => setCell(i, { invert: e.target.checked })} />
                        </td>
                        <td className="r">
                          <button
                            className="iconbtn"
                            aria-label={`Remove cell ${n}`}
                            disabled={d.cells.length <= 1}
                            onClick={() => setD((x) => ({ ...x, cells: x.cells.filter((_, j) => j !== i) }))}
                          >
                            <Icon name="trash" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {noChannel.length ? (
              <div className="note warn">
                {noChannel.length === 1 ? `Cell ${noChannel[0] + 1} has` : `Cells ${noChannel.map((i) => i + 1).join(', ')} have`} no channel yet: the balance gives no forces until
                every cell has one.
              </div>
            ) : null}
            {twice ? <div className="note crit">Two cells use the same channel: each cell needs a channel of its own.</div> : null}
            <small className="cs-used">Capacity, rated output and gain give the nominal forces before a weight calibration (about ±15 %). Gain: 128 on the HX711’s channel A.</small>
          </Section>

          <Section title="The model" sub="Where the model is held: the middle of its rod or pivot, with the model at 0°. The moments are moved from O to the model with this.">
            <div className="bpt">
              {[0, 1, 2].map((a) => (
                <div key={a} className="field">
                  <label>{'xyz'[a]} mm</label>
                  <NumBtn
                    value={d.model_point[a]}
                    title={`Model point: ${'xyz'[a]}`}
                    unit="mm"
                    min={-3000}
                    max={3000}
                    dig={1}
                    hint="From O, the balance’s origin (the platform balance: the centre of the platform’s top surface)."
                    label={`Model point ${'xyz'[a]} in mm`}
                    set={(v) => set({ model_point: d.model_point.map((u, k) => (k === a ? v : u)) as Point3 })}
                  />
                </div>
              ))}
            </div>
            {placeholder ? <div className="note warn">This is the preset’s value. Check it on your balance (the preset’s description says whether it was measured).</div> : null}
          </Section>
        </div>

        <div className="bset-side">
          <div className="bset-stick">
            <div className="bdraws">
              <figure>
                <figcaption className="cs-layer">From above</figcaption>
                <BalanceTop cells={d.cells} modelPoint={d.model_point} hi={hi} />
              </figure>
              <figure>
                <figcaption className="cs-layer">From the side</figcaption>
                <BalanceSide cells={d.cells} modelPoint={d.model_point} hi={hi} />
              </figure>
            </div>
            <small className="cs-used">
              Round: cells along z. Square: along x or y, on their line (dashed). Cross: the model.
              {d.mount === 'inverted' ? ' Drawn platform up; on the ceiling it hangs the other way round.' : ''}
            </small>
            <div className="bmeas">
              <span className="cs-layer">Measures</span>
              <div className="bloads">
                {LOADS.map((l) => (
                  <span key={l} className={`bload ${loads.includes(l) ? 'on' : ''}`} title={`${LOAD_WORDS[l]}, ${loadUnit(l)}${loads.includes(l) ? '' : ': not measured'}`}>
                    {l}
                    <small>{LOAD_SHORT[l]}</small>
                  </span>
                ))}
              </div>
              {changed ? <small className="cs-used">Whether the cells can tell these apart is checked when you save.</small> : null}
            </div>
            {!changed && info.problems.length
              ? info.problems.map((p) => (
                  <div key={p} className="note crit">
                    {p}
                  </div>
                ))
              : null}
            {elsewhere && changed ? (
            <div className="note warn">The balance was set up again on another screen meanwhile. Saving here replaces that with what is shown here.</div>
          ) : null}
          {err ? <div className="note crit">{err}</div> : null}
            {info.calibration_mismatch && !changed ? (
              <div className="note warn">The weight calibration was made with other cells: the forces are nominal until the balance is calibrated again.</div>
            ) : null}
            {losesCal ? (
              <div className="note warn">These cells are not the ones the weight calibration was made with: after saving, the forces are nominal until you calibrate again.</div>
            ) : null}
          </div>
        </div>
      </div>

      <Section title="Sign check" sub="Before calibrating: push the platform by hand along each axis and see that the right cells move the right way.">
        <SignCheck cells={d.cells} tare={tare} invert={(i) => setCell(i, { invert: !d.cells[i].invert })} />
      </Section>
    </Modal>
  );
}

function Section({ title, sub, right, children }: { title: string; sub?: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="bsec">
      <div className="bsec-h">
        <div>
          <h3>{title}</h3>
          {sub ? <p>{sub}</p> : null}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

// ---------------------------------------------------------------- sign check
/** A cell's move counts once it is this share of its capacity (about 20 g on a 1 kg cell). */
const MOVES = 0.02;
/** "+120 g", "0 g" */
function grams(kg: number): string {
  const g = Math.round(kg * 1000);
  return `${g > 0 ? '+' : ''}${fmt(g, 0)} g`;
}

/** tare: the balance's zero by channel. The check starts from it, or from the readings when
    Zero here is tapped (kept here only: the tare is not changed). One push at a time, as the
    person says which: only that push's cells are judged, and Invert is offered only when they
    all clearly move (so a cell along another axis that wobbles is never offered it). */
function SignCheck({ cells, tare, invert }: {
  cells: BalanceCell[];
  tare: Record<string, number>;
  invert: (i: number) => void;
}) {
  useNow(300);
  const values = useLive.getState().values;
  const [here, setHere] = useState<Record<string, number> | null>(null);
  const [axis, setAxis] = useState<Axis | null>(null);
  const zero = here ?? tare;
  const now = (c: BalanceCell) => {
    const v = c.channel ? values[c.channel] : undefined;
    return v?.fresh && v.v !== null ? v.v : null;
  };
  const zeroOf = (c: BalanceCell) => (c.channel ? zero[c.channel] : undefined);
  const take = () => {
    const z: Record<string, number> = {};
    for (const c of cells) {
      const v = now(c);
      if (c.channel && v !== null) z[c.channel] = v;
    }
    setHere(z);
  };
  // change from zero as kg on the cell (nominal), with Invert applied; null: no reading or no zero
  const kg = (c: BalanceCell) => {
    const v = now(c);
    const z = zeroOf(c);
    return v === null || z === undefined ? null : nominalKg(c, v - z);
  };
  const moves = (c: BalanceCell) => {
    const k = kg(c);
    return k !== null && Math.abs(k) >= MOVES * c.capacity_kg;
  };
  const rules = signRules(cells);
  const rule = rules.find((r) => r.axis === axis) ?? null;
  const reading = cells.filter((c) => now(c) !== null).length;
  // a cell sends readings but has no zero (another channel than the tare's): zero here first
  const needZero = cells.some((c) => now(c) !== null && zeroOf(c) === undefined);
  return (
    <div className="bsign">
      <div className="bsign-start">
        <span>
          {needZero
            ? 'Take your hands off the balance, then tap Zero here: the readings now count as zero for this check.'
            : here
              ? 'Changes from the readings when you tapped Zero here.'
              : 'Changes from the balance’s tare. Something on the balance since the tare? Take your hands off and tap Zero here.'}{' '}
          <span className="faint">The balance’s tare is not changed.</span>
        </span>
        <button className={`btn ${needZero ? 'pri' : ''}`} disabled={!reading} onClick={take}>
          Zero here
        </button>
      </div>
      {!reading ? <div className="note warn">No cell sends readings now. Choose the cells’ channels above, and check that the balance’s node is online.</div> : null}
      {rules.length ? (
        <div className="field">
          <span className="cs-lab">What do you push now?</span>
          <div className="seg bwrap" role="radiogroup" aria-label="What you push now">
            {rules.map((r) => (
              <button key={r.axis} role="radio" aria-checked={axis === r.axis} className={axis === r.axis ? 'on' : ''} onClick={() => setAxis(r.axis)}>
                {r.short}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {rule ? <Rule r={rule} cells={cells} kg={kg} moves={moves} invert={invert} /> : <span className="muted">Choose the push, then push gently along it and hold.</span>}
      <div className="tw">
        <table className="t bsign-t">
          <thead>
            <tr>
              <th>Cell</th>
              <th className="r">Change</th>
              <th className="r wide-only">Counts</th>
            </tr>
          </thead>
          <tbody>
            {cells.map((c, i) => {
              const k = kg(c);
              const v = now(c);
              const z = zeroOf(c);
              const m = moves(c);
              return (
                <tr key={c.id}>
                  <td>
                    <b>{i + 1}</b> {c.label} <span className="faint">{dirText(c.dir)}</span>
                  </td>
                  <td className={`r num ${m ? (k! > 0 ? 'up' : 'down') : 'faint'}`}>
                    {v === null ? 'no reading' : k === null ? 'tap Zero here' : `${m ? (k > 0 ? '▲ ' : '▼ ') : ''}${grams(k)}`}
                  </td>
                  <td className="r num faint wide-only">{v === null || z === undefined ? '—' : fmt(v - z, 0)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <small className="cs-used">
          Change: as grams on the cell, from its capacity and rated output ({cells.map((c, i) => `${i + 1}: ${fmt(countsAtCapacity(c) / c.capacity_kg / 1000, 0)} counts/g`).join(', ')}).
        </small>
      </div>
    </div>
  );
}

function Rule({ r, cells, kg, moves, invert }: {
  r: SignRule;
  cells: BalanceCell[];
  kg: (c: BalanceCell) => number | null;
  moves: (c: BalanceCell) => boolean;
  invert: (i: number) => void;
}) {
  const items = [...r.rise.map((i) => [i, 1] as const), ...r.fall.map((i) => [i, -1] as const)];
  const all = items.every(([i]) => moves(cells[i]));
  const verdict = (i: number, want: 1 | -1) => (moves(cells[i]) ? (Math.sign(kg(cells[i])!) === want ? 'ok' : 'bad') : '');
  const bad = all ? items.filter(([i, w]) => verdict(i, w) === 'bad').map(([i]) => i) : [];
  const minG = Math.max(...items.map(([i]) => MOVES * cells[i].capacity_kg * 1000));
  return (
    <div className="brule">
      <span className="brule-t">{ruleText(r)}</span>
      <span className="brule-c">
        {items.map(([i, w]) => {
          const c = cells[i];
          const v = verdict(i, w);
          const k = kg(c);
          const reads = !!c.channel && useLive.getState().values[c.channel]?.fresh;
          return (
            <span key={i} className={`bchip ${all ? v : ''}`}>
              {i + 1} {all && v === 'ok' ? '✓' : all && v === 'bad' ? (w > 0 ? 'falls' : 'rises') : ''}
              <small>{k !== null ? grams(k) : reads ? 'tap Zero here' : 'no reading'}</small>
            </span>
          );
        })}
        {bad.map((i) => (
          <button key={i} className="btn sm" onClick={() => invert(i)}>
            {cells[i].invert ? 'Untick' : 'Tick'} Invert for cell {i + 1}
          </button>
        ))}
      </span>
      <small className="brule-n">
        {!all
          ? `Push until ${items.length === 1 ? 'the cell moves' : 'all its cells move'} (at least ${fmt(minG, 0)} g on the cell); then each is judged.`
          : bad.length
            ? 'A cell moves the wrong way: tick its Invert (saved with Save), or check its wiring.'
            : 'All right along this axis.'}
      </small>
    </div>
  );
}
