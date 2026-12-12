#!/usr/bin/env node
// Takes the help's screenshots (src/help/img, D66) from the running app, so they can be made
// again whenever a screen changes. It starts nothing itself: it needs the built frontend
// served by the backend in demo mode, for example
//
//   cd frontend && npm run build
//   cd backend && WT_MODE=dev WT_DATA_DIR=/tmp/wt-help WT_PORT=8861 .venv/bin/windtunnel-backend serve
//   cd frontend && npm run help-shots                 # all of them
//   cd frontend && npm run help-shots -- export-dialog # only these
//
// Options: --url http://localhost:8861 (the backend), --pin 1234 (the demo's admin PIN).
// Each shot below has a name (the file img/<name>.webp that articles show), the screen (route),
// the window size, steps (click, wait for, fill, select, wait, scroll into view), optionally a part of
// the page to cut out (crop: a CSS selector; maxHeight: only its top), CSS selectors to hide (hide),
// and steps to run after the picture (after).
// Pictures are taken in the light theme at 1 pixel per pixel and saved as lossless WebP (by the
// browser), to keep them small. The demo's own marks (the "Simulated data" chip, "Demo" under
// the name) are hidden, so the pictures look as on the tunnel. Uses Playwright
// (npx playwright install chromium, if it is missing).
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const SHOTS = [
  { name: 'screen-tunnel', route: 'tunnel', size: [1280, 800] },
  { name: 'tunnel-header', route: 'tunnel', size: [1280, 800], crop: 'header.top' },
  {
    name: 'export-dialog',
    route: 'data',
    size: [1280, 960],
    steps: [{ click: '.page-h .btn.pri' }, { waitFor: '[data-testid=export-preview]:has-text("rows")' }],
    crop: '.modal',
  },
  {
    name: 'nodes-add-node',
    route: 'nodes',
    admin: true,
    size: [1280, 900],
    steps: [{ click: '.page-h button:has-text("Add node")' }, { waitFor: '.modal .note:has-text("Found")' }],
    crop: '.modal',
  },
  {
    name: 'nodes-adopt',
    route: 'nodes',
    admin: true,
    size: [1280, 900],
    steps: [
      { click: '.page-h button:has-text("Add node")' },
      { waitFor: '.modal .note:has-text("Found")' },
      { click: '.modal button:has-text("Flash firmware")' },
      { waitFor: '.modal #nn', timeout: 120000 },
      { fill: ['.modal #nn', 'AoA servo'] },
    ],
    crop: '.modal',
  },
  {
    name: 'balance-quick-or-full',
    route: 'calibration',
    admin: true,
    size: [1100, 700],
    steps: [{ click: 'section.panel:has(h2:text-is("Force balance")) button:has-text("Calibrate")' }, { click: '.cs-type:has-text("Quick")' }],
    crop: '.modal',
    maxHeight: 292,
  },
  {
    name: 'power-button-question',
    route: 'system',
    size: [1280, 800],
    steps: [{ click: 'button:has-text("Press the power button (demo)")' }, { waitFor: '.modal:has-text("Shut down or restart the wind tunnel computer?")' }],
    crop: '.modal',
    after: [{ click: '.modal button:has-text("Cancel")' }],
  },
  // group: nodes, channels
  {
    name: 'nodes-card',
    route: 'nodes',
    size: [1280, 900],
    steps: [{ waitFor: 'section.panel:has(h2:text-is("Pitot")) .pill:text-is("online")' }],
    crop: 'section.panel:has(h2:text-is("Pitot"))',
  },
  {
    name: 'nodes-configure',
    route: 'nodes',
    admin: true,
    size: [1280, 1000],
    steps: [{ click: 'section.panel:has(h2:text-is("Pitot")) button:has-text("Configure")' }, { waitFor: '.modal .compcard' }],
    crop: '.modal',
  },
  {
    name: 'nodes-add-component',
    route: 'nodes',
    admin: true,
    size: [1280, 1200],
    steps: [
      { click: 'section.panel:has(h2:text-is("Pitot")) button:has-text("Configure")' },
      { waitFor: '.modal .compcard' },
      { click: '.modal button:has-text("Add component")' },
      { click: '.addcomp-list button:has-text("Servo")' },
    ],
    crop: '.modal:has(h2:text-is("Add a component"))',
  },
  {
    name: 'nodes-servo-motor',
    route: 'nodes',
    admin: true,
    size: [1280, 1900],
    steps: [
      { click: 'section.panel:has(h2:text-is("Pitot")) button:has-text("Configure")' },
      { waitFor: '.modal .compcard' },
      { click: '.modal button:has-text("Add component")' },
      { click: '.addcomp-list button:has-text("Servo")' },
      { click: '.modal:has(h2:text-is("Add a component")) .mf button:has-text("Add")' },
      { select: ['#comp-servo .compedit select', '25'] },
      { click: '#comp-servo label:has-text("Use as motor") input' },
    ],
    crop: '#comp-servo',
  },
  {
    name: 'channels-formula',
    route: 'channels',
    admin: true,
    size: [1280, 1000],
    steps: [{ click: 'tr.cs-click:has(.cs-key:text-is("cl"))' }, { waitFor: '.modal .cs-check .pill' }],
    crop: '.modal',
  },
  // group: sequences, system, troubleshooting
  {
    name: 'seq-editor-blocks',
    route: 'sequences',
    admin: true,
    size: [1280, 820],
    steps: [{ click: '.sq-seq:has-text("Speed sweep")' }, { waitFor: '.sq-prog .sq-b' }, { waitFor: '.sq-stat:has-text("Ready to run")' }],
  },
  {
    name: 'seq-editor-code',
    route: 'sequences',
    admin: true,
    size: [1280, 820],
    steps: [
      { click: '.sq-seq:has-text("Speed sweep")' },
      { waitFor: '.sq-prog .sq-b' },
      { click: '.sq-edbar button[role=tab]:has-text("Code")' },
      { waitFor: '.sq-cols textarea' },
    ],
    crop: '.sq-cols > section.panel',
  },
  {
    // runs the demo's speed sweep until four rows are in (about 2 min), then stops it
    name: 'seq-results',
    route: 'sequences',
    size: [1280, 900],
    steps: [
      { click: '.sq-seq:has-text("Speed sweep") button:has-text("Run")' },
      { waitFor: '.sq-runhead' },
      { waitFor: '.sq-restable tbody tr:nth-child(4)', timeout: 300000 },
      { click: 'button:has-text("STOP sequence")' },
      { click: '.sq-runhead button:has-text("Open results")' },
      { waitFor: '.sq-rescols' },
      { select: ['.sq-axes label:has-text("Across") select', 'v'] },
      { select: ['.sq-axes label:has-text("Up") select', 'airspeed'] },
    ],
    hide: '.toasts',
  },
  {
    name: 'system-update',
    route: 'system',
    size: [1280, 900],
    hide: 'dd > .mono.muted + .pill.warn', // the demo's "dev mode" mark
    crop: 'section.panel:has(h2:text-is("Software update"))',
  },
  {
    name: 'system-network',
    route: 'system',
    size: [1280, 1400],
    crop: 'section.panel:has(h2:text-is("Tunnel network"))',
  },
  {
    name: 'system-uplink',
    route: 'system',
    admin: true,
    size: [1280, 1000],
    steps: [{ click: 'button:has-text("Internet uplink networks")' }, { waitFor: '.modal td:has-text("Phone hotspot") + td' }],
    crop: '.modal',
  },
  // group: balance, calibration
  {
    name: 'model-editor',
    route: 'model',
    size: [960, 1150],
    steps: [
      { click: '.ph button:has-text("Change model")' },
      { waitFor: '.modal:has-text("Which model is in the tunnel?")' },
      { click: '.modal button:has-text("New airfoil")' },
      { waitFor: '.modal:has(#md-tag)' },
      { click: '.modal:has(#md-tag) .chipbtn:has-text("NACA 2412")' },
    ],
    crop: '.modal:has(#md-tag)',
  },
  {
    name: 'balance-setup',
    route: 'calibration',
    admin: true,
    size: [1280, 900],
    steps: [
      { click: 'section.panel:has(h2:text-is("Force balance")) button:has-text("Setup")' },
      { waitFor: '.modal .bpresets' },
      { click: '.modal .bpresets .cs-type:has-text("6-component")' },
    ],
    crop: '.modal',
  },
  {
    name: 'balance-sign-check',
    route: 'calibration',
    admin: true,
    size: [1280, 1000],
    steps: [
      { click: 'section.panel:has(h2:text-is("Force balance")) button:has-text("Setup")' },
      { waitFor: '.modal .bsign' },
      { click: '.modal .bsign button[role=radio]:has-text("(−z)")' },
      { scroll: '.modal .bsign' },
    ],
    crop: '.modal .bsign',
  },
  {
    // the 6-component balance, one load case captured (a zero, the load, a zero: about 75 s with
    // the default times); the calibration is discarded afterwards
    name: 'balance-plan',
    route: 'calibration',
    admin: true,
    size: [1280, 1100],
    steps: [
      { click: 'section.panel:has(h2:text-is("Force balance")) button:has-text("Setup")' },
      { waitFor: '.modal .bpresets' },
      { click: '.modal .bpresets .cs-type:has-text("6-component")' },
      { click: '.modal button:has-text("Save")' },
      { wait: 1500 },
      { click: 'section.panel:has(h2:text-is("Force balance")) button:has-text("Calibrate")' },
      { click: '.cs-type:has-text("Full")' },
      { click: '.modal button:has-text("Next")' },
      { click: '.modal button:has-text("Start")' },
      { click: '.modal button:has-text("Capture the zero")' },
      { waitFor: '.modal .note.bcap.ok', timeout: 60000 },
      { click: '.modal .bplan-l li >> nth=0 >> button:has-text("Capture")' },
      { click: '#kp-set' },
      { waitFor: '.modal .note.bcap:has-text("Take the load off")', timeout: 60000 },
      { click: '.modal button:has-text("Capture the zero")' },
      { waitFor: '.modal .note.bcap.ok', timeout: 60000 },
      { wait: 2500 },
    ],
    crop: '.modal',
    after: [{ click: '.modal .cs-link:has-text("Discard")' }, { click: 'button.btn.danger:has-text("Discard")' }, { wait: 500 }],
  },
  {
    name: 'tuning-report',
    route: 'calibration',
    admin: true,
    size: [1100, 900],
    steps: [{ click: '.treports button' }, { waitFor: '.modal .treport' }, { wait: 1000 }],
    crop: '.modal',
  },
  // group: start, tunnel, measuring
  {
    // the fan holding 10 m/s (the demo's last target)
    name: 'tunnel-running',
    route: 'tunnel',
    size: [1280, 800],
    steps: [
      { wait: 35000 }, // the air comes to rest after an earlier shot ran the fan
      { click: '.plots .panel.plot >> nth=0 >> button:has-text("30 s")' },
      { click: '.ctrl .seg button:has-text("Airspeed")' },
      { click: '.ctrl .btn.go' },
      { waitFor: '[data-testid=ctl-state]:has-text("Steady")', timeout: 90000 },
      { wait: 4000 }, // the messages at the bottom go
      { waitFor: '[data-testid=ctl-state]:has-text("Steady")', timeout: 90000 },
    ],
    after: [{ click: '.ctrl button:has-text("Stop fan")' }],
  },
  {
    name: 'plot-dialog',
    route: 'tunnel',
    size: [1200, 1400], // tall enough for the statistics under the chart
    steps: [
      { wait: 35000 }, // the air comes to rest after an earlier shot ran the fan
      { click: '.ctrl .seg button:has-text("Airspeed")' },
      { click: '.ctrl .btn.go' },
      { waitFor: '[data-testid=ctl-state]:has-text("Steady")', timeout: 90000 },
      { wait: 5000 },
      { click: '.plots .panel.plot >> nth=0 >> button[aria-label="Expand"]' },
      { waitFor: '.modal.plotdlg' },
      { click: '.modal button:has-text("30 s")' },
      { wait: 2500 }, // the statistics of older data come from the Pi
    ],
    crop: '.modal',
    after: [{ click: '.modal button:has-text("Close")' }, { click: '.ctrl button:has-text("Stop fan")' }],
  },
  {
    // a run recorded with the fan at 10 m/s, renamed, then the Data screen
    name: 'data-screen',
    route: 'tunnel',
    size: [1280, 900],
    steps: [
      { wait: 35000 }, // the air comes to rest after an earlier shot ran the fan
      { click: '.ctrl .seg button:has-text("Airspeed")' },
      { click: '.ctrl .btn.go' },
      { waitFor: '[data-testid=ctl-state]:has-text("Steady")', timeout: 90000 },
      { click: '.ctrl button:has-text("Start run")' },
      { wait: 8000 },
      { click: '.ctrl button:has-text("End run")' },
      { click: '.ctrl button:has-text("Stop fan")' },
      { click: 'nav a[href="#data"]' },
      { waitFor: '.page-h h1:has-text("Data")' },
      { click: '.t tbody tr >> nth=0 >> button:has-text("Edit")' },
      { fill: ['#run-name', 'NACA 0012 · 10 m/s · AoA 0°'] },
      { click: '.modal button:has-text("Save")' },
      { wait: 4000 }, // the messages at the bottom go
    ],
  },
  {
    // the demo starts with a simulated stick plugged in (its free space shows once it was written to)
    name: 'usb-panel',
    route: 'data',
    size: [1280, 900],
    steps: [{ waitFor: 'section.panel:has(h2:text-is("USB stick")) button:has-text("Eject")' }],
    crop: 'section.panel:has(h2:text-is("USB stick"))',
  },
];

