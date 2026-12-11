/* UI WebSocket: connect, reconnect with backoff, dispatch messages into the store and the
   series buffers, keep the plot subscriptions. */
import { marksAfterReconnect } from '../chart/marks';
import { api } from '../api/client';
import { refreshBalance, refreshBalanceSoon, setBalance } from '../lib/balance';
import type { BalanceInfo, Job } from '../api/models';
import type { ClientMsg, ServerMsg } from '../api/ws';
import { emitEvent, live, noteStop, powerButtonState, setChannels, setConn, setLive, type PowerButtonMsg } from './live';
import { seriesStore } from './series';

const BACKOFF_MS = [500, 1000, 2000, 4000, 8000];
/** The server sends a state frame 10 times a second. Without any message for this long the link
    is stuck (a socket can stay open while nothing arrives): reconnect rather than show frozen
    values as live. */
const STALL_MS = 3000;

class Connection {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: number | undefined;
  private pingTimer: number | undefined;
  private subs: string[] = [];
  private started = false;
  private channelTimer = 0;
  private version: string | null = null;
  private lastMsg = 0;
  private lastTick = 0;
  private stallTimer: number | undefined;

  start(): void {
    if (this.started) return;
    this.started = true;
    this.connect();
    this.pingTimer = window.setInterval(() => this.send({ t: 'ping' }), 10_000);
    this.stallTimer = window.setInterval(() => {
      const now = Date.now();
      // This check itself came late (the page was busy, or asleep): messages that arrived
      // meanwhile may still be queued behind it, so it cannot tell a stall. Start counting anew.
      if (now - this.lastTick > 2000) this.lastMsg = now;
      this.lastTick = now;
      if (this.ws?.readyState === WebSocket.OPEN && now - this.lastMsg > STALL_MS && document.visibilityState === 'visible') {
        setConn('closed');
        this.reconnectNow();
      }
    }, 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && (!this.ws || this.ws.readyState > 1)) this.reconnectNow();
    });
  }

  stop(): void {
    this.started = false;
    window.clearTimeout(this.timer);
    window.clearInterval(this.pingTimer);
    window.clearInterval(this.stallTimer);
    this.ws?.close();
  }

  /** Reconnect at once, e.g. after admin unlock so the server sees the new session cookie. */
  reconnectNow(): void {
    window.clearTimeout(this.timer);
    const old = this.ws;
    this.ws = null;
    if (old) {
      old.onclose = null;
      old.close();
      // As on any lost connection: close the live blocks, so samples missed while reconnecting
      // count as uncovered and are fetched from history.
      seriesStore.connectionLost();
    }
    this.attempt = 0;
    this.connect();
  }

  send(msg: ClientMsg): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  setSubscriptions(keys: string[]): void {
    this.subs = keys;
    this.send({ t: 'subscribe', channels: keys });
  }

  private connect(): void {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/ui/ws`);
    this.ws = ws;
    if (live().conn !== 'open') setConn('connecting');
    ws.onopen = () => {
      this.attempt = 0;
      this.lastMsg = Date.now();
    };
    ws.onmessage = (ev) => {
      this.lastMsg = Date.now();
      let msg: ServerMsg;
      try {
        msg = JSON.parse(ev.data as string) as ServerMsg;
      } catch {
        return;
      }
      this.onMessage(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      setConn('closed');
      seriesStore.connectionLost();
      if (!this.started) return;
      const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
      this.attempt++;
      this.timer = window.setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => ws.close();
  }

  private onMessage(msg: ServerMsg): void {
    switch (msg.t) {
      case 'snapshot': {
        // The backend was updated (the kiosk has no reload button): load the new frontend.
        const version = JSON.stringify(msg.version);
        if (this.version !== null && this.version !== version) {
          location.reload();
          return;
        }
        this.version = version;
        setChannels(msg.channels);
        setConn('open');
        // A (new) connection: outputs may have changed while this screen was away from it, and
        // sequence marks made meanwhile came as no event.
        setLive((s) => ({ outputsVersion: s.outputsVersion + 1 }));
        marksAfterReconnect();
        setLive({
          ready: true,
          clockOffset: msg.server_time / 1000 - Date.now(),
          mode: msg.mode,
          simulated: msg.simulated,
          pin: msg.pin,
          values: msg.values,
          control: msg.control,
          controller: msg.controller,
          nodes: msg.nodes,
          run: msg.run,
          sequence: msg.sequence,
          constants: msg.constants,
          setup: msg.setup,
          display: msg.display,
          system: msg.system,
          adminUntil: msg.admin_remaining > 0 ? Date.now() + msg.admin_remaining * 1000 : 0,
          // Jobs as the backend knows them now: one that ended with a backend restart is gone.
          jobs: Object.fromEntries(msg.jobs.map((j) => [j.id, j])),
          powerButton: powerButtonState(msg.power_button),
        });
        seriesStore.connectionOpened();
        refreshBalance(); // its state may have changed while this screen was away
        this.send({ t: 'subscribe', channels: this.subs });
        break;
      }
      case 'state': {
        const patch: Parameters<typeof setLive>[0] = {
          values: msg.values,
          control: msg.control,
          sequence: msg.sequence,
          clockOffset: msg.server_time / 1000 - Date.now(),
        };
        if (msg.nodes) {
          patch.nodes = msg.nodes;
          // a node came online or went offline: the balance's problems may change with it
          const online = (ns: { device_id: string; online: boolean }[]) => ns.filter((n) => n.online).map((n) => n.device_id).sort().join();
          if (online(msg.nodes) !== online(live().nodes)) refreshBalanceSoon();
        }
        if ('run' in msg) patch.run = msg.run ?? null;
        if (msg.system) patch.system = msg.system;
        if (msg.admin_remaining !== null && msg.admin_remaining !== undefined) {
          patch.adminUntil = msg.admin_remaining > 0 ? Date.now() + msg.admin_remaining * 1000 : 0;
        }
        setLive(patch);
        break;
      }
      case 'samples':
        seriesStore.appendLive(msg.ch);
        break;
      case 'event':
        this.onEvent(msg.kind, msg.data);
        break;
      case 'pong':
        break;
    }
  }

  private onEvent(kind: string, data: Record<string, unknown>): void {
    if (kind === 'job.update') {
      const job = data as unknown as Job;
      setLive((s) => ({ jobs: { ...s.jobs, [job.id]: job } }));
    } else if (kind === 'display.changed') {
      setLive({ display: data as never });
    } else if (kind === 'channels.changed') {
      // A channel appeared, changed (e.g. a formula's unit) or was removed: reload the metadata,
      // once for a burst of changes (a node defines several channels at a time).
      window.clearTimeout(this.channelTimer);
      this.channelTimer = window.setTimeout(() => void api.get('/api/channels').then(setChannels).catch(() => undefined), 200);
      refreshBalanceSoon(); // a cell's channel there or gone: the balance's problems change
    } else if (kind === 'clock.changed') {
      seriesStore.clockChanged();
    } else if (kind === 'pin.changed') {
      setLive({ pin: data as never });
    } else if (kind === 'constants.changed') {
      setLive({ constants: data as never });
    } else if (kind === 'power.button') {
      setLive({ powerButton: powerButtonState(data as unknown as PowerButtonMsg) });
    } else if (kind === 'balance.changed') {
      // its setup, tare or calibration (and with it whether its forces are nominal): GET /api/balance's answer
      setBalance(data as unknown as BalanceInfo);
    } else if (kind === 'setup.changed') {
      setLive({ setup: data as never });
    } else if (kind === 'controller.changed') {
      setLive({ controller: data as never });
    } else if (kind === 'motors.stopped') {
      // an alarm, STOP on another screen, the end of a sequence: a slider position not sent yet
      // here must not follow it (it counts as a STOP on this page)
      noteStop();
    } else if (kind === 'outputs.changed' || kind === 'node.config.applied' || kind === 'node.config.error') {
      // a node taking (or rejecting) its setup changes whether its motors may run (D64)
      setLive((s) => ({ outputsVersion: s.outputsVersion + 1 }));
    } else if (kind === 'run.started' || kind === 'run.ended') {
      setLive((s) => ({ runsVersion: s.runsVersion + 1 }));
      void api
        .get('/api/runs')
        .then((rs) => setLive({ run: rs.find((r) => r.t1 === null) ?? null }))
        .catch(() => undefined);
    }
    emitEvent(kind, data);
  }
}

export const connection = new Connection();

seriesStore.onSubscriptions = (keys) => connection.setSubscriptions(keys);
