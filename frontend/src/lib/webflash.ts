/* Flashing a node plugged into this computer, from the browser (Web Serial, D54). Espressif's
   esptool-js does what the Pi's esptool does: it finds out which chip the board has, then writes
   that chip's build, the node's settings area cleared, and the provisioning image the Pi makes for
   it (network, server, node key), checks each image (MD5) and restarts the board. At 460800 baud,
   and once more at 115200 if that fails (CH340 adapters, long cables), like the Pi. Only on a
   secure page (https:// or localhost) in Chrome or Edge on a computer: phones and Firefox have no
   Web Serial. Afterwards BrowserConsole reads the node's console, so the Add node dialog can show
   how it joins the network (lib/nodeconsole.ts). */
import type { Transport as EspTransport } from 'esptool-js';
import { api, ApiError } from '../api/client';

/** Whether this browser can flash from here, and if not why ("" = it can). */
export function webSerialProblem(): string {
  // First: on http:// Chrome hides Web Serial altogether, so the browser cannot be judged there.
  if (!window.isSecureContext) return 'Flashing from this computer needs the https:// address of this page (Chrome or Edge).';
  if (!('serial' in navigator)) return 'This browser cannot reach USB serial ports: use Chrome or Edge on a computer.';
  return '';
}

export interface FlashProgress {
  line: (text: string) => void;
  percent: (p: number) => void;
}

/** esptool's chip name (ESP32-S3) → the firmware's (esp32s3), as the Pi's agent does it. */
const chipKey = (name: string) => name.toLowerCase().replace(/-/g, '');
const BAUDS = [460800, 115200];

/** A board that cannot be a node: trying again would not help. */
class Unsupported extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Espressif's USB vendor id: a board on the chip's own USB (S2, and the USB-Serial-JTAG of
    S3/C3/C5/C6), which leaves the bus while it restarts. Others have a USB-serial adapter. */
const ESPRESSIF_USB = 0x303a;

/** Restarts the board into its firmware, as Espressif's esptool does: IO0 released (DTR), then
    EN pulled low (RTS) and released. esptool-js 0.7.1's own hard reset only releases RTS, which
    leaves a board whose RTS was already released in the flasher until its button is pressed. */
async function restart(transport: EspTransport, nativeUsb: boolean): Promise<void> {
  await transport.setDTR(false);
  await transport.setRTS(true);
  await sleep(nativeUsb ? 200 : 100);
  await transport.setRTS(false);
  if (nativeUsb) await sleep(200);
}

/** The board just flashed, for BrowserConsole: its port (closed), and the other ports this page
    could use just before it was restarted (a board on its own USB comes back as a new one). */
export interface FlashedBoard {
  port: SerialPort;
  others: SerialPort[];
}

/** Asks for the port (the browser shows its list: this must come first, while the click still
    counts), flashes, restarts the board, and returns it for BrowserConsole. Throws
    with a plain message when something fails; an expired admin PIN comes back as the server's
    ApiError, so the caller can ask for it again. */
export async function flashFromBrowser(nodeName: string, p: FlashProgress): Promise<FlashedBoard> {
  let port: SerialPort;
  try {
    port = await navigator.serial.requestPort();
  } catch (e) {
    throw new Error('No port chosen. Plug the ESP32 in with a data cable and choose its port.', { cause: e });
  }
  const [{ ESPLoader, Transport }, { default: SparkMD5 }] = await Promise.all([import('esptool-js'), import('spark-md5')]);
  const nativeUsb = port.getInfo().usbVendorId === ESPRESSIF_USB;
  let fileArray: { address: number; data: Uint8Array }[] | null = null;
  let version = '';
  for (const [n, baudrate] of BAUDS.entries()) {
    const transport = new Transport(port, false);
    const loader = new ESPLoader({
      transport,
      baudrate,
      terminal: { clean: () => undefined, writeLine: (t) => p.line(t), write: (t) => p.line(t) },
    });
    let connected = false;
    try {
      p.line(n ? `Trying again at ${baudrate} baud…` : 'Connecting…');
      try {
        await loader.main();
      } catch (e) {
        throw new Error(`The ESP32 does not answer (${String(e)}). Check the cable; if it still does not answer, hold BOOT while it connects.`, {
          cause: e,
        });
      }
      connected = true;
      const name = loader.chip.CHIP_NAME;
      const chip = chipKey(name);
      p.line(`Found an ${name}.`);
      if (!/^esp32[a-z0-9]{0,4}$/.test(chip)) throw new Unsupported(`The ${name} is not supported: nodes are ESP32 boards with Wi-Fi.`);
      if (!fileArray) {
        const r = await api.post('/api/nodes/flash-images', { body: { chip, name: nodeName } });
        fileArray = r.images.map((i) => ({ address: i.offset, data: Uint8Array.from(atob(i.data), (ch) => ch.charCodeAt(0)) }));
        version = r.version;
      }
      const files = fileArray;
      const total = files.reduce((a, f) => a + f.data.length, 0);
      const before = files.map((_, i) => files.slice(0, i).reduce((a, f) => a + f.data.length, 0));
      p.line(`Writing firmware ${version} and the network settings…`);
      await loader.writeFlash({
        fileArray: files,
        flashMode: 'keep',
        flashFreq: 'keep',
        flashSize: 'keep',
        eraseAll: false,
        compress: true,
        // written and size count the compressed bytes of image i: its share of the uncompressed whole
        reportProgress: (i, written, size) => p.percent(((before[i] + (size ? written / size : 1) * files[i].data.length) / total) * 100),
        // each image is read back as an MD5 and compared, as the Pi's esptool does
        calculateMD5Hash: (image) => SparkMD5.ArrayBuffer.hash(image.slice().buffer),
      });
      p.line('Done. Restarting the node…');
      const others = (await navigator.serial.getPorts()).filter((q) => q !== port);
      // Written and checked: a board on its own USB may leave the bus halfway through its restart.
      await restart(transport, nativeUsb).catch(() => undefined);
      return { port, others };
    } catch (e) {
      // The board is restarted so it does not stay in its download mode. The PIN ran out (the
      // caller asks for it), the chip cannot be a node, or the slower speed failed too: give up.
      if (connected) await restart(transport, nativeUsb).catch(() => undefined);
      if (e instanceof ApiError || e instanceof Unsupported || n === BAUDS.length - 1) throw e;
      p.line(`Flashing at ${baudrate} baud did not work (${e instanceof Error ? e.message : String(e)}).`);
    } finally {
      await transport.disconnect().catch(() => undefined);
    }
  }
  throw new Error('Flashing did not work.');
}

