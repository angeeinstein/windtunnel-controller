/* The channels people make (D60): scaled sensors, (input − x₀) · k in a chosen unit, and formulas
   from other channels and the model constants, with their unit worked out and checked live. */
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { ChannelMeta, FormulaRow, FormulaTestResult } from '../api/models';
import { fmt, parseNum } from '../lib/format';
import { useAdmin, useLoad, useNow } from '../lib/hooks';
import { setLive, useLive } from '../store/live';
import { adminAction, confirmDialog } from '../ui/dialogs';
import { toast, useDismiss, type Close } from '../ui/overlay-store';
import { ChannelSelect, LiveVal, LockNote, LookSection, Rail, SetupFooter, SetupModal, Stage, UsedBy } from './ChannelParts';
import { byName, CONSTANT_UNITS, lookOf, nameFromLabel, nodeOptions, SCALED_UNITS, useChannelState, useLooks, WHY, type Look } from './channelSetup';

const NEW = '_new';

/** x₀ and k as text: the touchscreen's text keyboard takes long values and 2.3e-6, which its
    number pad (8 digits) cannot. */
const NUMBER_TEXT = { type: 'text', inputMode: 'decimal', autoComplete: 'off', spellCheck: false } as const;
const blank = (digits: number): Look => ({ label: '', name: '', digits, color: '', show_unit: '' });

/** For a new channel the name (used in formulas) follows its label until it is changed by hand. */
function useAutoName(isNew: boolean, set: (k: string, p: Partial<Look>) => void) {
  const [auto, setAuto] = useState(isNew);
  return (k: string, p: Partial<Look>) => {
    if (p.name !== undefined) setAuto(false);
    set(k, auto && p.label !== undefined ? { ...p, name: nameFromLabel(p.label) } : p);
  };
}

const del = (what: string, label: string, run: () => Promise<unknown>, close: Close) =>
  confirmDialog(
    `Delete ${label}`,
    `The ${what} is no longer computed. Its recorded values stay in the history.`,
    'Delete',
    () =>
      adminAction(async () => {
        await run();
        close();
        toast(`${label} deleted`);
      }, WHY),
    'danger',
  );

