/* The model library and the model editor (D50, D51). Each model the institute has is in the
   library under the number written on it; choosing one puts it in the tunnel (sets the model
   constants). Two kinds: an airfoil section (chord, span, rod position, section shape) and any
   other model (reference area, reference length, moment reference point). A model that is not
   in the library can have its own values, and can be added to the library. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { Constants, LibModel, ModelDims, ModelKind, ModelsResponse, SectionShape } from '../api/models';
import { fmt } from '../lib/format';
import { useLoad } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { KIND_NAME } from '../lib/model';
import { nacaIn, parseDat, validNaca } from '../lib/shapes';
import { onEvent, setLive, useLive } from '../store/live';
import { confirmDialog, keypad } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { ModelDrawing, ModelIcon, type Dimension } from '../ui/ModelDrawing';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';

const fail = (e: unknown) => toast(errorMessage(e), 'err');

type Dims = Pick<ModelDims, 'kind' | 'chord' | 'span' | 'pivot' | 'area' | 'ref_offset'>;

const DIM: Record<Dimension, { title: (k: ModelKind) => string; hint: string; unit: string; min: number; max: number; dig: number }> = {
  chord: {
    title: (k) => (k === 'airfoil' ? 'Chord' : 'Reference length'),
    hint: 'Airfoil: leading to trailing edge. Other model: the length C_m uses, usually the mean chord of the wing. In mm.',
    unit: 'mm',
    min: 5,
    max: 2000,
    dig: 1,
  },
  pivot: { title: () => 'Rod position', hint: 'From the leading edge to the middle of the rod the model is mounted on, in mm.', unit: 'mm', min: 0, max: 2000, dig: 1 },
  span: { title: () => 'Span', hint: 'The width of the model across the tunnel, in mm.', unit: 'mm', min: 5, max: 2000, dig: 1 },
  area: { title: () => 'Reference area', hint: 'The area C_L and C_D use, usually the wing area, in m².', unit: 'm²', min: 0.0001, max: 10, dig: 4 },
  ref_offset: {
    title: () => 'Moment reference point',
    hint: 'How far behind the mount the moment is taken, for example the centre of gravity, in mm. In front of the mount: negative (±).',
    unit: 'mm',
    min: -2000,
    max: 2000,
    dig: 1,
  },
};

/** Asks for one dimension; gives the dimensions with it changed (lengths in m). */
export function editDimension<T extends Dims>(d: Dimension, dims: T, onOk: (next: T) => void): void {
  const o = DIM[d];
  const mmUnit = o.unit === 'mm';
  keypad({
    title: o.title(dims.kind),
    unit: o.unit,
    value: mmUnit ? dims[d] * 1000 : dims[d],
    min: o.min,
    max: d === 'pivot' ? dims.chord * 1000 : o.max,
    dig: o.dig,
    hint: o.hint,
    onOk: (v) => {
      const next = { ...dims, [d]: mmUnit ? v / 1000 : v };
      if (next.kind === 'airfoil' && next.pivot > next.chord) {
        toast(`The rod (${fmt(next.pivot * 1000, 1)} mm from the leading edge) would be behind the trailing edge. Change the rod position first.`, 'err');
        return;
      }
      onOk(next);
    },
  });
}

/** Changes model constants; resolves to whether it worked (a failure is shown as a toast). */
export function setConstants(body: Partial<Constants>, msg?: string): Promise<boolean> {
  return api.patch('/api/constants', { body: body as never }).then(
    (c) => {
      setLive({ constants: c });
      if (msg) toast(msg);
      return true;
    },
    (e: unknown) => {
      fail(e);
      return false;
    },
  );
}

type Draft = Omit<LibModel, 'id'>;

