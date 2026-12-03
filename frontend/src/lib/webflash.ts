/* Flashing a node plugged into this computer, from the browser (Web Serial, D54). Espressif's
   esptool-js does what the Pi's esptool does: it finds out which chip the board has, then writes
   that chip's build, the node's settings area cleared, and the provisioning image the Pi makes for
   it (network, server, node key). Only on a secure page (https:// or localhost) in Chrome or Edge
   on a computer: phones and Firefox have no Web Serial. */
import { api } from '../api/client';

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

/** Asks for the port (the browser shows its list), flashes, restarts the board. Throws with a
    plain message when something fails. */
export async function flashFromBrowser(nodeName: string, p: FlashProgress): Promise<void> {
  const { ESPLoader, Transport } = await import('esptool-js');
  let port: SerialPort;
  try {
    port = await navigator.serial.requestPort();
  } catch (e) {
    throw new Error('No port chosen. Plug the ESP32 in with a data cable and choose its port.', { cause: e });
  }
  const transport = new Transport(port, false);
  try {
    const loader = new ESPLoader({
      transport,
      baudrate: 460800,
      terminal: { clean: () => undefined, writeLine: (t) => p.line(t), write: (t) => p.line(t) },
    });
    p.line('Connecting…');
    try {
      await loader.main();
    } catch (e) {
      throw new Error(`The ESP32 does not answer (${String(e)}). Check the cable; if it still does not answer, hold BOOT while it connects.`, {
        cause: e,
      });
    }
    const name = loader.chip.CHIP_NAME;
    p.line(`Found an ${name}.`);
    const r = await api.post('/api/nodes/flash-images', { body: { chip: chipKey(name), name: nodeName } });
    const fileArray = r.images.map((i) => ({ address: i.offset, data: Uint8Array.from(atob(i.data), (ch) => ch.charCodeAt(0)) }));
    const total = fileArray.reduce((a, f) => a + f.data.length, 0);
    const before = fileArray.map((_, i) => fileArray.slice(0, i).reduce((a, f) => a + f.data.length, 0));
    p.line(`Writing firmware ${r.version} and the network settings…`);
    await loader.writeFlash({
      fileArray,
      flashMode: 'keep',
      flashFreq: 'keep',
      flashSize: 'keep',
      eraseAll: false,
      compress: true,
      reportProgress: (i, written) => p.percent(((before[i] + written) / total) * 100),
    });
    p.line('Done. Restarting the node…');
    await loader.after('hard_reset');
  } finally {
    await transport.disconnect().catch(() => undefined);
  }
}
