/* The pieces the channel setup dialogs share (D60): a channel's chain drawn as numbered stages,
   the live values, the source dropdowns, the appearance section and the lock note. */
import type { ReactNode } from 'react';
import type { ChannelMeta } from '../api/models';
import type { HelpTopic } from '../help/contents';
import { chanUnit, vunit } from '../lib/format';
import { useNow } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { useLive } from '../store/live';
import { requireAdmin } from '../ui/dialogs';
import { Modal } from '../ui/Modal';
import type { Close } from '../ui/overlay-store';
import { COLOURS, NAME_RULE, nameOk, optionText, shown, usesOf, WHY, type Look } from './channelSetup';

/** A channel's value now, in its display unit. */
export function LiveVal({ k, label }: { k: string | null | undefined; label?: string }) {
  useNow(500);
  const s = useLive.getState();
  const c = k ? s.channels[k] : undefined;
  return (
    <span className="cs-live" aria-label={label}>
      <span className="num">{shown(c, k ? s.values[k] : undefined)}</span>
      {c ? <small>{chanUnit(c).unit}</small> : null}
    </span>
  );
}

/** One stage of a channel's chain: source, scaling, calibration, physics, output. */
export function Stage({ n, layer, title, right, out, children }: { n: number; layer: string; title: string; right?: ReactNode; out?: boolean; children?: ReactNode }) {
  return (
    <div className={`cs-stage ${out ? 'out' : ''}`} data-n={n}>
      <div className="cs-sh">
        <span>
          <span className="cs-layer">{layer}</span> <b>{title}</b>
        </span>
        {right}
      </div>
      {children}
    </div>
  );
}

export function Rail({ children }: { children: ReactNode }) {
  return <div className="cs-rail">{children}</div>;
}

/** While locked: the fields are read-only; one tap asks for the PIN. */
export function LockNote({ admin }: { admin: boolean }) {
  if (admin) return null;
  return (
    <div className="note warn cs-locknote">
      <span>Locked: changing a channel needs the admin PIN. Its values stay open to everyone.</span>
      <button className="btn sm" onClick={() => requireAdmin(() => undefined, WHY)}>
        <Icon name="lock" />
        Unlock
      </button>
    </div>
  );
}

/** What uses these channels, as chips. */
export function UsedBy({ keys }: { keys: readonly string[] }) {
  const channels = useLive((s) => s.channels);
  const setup = useLive((s) => s.setup);
  const uses = usesOf(channels, setup);
  const all = [...new Set(keys.flatMap((k) => uses[k] ?? []))];
  return (
    <div className="cs-used">
      Used by: {all.length ? all.map((u) => <span key={u} className="cs-chip">{u}</span>) : 'nothing yet'}
    </div>
  );
}

/** A dropdown of channels; `none` adds a first choice that means "no channel". A chosen channel
    that is not there now (its node never connected since) stays shown as it is. */
export function ChannelSelect({ id, value, options, none, disabled, onChange, label }: {
  id: string;
  value: string | null;
  options: ChannelMeta[];
  none?: string;
  disabled: boolean;
  onChange: (k: string | null) => void;
  label?: string;
}) {
  const text = optionText(options);
  const missing = value !== null && !options.some((c) => c.key === value);
  return (
    <select id={id} aria-label={label} value={value ?? ''} disabled={disabled} onChange={(e) => onChange(e.target.value || null)}>
      {none !== undefined || value === null ? <option value="">{none ?? 'Choose a channel'}</option> : null}
      {missing ? <option value={value}>{value} (not available now)</option> : null}
      {options.map((c) => (
        <option key={c.key} value={c.key}>
          {text(c)}
        </option>
      ))}
    </select>
  );
}

/** The dialog every channel opens: its title, what it outputs, and the footer. */
export function SetupModal({ title, sub, close, unsaved, footer, help, children }: {
  title: string;
  sub: ReactNode;
  close: Close;
  unsaved: string | null;
  footer: ReactNode;
  /** The help article about this dialog (the ? beside its title). */
  help: HelpTopic;
  children: ReactNode;
}) {
  return (
    <Modal
      title={
        <>
          {title}
          <small className="cs-sub">{sub}</small>
        </>
      }
      close={close}
      unsaved={unsaved}
      className="cs-dlg"
      footer={footer}
      help={help}
    >
      {children}
    </Modal>
  );
}