function bodyOf(a: Draft) {
  return {
    tag: a.tag.trim(),
    kind: a.kind,
    name: a.name.trim(),
    shape: a.kind === 'airfoil' && 'kind' in a.shape ? a.shape : null,
    chord: a.chord,
    span: a.span,
    pivot: a.pivot,
    area: a.area,
    ref_offset: a.ref_offset,
    note: a.note,
  };
}

function saveModel(id: number | null, a: Draft): Promise<ModelsResponse> {
  const body = bodyOf(a) as never;
  return id === null ? api.post('/api/models', { body }) : api.put('/api/models/{model_id}', { path: { model_id: id }, body });
}

export const newDraft = (kind: ModelKind, tag: string): Draft =>
  kind === 'airfoil'
    ? { tag, kind, name: 'NACA 0012', shape: { kind: 'naca', code: '0012' }, chord: 0.1, span: 0.2, pivot: 0.025, area: 0, ref_offset: 0, note: '' }
    : { tag, kind, name: '', shape: {}, chord: 0.08, span: 0, pivot: 0, area: 0.03, ref_offset: 0, note: '' };

/** The library: find a model by its number or name and put it in the tunnel. */
export function openLibrary(): void {
  openOverlay((close) => <Library close={close} />);
}

function Library({ close }: { close: Close }) {
  const [lib, reload] = useLoad(() => api.get('/api/models'));
  useEffect(() => onEvent('models.changed', reload), [reload]);
  const current = useLive((s) => s.constants?.model_tag ?? '');
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (lib?.models ?? []).filter((a) => !t || a.tag.toLowerCase().startsWith(t) || a.name.toLowerCase().includes(t) || a.note.toLowerCase().includes(t));
  }, [lib, q]);
  const choose = (a: LibModel) => void setConstants({ model_tag: a.tag }, `Model ${a.tag} (${a.name}) is in the tunnel`).then((ok) => ok && close());
  const next = lib?.next_tag ?? '1';
  return (
    <Modal
      title="Which model is in the tunnel?"
      help="balance/models#choose"
      close={close}
      wide
      footer={
        <>
          <button className="btn" onClick={() => openEditor({ mode: 'new', draft: newDraft('airfoil', next) })}>
            <Icon name="plus" />
            New airfoil
          </button>
          <button className="btn" onClick={() => openEditor({ mode: 'new', draft: newDraft('other', next) })}>
            <Icon name="plus" />
            New model (not an airfoil)
          </button>
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={close}>
            Close
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="field">
          <input type="search" placeholder="Number or name, for example 7 or 2412" aria-label="Find a model" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {!lib ? (
          <p className="muted">Loading…</p>
        ) : !lib.models.length ? (
          <div className="note">
            The library is empty. Add each model you have with <b>New airfoil</b> or <b>New model (not an airfoil)</b>: give it a number, write the number on the
            model, and enter its dimensions.
          </div>
        ) : !shown.length ? (
          <p className="muted">No model matches “{q}”.</p>
        ) : (
          <div className="tw">
            <table className="t lib">
              <thead>
                <tr>
                  <th>No.</th>
                  <th className="wide-only">Shape</th>
                  <th>Name</th>
                  <th className="wide-only">Kind</th>
                  <th className="r">Size</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((a) => (
                  <tr
                    key={a.id}
                    className={a.tag === current ? 'on' : undefined}
                    onClick={() => choose(a)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        choose(a);
                      }
                    }}
                    tabIndex={0}
                    aria-label={`Put model ${a.tag}, ${a.name}, in the tunnel`}
                    style={{ cursor: 'pointer' }}
                  >
                    <td className="num">
                      <b>{a.tag}</b>
                    </td>
                    <td className="wide-only">
                      <ModelIcon m={a} />
                    </td>
                    <td>
                      {a.name}
                      {a.tag === current ? (
                        <span className="pill ok" style={{ marginLeft: 6 }}>
                          in the tunnel
                        </span>
                      ) : null}
                      {a.note ? (
                        <div className="muted" style={{ fontSize: 13 }}>
                          {a.note}
                        </div>
                      ) : null}
                    </td>
                    <td className={`kind ${a.kind} wide-only`}>{KIND_NAME[a.kind]}</td>
                    <td className="r num">{a.kind === 'airfoil' ? `${fmt(a.chord * 1000, 0)} mm chord` : `${fmt(a.area, 4)} m²`}</td>
                    <td className="r">
                      <button
                        className="iconbtn"
                        aria-label={`Edit model ${a.tag}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          openEditor({ mode: 'edit', id: a.id, draft: a });
                        }}
                      >
                        <Icon name="edit" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>
          Tap a model to put it in the tunnel. Runs keep the values they were recorded with, so changing an entry later does not change old runs.
        </p>
      </div>
    </Modal>
  );
}

/** new: a library entry to add (putInTunnel: then it is the model in the tunnel); edit: a
    library entry; own: the model in the tunnel with its own values (not in the library). */
export type EditorOpts = { mode: 'new'; draft: Draft; putInTunnel?: boolean } | { mode: 'edit'; id: number; draft: Draft } | { mode: 'own'; draft: Draft };

export function openEditor(o: EditorOpts): void {
  openOverlay((close) => <Editor close={close} o={o} />);
}

function Editor({ close, o }: { close: Close; o: EditorOpts }) {
  const start = o.draft;
  const [a, setA] = useState<Draft>(start);
  const [err, setErr] = useState('');
  const dismiss = useDismiss(close);
  const changed = JSON.stringify(a) !== JSON.stringify(start);
  const set = (p: Partial<Draft>) => {
    setA((x) => ({ ...x, ...p }));
    setErr('');
  };
  const air = a.kind === 'airfoil';
  const save = () => {
    if (!a.name.trim()) return setErr(air ? 'Give the model a name, for example NACA 2412.' : 'Give the model a name.');
    if (o.mode === 'own') {
      // Only the dimensions this kind of model has (an airfoil has no entered area, another model
      // no span or rod position).
      const dims = air
        ? { chord: a.chord, span: a.span, pivot: a.pivot, ...('kind' in a.shape ? { shape: a.shape } : {}) }
        : { chord: a.chord, area: a.area, ref_offset: a.ref_offset };
      void setConstants({ model: a.name.trim(), kind: a.kind, ...dims } as Partial<Constants>, 'Saved').then((ok) => ok && close());
      return;
    }
    saveModel(o.mode === 'edit' ? o.id : null, a).then(
      () => {
        const tag = a.tag.trim();
        toast(o.mode === 'new' ? `Model ${tag} added to the library` : `Model ${tag} saved`);
        // the constants follow by themselves (constants.changed) when the entry is the mounted model
        if (o.mode === 'new' && o.putInTunnel) void setConstants({ model_tag: tag });
        close();
      },
      (e: unknown) => setErr(errorMessage(e)),
    );
  };
  const remove = () =>
    o.mode === 'edit' &&
    confirmDialog(
      `Remove model ${start.tag}?`,
      'It is taken out of the library. Runs recorded with it keep its values. If it is in the tunnel now, its values stay as the model’s own.',
      'Remove',
      () =>
        void api.delete('/api/models/{model_id}', { path: { model_id: o.id } }).then(() => {
          void api.get('/api/constants').then((c) => setLive({ constants: c }));
          toast(`Model ${start.tag} removed from the library`);
          close();
        }, fail),
      'danger',
    );
  const title = o.mode === 'own' ? 'Model in the tunnel (own values)' : o.mode === 'new' ? (air ? 'New airfoil' : 'New model (not an airfoil)') : `Model ${start.tag}`;
  return (
    <Modal
      title={title}
      help="balance/models#add"
      close={close}
      wide
      unsaved={changed ? 'Discard your changes?' : null}
      footer={
        <>
          {o.mode === 'edit' ? (
            <button className="btn danger" onClick={remove}>
              <Icon name="trash" />
              Remove
            </button>
          ) : null}
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          <button className="btn pri" onClick={save}>
            {o.mode === 'new' ? 'Add to library' : 'Save'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="grid2">
          {o.mode === 'own' ? null : (
            <div className="field">
              <label className="label" htmlFor="md-tag">
                Number (written on the model)
              </label>
              <input id="md-tag" value={a.tag} maxLength={20} onChange={(e) => set({ tag: e.target.value })} />
            </div>
          )}
          <div className="field">
            <label className="label" htmlFor="md-name">
              Name
            </label>
            <input id="md-name" value={a.name} maxLength={120} placeholder={air ? 'NACA 2412, rough print' : 'Glider model 1:20'} onChange={(e) => set({ name: e.target.value })} />
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className={`kind ${a.kind}`}>{KIND_NAME[a.kind]}</span>
          <span className="muted" style={{ fontSize: 14 }}>
            {air
              ? 'A 2D section across the test section: area, reference length and moment point follow from chord, span and rod.'
              : 'Anything else: enter the reference values as you would for a report.'}
          </span>
        </div>
        {air ? <ShapePicker draft={a} set={set} /> : null}
        <ModelDrawing m={a} onEdit={(d) => editDimension(d, a, (n) => set(n))} />
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>
          Tap a number on the drawing to change it.
        </p>
        {o.mode === 'own' ? null : (
          <div className="field">
            <label className="label" htmlFor="md-note">
              Note
            </label>
            <input id="md-note" value={a.note} maxLength={500} placeholder="for example: 3D-printed PETG, 2026" onChange={(e) => set({ note: e.target.value })} />
          </div>
        )}
        {err ? <div className="note crit">{err}</div> : null}
      </div>
    </Modal>
  );
}

const COMMON = ['0006', '0009', '0012', '0015', '0018', '0021', '2412', '2415', '2418', '4412', '4415', '4418', '6412'];
const FIVE = ['21012', '22012', '23012', '23015', '23018', '24012', '25012'];
type Tab = 'common' | 'naca4' | 'naca5' | 'points';

function tabOf(shape: SectionShape): Tab {
  if (!('kind' in shape)) return 'common';
  if (shape.kind === 'points') return 'points';
  return shape.code.length === 5 ? 'naca5' : COMMON.includes(shape.code) ? 'common' : 'naca4';
}

/** The section shape: a common NACA section, any NACA 4-digit by its three numbers, a 5-digit
    one, or coordinates (pasted or from a file). Choosing a NACA section also names the model
    when its name is empty or a NACA name. */
function ShapePicker({ draft, set }: { draft: Draft; set: (p: Partial<Draft>) => void }) {
  const [tab, setTab] = useState<Tab>(tabOf(draft.shape));
  const shape = draft.shape;
  const code = 'kind' in shape && shape.kind === 'naca' ? shape.code : '';
  // A name that is empty or only a NACA code follows the chosen section; a name of its own stays.
  const named = !draft.name.trim() || nacaIn(draft.name) !== null;
  const pick = (c: string) => set({ shape: { kind: 'naca', code: c }, ...(named ? { name: `NACA ${c}` } : {}) });
  const four = code.length === 4 ? code : '2412';
  const step = (i: 0 | 1 | 2, d: number) => {
    let m = Number(four[0]);
    let p = Number(four[1]);
    let t = Number(four.slice(2));
    if (i === 0) m = Math.max(0, Math.min(9, m + d));
    if (i === 1) p = Math.max(1, Math.min(9, p + d));
    if (m && !p) p = 4; // camber needs a place: 40 % of the chord, the usual one
    if (i === 2) t = Math.max(4, Math.min(40, t + d));
    pick(`${m}${m ? p : 0}${String(t).padStart(2, '0')}`);
  };
  const [dat, setDat] = useState('kind' in shape && shape.kind === 'points' ? `${shape.name ?? ''}\n${shape.points.map((q) => q.join(' ')).join('\n')}` : '');
  const [datMsg, setDatMsg] = useState('');
  const file = useRef<HTMLInputElement>(null);
  // Read as typed or pasted, so what is in the box is what is saved.
  const applyDat = (text: string) => {
    setDat(text);
    if (!text.trim()) return setDatMsg('');
    const r = parseDat(text);
    if (!r) {
      setDatMsg('Not readable yet: a name line, then 8 to 400 lines of “x y” in chord fractions (0 to 1). The section stays as it was.');
      return;
    }
    setDatMsg(`${r.points.length} points read${r.name ? ` (${r.name})` : ''}: this section is used.`);
    set({ shape: { kind: 'points', name: r.name, points: r.points }, ...(named && r.name ? { name: r.name } : {}) });
  };
  return (
    <div className="field">
      <label className="label">Section shape</label>
      <div className="seg sm wrap" role="group" aria-label="Kind of section">
        {(
          [
            ['common', 'Common'],
            ['naca4', 'NACA 4-digit'],
            ['naca5', 'NACA 5-digit'],
            ['points', 'Coordinates'],
          ] as [Tab, string][]
        ).map(([k, l]) => (
          <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>
      {tab === 'common' ? (
        <div className="chipset">
          {COMMON.map((c) => (
            <button key={c} className={`chipbtn ${code === c ? 'on' : ''}`} onClick={() => pick(c)}>
              NACA {c}
            </button>
          ))}
        </div>
      ) : null}
      {tab === 'naca5' ? (
        <div className="chipset">
          {FIVE.map((c) => (
            <button key={c} className={`chipbtn ${code === c ? 'on' : ''}`} onClick={() => pick(c)}>
              NACA {c}
            </button>
          ))}
        </div>
      ) : null}
      {tab === 'naca4' ? (
        <div className="digits">
          {(
            [
              ['Max camber', `${four[0]} %`],
              ['Camber at', Number(four[0]) ? `${four[1]}0 %` : '–'],
              ['Thickness', `${Number(four.slice(2))} %`],
            ] as [string, string][]
          ).map(([l, v], i) => (
            <div key={l} className="dg">
              <small>{l}</small>
              <div className="st">
                <button aria-label={`${l} down`} disabled={i === 1 && four[0] === '0'} onClick={() => step(i as 0 | 1 | 2, -1)}>
                  −
                </button>
                <b>{v}</b>
                <button aria-label={`${l} up`} disabled={i === 1 && four[0] === '0'} onClick={() => step(i as 0 | 1 | 2, 1)}>
                  +
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {tab === 'points' ? (
        <>
          <p className="muted" style={{ margin: 0, fontSize: 14 }}>
            Coordinates in the usual .dat form: a name line, then “x y” per line, as on airfoiltools.com or in the UIUC database. Paste them or load the file (for
            example from a USB stick).
          </p>
          <textarea className="mono" rows={6} value={dat} spellCheck={false} aria-label="Coordinates" onChange={(e) => applyDat(e.target.value)} />
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button className="btn sm" onClick={() => file.current?.click()}>
              Load a file
            </button>
            <input
              ref={file}
              type="file"
              accept=".dat,.txt,text/plain"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (!f) return;
                if (f.size > 100_000) return setDatMsg('That file is too large for coordinates.');
                void f.text().then(applyDat);
              }}
            />
            <span className="muted" style={{ fontSize: 13 }}>
              {datMsg}
            </span>
          </div>
        </>
      ) : null}
      {'kind' in shape && shape.kind === 'naca' && !validNaca(shape.code) ? <div className="note warn">NACA {shape.code} cannot be drawn: a stand-in shape is shown.</div> : null}
      {!('kind' in shape) ? <div className="note">No section set yet: a stand-in (NACA 0012) is drawn. Choose the section above.</div> : null}
    </div>
  );
}
