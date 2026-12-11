/* App shell (mockup wt-app.js): header with status chips, clock, admin lock and STOP;
   navigation rail (bottom bar on phones); the screens; dialogs and toasts. */
import { lazy, Suspense, useEffect, useRef, useState, type ReactElement } from 'react';
import { api, errorMessage } from './api/client';
import { Icon, type IconName } from './lib/icons';
import { fmt, time, vconv, vunit } from './lib/format';
import { useAdmin, useHashRoute, useNow } from './lib/hooks';
import { connection } from './store/connection';
import { noteStop, useLive } from './store/live';
import { lockAdmin, requireAdmin } from './ui/dialogs';
import { Overlays } from './ui/Overlays';
import { PowerButtonQuestion } from './ui/PowerButton';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { toast } from './ui/overlay-store';
import { TunnelView } from './views/Tunnel';
import { DataView } from './views/Data';
import { SequencesView } from './views/Sequences';
import { ChannelsView } from './views/Channels';
import { CalibrationView } from './views/Calibration';
import { NodesView } from './views/Nodes';
import { ModelView } from './views/ModelView';
import { SystemView } from './views/System';
import { uplinkName } from './ui/uplink';
import { progressOf } from './lib/sequences';

// The help (articles and their renderer) is a chunk of its own, loaded when it is first opened.
const HelpView = lazy(() => import('./help/HelpView'));
function HelpScreen() {
  return (
    <Suspense fallback={<p className="muted">Loading the help…</p>}>
      <HelpView />
    </Suspense>
  );
}

type NavItem = [route: string, label: string, icon: IconName, admin?: boolean] | 'sep';
const NAV: NavItem[] = [
  ['tunnel', 'Tunnel', 'tunnel'],
  ['model', 'Model', 'model'],
  ['data', 'Data', 'data'],
  ['sequences', 'Sequences', 'seq'],
  ['channels', 'Channels', 'chan'],
  'sep',
  ['nodes', 'Nodes', 'nodes', true],
  ['system', 'System', 'system', true],
  ['help', 'Help', 'help'],
];

const VIEWS: Record<string, () => ReactElement> = {
  tunnel: TunnelView,
  model: ModelView,
  data: DataView,
  sequences: SequencesView,
  channels: ChannelsView,
  calibration: CalibrationView,
  nodes: NodesView,
  system: SystemView,
  help: HelpScreen,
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
    .then(() => toast('Stopped: fan setpoint 0 V; motors, if any, at 0 %'))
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
  const sequence = useLive((s) => s.sequence);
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
      {sequence ? (
        <span className="chip" onClick={() => go(`sequences?run=${sequence.id}`)}>
          <i className={`dot ${sequence.state === 'paused' ? 'warn' : 'rec'}`} />
          Sequence: {sequence.name} · {sequence.state === 'paused' ? 'paused' : `${Math.round(progressOf(sequence) * 100)} %`}
        </span>
      ) : null}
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
  // On phones the tab bar shows the screens before the separator, and the ones after it under
  // "More" (styles: .more-menu), so every screen stays one or two taps away without the bar
  // scrolling sideways. The rail on larger screens shows them all.
  const split = NAV.indexOf('sep');
  const extra = NAV.slice(split + 1).filter((n): n is Exclude<NavItem, 'sep'> => n !== 'sep');
  // Any change of screen closes the menu, also Back and a link from elsewhere.
  const [more, setMore] = useState(false);
  const [menuScreen, setMenuScreen] = useState(cur);
  if (menuScreen !== cur) {
    setMenuScreen(cur);
    setMore(false);
  }
  const ref = useRef<HTMLElement>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!more) return;
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setMore(false);
    };
    const key = (e: KeyboardEvent) => {
      // A dialog above the menu takes Escape for itself.
      if (e.key !== 'Escape' || document.querySelector('.scrim')) return;
      setMore(false);
      moreBtn.current?.focus(); // keyboard focus stays in the navigation
    };
    document.addEventListener('pointerdown', down);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', down);
      document.removeEventListener('keydown', key);
    };
  }, [more]);
  const link = (n: Exclude<NavItem, 'sep'>, cls: string, onClick?: () => void) => (
    <a key={n[0]} href={`#${n[0]}`} className={[cls, cur === n[0] ? 'on' : ''].filter(Boolean).join(' ') || undefined} aria-current={cur === n[0] ? 'page' : undefined} onClick={onClick}>
      <Icon name={n[2]} />
      <span className="nl">{n[1]}</span>
      {n[3] && !admin ? (
        <span className="lk" title="Needs the admin PIN">
          <Icon name="lock" />
        </span>
      ) : null}
    </a>
  );
  return (
    <nav className="nav" aria-label="Screens" ref={ref}>
      {NAV.map((n, i) => (n === 'sep' ? <div key={i} className="sep" /> : link(n, i > split ? 'extra' : '')))}
      <button
        ref={moreBtn}
        className={`more ${extra.some((n) => n[0] === cur) ? 'on' : ''}`}
        aria-expanded={more}
        onClick={() => setMore(!more)}
      >
        <Icon name="more" />
        <span className="nl">More</span>
      </button>
      {more ? (
        <div className="more-menu">
          {extra.map((n) => link(n, '', () => setMore(false)))}
        </div>
      ) : null}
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
      <PowerButtonQuestion />
    </>
  );
}
