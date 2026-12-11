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

        def session(method: str, plan: list[dict]) -> dict:
            """A calibration session on the simulated balance: zero, then each load and a zero."""
            bal = admin.get("/api/balance").json()
            standing = "down" if bal["setup"]["mount"] == "inverted" else "up"
            r = admin.post("/api/balance/calibration", json={"method": method, "standing": standing, "settle_s": 0.5,
                                                             "average_s": 1})
            assert r.status_code == 200, r.text

            def capture(kind: str, load: dict | None = None) -> None:
                r = admin.post("/api/balance/calibration/capture", json={"kind": kind, "load": load})
                assert r.status_code == 200, r.text
                deadline = time.time() + 10
                while time.time() < deadline:
                    view = admin.get("/api/balance/calibration").json()
                    if view["capture"] is None:
                        assert view["error"] is None, view["error"]
                        return
                    time.sleep(0.2)
                raise AssertionError("the capture did not end")

            capture("zero")
            for i, p in enumerate(plan):
                capture("load", {"name": p["name"], "plan": i, **{k: p[k] for k in ("grams", "dir", "point")}})
                capture("zero")
            r = admin.post("/api/balance/calibration/fit", json={"save": method != "check"})
            assert r.status_code == 200, r.text
            return r.json()["worst"]

        worst = session("matrix", admin.get("/api/balance").json()["plan"])  # the floor balance
        assert admin.get("/api/balance").json()["state"] == "calibrated"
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
        # mounted (platform down): the repeat cases checked against the calibration in use
        plan = [p for p in r.json()["plan"] if p["name"] in ("R01", "R02")]
        worst = session("check", plan)
        assert worst["Fz"] < 0.05 and worst["Fx"] < 0.05 and worst["My"] < 0.01
    finally:
        server.should_exit = True
        th.join(timeout=10)
