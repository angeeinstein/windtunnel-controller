/* The model in the tunnel and the airfoil library (D50). Each airfoil the institute has is in the
   library under the number written on it: choosing it sets name, chord, span and rod position.
   A model that is not in the library gets its own values, and can be added to the library. */
import { useEffect, useMemo, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { Airfoil, AirfoilsResponse, Constants } from '../api/models';
import { fmt } from '../lib/format';
import { useLoad } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { onEvent, setLive, useLive } from '../store/live';
import { AirfoilDrawing, type Dimension } from '../ui/AirfoilDrawing';
import { confirmDialog, keypad } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';

const fail = (e: unknown) => toast(errorMessage(e), 'err');

const DIM: Record<Dimension, { title: string; hint: string }> = {
  chord: { title: 'Chord', hint: 'From the leading edge to the trailing edge, in mm.' },
  pivot: { title: 'Rod position', hint: 'From the leading edge to the middle of the rod the model is mounted on, in mm.' },
  span: { title: 'Span', hint: 'The width of the model across the tunnel, in mm.' },
};

type Shape = Pick<Airfoil, 'chord' | 'span' | 'pivot'>;

/** Asks for one dimension in mm; gives the shape with it changed (in m). */
export function editDimension(d: Dimension, shape: Shape, onOk: (s: Shape) => void): void {
  const max = d === 'pivot' ? shape.chord * 1000 : 1000;
  keypad({
    title: DIM[d].title,
    unit: 'mm',
    value: shape[d] * 1000,
    min: d === 'pivot' ? 0 : 10,
    max,
    dig: 1,
    hint: DIM[d].hint,
    onOk: (v) => {
      const next = { chord: shape.chord, span: shape.span, pivot: shape.pivot, [d]: v / 1000 };
      if (next.pivot > next.chord) {
        toast(`The rod (${fmt(next.pivot * 1000, 1)} mm from the leading edge) would be behind the trailing edge. Change the rod position first.`, 'err');
        return;
      }
      onOk(next);
    },
  });
}

/** Changes model constants; resolves to whether it worked (a failure is shown as a toast). */
export function setConstants(body: Partial<Constants>, msg?: string): Promise<boolean> {
  return api.patch('/api/constants', { body }).then(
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

export function saveAirfoil(id: number | null, a: Omit<Airfoil, 'id'>): Promise<AirfoilsResponse> {
  const body = { tag: a.tag, name: a.name, chord: a.chord, span: a.span, pivot: a.pivot, note: a.note };
  return (id === null ? api.post('/api/airfoils', { body }) : api.put('/api/airfoils/{airfoil_id}', { path: { airfoil_id: id }, body })).then((r) => {
    void api.get('/api/constants').then((c) => setLive({ constants: c }));
    return r;
  });
}

/** The library: find an airfoil by its number or name and put it in the tunnel. */
export function openLibrary(): void {
  openOverlay((close) => <Library close={close} />);
}

function Library({ close }: { close: Close }) {
  const [lib, reload] = useLoad(() => api.get('/api/airfoils'));
  useEffect(() => onEvent('airfoils.changed', reload), [reload]);
  const current = useLive((s) => s.constants?.airfoil ?? '');
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (lib?.airfoils ?? []).filter((a) => !t || a.tag.toLowerCase() === t || a.tag.toLowerCase().startsWith(t) || a.name.toLowerCase().includes(t) || a.note.toLowerCase().includes(t));
  }, [lib, q]);
  const choose = (a: Airfoil) =>
    void setConstants({ airfoil: a.tag }, `Airfoil ${a.tag} (${a.name}) is in the tunnel`).then((ok) => ok && close());
  return (
    <Modal
      title="Which airfoil is in the tunnel?"
      close={close}
      wide
      footer={
        <>
          <button className="btn" onClick={() => openEditor(null, { tag: lib?.next_tag ?? '1', name: '', chord: 0.1, span: 0.2, pivot: 0.025, note: '' })}>
            <Icon name="plus" />
            New airfoil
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
          <input type="search" placeholder="Number or name, for example 7 or 2412" aria-label="Find an airfoil" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {!lib ? (
          <p className="muted">Loading…</p>
        ) : !lib.airfoils.length ? (
          <div className="note">
            The library is empty. Add each airfoil you have with <b>New airfoil</b>: give it a number, write the number on the airfoil, and measure chord, span and
            where the rod sits.
          </div>
        ) : !shown.length ? (
          <p className="muted">No airfoil matches “{q}”.</p>
        ) : (
          <div className="tw">
            <table className="t lib">
              <thead>
                <tr>
                  <th>No.</th>
                  <th>Name</th>
                  <th className="r">Chord [mm]</th>
                  <th className="r">Rod [mm]</th>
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
                    aria-label={`Put airfoil ${a.tag}, ${a.name}, in the tunnel`}
                    style={{ cursor: 'pointer' }}
                  >
                    <td className="num">
                      <b>{a.tag}</b>
                    </td>
                    <td>
                      {a.name}
                      {a.tag === current ? <span className="pill ok" style={{ marginLeft: 6 }}>in the tunnel</span> : null}
                      {a.note ? <div className="muted" style={{ fontSize: 13 }}>{a.note}</div> : null}
                    </td>
                    <td className="r num">{fmt(a.chord * 1000, 0)}</td>
                    <td className="r num">{fmt(a.pivot * 1000, 1)}</td>
                    <td className="r">
                      <button
                        className="iconbtn"
                        aria-label={`Edit airfoil ${a.tag}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          openEditor(a.id, a);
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
          Tap an airfoil to put it in the tunnel. Runs keep the values they were recorded with, so changing an entry later does not change old runs.
        </p>
      </div>
    </Modal>
  );
}

/** Edit a library airfoil (id), add a new one (id null; with putInTunnel it is then the model in
    the tunnel), or with nameOnly rename the model in the tunnel without adding it to the library. */
export function openEditor(id: number | null, start: Omit<Airfoil, 'id'>, nameOnly = false, putInTunnel = false): void {
  openOverlay((close) => <Editor close={close} id={id} start={start} nameOnly={nameOnly} putInTunnel={putInTunnel} />);
}

function Editor({ close, id, start, nameOnly, putInTunnel }: { close: Close; id: number | null; start: Omit<Airfoil, 'id'>; nameOnly: boolean; putInTunnel: boolean }) {
  const [a, setA] = useState(start);
  const [err, setErr] = useState('');
  const dismiss = useDismiss(close);
  const changed = (Object.keys(start) as (keyof typeof start)[]).some((k) => a[k] !== start[k]);
  const set = (p: Partial<typeof a>) => {
    setA((x) => ({ ...x, ...p }));
    setErr('');
  };
  const save = () => {
    if (nameOnly) {
      if (!a.name.trim()) return setErr('Give the model a name.');
      void setConstants({ model: a.name.trim() }, 'Saved').then((ok) => ok && close());
      return;
    }
    saveAirfoil(id, a).then(
      () => {
        const tag = a.tag.trim();
        toast(id === null ? `Airfoil ${tag} added to the library` : `Airfoil ${tag} saved`);
        if (putInTunnel) void setConstants({ airfoil: tag });
        close();
      },
      (e: unknown) => setErr(errorMessage(e)),
    );
  };
  const remove = () =>
    confirmDialog(
      `Remove airfoil ${start.tag}?`,
      'It is taken out of the library. Runs recorded with it keep its values. If it is in the tunnel now, its values stay as the model’s own.',
      'Remove',
      () =>
        void api.delete('/api/airfoils/{airfoil_id}', { path: { airfoil_id: id! } }).then(() => {
          void api.get('/api/constants').then((c) => setLive({ constants: c }));
          toast(`Airfoil ${start.tag} removed from the library`);
          close();
        }, fail),
      'danger',
    );
  return (
    <Modal
      title={nameOnly ? 'Name of the model' : id === null ? 'New airfoil' : `Airfoil ${start.tag}`}
      close={close}
      wide={!nameOnly}
      unsaved={changed ? 'Discard your changes?' : null}
      footer={
        <>
          {id !== null ? (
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
            {id === null && !nameOnly ? 'Add to library' : 'Save'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="grid2">
          {nameOnly ? null : (
            <div className="field">
              <label className="label" htmlFor="af-tag">
                Number (written on the airfoil)
              </label>
              <input id="af-tag" value={a.tag} maxLength={20} onChange={(e) => set({ tag: e.target.value })} />
            </div>
          )}
          <div className="field">
            <label className="label" htmlFor="af-name">
              Name
            </label>
            <input id="af-name" value={a.name} maxLength={120} placeholder="NACA 2412" onChange={(e) => set({ name: e.target.value })} />
          </div>
        </div>
        {nameOnly ? null : (
          <>
            <AirfoilDrawing name={a.name || 'NACA 0012'} chord={a.chord} span={a.span} pivot={a.pivot} onEdit={(d) => editDimension(d, a, (s) => set(s))} />
            <p className="muted" style={{ fontSize: 13, margin: 0 }}>
              Tap a number to enter what you measured. A NACA 4-digit name draws that shape.
            </p>
            <div className="field">
              <label className="label" htmlFor="af-note">
                Note
              </label>
              <input id="af-note" value={a.note} maxLength={500} placeholder="for example: 3D-printed PETG, 2026" onChange={(e) => set({ note: e.target.value })} />
            </div>
          </>
        )}
        {err ? <div className="note crit">{err}</div> : null}
      </div>
    </Modal>
  );
}