const HIDE_DEMO = `.chip.demo{display:none!important} .brand small{font-size:0!important} .brand small::after{content:"Control console";font-size:12px}`;

const args = process.argv.slice(2);
const opt = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args.splice(i, 2)[1] : d;
};
const base = opt('--url', 'http://localhost:8861');
const pin = opt('--pin', '1234');
const only = args;
const OUT = fileURLToPath(new URL('../src/help/img/', import.meta.url));
mkdirSync(OUT, { recursive: true });

const unknown = only.filter((n) => !SHOTS.some((s) => s.name === n));
if (unknown.length) {
  console.error(`No such shot: ${unknown.join(', ')}. Known: ${SHOTS.map((s) => s.name).join(', ')}`);
  process.exit(1);
}

async function step(page, s) {
  if (s.click) await page.locator(s.click).first().click();
  else if (s.waitFor) await page.locator(s.waitFor).first().waitFor({ timeout: s.timeout ?? 15000 });
  else if (s.fill) await page.locator(s.fill[0]).first().fill(s.fill[1]);
  else if (s.select) await page.locator(s.select[0]).first().selectOption(s.select[1]);
  else if (s.wait) await page.waitForTimeout(s.wait);
  else if (s.scroll) await page.locator(s.scroll).first().scrollIntoViewIfNeeded();
}

