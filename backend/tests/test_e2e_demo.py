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
        # The balance wizard on the simulated balance: zero, weights at two places, a pull, fit.
        while abs(httpx.get(base + "/api/state").json()["values"]["airspeed"]["v"]) > 1.0:
            time.sleep(0.5)
        admin = httpx.Client(base_url=base, timeout=10)
        assert admin.post("/api/auth/unlock", json={"pin": "1234"}).status_code == 200

        def capture(load):
            r = admin.post("/api/calibration/capture", json={"kind": "balance", "seconds": 1, "load": load})
            assert r.status_code == 200, r.text
            sensors.add(r.json()["sensors"])
            return r.json()["raw"]

        sensors: set[str] = set()
        zero = capture({"kind": "none"})
        loads = [("mass", 500, -30), ("mass", 700, -30), ("mass", 500, 40), ("mass", 700, 40), ("pull", 500, 0)]
        pts = [{"raw": capture({"kind": k, "grams": g, "position_mm": x}), "kind": k, "grams": g, "position_mm": x}
               for k, g, x in loads]
        assert len(sensors) == 1
        r = admin.post("/api/calibrations/balance", json={"zero": zero, "points": pts, "save": True, "sensors": sensors.pop()})
        assert r.status_code == 200, r.text
        assert r.json()["worst"]["lift"] < 0.05 and r.json()["worst"]["moment"] < 0.005
    finally:
        server.should_exit = True
        th.join(timeout=10)
