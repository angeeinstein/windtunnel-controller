/* App shell (mockup wt-app.js): header with status chips, clock, admin lock and STOP;
   navigation rail (bottom bar on phones); the screens; dialogs and toasts. */
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { api, errorMessage } from './api/client';
import { Icon, type IconName } from './lib/icons';
import { fmt, time, vconv, vunit } from './lib/format';
import { useAdmin, useHashRoute, useNow } from './lib/hooks';
import { connection } from './store/connection';
import { noteStop, useLive } from './store/live';
import { lockAdmin, requireAdmin } from './ui/dialogs';
import { Overlays } from './ui/Overlays';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { toast } from './ui/overlay-store';
import { TunnelView } from './views/Tunnel';
import { DataView } from './views/Data';
import { SequencesView } from './views/Sequences';
import { ChannelsView } from './views/Channels';
import { CalibrationView } from './views/Calibration';
import { NodesView } from './views/Nodes';
import { SystemView } from './views/System';
import { uplinkName } from './ui/uplink';

type NavItem = [route: string, label: string, icon: IconName, admin?: boolean] | 'sep';
const NAV: NavItem[] = [
  ['tunnel', 'Tunnel', 'tunnel'],
  ['data', 'Data', 'data'],
  ['sequences', 'Sequences', 'seq'],
  ['channels', 'Channels', 'chan'],
  'sep',
  ['nodes', 'Nodes', 'nodes', true],
  ['system', 'System', 'system', true],
];

const VIEWS: Record<string, () => ReactElement> = {
  tunnel: TunnelView,
  data: DataView,
  sequences: SequencesView,
  channels: ChannelsView,
  calibration: CalibrationView,
  nodes: NodesView,
  system: SystemView,
};

/** Screens opened from another screen rather than from the navigation: they show a back link
    to it, and its navigation item stays marked. */
const PARENT: Record<string, [route: string, label: string]> = {
  calibration: ['system', 'System'],
};

export function stopAll(): void {
  noteStop();
  connection.send({ t: 'stop' });
  api
    .post('/api/control/stop')
    .then(() => toast('Stopped: fan setpoint 0 V'))
    .catch((e: unknown) => toast(`STOP over the network failed: ${errorMessage(e)}`, 'err'));
}

function Header() {
  const admin = useAdmin();
  const simulated = useLive((s) => s.simulated);
  // Dialogs keep clear of the header (--top-h), and STOP stays above their backdrop, so one
  // tap on STOP stops the fan whatever is open.
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const set = () => document.documentElement.style.setProperty('--top-h', `${Math.ceil(el.getBoundingClientRect().height)}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <header className="top" ref={ref}>
      <div className="brand">
        <Icon name="logo" />
        <div>
          Wind Tunnel<small>{simulated ? 'Demo · simulated data' : 'Control console'}</small>
        </div>
      </div>
      <Chips />
      <Clock />
      <button
        className={`lockbtn ${admin ? 'open' : ''}`}
        aria-label={admin ? 'Lock admin' : 'Admin PIN'}
        title={admin ? 'Admin unlocked: tap to lock' : 'Admin PIN'}
        onClick={() => (admin ? void lockAdmin() : requireAdmin(() => undefined, 'Unlock admin settings.'))}
      >
        <Icon name={admin ? 'unlock' : 'lock'} />
      </button>
      <button className="btn-stop" onClick={stopAll}>
        <Icon name="stop" />
        STOP
      </button>
    </header>
  );
}

function Clock() {
  const now = useNow(1000);
  const off = useLive((s) => s.clockOffset);
  return <div className="clock">{time((now + off) / 1000)}</div>;
}

const go = (r: string) => (location.hash = r);

function Chips() {
  const control = useLive((s) => s.control);
  const nodes = useLive((s) => s.nodes);
  const run = useLive((s) => s.run);
  const uplink = useLive((s) => s.system?.uplink);
  const writerError = useLive((s) => s.system?.writer_error ?? null);
  const simulated = useLive((s) => s.simulated);
  useLive((s) => s.display.vunit);
  const running = control && control.mode !== 'stopped';
  const fanTxt = !control
    ? '…'
    : control.mode === 'manual'
      ? `Fan ${fmt(control.output, 0)} % manual`
      : control.mode === 'airspeed'
        ? `Airspeed control · ${fmt(vconv(control.target), 1)} ${vunit()}`
        : 'Fan stopped';
  return (
    <div className="chips">
      <span className="chip" onClick={() => go('tunnel')}>
        <i className={`dot ${running ? 'ok' : ''}`} />
        {fanTxt}
      </span>
      {nodes.map((n) => (
        <span key={n.device_id} className="chip" onClick={() => go('nodes')}>
          <i className={`dot ${!n.adopted ? 'warn' : n.online && !n.safe_mode ? 'ok' : 'crit'}`} />
          {n.name}
          {!n.adopted ? ' · not adopted' : !n.online ? ' · offline' : n.safe_mode ? ' · safe mode' : ''}
        </span>
      ))}
      <span className="chip" onClick={() => go('data')} title={writerError ? `Samples are not being stored: ${writerError}` : undefined}>
        <i className={`dot ${writerError ? 'crit' : 'rec'}`} />
        {writerError ? 'Recording error' : run ? `Run: ${run.name}` : 'Recording'}
      </span>
      <span className="chip" onClick={() => go('system')}>
        <i className={`dot ${uplink?.state === 'internet' ? 'ok' : ''}`} />
        {uplink?.state === 'internet' ? `Internet via ${uplinkName(uplink)}` : 'No internet'}
      </span>
      {simulated ? (
        <span className="chip demo" onClick={() => go('system')} title="Demo mode: the tunnel and the nodes are simulated">
          Simulated data
        </span>
      ) : null}
    </div>
  );
}

function Nav({ cur }: { cur: string }) {
  const admin = useAdmin();
  return (
    <nav className="nav" aria-label="Screens">
      {NAV.map((n, i) =>
        n === 'sep' ? (
          <div key={i} className="sep" />
        ) : (
          <a key={n[0]} href={`#${n[0]}`} className={cur === n[0] ? 'on' : ''} aria-current={cur === n[0] ? 'page' : undefined}>
            <Icon name={n[2]} />
            {n[1]}
            {n[3] && !admin ? (
              <span className="lk">
                <Icon name="lock" />
              </span>
            ) : null}
          </a>
        ),
      )}
    </nav>
  );
}