/** Footer: Delete (when it can be deleted), Close or Cancel, Save. Locked and unchanged: Close only. */
export function SetupFooter({ admin, changed, canSave, onSave, onDelete, dismiss, saveLabel = 'Save' }: {
  admin: boolean;
  changed: boolean;
  canSave: boolean;
  onSave: () => void;
  onDelete?: () => void;
  dismiss: () => void;
  saveLabel?: string;
}) {
  if (!admin && !changed) {
    return (
      <button className="btn" onClick={dismiss}>
        Close
      </button>
    );
  }
  return (
    <>
      {onDelete ? (
        <>
          <button className="btn danger" onClick={onDelete}>
            <Icon name="trash" />
            Delete
          </button>
          <span className="sp" style={{ flex: 1 }} />
        </>
      ) : null}
      <button className="btn" onClick={dismiss}>
        {changed ? 'Cancel' : 'Close'}
      </button>
      <button className="btn pri" onClick={onSave} disabled={!changed || !canSave}>
        {saveLabel}
      </button>
    </>
  );
}

/** The appearance of channels: name, key for formulas, unit, decimals and colour. `unit` replaces
    the unit field (a scaled sensor's or a formula's own unit). */
export function LookSection({ keys, looks, set, disabled, metas, unit }: {
  keys: string[];
  looks: Record<string, Look>;
  set: (k: string, p: Partial<Look>) => void;
  disabled: boolean;
  /** the channels as they are now; missing for a new one */
  metas: Record<string, ChannelMeta | undefined>;
  unit?: (k: string) => ReactNode;
}) {
  return (
    <div className="cs-look">
      <div className="cs-sh" style={{ margin: 0 }}>
        <span>
          <span className="cs-layer">Appearance</span> <b>Label, name, unit, colour</b>
        </span>
      </div>
      {keys.map((k) => {
        const l = looks[k];
        const c = metas[k];
        const badName = l.name !== '' && !nameOk(l.name, k);
        const colours = c && !COLOURS.includes(c.color) ? [c.color, ...COLOURS] : COLOURS;
        return (
          <div key={k} className="cs-lookrow">
            <div className="field">
              <label htmlFor={`lk-${k}-label`}>Label</label>
              <input id={`lk-${k}-label`} value={l.label} maxLength={60} disabled={disabled} onChange={(e) => set(k, { label: e.target.value })} />
            </div>
            <div className={`field ${badName ? 'bad' : ''}`}>
              <label htmlFor={`lk-${k}-name`}>Name, used in formulas</label>
              <input
                id={`lk-${k}-name`}
                className="mono"
                value={l.name}
                maxLength={64}
                spellCheck={false}
                autoCapitalize="off"
                disabled={disabled}
                onChange={(e) => set(k, { name: e.target.value.replace(/\s/g, '_') })}
              />
              {badName ? <small className="hint err-text">{NAME_RULE}</small> : null}
            </div>
            {unit?.(k) ?? <UnitField c={c} value={l.show_unit} disabled={disabled} onChange={(u) => set(k, { show_unit: u })} id={`lk-${k}-unit`} />}
            <div className="field">
              <label htmlFor={`lk-${k}-dig`}>Decimals</label>
              <select id={`lk-${k}-dig`} value={l.digits} disabled={disabled} onChange={(e) => set(k, { digits: Number(e.target.value) })}>
                {[0, 1, 2, 3, 4, 5, 6].map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </div>
            <div className="cs-sw" role="radiogroup" aria-label={`Colour of ${l.label || 'the channel'}`}>
              {colours.map((v) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={v === l.color}
                  aria-label={`Colour ${v.slice(2)}`}
                  className={v === l.color ? 'sel' : ''}
                  style={{ background: `var(${v})` }}
                  disabled={disabled}
                  onClick={() => set(k, { color: v })}
                />
              ))}
              {!l.color ? <small className="faint">Chosen automatically until you pick one</small> : null}
            </div>
          </div>
        );
      })}
      <small className="cs-used">
        Label and name can change at any time: recordings, uses and formulas follow the channel by itself, and formulas show the new name.
      </small>
    </div>
  );
}

/** The unit a channel is shown in: fixed for a node's, the airspeed setting for speeds, else one
    of the same quantity. */
function UnitField({ c, value, disabled, onChange, id }: { c: ChannelMeta | undefined; value: string; disabled: boolean; onChange: (u: string) => void; id: string }) {
  if (!c) return null;
  const speed = c.unit === 'm/s';
  if (c.kind === 'node' || speed || c.show_units.length < 2) {
    return (
      <div className="field">
        <label htmlFor={id}>Unit</label>
        <input id={id} value={speed ? vunit() : c.unit || 'no unit'} disabled />
        <small className="hint faint">{c.kind === 'node' ? 'As the sensor sends it' : speed ? 'Speeds follow System → Display' : 'Fixed'}</small>
      </div>
    );
  }
  return (
    <div className="field">
      <label htmlFor={id}>Shown in</label>
      <select id={id} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {c.show_units.map((u) => (
          <option key={u} value={u}>
            {u}
          </option>
        ))}
      </select>
      <small className="hint faint">Stored in {c.unit}</small>
    </div>
  );
}
