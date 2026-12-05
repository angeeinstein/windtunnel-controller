/* Number, unit and time formatting (as WT.fmt / WT.time … in the mockup). All values are SI;
   airspeed is shown in km/h only when the display setting says so. */
import type { ChannelMeta, Display } from '../api/models';
import { useLive } from '../store/live';

const disp = (): Display => useLive.getState().display;

export function fmt(v: number | null | undefined, dig = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const s = Number(v).toFixed(Math.max(0, Math.min(10, dig)));
  return disp().decimal === ',' ? s.replace('.', ',') : s;
}

/** Parse a number typed by the user (accepts both decimal separators). */
export function parseNum(s: string): number {
  return parseFloat(s.trim().replace(',', '.'));
}

export const vunit = (): string => disp().vunit;
export const vconv = (v: number): number => (disp().vunit === 'km/h' ? v * 3.6 : v);
export const vback = (v: number): number => (disp().vunit === 'km/h' ? v / 3.6 : v);

/** Display factor and unit of a channel: the unit chosen for it on the Channels screen (D60);
    m/s channels follow the airspeed unit setting. */
export function chanUnit(c: Partial<Pick<ChannelMeta, 'unit' | 'show_unit' | 'show_factor'>> | undefined): { unit: string; factor: number } {
  if (c?.unit === 'm/s' && disp().vunit === 'km/h') return { unit: 'km/h', factor: 3.6 };
  if (c?.show_unit && c.show_unit !== c.unit) return { unit: c.show_unit, factor: c.show_factor ?? 1 };
  return { unit: c?.unit ?? '', factor: 1 };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** HH:MM(:SS) of a Unix time in seconds. */
export function time(t: number, sec = true): string {
  const d = new Date(t * 1000);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${sec ? ':' + pad(d.getSeconds()) : ''}`;
}

/** YYYY-MM-DD (local) of a Unix time in seconds. */
export function date(t: number): string {
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function dateTime(t: number): string {
  return `${date(t)} ${time(t, false)}`;
}

export function dur(s: number): string {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h) return `${h} h ${pad(m)} min`;
  return m ? `${m} min ${pad(r)} s` : `${r} s`;
}

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n >= 1e9) return `${fmt(n / 1e9, 1)} GB`;
  if (n >= 1e6) return `${fmt(n / 1e6, 1)} MB`;
  if (n >= 1e3) return `${fmt(n / 1e3, 0)} kB`;
  return `${n} B`;
}

export const us2s = (t: number): number => t / 1e6;
export const s2us = (t: number): number => Math.round(t * 1e6);

/** Pick a CSS variable value from the root (for canvas drawing). */
export function cssVar(name: string): string {
  if (!name.startsWith('--')) return name || '#888';
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';
}

/** esp32s3 → ESP32-S3: how the boards and esptool name a chip. */
export const chipName = (chip: string) => (chip.startsWith('esp32') && chip.length > 5 ? `ESP32-${chip.slice(5).toUpperCase()}` : chip.toUpperCase());