/** Reads a node's console in the browser (115200 baud) until stopped or for three minutes. A
    board on its own USB leaves the bus when it restarts: its port is looked for again among the
    ones this page may use, and read on. */
export class BrowserConsole {
  private port: SerialPort;
  private readonly info: SerialPortInfo;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private stopped = false;
  private rest = '';
  /** The other ports this page could use while the board was last there: after it left USB, only
      a port not among them can be the board coming back. */
  private others: Set<SerialPort>;
  private wantRestart = false; // restart once the port is open (again)
  private finished = false;

  constructor(
    board: FlashedBoard,
    private readonly onLine: (text: string) => void,
  ) {
    this.port = board.port;
    this.info = board.port.getInfo();
    this.others = new Set(board.others);
  }

  /** Reads until stopped, or for three minutes (also while a read waits for a silent board). */
  async run(): Promise<void> {
    const timer = window.setTimeout(() => void this.stop(), 180_000);
    try {
      while (!this.stopped) {
        if (await this.open()) await this.read();
        else await sleep(500);
      }
    } finally {
      window.clearTimeout(timer);
      await this.port.close().catch(() => undefined);
      this.finished = true;
    }
  }

  /** Whether run() has ended (stopped, or its three minutes are over). */
  get ended(): boolean {
    return this.finished;
  }

  /** The board as it is now (its port may have changed), to read it once more after run() ended. */
  get board(): FlashedBoard {
    return { port: this.port, others: [...this.others] };
  }

  /** Restarts the board (EN pulled low and released, IO0 left high), so it starts its firmware:
      now if its port is open, else as soon as run() has opened it (again). */
  async restart(): Promise<void> {
    if (this.port.readable && !this.stopped) return this.pulse();
    this.wantRestart = true;
  }

  private async pulse(): Promise<void> {
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: true });
    await sleep(100);
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.reader?.cancel().catch(() => undefined);
  }

  private async open(): Promise<boolean> {
    try {
      if (!this.port.readable) await this.port.open({ baudRate: 115200 });
      // Both released: the auto-reset circuit neither holds the board in reset nor in its download mode.
      await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
      this.others = new Set((await navigator.serial.getPorts()).filter((q) => q !== this.port));
      if (this.wantRestart) {
        this.wantRestart = false;
        await this.pulse();
      }
      return true;
    } catch {
      await this.port.close().catch(() => undefined);
      // Only a board on the chip's own USB comes back as a new port after restarting, and only
      // once its old port is gone: a port that is just busy is opened again, never another board.
      // It must be a port that appeared after this board left (another board of the same model
      // this page may also use was there before), and the only one: otherwise keep waiting.
      const ports = await navigator.serial.getPorts();
      if (this.info.usbVendorId === ESPRESSIF_USB && !ports.includes(this.port)) {
        const fresh = ports.filter(
          (q) =>
            !this.others.has(q) &&
            !q.readable &&
            q.getInfo().usbVendorId === this.info.usbVendorId &&
            q.getInfo().usbProductId === this.info.usbProductId,
        );
        if (fresh.length === 1) this.port = fresh[0];
      }
      return false;
    }
  }

  private async read(): Promise<void> {
    const decoder = new TextDecoder();
    // readable is replaced after an error the port survives (a framing error), and gone when the
    // board left USB.
    while (this.port.readable && !this.stopped) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) this.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        // read on with the next readable, or look for the port again
      } finally {
        this.reader.releaseLock();
        this.reader = null;
      }
    }
    await this.port.close().catch(() => undefined);
  }

  private push(text: string): void {
    const parts = (this.rest + text).split('\n');
    this.rest = parts.pop() ?? '';
    for (const line of parts) if (line.trim()) this.onLine(line.replace(/\r$/, ''));
    if (this.rest.length > 2000) {
      this.onLine(this.rest);
      this.rest = '';
    }
  }
}