// ---------------------------------------------------------------- scaled sensor
export function ScaledSetup({ close, k, input: preset }: { close: Close; k: string | null; input?: string }) {
  const admin = useAdmin();
  const { channels, order, setup, nodes } = useChannelState();
  const isNew = !k;
  const sc = k ? setup?.scaled[k] : undefined;
  const meta = k ? channels[k] : undefined;
  const [start] = useState(() => ({
    input: sc?.input ?? preset ?? '',
    x0: sc ? String(sc.x0) : '0',
    k: sc ? String(sc.k) : '1',
    unit: sc?.unit ?? 'Pa',
  }));
  const [input, setInput] = useState(start.input);
  const [x0, setX0] = useState(start.x0);
  const [kk, setK] = useState(start.k);
  const [unit, setUnit] = useState(start.unit);
  const [x0Saved, setX0Saved] = useState(start.x0);
  const L = useLooks({ [k ?? NEW]: meta ? lookOf(meta) : blank(1) });
  const key = k ?? NEW;
  const setLook = useAutoName(isNew, L.set);
  const dismiss = useDismiss(close);
  const src = channels[input] as ChannelMeta | undefined;
  const iu = src?.unit || 'input';
  const nx0 = parseNum(x0);
  const nk = parseNum(kk);
  const numbersOk = Number.isFinite(nx0) && Number.isFinite(nk) && nk !== 0;
  const changed = input !== start.input || x0 !== x0Saved || kk !== start.k || unit !== start.unit || L.changed;
  const canSave = !!input && numbersOk && !!unit && !L.problem;
  const look = L.looks[key];
  // An existing sensor zeroes on the Pi from its saved input, not one only chosen here.
  const inputMoved = !!k && input !== start.input;
  // The pitot pressure's zero is the airspeed's zero (Tunnel screen): a zero here would shift the
  // readings under the airspeed calibration.
  const isPitot = !!k && setup?.sources.dp === k;

  // Once created, a retry (the PIN ran out before the colour was saved) changes that channel
  // rather than making a second one.
  const created = useRef<string | null>(null);
  const save = () =>
    adminAction(async () => {
      const body = { name: look.name, label: look.label.trim(), digits: look.digits, input, x0: nx0, k: nk, unit };
      const target = k ?? created.current;
      const r = target ? await api.put('/api/setup/scaled/{key}', { path: { key: target }, body }) : await api.post('/api/setup/scaled', { body });
      created.current = r.key;
      setLive({ setup: r });
      await L.save(['color'], { [NEW]: r.key });
      close();
      toast(isNew ? `${body.label} added` : `${body.label} saved`);
    }, WHY);

  // Zero: an existing sensor is zeroed on the Pi (PIN): 2 s of its saved input in still air with
  // the fan stopped, which the Pi refuses otherwise and says why. A new one takes the value now.
  const [zeroing, setZeroing] = useState(false);
  const zero = () => {
    if (k) {
      adminAction(async () => {
        setZeroing(true);
        try {
          const r = await api.post('/api/setup/scaled/{key}/zero', { path: { key: k } });
          setX0(String(r.x0));
          setX0Saved(String(r.x0));
          toast(`Zeroed: x₀ = ${fmt(r.x0, 3)} ${iu}`);
        } finally {
          setZeroing(false);
        }
      }, WHY);
    } else {
      const v = useLive.getState().values[input];
      if (v?.fresh && v.v !== null) setX0(String(Number(v.v.toPrecision(6))));
      else toast('Its sensor sends no value now.', 'err');
    }
  };

  const ro = !admin;
  const title = isNew ? 'New scaled sensor' : (meta?.label ?? k);
  return (
    <SetupModal
      title={title}
      help="channels/scaled-sensors"
      sub={
        <>
          {isNew ? 'A node channel in a physical unit' : <><span className="mono">{meta?.name ?? k}</span> · a scaled sensor</>}
        </>
      }
      close={close}
      unsaved={changed ? (isNew ? 'Discard the new scaled sensor?' : `Discard your changes to ${title}?`) : null}
      footer={
        <SetupFooter
          admin={admin}
          changed={changed}
          canSave={canSave}
          onSave={save}
          saveLabel={isNew ? 'Add' : 'Save'}
          onDelete={k && admin ? () => del('scaled sensor', title, () => api.delete('/api/setup/scaled/{key}', { path: { key: k } }).then((s) => setLive({ setup: s })), close) : undefined}
          dismiss={dismiss}
        />
      }
    >
      <LockNote admin={admin} />
      {k ? <UsedBy keys={[k]} /> : null}
      <Rail>
        <Stage n={1} layer="Source" title="Node channel" right={<LiveVal k={input || null} />}>
          <div className="cs-sg">
            <div className="field">
              <label htmlFor="sc-in">Channel</label>
              <ChannelSelect id="sc-in" value={input || null} options={nodeOptions(channels, order)} disabled={ro} onChange={(v) => setInput(v ?? '')} />
              {src ? <small className="hint faint">{src.origin.driver ? `${src.origin.driver} on node ${nodes.find((n) => n.device_id === src.origin.node)?.name ?? '?'}` : src.description}</small> : null}
            </div>
          </div>
        </Stage>
        <Stage n={2} layer="Scaling" title="Linear" right={<span className="cs-key">value = (x − x₀) · k</span>}>
          <div className="cs-sg">
            <div className="field">
              <label htmlFor="sc-x0">Zero x₀ ({iu})</label>
              <input id="sc-x0" {...NUMBER_TEXT} value={x0} disabled={ro} onChange={(e) => setX0(e.target.value)} />
              <small className="hint faint">The input when the value is 0</small>
            </div>
            <div className={`field ${numbersOk || kk === '' ? '' : 'bad'}`}>
              <label htmlFor="sc-k">Slope k ({unit}/{iu})</label>
              <input id="sc-k" {...NUMBER_TEXT} value={kk} disabled={ro} onChange={(e) => setK(e.target.value)} />
              <small className="hint faint">From the datasheet below, or a check at two known values; 2.3e-6 works too</small>
            </div>
            <div className="cs-btnfield">
              <button className="btn sm" disabled={!input || (isNew && ro) || inputMoved || isPitot || zeroing} onClick={zero}>
                {zeroing ? 'Zeroing… keep the air still' : 'Zero now'}
              </button>
              {isPitot ? <small className="hint faint cs-why">It gives the pitot pressure: zero it with Zero airspeed on the Tunnel screen.</small> : null}
              {k && !inputMoved && !isPitot ? <small className="hint faint cs-why">{zeroing ? 'Takes 2 s.' : 'With the fan stopped and still air; takes 2 s.'}</small> : null}
              {inputMoved ? <small className="hint faint cs-why">Save the new channel first: zeroing uses the saved one.</small> : null}
            </div>
          </div>
          <Datasheet unit={unit} iu={iu} disabled={ro} onUse={(nk2, nx2) => (setK(String(nk2)), setX0(String(nx2)))} />
        </Stage>
        <Stage n={3} layer="Output" title={look.label || 'Scaled value'} right={<Preview input={input} x0={nx0} k={nk} unit={unit} digits={look.digits} />} out>
          {k ? null : <span className="cs-used">Worked out here from the input now; once added, it is a channel of its own.</span>}
        </Stage>
      </Rail>
      <LookSection
        keys={[key]}
        looks={L.looks}
        set={setLook}
        disabled={ro}
        metas={{ [key]: meta }}
        unit={() => (
          <div className="field">
            <label htmlFor="sc-unit">Unit</label>
            <select id="sc-unit" value={unit} disabled={ro} onChange={(e) => setUnit(e.target.value)}>
              {(SCALED_UNITS.includes(unit) ? SCALED_UNITS : [unit, ...SCALED_UNITS]).map((u) => (
                <option key={u}>{u}</option>
              ))}
            </select>
            <small className="hint faint">The slope is then in {unit}/{iu}</small>
          </div>
        )}
      />
    </SetupModal>
  );
}