function Banners() {
  const alarm = useLive((s) => s.control?.alarm ?? null);
  const conn = useLive((s) => s.conn);
  const ready = useLive((s) => s.ready);
  const since = useLive((s) => s.connSince);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const now = useNow(500);
  const disc = conn !== 'open' && now - since > 1500;
  // While the link is down every shown value is the last one received: the whole screen marks
  // them as old (styles: body.conn-lost), and the fan controls are disabled.
  const lost = disc && ready;
  useEffect(() => {
    document.body.classList.toggle('conn-lost', lost);
  }, [lost]);
  // A strip under the header (styles: .banner): it pushes the screen down rather than cover
  // the controls below it.
  return (
    <>
      {disc ? (
        <div className="banner disc" role="alert">
          <span className="spin" />
          <span>{ready ? 'Connection to the tunnel computer lost. The values shown are the last ones received. Reconnecting…' : 'Connecting to the tunnel computer…'}</span>
        </div>
      ) : alarm && alarm.t !== dismissed ? (
        <div className="banner" id="alarm" role="alert">
          <span>{alarm.message}</span>
          <button className="btn sm" style={{ color: '#fff', borderColor: '#fff', background: 'transparent' }} onClick={() => setDismissed(alarm.t)}>
            Dismiss
          </button>
        </div>
      ) : null}
    </>
  );
}

export function App() {
  const route = useHashRoute('tunnel');
  const ready = useLive((s) => s.ready);
  // fmt(), vconv() and vunit() read the display settings when called, so a change re-renders
  // everything below. Screens and dialogs keep their own state: what they hold is in SI units.
  useLive((s) => s.display.vunit);
  useLive((s) => s.display.decimal);
  const name = VIEWS[route] ? route : 'tunnel';
  const View = VIEWS[name];
  const parent = PARENT[name];
  return (
    <>
      <div className="app" id="app">
        <Header />
        <Banners />
        <Nav cur={parent?.[0] ?? name} />
        <main id="view">
          {ready ? (
            <ErrorBoundary key={name}>
              {parent ? (
                <a className="backlink" href={`#${parent[0]}`}>
                  <Icon name="back" />
                  {parent[1]}
                </a>
              ) : null}
              <View />
            </ErrorBoundary>
          ) : (
            <div className="page">
              <p className="muted">Connecting to the tunnel computer…</p>
            </div>
          )}
        </main>
      </div>
      <Overlays />
    </>
  );
}
