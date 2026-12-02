# Wind tunnel backend

Python 3.13 · FastAPI on Uvicorn (one process, one worker) · asyncio · SQLite.
Design: [docs/spec/backend.md](../docs/spec/backend.md), interfaces: [docs/spec/conventions.md](../docs/spec/conventions.md).

## Run it

```bash
uv sync                                   # dependencies (uv.lock is committed)
uv run windtunnel-backend serve --mode demo --port 8000 --data-dir /tmp/wt
```

`demo` runs the whole system on any machine: a simulated fan and tunnel plus two simulated nodes
(pitot and force balance) that connect over the real node WebSocket. The first admin PIN is `1234` in
demo/dev mode. Open http://localhost:8000/ (the frontend is served from `frontend/dist` when it is
built) or the API docs at http://localhost:8000/api/docs.

Simulated nodes can also run on their own against any backend:

```bash
uv run python -m windtunnel.sim.nodes --server ws://HOST/api/nodes/ws --token TOKEN --nodes pitot balance
```

## Tests and lint

```bash
uv run pytest        # physics, formulas, controller vs. plant model, API, end-to-end demo
uv run ruff check .
```

## Layout

| Module | Role |
|---|---|
| `app.py` | Wiring (`Core`), lifespan, static frontend and firmware files, error envelope |
| `config.py` | `/etc/windtunnel/config.toml` + `WT_*` overrides |
| `channels.py` | Channel model, status codes, live store with ring buffers and statistics |
| `nodes.py` | Node protocol v1 hub: handshake, adoption, templates, commands, data intake |
| `derive.py`, `physics.py`, `formula.py` | Airspeed, density, balance loads, safe formula channels |
| `control.py` | Fan output (sysfs PWM / simulated), PI + feedforward controller, modes, STOP, watchdogs |
| `services.py` | Recorder glue, runs, sequences, PIN auth, jobs |
| `db.py` | SQLite schema, accessors, sample writer thread (idle compaction, retention) |
| `export.py` | CSV export in the legacy wide layout |
| `system.py` | Root agent client and the simulated agent |
| `ui_hub.py`, `api.py` | Live UI WebSocket and REST API |
| `sim/` | Plant model and simulated nodes |
