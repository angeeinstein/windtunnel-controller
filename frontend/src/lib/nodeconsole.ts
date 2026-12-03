/* What a newly flashed node's console says, as steps and plain advice (the Add node dialog).
   The node logs each stage of joining (firmware/src/app/net.cpp, link.cpp, main.cpp):
     node: windtunnel node wt-…, firmware 1.0.5 (…), partition ota_0, reset: poweron
     net: connecting to WiFi 'Home'
     net: WiFi disconnected (reason 201), retrying in 1000 ms
     net: got IP 192.168.1.176, gateway 192.168.1.1
     link: connecting to ws://192.168.100.175:80/api/nodes/ws
     link: cannot connect to 192.168.100.175:80
     cmd: welcome: not adopted (new node)
   and the chip's boot ROM tells when it waits in its download mode. ConsoleWatch reads the lines
   one at a time and keeps what they say; diagnosis() turns that into the steps and, when one
   does not move on, what is probably wrong and what to do. */

export type StepState = 'wait' | 'run' | 'ok' | 'bad';

export interface Step {
  label: string;
  state: StepState;
  detail?: string;
}

export interface Problem {
  title: string;
  text: string;
}

export interface Diagnosis {
  steps: Step[];
  problem: Problem | null;
}

/** The ESP-IDF reasons a connect attempt ends with (esp_wifi_types_generic.h), in groups. */
const NOT_FOUND = [201];
const SECURITY = [210, 211];
const PASSWORD = [2, 15, 23, 202, 204];
const WEAK = [200, 212];

function reasonText(r: number): string {
  if (NOT_FOUND.includes(r)) return 'network not found';
  if (SECURITY.includes(r)) return 'security not supported';
  if (PASSWORD.includes(r)) return 'password refused';
  if (WEAK.includes(r)) return 'signal too weak';
  if (r === 5) return 'the network is full';
  return `reason ${r}`;
}

/** Reset reasons (firmware device.cpp) of a start that followed a failure, not a restart. */
const CRASH_RESETS = ['panic', 'int_wdt', 'task_wdt', 'wdt', 'brownout', 'power_glitch', 'cpu_lockup'];

const ipv4 = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);

export class ConsoleWatch {
  lines: string[] = [];
  deviceId = '';
  firmware = '';
  boots = 0;
  crashBoots = 0; // starts after a crash, a watchdog or a brownout (not after a restart by hand)
  resetReason = '';
  download = false; // the boot ROM waits for a flasher
  notProvisioned = false;
  noToken = false;
  ssid = '';
  wifiFailures: number[] = []; // reasons since the last success
  ip = '';
  gateway = '';
  server = '';
  serverFailures = 0;
  noWelcome = false;
  welcomed = false;
  crash = false;
  /** When a line last came (ms since the page loaded), and how many there are. */
  lastLine = 0;