function Preview({ input, x0, k, unit, digits }: { input: string; x0: number; k: number; unit: string; digits: number }) {
  useNow(500);
  const v = useLive.getState().values[input];
  const ok = v?.fresh && v.v !== null && Number.isFinite(x0) && Number.isFinite(k);
  return (
    <span className="cs-live">
      <span className="num">{ok ? fmt((v.v! - x0) * k, digits) : '—'}</span>
      <small>{unit}</small>
    </span>
  );
}

/** The slope and zero from a datasheet: the measuring range, the output span over it, and a
    voltage divider between the sensor and the input. */
function Datasheet({ unit, iu, disabled, onUse }: { unit: string; iu: string; disabled: boolean; onUse: (k: number, x0: number) => void }) {
  const [r, setR] = useState({ lo: '', hi: '', olo: '', ohi: '', div: '1' });
  const n = Object.fromEntries(Object.entries(r).map(([a, b]) => [a, parseNum(b)])) as Record<keyof typeof r, number>;
  const span = (n.ohi - n.olo) / n.div;
  const k = (n.hi - n.lo) / span;
  const ok = Number.isFinite(k) && k !== 0 && n.div > 0;
  const x0 = n.olo / n.div - n.lo / k;
  const f = (id: keyof typeof r, label: string) => (
    <div className="field">
      <label htmlFor={`ds-${id}`}>{label}</label>
      <input id={`ds-${id}`} type="number" step="any" value={r[id]} disabled={disabled} onChange={(e) => setR((c) => ({ ...c, [id]: e.target.value }))} />
    </div>
  );
  const p = (v: number) => fmt(Number(v.toPrecision(6)), Math.max(0, Math.min(6, 4 - Math.floor(Math.log10(Math.abs(v) || 1)))));
  return (
    <details className="cs-details">
      <summary className="cs-lab">Slope and zero from the datasheet</summary>
      <div className="cs-sg cs-ds">
        {f('lo', `Range from (${unit})`)}
        {f('hi', `Range to (${unit})`)}
        {f('olo', `Output from (${iu})`)}
        {f('ohi', `Output to (${iu})`)}
        {f('div', 'Divider (× 1 = none)')}
      </div>
      <div className="cs-row">
        <div className="cs-formula" style={{ flex: 1 }}>
          {ok
            ? `k = ${p(n.hi - n.lo)} ${unit} / (${p(n.ohi - n.olo)} ${iu} / ${p(n.div)}) = ${p(k)} ${unit}/${iu},   x₀ = ${p(x0)} ${iu}`
            : 'Fill in a range, an output span that is not 0 and a divider above 0.'}
        </div>
        <button className="btn sm" disabled={disabled || !ok} onClick={() => onUse(Number(k.toPrecision(8)), Number(x0.toPrecision(8)))}>
          Use these
        </button>
      </div>
    </details>
  );
}

