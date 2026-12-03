/* Flashing a node plugged into this computer, from the browser (Web Serial, D54). Espressif's
   esptool-js does what the Pi's esptool does: it finds out which chip the board has, then writes
   that chip's build, the node's settings area cleared, and the provisioning image the Pi makes for
   it (network, server, node key), checks each image (MD5) and restarts the board. At 460800 baud,
   and once more at 115200 if that fails (CH340 adapters, long cables), like the Pi. Only on a
   secure page (https:// or localhost) in Chrome or Edge on a computer: phones and Firefox have no
   Web Serial. */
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

/** Asks for the port (the browser shows its list: this must come first, while the click still
    counts), flashes, restarts the board. Throws with a plain message when something fails; an
    expired admin PIN comes back as the server's ApiError, so the caller can ask for it again. */
export async function flashFromBrowser(nodeName: string, p: FlashProgress): Promise<void> {
  let port: SerialPort;
  try {
    port = await navigator.serial.requestPort();
  } catch (e) {
    throw new Error('No port chosen. Plug the ESP32 in with a data cable and choose its port.', { cause: e });
  }
  const [{ ESPLoader, Transport }, { default: SparkMD5 }] = await Promise.all([import('esptool-js'), import('spark-md5')]);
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
      await loader.after('hard_reset');
      return;
    } catch (e) {
      // The board is restarted so it does not stay in its download mode. The PIN ran out (the
      // caller asks for it), the chip cannot be a node, or the slower speed failed too: give up.
      if (connected) await loader.after('hard_reset').catch(() => undefined);
      if (e instanceof ApiError || e instanceof Unsupported || n === BAUDS.length - 1) throw e;
      p.line(`Flashing at ${baudrate} baud did not work (${e instanceof Error ? e.message : String(e)}).`);
    } finally {
      await transport.disconnect().catch(() => undefined);
    }
  }
}
