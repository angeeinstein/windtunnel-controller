import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Fonts are bundled (the touchscreen has no internet): Barlow, Barlow Semi Condensed, IBM Plex Mono.
import '@fontsource/barlow/400.css';
import '@fontsource/barlow/500.css';
import '@fontsource/barlow/600.css';
import '@fontsource/barlow/700.css';
import '@fontsource/barlow-semi-condensed/500.css';
import '@fontsource/barlow-semi-condensed/600.css';
import '@fontsource/barlow-semi-condensed/700.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import './styles/global.css';
import { App } from './App';
import { connection } from './store/connection';
import { useLive } from './store/live';
import { installAppKeyboard } from './ui/keyboard/kiosk';
import type { Display } from './api/models';

/** Theme via data-theme on <html>; automatic = no attribute (follows the system). */
function applyTheme(theme: Display['theme']): void {
  const r = document.documentElement;
  if (theme === 'auto') r.removeAttribute('data-theme');
  else r.setAttribute('data-theme', theme);
}
applyTheme(useLive.getState().display.theme);
// Applied synchronously on change, before React re-renders, so canvases read the new colours.
useLive.subscribe((s, p) => {
  if (s.display.theme !== p.display.theme) applyTheme(s.display.theme);
});

connection.start();
installAppKeyboard(); // the touchscreen's own keyboard, when the kiosk asks for it (D49)

if (import.meta.env.DEV) {
  // for performance checks from the browser console / Playwright in development
  void import('./store/series').then((m) => ((window as unknown as Record<string, unknown>).__wtSeries = m.seriesStore));
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