// ---------------------------------------------------------------- formula
export function FormulaSetup({ close, k }: { close: Close; k: string | null }) {
  const [data] = useLoad(() => api.get('/api/formulas'));
  if (!data) {
    return (
      <SetupModal title={k ? (useLive.getState().channels[k]?.label ?? k) : 'New formula'} sub="" close={close} unsaved={null} help="channels/formulas" footer={<button className="btn" onClick={close}>Close</button>}>
        <span className="muted">Loading…</span>
      </SetupModal>
    );
  }
  const row = k ? (data.formulas.find((f) => f.key === k) ?? null) : null;
  return <FormulaForm close={close} k={k} row={row} names={data.names} />;
}

const NEW_EXPRESSION = 'q / (0.5 * rho)';
const CHOOSE = '__choose__';

function FormulaForm({ close, k, row, names }: { close: Close; k: string | null; row: FormulaRow | null; names: string[] }) {
  const admin = useAdmin();
  const { channels } = useChannelState();
  const isNew = !k;
  const meta = k ? channels[k] : undefined;
  const key = k ?? NEW;
  const startExpr = row?.expression ?? NEW_EXPRESSION;
  const [expr, setExpr] = useState(startExpr);
  /** the unit chosen in the dropdown; null: none chosen (the formula's own, or the worked-out one) */
  const [chosen, setChosen] = useState<string | null>(null);
  const [res, setRes] = useState<FormulaTestResult | null>(null);
  const L = useLooks({ [key]: meta ? lookOf(meta) : blank(3) });
  const setLook = useAutoName(isNew, L.set);
  const dismiss = useDismiss(close);
  const look = L.looks[key];
  const box = useRef<HTMLInputElement>(null);
  const lastFound = useRef<string | null | undefined>(undefined);

  // The unit and value, checked on the Pi while typing (a moment after the last key), then
  // every 2 s for the value.
  useEffect(() => {
    let alive = true;
    const run = () =>
      api
        .post('/api/formulas/test', { body: { key: k, expression: expr } })
        .then((r) => {
          if (!alive) return;
          // A choice was made for the unit the formula gave then; another result starts over.
          const found = r.ok ? `${r.quantity}|${r.unit}` : null;
          if (found !== null && lastFound.current !== undefined && lastFound.current !== null && found !== lastFound.current) setChosen(null);
          if (found !== null) lastFound.current = found;
          setRes(r);
        })
        .catch((e: unknown) => alive && setRes({ ok: false, error: errorMessage(e) }));
    const tm = window.setTimeout(run, 300);
    const iv = window.setInterval(run, 2000);
    return () => {
      alive = false;
      window.clearTimeout(tm);
      window.clearInterval(iv);
    };
  }, [expr, k]);

  // The formula's own unit stays its unit (also one show_units does not list, such as % for a
  // ratio) while the formula gives the same quantity; only a choice here changes it.
  const ok = res?.ok ? res : null;
  const ownFits = !!row && (!ok || row.quantity == null || ok.quantity == null || ok.quantity === row.quantity);
  const base = ownFits ? row!.unit : ok ? ok.unit : null;
  const units = ok ? [...new Set([...(ownFits ? [row!.unit] : []), ...ok.show_units])] : null;
  const unit: string | null = chosen !== null && (!units || units.includes(chosen)) ? chosen : base;
  const changed = expr !== startExpr || L.changed || (isNew ? chosen !== null : unit !== row?.unit);
  const canSave = !!ok && unit !== null && !!expr.trim() && !L.problem;
  const created = useRef<string | null>(null);
  const save = () =>
    adminAction(async () => {
      const body = { name: look.name, label: look.label.trim(), unit, expression: expr.trim(), digits: look.digits };
      const target = k ?? created.current;
      const r = target ? await api.put('/api/formulas/{key}', { path: { key: target }, body }) : await api.post('/api/formulas', { body });
      created.current = r.key;
      await L.save(['color'], { [NEW]: r.key });
      close();
      toast(isNew ? `${body.label} added` : `${body.label} saved`);
    }, WHY);

  const insert = (n: string) => {
    const el = box.current;
    const a = el?.selectionStart ?? expr.length;
    const b = el?.selectionEnd ?? expr.length;
    setExpr(expr.slice(0, a) + n + expr.slice(b));
  };
  const named = byName(channels);
  const unitOf = (n: string) => CONSTANT_UNITS[n] ?? named[n]?.unit ?? '';
  const usable = names.filter((n) => n !== look.name || isNew);
  const ro = !admin;
  const title = isNew ? 'New formula' : (meta?.label ?? k);
  const unitName = (u: string) => u || 'no unit (a ratio)';
  return (
    <SetupModal
      title={title}
      help="channels/formulas"
      sub={isNew ? 'Made from other channels and the model constants' : <><span className="mono">{meta?.name ?? k}</span> · a formula</>}
      close={close}
      unsaved={changed ? (isNew ? 'Discard the new formula?' : `Discard your changes to ${title}?`) : null}
      footer={
        <SetupFooter
          admin={admin}
          changed={changed}
          canSave={canSave}
          onSave={save}
          saveLabel={isNew ? 'Add' : 'Save'}
          onDelete={k && admin ? () => del('formula', title, () => api.delete('/api/formulas/{key}', { path: { key: k } }), close) : undefined}
          dismiss={dismiss}
        />
      }
    >
      <LockNote admin={admin} />
      {k ? <UsedBy keys={[k]} /> : null}
      {row?.unit_error && expr === startExpr ? (
        <div className="note crit">
          <b>This formula is not computed:</b> {row.unit_error}.
        </div>
      ) : null}
      <Rail>
        <Stage n={1} layer="Formula" title="Expression">
          <div className="field">
            <input
              id="fx-expr"
              ref={box}
              className="mono"
              aria-label="Formula"
              value={expr}
              maxLength={500}
              spellCheck={false}
              autoCapitalize="off"
              data-keyboard="formula"
              disabled={ro}
              onChange={(e) => setExpr(e.target.value)}
            />
          </div>
          <div className="cs-check" role="status">
            {!res ? (
              <span className="muted">Checking…</span>
            ) : res.ok ? (
              <>
                <span className="pill ok">unit checked</span>{' '}
                <span className="cs-used">
                  {res.unit === null ? 'Choose the unit: its inputs are in different scales' : `Result in ${unitName(res.unit)}`}
                  {res.note ? ` · ${res.note}` : res.value === null ? ' · no value now: an input has no current value' : ''}
                </span>
              </>
            ) : (
              <div className="note crit">
                <b>Not possible:</b> {res.error}.
              </div>
            )}
          </div>
          <details className="cs-details">
            <summary className="cs-lab">Names and functions you can use</summary>
            <div className="cs-names">
              {usable.map((n) => (
                <button key={n} type="button" className="cs-name" disabled={ro} onClick={() => insert(n)}>
                  <span className="mono">{n}</span>
                  {unitOf(n) ? <small>{unitOf(n)}</small> : null}
                </button>
              ))}
            </div>
            <p className="cs-used" style={{ margin: '8px 0 0' }}>
              Functions: sqrt, abs, min, max, sin, cos, tan, exp, log, atan2, radians, degrees, and the constant pi. sin, cos and tan take radians: write{' '}
              <span className="mono">sin(radians(aoa))</span>. Values compute in the units their channels store (p_amb in hPa). A formula that uses the
              airspeed, q or the forces gives no value below 3 Pa dynamic pressure.
            </p>
          </details>
        </Stage>
        <Stage
          n={2}
          layer="Output"
          title={look.label || 'Result'}
          right={
            k && expr === startExpr ? (
              <LiveVal k={k} />
            ) : (
              <span className="cs-live">
                <span className="num">{res?.ok ? fmt(res.value, look.digits) : '—'}</span>
                <small>{unit ?? ''}</small>
              </span>
            )
          }
          out
        />
      </Rail>
      <LookSection
        keys={[key]}
        looks={L.looks}
        set={setLook}
        disabled={ro}
        metas={{ [key]: meta }}
        unit={() => (
          <div className="field">
            <label htmlFor="fx-unit">Unit</label>
            <select id="fx-unit" className={unit === null ? 'cs-need' : ''} value={unit ?? CHOOSE} disabled={ro || !units} onChange={(e) => setChosen(e.target.value)}>
              {unit === null ? <option value={CHOOSE}>Choose the unit</option> : null}
              {(units ?? (unit === null ? [] : [unit])).map((u) => (
                <option key={u} value={u}>
                  {unitName(u)}
                </option>
              ))}
            </select>
            <small className="hint faint">
              {!ok
                ? 'Fix the formula first'
                : unit === null
                  ? 'Choose the unit: its inputs are in different scales'
                  : unit === ok.unit
                    ? 'Worked out from its inputs'
                    : ok.unit === null
                      ? `Its inputs are in different scales: write the formula so it gives ${unitName(unit)}.`
                      : `Worked out: ${unitName(ok.unit)}. The formula must give ${unitName(unit)} itself (q / 100 for hPa).`}
            </small>
          </div>
        )}
      />
    </SetupModal>
  );
}
