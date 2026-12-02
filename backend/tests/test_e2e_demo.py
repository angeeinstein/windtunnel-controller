"""End-to-end in demo mode: real Uvicorn server, simulated nodes over the node WebSocket, control loop."""

import socket
import threading
import time

import httpx
import uvicorn

from windtunnel.app import create_app
from windtunnel.config import Settings


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_demo_end_to_end(tmp_path):
    port = free_port()
    app = create_app(Settings(mode="demo", data_dir=tmp_path, port=port, host="127.0.0.1"))
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    th = threading.Thread(target=server.run, daemon=True)
    th.start()
    base = f"http://127.0.0.1:{port}"
    try:
        deadline = time.time() + 20
        state = {}
        while time.time() < deadline:
            try:
                state = httpx.get(base + "/api/state", timeout=2).json()
                if state["values"].get("airspeed", {}).get("fresh") and state["values"].get("lift", {}).get("fresh"):
                    break
            except httpx.HTTPError:
                pass
            time.sleep(0.5)
        assert state["values"]["airspeed"]["fresh"], "simulated pitot data did not arrive"
        nodes = httpx.get(base + "/api/nodes").json()["nodes"]
        assert sum(n["online"] for n in nodes) == 2
        r = httpx.post(base + "/api/control/start", json={"mode": "manual"})
        assert r.status_code == 200
        httpx.put(base + "/api/control/target", json={"fan": 50})
        time.sleep(8)
        v = httpx.get(base + "/api/state").json()["values"]["airspeed"]["v"]
        assert v > 4, f"airspeed did not rise: {v}"
        httpx.post(base + "/api/control/stop")
        assert httpx.get(base + "/api/state").json()["control"]["mode"] == "stopped"
    finally:
        server.should_exit = True
        th.join(timeout=10)
