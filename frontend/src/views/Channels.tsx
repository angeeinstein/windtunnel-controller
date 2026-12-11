/* Channels screen (D60): what the tunnel uses, every channel with its live value, what it is built
   from and what uses it, and the model constants. Tapping a channel opens its setup. */
import { useEffect, type ReactNode } from 'react';
import { api, errorMessage } from '../api/client';
import type { ChannelMeta, ChannelSetup, Constants, LoadName, NodeSummary } from '../api/models';
import { NOMINAL_TEXT, nominalChannels, useBalance } from '../lib/balance';
import { chanUnit, fmt } from '../lib/format';
import { useAdmin, useLoad, useNow } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { modelTitle } from '../lib/model';
import { useAoa } from '../lib/outputs';
import { onEvent, setLive, useLive } from '../store/live';
import { adminAction, keypad, requireAdmin } from '../ui/dialogs';
import { toast } from '../ui/overlay-store';
import { ChannelSelect } from './ChannelParts';
import { openBalanceSetup, openChannel, openNewChannel } from './channelOpen';
import { builtinOf, CONSTANT_UNITS, putRole, roleOptions, sensorText, shown, usesOf, type Role } from './channelSetup';
import { HelpButton } from '../ui/HelpButton';

const GROUPS: [title: string, sub: string, kinds: string[]][] = [
  ['Measured and computed', 'what the screens, the fan controller and the recordings use', ['derived', 'scaled', 'formula']],
  ['Fan controller', 'set by the controller', ['system']],
  ['From the nodes', 'as the sensors send them; set up on the Nodes screen', ['node']],
];

const ROLE_WHY = 'Choosing what the tunnel uses needs the admin PIN.';

