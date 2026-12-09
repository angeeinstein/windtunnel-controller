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
        assert sum(n["online"] for n in nodes) == 3  # pitot and both force balances
        r = httpx.post(base + "/api/control/start", json={"mode": "manual"})
        assert r.status_code == 200
        httpx.put(base + "/api/control/target", json={"fan": 50})
        time.sleep(8)
        v = httpx.get(base + "/api/state").json()["values"]["airspeed"]["v"]
        assert v > 4, f"airspeed did not rise: {v}"
        httpx.post(base + "/api/control/stop")
        assert httpx.get(base + "/api/state").json()["control"]["mode"] == "stopped"
        # The balance wizard on each simulated balance: zero, the suggested load plan, fit.
        while abs(httpx.get(base + "/api/state").json()["values"]["airspeed"]["v"]) > 1.0:
            time.sleep(0.5)
        admin = httpx.Client(base_url=base, timeout=10)
        assert admin.post("/api/auth/unlock", json={"pin": "1234"}).status_code == 200

        def calibrate() -> dict:
            bal = admin.get("/api/balance").json()
            standing = "down" if bal["setup"]["mount"] == "inverted" else "up"
            sensors: set[str] = set()

            def capture(load):
                r = admin.post("/api/calibration/capture", json={"kind": "balance", "seconds": 1, "load": load})
                assert r.status_code == 200, r.text
                sensors.add(r.json()["sensors"])
                return r.json()["raw"]

            zero = capture(None)
            pts = [{"raw": capture({k: p[k] for k in ("grams", "dir", "point")}), **{k: p[k] for k in ("grams", "dir", "point")}}
                   for p in bal["plan"]]
            assert len(sensors) == 1
            r = admin.post("/api/calibrations/balance",
                           json={"zero": zero, "standing": standing, "points": pts, "save": True, "sensors": sensors.pop()})
            assert r.status_code == 200, r.text
            assert admin.get("/api/balance").json()["state"] == "calibrated"
            return r.json()["worst"]

        worst = calibrate()  # the floor balance
        assert worst["Fz"] < 0.05 and worst["My"] < 0.005
        six = next(p["setup"] for p in admin.get("/api/balance").json()["presets"] if p["key"] == "platform6")
        r = admin.put("/api/balance", json={"setup": six})
        assert r.status_code == 200, r.text
        # the demo's own calibration of each preset, until one is saved
        assert r.json()["state"] == "calibrated" and r.json()["loads"] == ["Fx", "Fy", "Fz", "Mx", "My", "Mz"]
        deadline = time.time() + 10
        while time.time() < deadline and not httpx.get(base + "/api/state").json()["values"].get("yaw", {}).get("fresh"):
            time.sleep(0.5)
        assert httpx.get(base + "/api/state").json()["values"]["yaw"]["fresh"], "no yawing moment from the 6-component balance"
        worst = calibrate()  # the platform balance, mounted (platform down)
        assert worst["Fz"] < 0.05 and worst["Fy"] < 0.05 and worst["Mz"] < 0.005
    finally:
        server.should_exit = True
        th.join(timeout=10)
