/* Channels screen (mockup WT.views.channels): all channels with live values, model constants
   (open to everyone), formula channels (admin PIN) with a live test of the formula. */
import { useEffect, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { ChannelKind, Constants, FormulaRow, FormulaTestResult } from '../api/models';
import { openPlot } from '../chart/PlotDialog';
import { chanUnit, fmt } from '../lib/format';
import { useLoad, useNow } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { setChannels, setLive, useLive } from '../store/live';
import { adminAction, confirmDialog, keypad, requireAdmin } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';
import { modelTitle } from '../lib/model';
import { useMeasured } from '../lib/measured';
import { SensorChoice } from '../ui/SensorChoice';

const fail = (e: unknown) => toast(errorMessage(e), 'err');
const KIND: Record<ChannelKind, [string, string]> = {
  node: ['Node', 'acc'],
  source: ['Source', 'acc'],
  derived: ['Built-in', 'ok'],
  formula: ['Formula', 'warn'],
  system: ['System', ''],
};

function refreshChannels(): void {
  void api.get('/api/channels').then(setChannels, () => undefined);
}

export function ChannelsView() {
  const channels = useLive((s) => s.channels);
  const order = useLive((s) => s.channelOrder);
  const nodes = useLive((s) => s.nodes);
  const [formulas, reloadFormulas] = useLoad(() => api.get('/api/formulas'));
  useNow(500);
  const values = useLive.getState().values;

  const editFormula = (f: FormulaRow | null) =>
    requireAdmin(
      () => openOverlay((close) => <FormulaDialog close={close} row={f} names={formulas?.names ?? []} onSaved={() => (reloadFormulas(), refreshChannels())} />),
      f ? 'Changing formula channels needs the admin PIN.' : 'Adding formula channels needs the admin PIN.',
    );

  const source = (k: string) => {
    const c = channels[k];
    if (c.kind === 'formula') return <span className="mono">{c.description}</span>;
    if (c.kind === 'node' && c.origin.node) {
      const n = nodes.find((x) => x.device_id === c.origin.node);
      return `${n?.name ?? c.origin.node} node · ${c.origin.component}.${c.origin.channel} (${c.origin.driver})`;
    }
    return c.description;
  };

  return (
    <div className="page">
      <div className="page-h">
        <div>
          <h1>Channels</h1>
          <p>Every measured, computed or commanded value. Nodes deliver raw values; calibration and physics are applied here on the Pi.</p>
        </div>
        <span className="sp" />
        <button className="btn" onClick={() => editFormula(null)}>
          <Icon name="plus" />
          Formula channel
        </button>
      </div>
      <div className="cols">
        <section className="panel">
          <div className="ph">
            <h2>All channels</h2>
          </div>
          <div className="tw">
            <table className="t">
              <thead>
                <tr>
                  <th>Channel</th>
                  <th className="r">Now</th>
                  <th>Unit</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {order.map((k) => {
                  const c = channels[k];
                  const v = values[k];
                  const { unit, factor } = chanUnit(c);
                  return (
                    <tr key={k} style={{ cursor: 'pointer' }} onClick={() => openPlot([k], null, 120)}>
                      <td>
                        <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', background: `var(${c.color || '--muted'})`, marginRight: 8 }} />
                        <b>{c.label}</b>{' '}
                        <span className={`pill ${KIND[c.kind]?.[1] ?? ''}`} style={{ fontSize: 11, padding: '1px 7px' }}>
                          {KIND[c.kind]?.[0] ?? c.kind}
                        </span>
                        <div className="mono faint">{k}</div>
                      </td>
                      <td className="r num">{v?.fresh && v.v !== null ? fmt(v.v * factor, c.digits) : '—'}</td>
                      <td className="muted">{unit || '–'}</td>
                      <td className="muted" style={{ fontSize: 14 }}>
                        {source(k)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <ConstantsPanel />
          <section className="panel">
            <div className="ph">
              <h2>Formula channels</h2>
            </div>
            <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {(formulas?.formulas ?? []).map((f) => (
                <div key={f.key} style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <b style={{ minWidth: 52 }}>{f.label}</b>
                  <span className="code" style={{ flex: 1, padding: '4px 8px' }}>
                    {f.expression}
                  </span>
                  <button className="btn sm" aria-label={`Edit ${f.label}`} onClick={() => editFormula(f)}>
                    <Icon name="edit" />
                  </button>
                </div>
              ))}
              <p className="muted" style={{ fontSize: 13, margin: 0 }}>
                Editing formulas needs the admin PIN. Values below 3 Pa dynamic pressure are not computed.
              </p>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

type ConstKey = 'aoa' | 'p_amb';

/** Units of the model constants as formulas see them (backend derive.py constant_env). */
const CONST_UNITS: Record<string, string> = { aoa: '°', area: 'm²', chord: 'm', span: 'm', pivot: 'm', ref_offset: 'm', p_amb: 'hPa' };

function ConstantsPanel() {
  const M = useLive((s) => s.constants);
  const pNow = useMeasured('p_amb');
  const rhNow = useMeasured('humidity');
  if (!M) return null;
  const pBy = M.measured_by?.p_amb;
  const rhBy = M.measured_by?.humidity;
  const patch = (body: Partial<Pick<Constants, 'aoa' | 'p_amb'>>) =>
    void api.patch('/api/constants', { body }).then((c) => {
      setLive({ constants: c });
      toast('Saved');
    }, fail);
  const rows: [string, string, [ConstKey, string, number, number, number] | null][] = [
    ['Model (Model screen)', modelTitle(M), null],
    ['Angle of attack (by hand)', `${fmt(M.aoa, 1)} °`, ['aoa', '°', -20, 25, 1]],
    [M.kind === 'airfoil' ? 'Reference area A = c · b' : 'Reference area A', `${fmt(M.area ?? 0, 4)} m²`, null],
    [M.kind === 'airfoil' ? 'Chord c (reference length)' : 'Reference length c', `${fmt(M.chord, 3)} m`, null],
    ...(M.kind === 'airfoil'
      ? ([
          ['Span b', `${fmt(M.span, 3)} m`, null],
          ['Rod from the leading edge', `${fmt(M.pivot, 4)} m`, null],
        ] as [string, string, null][])
      : []),
    [`Moment reference point behind the ${M.kind === 'airfoil' ? 'rod' : 'mount'}`, `${fmt(M.ref_offset, 4)} m`, null],
    [
      pBy ? 'Ambient pressure (typed in, used while its sensor does not report)' : 'Ambient pressure (typed in)',
      `${fmt(M.p_amb, 1)} hPa`,
      ['p_amb', 'hPa', 800, 1100, 1],
    ],
  ];
  return (
    <section className="panel">
      <div className="ph">
        <h2>Constants</h2>
        <span className="sp" />
        <span className="muted" style={{ fontSize: 13 }}>
          anyone can change
        </span>
      </div>
      <div className="pb">
        <table className="t">
          <tbody>
            {rows.map(([n, v, e]) => (
              <tr key={n}>
                <td>{n}</td>
                <td className="r num">{v}</td>
                <td className="r">
                  {e ? (
                    <button
                      className="btn sm"
                      aria-label={`Change ${n}`}
                      onClick={() => keypad({ title: n, unit: e[1], value: M[e[0]], min: e[2], max: e[3], dig: e[4], onOk: (x) => patch({ [e[0]]: x }) })}
                    >
                      <Icon name="edit" />
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <h3 style={{ margin: '14px 0 6px', fontSize: 15 }}>Measured by a sensor</h3>
        <div className="sensors">
          <span>Ambient pressure</span>
          <div className="pick">
            <SensorChoice what="p_amb" label="Ambient pressure" none="Typed in (above)" />
            <span className="num">{pBy ? (pNow !== null ? `${fmt(pNow, 1)} hPa` : 'not reporting: typed-in value used') : ''}</span>
          </div>
          <span>Humidity</span>
          <div className="pick">
            <SensorChoice what="humidity" label="Humidity" none="Not measured (dry air)" />
            <span className="num">{rhBy ? (rhNow !== null ? `${fmt(rhNow, 0)} %` : 'not reporting: dry air used') : ''}</span>
          </div>
          <span>Model angle</span>
          <div className="pick">
            <SensorChoice what="aoa" label="Model angle" none="Not measured" />
            <span className="muted">{M.measured_by?.aoa ? 'shown beside the AoA on the Tunnel screen' : ''}</span>
          </div>
        </div>
        <p className="muted" style={{ fontSize: 13, margin: '8px 0 0' }}>
          The air density uses the measured pressure and humidity while their sensors report (a BME280, for example).
          Constants are saved with every run and can be used in formulas as{' '}
          {Object.entries(CONST_UNITS).map(([k, u], i, all) => (
            <span key={k}>
              <span className="mono">{k}</span> ({u}){i < all.length - 2 ? ', ' : i === all.length - 2 ? ' and ' : '.'}
            </span>
          ))}
        </p>
      </div>
    </section>
  );
}

const NEW_FORMULA: FormulaRow = { key: '', label: 'q / (0.5 · ρ)', unit: 'm²/s²', expression: 'q / (0.5 * rho)', digits: 3 };

function FormulaDialog({ close, row, names, onSaved }: { close: Close; row: FormulaRow | null; names: string[]; onSaved: () => void }) {
  const isNew = !row;
  const start = row ?? NEW_FORMULA;
  const [key, setKey] = useState(start.key);
  const [label, setLabel] = useState(start.label);
  const [unit, setUnit] = useState(start.unit);
  const [expr, setExpr] = useState(start.expression);
  const [digits, setDigits] = useState(start.digits);
  const dismiss = useDismiss(close);
  const changed = key !== start.key || label !== start.label || unit !== start.unit || expr !== start.expression || digits !== start.digits;
  const [res, setRes] = useState<FormulaTestResult | null>(null);

  useEffect(() => {
    let alive = true;
    const run = () =>
      api
        .post('/api/formulas/test', { body: { key: key || 'test', expression: expr } })
        .then((r) => alive && setRes(r))
        .catch((e: unknown) => alive && setRes({ ok: false, error: errorMessage(e) }));
    const tm = window.setTimeout(run, 250);
    const iv = window.setInterval(run, 2000);
    return () => {
      alive = false;
      window.clearTimeout(tm);
      window.clearInterval(iv);
    };
  }, [expr, key]);

  const save = () =>
    adminAction(async () => {
      const k = key.trim();
      await api.put('/api/formulas/{key}', { path: { key: k }, body: { label, unit, expression: expr, digits } });
      close();
      onSaved();
      toast('Formula saved');
    }, 'Changing formula channels needs the admin PIN.');

  const del = () =>
    confirmDialog(`Delete ${row?.label}`, 'The channel is no longer computed. Recorded values stay in the history.', 'Delete', () =>
      adminAction(async () => {
        await api.delete('/api/formulas/{key}', { path: { key: row!.key } });
        close();
        onSaved();
        toast('Formula channel deleted');
      }),
    'danger');

  const channels = useLive((s) => s.channels);
  const shown = names.filter((n) => !n.includes('.') || n.startsWith('pitot') || n.startsWith('balance'));
  // formulas compute in the stored units (SI, p_amb in hPa), whatever the display settings
  const unitOf = (n: string) => CONST_UNITS[n] ?? channels[n]?.unit ?? '';
  return (
    <Modal
      title={isNew ? 'New formula channel' : `Edit ${row.label}`}
      close={close}
      unsaved={changed ? (isNew ? 'Discard the new formula channel?' : `Discard your changes to ${row.label}?`) : null}
      footer={
        <>
          {!isNew ? (
            <button className="btn danger" onClick={del}>
              Delete
            </button>
          ) : null}
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          <button className="btn pri" onClick={save} disabled={!key.trim() || !label.trim() || !expr.trim()}>
            Save
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="grid2">
          <div className="field">
            <label className="label" htmlFor="f-name">
              Name
            </label>
            <input id="f-name" value={label} onChange={(e) => setLabel(e.target.value)} />
          </div>
          <div className="field">
            <label className="label" htmlFor="f-unit">
              Unit
            </label>
            <input id="f-unit" value={unit} onChange={(e) => setUnit(e.target.value)} />
          </div>
          {isNew ? (
            <div className="field">
              <label className="label" htmlFor="f-key">
                Key (used in formulas and the CSV)
              </label>
              <input id="f-key" className="mono" value={key} placeholder="e.g. q_ratio" onChange={(e) => setKey(e.target.value.replace(/[^A-Za-z0-9_]/g, ''))} />
            </div>
          ) : null}
          <div className="field">
            <label className="label" htmlFor="f-dig">
              Decimals shown
            </label>
            <select id="f-dig" value={digits} onChange={(e) => setDigits(Number(e.target.value))}>
              {[0, 1, 2, 3, 4, 5, 6].map((d) => (
                <option key={d}>{d}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <label className="label" htmlFor="f-expr">
            Formula
          </label>
          <input id="f-expr" className="mono" value={expr} onChange={(e) => setExpr(e.target.value)} spellCheck={false} data-keyboard="formula" />
        </div>
        <div className="muted" style={{ fontSize: 14 }}>
          Names you can use, with their units:{' '}
          {shown.map((x, i) => (
            <span key={x}>
              <span className="mono">{x}</span>
              {unitOf(x) ? ` (${unitOf(x)})` : ''}
              {i < shown.length - 1 ? ', ' : ''}
            </span>
          ))}
          . Functions: sqrt, abs, min, max, sin, cos, tan, exp, log, atan2, radians, degrees, and the constant pi. The functions sin, cos and tan take radians:
          write <span className="mono">sin(radians(aoa))</span>.
        </div>
        <div className="note" role="status">
          {!res ? (
            'Testing…'
          ) : res.ok ? (
            <>
              Current value: <b className="num">{fmt(res.value, digits + 1)}</b> {unit}
              {res.value === null ? <span className="muted"> (no current data for an input, or no flow)</span> : null}
            </>
          ) : (
            <span className="err-text">{res.error}</span>
          )}
        </div>
      </div>
    </Modal>
  );
}