export function ChannelsView() {
  const channels = useLive((s) => s.channels);
  const order = useLive((s) => s.channelOrder);
  const setup = useLive((s) => s.setup);
  const nodes = useLive((s) => s.nodes);
  const [formulas, reloadFormulas] = useLoad(() => api.get('/api/formulas'));
  useEffect(() => onEvent('channels.changed', reloadFormulas), [reloadFormulas]);
  useNow(500);
  const values = useLive.getState().values;
  const balance = useBalance((s) => s.info);
  const uses = usesOf(channels, setup);
  // Its calibration was made with another sensor than the one chosen now.
  const recalibrate = (k: string) => {
    const b = builtinOf(k);
    return (b === 'airspeed' && !!setup?.recalibrate?.airspeed) || (b === 'balance' && !!balance?.calibration_mismatch);
  };
  const unitError = new Set((formulas?.formulas ?? []).filter((f) => f.unit_error).map((f) => f.key));

  return (
    <div className="page">
      <div className="page-h">
        <div>
          <div className="ttl">
            <h1>Channels</h1>
            <HelpButton topic="channels/channels" about="the Channels screen" />
          </div>
          <p>Every value: what the nodes measure, how it is turned into a physical value, and what the tunnel uses. Tap a channel to see and change how it is built.</p>
        </div>
        <span className="sp" />
        <button className="btn pri" onClick={openNewChannel}>
          <Icon name="plus" />
          New channel
        </button>
      </div>
      <UsesPanel />
      <section className="panel">
        <div className="ph">
          <h2>All channels</h2>
          <span className="sp" />
          <span className="faint cs-hint">From the bottom up: what the nodes send, scaled to a unit, worked out from it.</span>
        </div>
        <div className="tw">
          <table className="t cs-list">
            <thead>
              <tr>
                <th>Channel</th>
                <th className="r">Now</th>
                <th>Unit</th>
                <th className="wide-only">Built from</th>
                <th className="wide-only">Used by</th>
              </tr>
            </thead>
            {GROUPS.map(([title, sub, kinds]) => {
              const keys = order.filter((k) => channels[k] && kinds.includes(channels[k].kind));
              if (!keys.length) return null;
              return (
                <tbody key={title}>
                  <tr className="cs-grp">
                    <td colSpan={5}>
                      {title}
                      <span>{sub}</span>
                    </td>
                  </tr>
                  {keys.map((k) => {
                    const c = channels[k];
                    return (
                      <tr
                        key={k}
                        className="cs-click"
                        tabIndex={0}
                        onClick={() => openChannel(k)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openChannel(k);
                          }
                        }}
                      >
                        <td>
                          <div className="cs-nm">
                            <span className="cs-dot" style={{ background: `var(${c.color || '--faint'})` }} />
                            {c.label}
                            {unitError.has(k) ? <span className="pill crit">not computed</span> : null}
                            {recalibrate(k) ? (
                              <span className="pill warn">calibrate again</span>
                            ) : nominalChannels(balance).includes(k) ? (
                              <span className="pill warn" title={NOMINAL_TEXT}>
                                nominal
                              </span>
                            ) : null}
                          </div>
                          <div className="cs-key">{c.name}</div>
                        </td>
                        <td className="r num cs-now">{shown(c, values[k])}</td>
                        <td className="muted">{chanUnit(c).unit || '–'}</td>
                        <td className="wide-only cs-chain">{builtFrom(c, setup, channels, nodes)}</td>
                        <td className="wide-only">
                          {uses[k]?.length ? uses[k].map((u) => <span key={u} className="cs-chip">{u}</span>) : <span className="faint">—</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              );
            })}
          </table>
        </div>
      </section>
      <ConstantsPanel />
    </div>
  );
}

/** What a channel is made from, in a few words; the channels it uses in bold. */
function builtFrom(c: ChannelMeta, setup: ChannelSetup | null, channels: Record<string, ChannelMeta>, nodes: NodeSummary[]): ReactNode {
  const ch = (k: string | null | undefined, none: string) => (k ? <b>{channels[k]?.name ?? k}</b> : <span>{none}</span>);
  const src = setup?.sources;
  switch (c.key) {
    case 'airspeed':
      return <>{ch(src?.dp, 'no pressure chosen')} → zero → pitot curve → √(2q/ρ)</>;
    case 'q':
      return <>{ch(src?.dp, 'no pressure chosen')} → zero → pitot curve</>;
    case 'rho':
      return (
        <>
          {ch(src?.pressure, 'typed-in pressure')}, {ch(src?.temp, 'typed-in temperature')}
          {src?.humidity ? <>, {ch(src.humidity, '')} → moist air</> : ' → dry air'}
        </>
      );
    case 'tair':
      return ch(src?.temp, 'typed-in temperature');
  }
  const bal = useBalance.getState().info;
  const load = bal ? (Object.keys(bal.channels) as LoadName[]).find((l) => bal.channels[l] === c.key) : undefined;
  if (bal && load) {
    const st = bal.load_states[load];
    const scale = st === 'matrix' ? 'calibration matrix' : st === 'scales' ? 'geometry and measured cell scales' : 'geometry and rated output (nominal)';
    return `${bal.setup.cells.length} load cells → tare → ${scale} → tunnel axes${load.startsWith('M') ? ' → moved to the reference point' : ''}`;
  }
  if (c.kind === 'scaled') {
    const sc = setup?.scaled[c.key];
    return <>{ch(sc?.input, '?')} → (x − x₀) · k</>;
  }
  if (c.kind === 'formula') return <span className="mono">{c.description}</span>;
  if (c.kind === 'node') return sensorText(nodes, c);
  return c.description;
}

// ---------------------------------------------------------------- what the tunnel uses
function UsesPanel() {
  const admin = useAdmin();
  return (
    <section className="panel">
      <div className="ph">
        <h2>What the tunnel uses</h2>
        <span className="sp" />
        {admin ? (
          <span className="faint cs-hint">Each use is a channel you choose.</span>
        ) : (
          <button className="btn sm" onClick={() => requireAdmin(() => undefined, ROLE_WHY)}>
            <Icon name="lock" />
            Unlock to change
          </button>
        )}
      </div>
      <div className="cs-uses">
        <RoleRow role="airspeed" what="Airspeed the fan controller holds" admin={admin} />
        <RoleRow role="aoa" what="Model angle, measured" none="Not measured" admin={admin} />
      </div>
      <p className="cs-also">
        The forces and moments come from the{' '}
        <button className="cs-link" onClick={() => openChannel('lift')}>
          Force balance
        </button>{' '}
        (its load cells are chosen in its{' '}
        <button className="cs-link" onClick={openBalanceSetup}>
          setup
        </button>
        ), the dynamic pressure q from{' '}
        <button className="cs-link" onClick={() => openChannel('airspeed')}>
          Airspeed
        </button>
        : tap them to see how they are built.
      </p>
    </section>
  );
}

function RoleRow({ role, what, none, admin }: { role: Role; what: string; none?: string; admin: boolean }) {
  const channels = useLive((s) => s.channels);
  const order = useLive((s) => s.channelOrder);
  const value = useLive((s) => s.setup?.roles[role] ?? null);
  const v = useLive.getState().values;
  const c = value ? channels[value] : undefined;
  const set = (k: string | null) => adminAction(() => putRole(role, k).then(() => toast('Saved')), ROLE_WHY);
  return (
    <div className={`cs-use ${value || role === 'aoa' ? '' : 'missing'}`}>
      <label className="cs-what" htmlFor={`role-${role}`}>
        {what}
      </label>
      <div className="cs-userow">
        <ChannelSelect id={`role-${role}`} value={value} options={roleOptions(channels, order, role)} none={none} disabled={!admin} onChange={set} />
        <span className="cs-val num">
          {shown(c, value ? v[value] : undefined)}
          {c ? <small>{chanUnit(c).unit}</small> : null}
        </span>
      </div>
      {role === 'aoa' ? (
        <small className="faint">{value ? 'Shown beside the angle typed in, on the Tunnel screen.' : 'The angle typed in (Constants) is used; nothing measures it.'}</small>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- constants
type ConstKey = 'aoa' | 'p_amb' | 't_air';

function ConstantsPanel() {
  const M = useLive((s) => s.constants);
  const aoa = useAoa();
  const pressureSensor = useLive((s) => s.setup?.sources.pressure ?? null);
  const tempSensor = useLive((s) => s.setup?.sources.temp ?? null);
  if (!M) return null;
  const patch = (body: Partial<Pick<Constants, ConstKey>>) =>
    void api.patch('/api/constants', { body }).then(
      (c) => {
        setLive({ constants: c });
        toast('Saved');
      },
      (e: unknown) => toast(errorMessage(e), 'err'),
    );
  const airfoil = M.kind === 'airfoil';
  const tiles: [what: string, value: string, edit?: [ConstKey, string, number, number, number]][] = [
    ['Model (Model screen)', modelTitle(M)],
    [aoa.servo ? 'Angle of attack (the servo turns the model to it)' : 'Angle of attack (typed in)', `${fmt(M.aoa, 1)} °`, ['aoa', '°', aoa.min, aoa.max, 1]],
    [
      pressureSensor ? 'Ambient pressure (typed in, used while its sensor does not report)' : 'Ambient pressure (typed in)',
      `${fmt(M.p_amb, 1)} hPa`,
      ['p_amb', 'hPa', 800, 1100, 1],
    ],
    [
      tempSensor ? 'Air temperature (typed in, used while its sensor reports nothing plausible)' : 'Air temperature (typed in)',
      `${fmt(M.t_air, 1)} °C`,
      ['t_air', '°C', -30, 70, 1],
    ],
    [airfoil ? 'Reference area A = c · b' : 'Reference area A', `${fmt(M.area ?? 0, 4)} m²`],
    [airfoil ? 'Chord c (reference length)' : 'Reference length c', `${fmt(M.chord, 3)} m`],
    ...(airfoil
      ? ([
          ['Span b', `${fmt(M.span, 3)} m`],
          ['Rod from the leading edge', `${fmt(M.pivot, 4)} m`],
        ] as [string, string][])
      : []),
    [`Moment reference point behind the ${airfoil ? 'rod' : 'mount'}`, `${fmt(M.ref_offset, 4)} m`],
  ];
  return (
    <section className="panel">
      <div className="ph">
        <h2>Constants</h2>
        <span className="sp" />
        <span className="faint cs-hint">The angle, the pressure and the temperature can be changed by anyone; the model on the Model screen.</span>
      </div>
      <div className="cs-uses">
        {tiles.map(([what, value, e]) => (
          <div key={what} className="cs-use">
            <span className="cs-what">{what}</span>
            <div className="cs-userow">
              <span className="cs-val num" style={{ flex: 1 }}>
                {value}
              </span>
              {e ? (
                <button
                  className="btn sm"
                  aria-label={`Change ${what}`}
                  onClick={() => keypad({ title: what, unit: e[1], value: M[e[0]], min: e[2], max: e[3], dig: e[4], onOk: (x) => patch({ [e[0]]: x }) })}
                >
                  <Icon name="edit" />
                  Change
                </button>
              ) : null}
            </div>
          </div>
        ))}
      </div>
      <p className="cs-also">
        Constants are saved with every run and can be used in formulas as{' '}
        {Object.entries(CONSTANT_UNITS).map(([k, u], i, all) => (
          <span key={k}>
            <span className="mono">{k}</span> ({u}){i < all.length - 2 ? ', ' : i === all.length - 2 ? ' and ' : '.'}
          </span>
        ))}
      </p>
    </section>
  );
}