  /** One console line (as printed; prefixes such as the Arduino monitor's time stamp are fine). */
  feed(raw: string): void {
    const line = raw.replace(/\r/g, '').trimEnd();
    if (!line.trim()) return;
    this.lines.push(line);
    if (this.lines.length > 400) this.lines.splice(0, this.lines.length - 400);
    this.lastLine = performance.now();
    let m: RegExpExecArray | null;
    if (/waiting for download|boot:0x[0-9a-f]+ \(DOWNLOAD/i.test(line)) {
      this.download = true;
    } else if ((m = /windtunnel node (\S+), firmware (\S+) .*reset: (\w+)/.exec(line))) {
      // A (new) start of the firmware: what an earlier start found no longer counts.
      this.boots += 1;
      [, this.deviceId, this.firmware, this.resetReason] = m;
      if (CRASH_RESETS.includes(this.resetReason)) this.crashBoots += 1;
      this.deviceId = this.deviceId.replace(/,$/, '');
      this.download = false;
      this.wifiFailures = [];
      this.ip = this.gateway = '';
      this.serverFailures = 0;
      this.noWelcome = this.welcomed = this.crash = false;
    } else if (/not provisioned/.test(line)) {
      this.notProvisioned = true;
    } else if (/provisioning has no node token/.test(line)) {
      this.noToken = true;
    } else if ((m = /(?:connecting|switching) to WiFi '(.*)'/.exec(line))) {
      this.ssid = m[1];
    } else if ((m = /WiFi disconnected \(reason (-?\d+)\)/.exec(line))) {
      this.wifiFailures.push(Number(m[1]));
      this.ip = '';
    } else if ((m = /got IP (\S+), gateway (\S+)/.exec(line))) {
      [, this.ip, this.gateway] = m;
      this.wifiFailures = [];
    } else if ((m = /connecting to ws:\/\/([^/\s]+)\//.exec(line))) {
      this.server = m[1];
    } else if (/cannot connect to /.test(line)) {
      this.serverFailures += 1;
    } else if (/no welcome from the server/.test(line)) {
      this.noWelcome = true;
    } else if (/welcome: /.test(line)) {
      this.welcomed = true;
      this.serverFailures = 0;
      this.noWelcome = false;
    } else if (/Guru Meditation|abort\(\) was called|Backtrace:/.test(line)) {
      this.crash = true;
    }
  }

  /** Whether the firmware has written anything of its own yet (not only the boot ROM). */
  get started(): boolean {
    return this.boots > 0 || !!this.ssid || !!this.ip;
  }
}

/** Steps and advice. online: the server lists the node; quietS: seconds since the last line
    (or since watching began, when nothing came yet). */
export function diagnosis(w: ConsoleWatch, online: boolean, quietS: number): Diagnosis {
  const host = w.server.replace(/:80$/, '');
  const lastReason = w.wifiFailures[w.wifiFailures.length - 1];
  const wifiOk = !!w.ip || w.welcomed || online;
  const serverOk = w.welcomed || online;
  const steps: Step[] = [
    {
      label: 'Node started',
      state: w.started || online ? 'ok' : w.download ? 'bad' : 'run',
      detail: w.started
        ? [w.firmware && `firmware ${w.firmware}`, w.deviceId].filter(Boolean).join(' · ')
        : w.download
          ? 'waits in its download mode'
          : undefined,
    },
    {
      label: w.ssid ? `Joins the Wi-Fi “${w.ssid}”` : 'Joins the Wi-Fi',
      state: wifiOk ? 'ok' : !w.started ? 'wait' : w.wifiFailures.length >= 2 ? 'bad' : 'run',
      detail: w.ip
        ? `address ${w.ip}`
        : w.wifiFailures.length
          ? `${w.wifiFailures.length} ${w.wifiFailures.length === 1 ? 'try' : 'tries'}, last: ${reasonText(lastReason)}`
          : undefined,
    },
    {
      label: host ? `Reaches the server ${host}` : 'Reaches the server',
      state: serverOk ? 'ok' : !wifiOk ? 'wait' : w.noWelcome || w.serverFailures >= 2 ? 'bad' : 'run',
      detail: w.noWelcome ? 'the server did not accept it' : w.serverFailures ? `${w.serverFailures} failed ${w.serverFailures === 1 ? 'try' : 'tries'}` : undefined,
    },
    { label: 'Appears here, ready to adopt', state: online ? 'ok' : serverOk ? 'run' : 'wait' },
  ];
  return { steps, problem: online ? null : problemOf(w, quietS, host) };
}

function problemOf(w: ConsoleWatch, quietS: number, host: string): Problem | null {
  if (w.download)
    return {
      title: 'The node waits in its download mode',
      text: 'It did not start its firmware after flashing. Press its RESET (EN) button once. If it comes back here again, the BOOT button may be stuck or held.',
    };
  if (w.notProvisioned)
    return { title: 'The node has no network settings', text: 'Its settings area is empty. Flash it again from here.' };
  if (w.noToken)
    return { title: 'The node has no node key', text: 'The server will not accept it. Flash it again from here.' };
  if (w.crash || w.crashBoots >= 2)
    return {
      title: 'The node restarts again and again',
      text:
        w.resetReason === 'brownout'
          ? 'Its power drops (brownout): use another USB port or cable, or a powered hub. Long or thin cables and sensors on 5 V can cause it.'
          : 'Its firmware stops and starts over. Copy the console below and keep it: it says where it stopped. Then flash it again.',
    };
  const n = w.wifiFailures.length;
  const reason = w.wifiFailures[n - 1];
  if (!w.ip && n >= 2) {
    const name = w.ssid ? `“${w.ssid}”` : 'the network';
    if (NOT_FOUND.includes(reason))
      return {
        title: `The node cannot find ${name}`,
        text:
          'Check the exact name (upper and lower case count). The node only sees 2.4 GHz: switch 2.4 GHz on in the router, or give it its own name if it shares one with 5 GHz. Bring the node closer to the router.',
      };
    if (SECURITY.includes(reason))
      return {
        title: `${name} uses a security mode the node does not accept`,
        text: 'The node joins networks with WPA2 (or WPA2/WPA3 mixed). A network set to WPA3 only, or an enterprise network with a user name, does not work: switch the router to WPA2/WPA3.',
      };
    if (PASSWORD.includes(reason))
      return {
        title: `${name} refuses the password`,
        text: 'The node has a wrong password for it. On the tunnel, flash it again from the Pi. In a bench test, correct wt_node_wifi_psk in config/local.yml, run ./windtunnel apply and flash it again.',
      };
    if (WEAK.includes(reason))
      return { title: `The signal of ${name} is too weak`, text: 'Bring the node closer to the router or access point.' };
    if (n >= 4)
      return {
        title: `The node does not get onto ${name}`,
        text: `It tried ${n} times (last: ${reasonText(reason)}). Restart the router or access point, and check that it allows new devices (no MAC filter).`,
      };
  }
  if (w.ip && w.noWelcome)
    return {
      title: `${host || 'The server'} does not accept the node`,
      text: 'The node reached it, but its node key does not match this server (flashed by another installation?), or the address belongs to another program. Flash it again from here.',
    };
  if (w.ip && w.serverFailures >= 2) {
    const a = ipv4(w.ip);
    const b = ipv4(host);
    const otherNet = a && b && (a[1] !== b[1] || a[2] !== b[2] || a[3] !== b[3]);
    return {
      title: `The node is on the Wi-Fi but cannot reach ${host || 'the server'}`,
      text:
        (otherNet
          ? `It got ${w.ip}, the server is ${host}: they are on different networks, so a router must connect the two. `
          : '') +
        'Check that this is the address of this server (Admin → System shows it; in a bench test wt_node_server in config/local.yml), that the Wi-Fi lets its devices reach each other (not a guest network, no “client isolation”), and that no firewall blocks port 80.',
    };
  }
  if (!w.lines.length && quietS > 12)
    return {
      title: 'Nothing from the node yet',
      text: 'Press its RESET (EN) button. If nothing comes after that either, unplug it and plug it in again.',
    };
  if (w.started && !w.ip && quietS > 25)
    return { title: 'The node is quiet', text: 'It has written nothing for a while. Press its RESET (EN) button.' };
  return null;
}
