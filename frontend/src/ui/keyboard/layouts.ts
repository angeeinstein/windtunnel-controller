/* Keyboard layouts of the touchscreen's own keyboard (D49). A layout is data: another one is
   one more entry here, chosen with wt_kiosk_keyboard_layout in config/local.yml. */

/** A key: the character it types, or [without Shift, with Shift]. A plain letter gets its
    capital by itself. */
export type Key = string | [string, string];

export interface Layout {
  /** Shown on the space bar. */
  name: string;
  /** The letter page, top to bottom; the first row holds the digits. */
  rows: Key[][];
  /** The page behind "?123": symbols not on the letter page. */
  symbols: string[][];
}

const SYMBOLS: string[][] = [
  ['@', '#', '€', '%', '&', '*', '+', '=', '(', ')'],
  ['_', '/', '\\', ':', ';', "'", '"', '!', '?', '°'],
  ['<', '>', '[', ']', '{', '}', '|', '^', '~', 'µ'],
  ['²', '³', '±', '·', '§', '$', '`', '´'],
];

export const LAYOUTS: Record<string, Layout> = {
  qwertz: {
    name: 'Deutsch',
    rows: [
      [['1', '!'], ['2', '"'], ['3', '§'], ['4', '$'], ['5', '%'], ['6', '&'], ['7', '/'], ['8', '('], ['9', ')'], ['0', '='], ['ß', '?']],
      ['q', 'w', 'e', 'r', 't', 'z', 'u', 'i', 'o', 'p', 'ü'],
      ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'ö', 'ä'],
      ['y', 'x', 'c', 'v', 'b', 'n', 'm', [',', ';'], ['.', ':'], ['-', '_']],
    ],
    symbols: SYMBOLS,
  },
  qwerty: {
    name: 'English',
    rows: [
      [['1', '!'], ['2', '@'], ['3', '#'], ['4', '$'], ['5', '%'], ['6', '^'], ['7', '&'], ['8', '*'], ['9', '('], ['0', ')'], ['-', '_']],
      ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
      ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', [';', ':']],
      ['z', 'x', 'c', 'v', 'b', 'n', 'm', [',', '<'], ['.', '>'], ['/', '?']],
    ],
    symbols: SYMBOLS,
  },
};

export const DEFAULT_LAYOUT = 'qwertz';

/** What a key types, with Shift or without. */
export function keyText(k: Key, shift: boolean): string {
  if (Array.isArray(k)) return shift ? k[1] : k[0];
  return shift ? k.toUpperCase() : k;
}
