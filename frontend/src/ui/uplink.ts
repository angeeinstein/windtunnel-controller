import type { Uplink } from '../api/models';

/** How the Pi reaches the internet, in words: USB tethering, a WiFi network or a cable. */
export function uplinkName(u: Uplink): string {
  if (u.device?.startsWith('usb') || u.device?.startsWith('enx')) return 'USB tethering';
  if (u.type === 'wifi') return u.connection ? `WiFi ${u.connection.replace(/^uplink /, '')}` : 'WiFi';
  return u.connection ?? u.device ?? 'uplink';
}
