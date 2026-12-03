/* The model in the tunnel (D50): which airfoil, and its drawing with the dimensions to tap. */
import { useEffect } from 'react';
import { api } from '../api/client';
import { useLoad } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { modelTitle } from '../lib/model';
import { onEvent, useLive } from '../store/live';
import { AirfoilDrawing, type Dimension } from '../ui/AirfoilDrawing';
import { toast } from '../ui/overlay-store';
import { errorMessage } from '../api/client';
import { editDimension, openEditor, openLibrary, saveAirfoil, setConstants } from './Airfoils';

export function ModelPanel() {
  const M = useLive((s) => s.constants);
  const [lib, reload] = useLoad(() => api.get('/api/airfoils'));
  useEffect(() => onEvent('airfoils.changed', reload), [reload]);
  if (!M) return null;
  const entry = M.airfoil ? lib?.airfoils.find((a) => a.tag === M.airfoil) : undefined;
  // A library airfoil's dimensions are changed in the library: wait until it is loaded.
  const waiting = !!M.airfoil && !entry;
  const edit = (d: Dimension) =>
    editDimension(d, M, (s) => {
      if (entry)
        saveAirfoil(entry.id, { ...entry, ...s }).then(
          () => toast(`Saved in the library (airfoil ${entry.tag})`),
          (e: unknown) => toast(errorMessage(e), 'err'),
        );
      else void setConstants(s, 'Saved');
    });
  return (
    <section className="panel">
      <div className="ph">
        <h2>Model in the tunnel</h2>
        <span className="sp" />
        <button className="btn sm pri" onClick={() => openLibrary()}>
          Choose airfoil
        </button>
      </div>
      <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <b style={{ fontSize: 18 }}>{modelTitle(M)}</b>
          {M.airfoil ? (
            <span className="pill ok">from the library</span>
          ) : (
            <>
              <span className="pill">not in the library</span>
              <button className="btn sm" onClick={() => openEditor(null, { tag: lib?.next_tag ?? '', name: M.model, chord: M.chord, span: M.span, pivot: M.pivot, note: '' }, false, true)}>
                <Icon name="plus" />
                Add to library
              </button>
              <button
                className="btn sm"
                aria-label="Change the name"
                onClick={() => openEditor(null, { tag: '', name: M.model, chord: M.chord, span: M.span, pivot: M.pivot, note: '' }, true)}
              >
                <Icon name="edit" />
                Name
              </button>
            </>
          )}
        </div>
        <AirfoilDrawing name={M.model} chord={M.chord} span={M.span} pivot={M.pivot} onEdit={waiting ? undefined : edit} />
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>
          {waiting ? 'Loading the library… ' : 'Tap a number to change it. '}
          {entry
            ? `Changes are saved in the library for airfoil ${entry.tag}${entry.note ? ` (${entry.note})` : ''}.`
            : 'The shape is drawn from a NACA 4-digit name (for example NACA 2412); other names show a stand-in shape.'}{' '}
          Lift, drag and the moment about the quarter chord use these values.
        </p>
      </div>
    </section>
  );
}