/** PNG → lossless WebP, by the browser (quality 1 is lossless in Chromium). */
async function toWebp(page, png) {
  const url = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    c.getContext('2d').drawImage(img, 0, 0);
    return c.toDataURL('image/webp', 1);
  }, png.toString('base64'));
  return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
}

const browser = await chromium.launch();
let failed = 0;
try {
  for (const shot of SHOTS.filter((s) => !only.length || only.includes(s.name))) {
    const [width, height] = shot.size;
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: 'light' });
    try {
      if (shot.admin) {
        const r = await context.request.post(`${base}/api/auth/unlock`, { data: { pin } });
        if (!r.ok()) throw new Error(`the admin PIN was refused (${r.status()}): pass the demo's PIN with --pin`);
      }
      const page = await context.newPage();
      await page.goto(`${base}/#${shot.route}`);
      await page.addStyleTag({ content: HIDE_DEMO + (shot.hide ? `${shot.hide}{display:none!important}` : '') });
      await page.locator('main#view .panel').first().waitFor({ timeout: 15000 });
      await page.waitForTimeout(1500); // live values and plots fill in
      for (const s of shot.steps ?? []) await step(page, s);
      await page.waitForTimeout(600); // dialogs and transitions settle
      let png;
      if (shot.crop) {
        const box = await page.locator(shot.crop).first().boundingBox();
        if (!box) throw new Error(`${shot.crop} is not on the page`);
        png = await page.screenshot({ clip: { ...box, height: Math.min(box.height, shot.maxHeight ?? box.height) } });
      } else png = await page.screenshot();
      for (const s of shot.after ?? []) await step(page, s);
      const webp = await toWebp(page, png);
      writeFileSync(`${OUT}${shot.name}.webp`, webp);
      console.log(`${shot.name}.webp  ${Math.round(webp.length / 1024)} kB`);
    } catch (e) {
      failed += 1;
      console.error(`${shot.name}: ${e instanceof Error ? e.message.split('\n')[0] : e}`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
if (failed) {
  console.error(`${failed} shot${failed === 1 ? '' : 's'} failed. Is the backend running in demo mode at ${base}?`);
  process.exit(1);
}
