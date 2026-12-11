# Wind tunnel frontend

The touchscreen UI of the wind tunnel controller: a React + TypeScript single-page app built
with Vite. It implements the accepted mockup in `docs/mockup/` (D40) on top of the real backend
(`backend/windtunnel/api.py` and the live WebSocket in `ui_hub.py`).

The built app (`frontend/dist`) is served by the backend itself, so the touchscreen, a laptop
or a phone on the tunnel network open the same page. It works offline: the fonts (Barlow,
Barlow Semi Condensed, IBM Plex Mono) are bundled from `@fontsource`, and nothing is loaded from
the internet.

## Development

Start the backend in demo mode (simulated tunnel and two simulated nodes, admin PIN `1234`):

```sh
cd backend
uv run windtunnel-backend serve --mode demo --port 8000 --data-dir /tmp/wt-dev
```

Then, in `frontend/`:

```sh
npm install
npm run dev        # http://localhost:5173, proxies /api (HTTP and WebSocket) and /firmware to :8000
```

Set `WT_BACKEND=http://host:port` to proxy to a backend elsewhere.

| Script | What it does |
|---|---|
| `npm run dev` | Vite dev server with hot reload |
| `npm run build` | Type check (`tsc -b`) and production build into `dist/` |
| `npm run lint` | ESLint (flat config, `eslint.config.js`), then `scripts/check-help.mjs`: every help article, link, picture and help button resolves |
| `npm run help-shots` | The help's screenshots, from the demo backend (`src/help/README.md`) |
| `npm run typecheck` | Type check only |
| `npm run gen:api` | Regenerate `src/api/schema.d.ts` from the running backend's OpenAPI schema (`http://localhost:8000/api/openapi.json`) |

After changing a request model in the backend, run `npm run gen:api` with the backend running,
commit the regenerated `src/api/schema.d.ts`, and fix what `npm run build` reports.

To try the production build without Vite, build and start the backend with
`WT_FRONTEND_DIR=$PWD/dist` (it also finds `frontend/dist` by itself when it exists at start-up)
and open http://localhost:8000.

## Structure

```
src/
  main.tsx              entry: fonts, global styles, theme, starts the WebSocket
  App.tsx               shell: header (status chips, clock, admin lock, STOP), navigation, screens, banners
  styles/global.css     the mockup's stylesheet (light and dark theme tokens), plus a few additions at the end
  api/
    schema.d.ts         generated from OpenAPI (do not edit)
    client.ts           typed fetch wrapper: api.get/post/put/patch/delete; errors become ApiError (code, message)
    models.ts           response shapes (the backend returns untyped dicts, so these are written by hand)
    ws.ts               WebSocket message types (hand-written)
  store/
    live.ts             the single live-state store (zustand): snapshot + 10 Hz state, admin unlock, jobs, events
    connection.ts       WebSocket: reconnect with backoff, snapshot replaces state, plot subscriptions, STOP / target
    series.ts           time-series buffers for the plots, history loading, level-of-detail summaries
  chart/
    TimeChart.ts        canvas chart (port of the mockup's wt-chart.js)
    ChartPanel.tsx      plot panel with window buttons, LIVE badge, zoom and expand
    PlotDialog.tsx      full-screen plot with channel picker and statistics
  ui/                   modal, overlays and toasts, keypad, admin PIN, confirm, error boundary, help button
  lib/                  formatting (units, decimal separator, times), hooks, icons
  views/                Tunnel, Data (+ export dialog), Sequences, Channels, Calibration, Nodes, System
  help/                 the in-app help (D66): Markdown articles, contents, renderer and search, the help screen
                        (a chunk of its own, loaded when first opened); how to write: help/README.md
scripts/
  check-help.mjs        run by npm run lint: no help button or link leads nowhere
  help-shots.mjs        the help's screenshots from the demo (npm run help-shots)
```

### Live data

* `connection.ts` opens `/api/ui/ws`. The first message is a `snapshot` that replaces the whole
  store; `state` frames (10 Hz) update values, control, sequence, and every 10th frame nodes, run,
  system flags and the admin time left. If the socket closes, it reconnects after 0.5, 1, 2, 4, 8 s
  and shows a "connection lost" banner after 1.5 s.
* The admin unlock (`POST /api/auth/unlock`) sets an HttpOnly cookie. The WebSocket reads the
  cookie only when it connects, so the app reconnects right after unlocking and locking.
* STOP sends `{"t":"stop"}` over the socket and `POST /api/control/stop` as well.
* While the slider is dragged the target goes out as `{"t":"target"}` at most 20 times a second
  and is stored with `PUT /api/control/target` when the dragging pauses.

### Plots

Each plotted channel has one shared buffer (`store/series.ts`). It is filled from
`GET /api/history` (min/mean/max buckets) for the visible range and from the WebSocket `samples`
of the subscribed channels. Panning or zooming to a range that is not loaded (or only coarsely)
loads it; gaps after a reconnect are filled the same way. Every block of samples keeps a min/max
summary per 64 entries, so one hour of a 100 Hz channel is drawn from about 5 600 summaries. The
chart draws per pixel column a filled min-max bar plus a line in short sub-paths, which keeps the
canvas cheap to rasterise even without a GPU.

Statistics in the full-screen plot come from the loaded data. Where the range is older than the
live buffer they are computed from the stored bucket averages and marked with ≈.

## Not tested here

Everything was checked against the backend in demo mode with Playwright (Chromium) at 1920×1080
and 400×860. Not tested: the real touchscreen and its on-screen keyboard, the Raspberry Pi 5's
own Chromium (GPU raster), real USB sticks, real nodes and real updates.
