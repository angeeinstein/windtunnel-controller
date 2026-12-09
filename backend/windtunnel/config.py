"""Backend configuration: /etc/windtunnel/config.toml plus environment overrides."""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

MODES = ("hardware", "demo", "dev")
AP_ADDRESS = "10.42.0.1"  # the Pi on its own access point (network-and-time.md); nodes connect here


@dataclass
class FanConfig:
    pwm_chip: int | str = "auto"  # number of /sys/class/pwm/pwmchip<N>, or "auto" (Pi 5 RP1 PWM)
    pwm_channel: int = 0
    frequency_hz: int = 2000


@dataclass
class SimConfig:
    # Both force balances (D65): the one in use carries the loads, the other's cells read idle.
    nodes: list[str] = field(default_factory=lambda: ["pitot", "balance", "balance6"])


@dataclass
class NodeNetConfig:
    """The network a newly flashed node joins and the server it connects to. Empty: the Pi's
    own access point and 10.42.0.1 (the tunnel). Set for a bench test with real nodes on
    another network, e.g. a demo container: wifi_ssid of that network (its passphrase in
    secrets/node_wifi_psk) and server = the container's address, "host" or "host:port"."""
    wifi_ssid: str = ""
    server: str = ""


@dataclass
class Settings:
    mode: str = "dev"
    host: str = "0.0.0.0"
    port: int = 8000
    data_dir: Path = Path("./data")
    frontend_dir: Path | None = None
    firmware_dir: Path | None = None
    firmware_version: str = ""  # the version firmware/VERSION pins; empty: the newest installed (dev)
    secrets_dir: Path | None = None
    # HTTPS beside HTTP (D54): the same UI on https_port with this certificate (self-signed, made
    # once by the install). Needed for flashing nodes from a laptop's browser (Web Serial).
    https_port: int = 443
    tls_cert: Path | None = None
    tls_key: Path | None = None
    agent_socket: str = ""
    # Demo: the agent's action groups the backend simulates (what a container does not have, see
    # system.DemoAgent), e.g. ["usb", "ap", "uplink", "time", "system", "serial"]; the rest goes
    # to the real agent. Empty with agent_socket set: everything real (the tunnel).
    agent_simulate: list[str] = field(default_factory=list)
    fan: FanConfig = field(default_factory=FanConfig)
    sim: SimConfig = field(default_factory=SimConfig)
    nodes: NodeNetConfig = field(default_factory=NodeNetConfig)

    @property
    def simulated(self) -> bool:
        return self.mode in ("demo", "dev")

    @property
    def db_path(self) -> Path:
        return self.data_dir / "windtunnel.db"


def load_settings(path: str | os.PathLike[str] | None = None) -> Settings:
    """Read the TOML file (if any) and apply WT_* environment overrides."""
    path = path or os.environ.get("WT_CONFIG")
    raw: dict = {}
    if path and Path(path).exists():
        with open(path, "rb") as fh:
            raw = tomllib.load(fh)
    s = Settings()
    for key in ("mode", "host", "agent_socket", "firmware_version"):
        if key in raw:
            setattr(s, key, str(raw[key]))
    if isinstance(raw.get("agent_simulate"), list):
        s.agent_simulate = [str(g) for g in raw["agent_simulate"]]
    if "port" in raw:
        s.port = int(raw["port"])
    if "https_port" in raw:
        s.https_port = int(raw["https_port"])
    for key in ("data_dir", "frontend_dir", "firmware_dir", "secrets_dir", "tls_cert", "tls_key"):
        if raw.get(key):
            setattr(s, key, Path(raw[key]))
    if isinstance(raw.get("fan"), dict):
        fan = {k: v for k, v in raw["fan"].items() if k in FanConfig.__dataclass_fields__}
        s.fan = FanConfig(**{k: (v if k == "pwm_chip" and v == "auto" else int(v)) for k, v in fan.items()})
    if isinstance(raw.get("nodes"), dict):
        s.nodes = NodeNetConfig(wifi_ssid=str(raw["nodes"].get("wifi_ssid", "")), server=str(raw["nodes"].get("server", "")))
    if isinstance(raw.get("sim"), dict) and "nodes" in raw["sim"]:
        s.sim = SimConfig(nodes=[str(n) for n in raw["sim"]["nodes"]])
    env = os.environ
    if env.get("WT_MODE"):
        s.mode = env["WT_MODE"]
    if env.get("WT_DATA_DIR"):
        s.data_dir = Path(env["WT_DATA_DIR"])
    if env.get("WT_PORT"):
        s.port = int(env["WT_PORT"])
    if env.get("WT_FRONTEND_DIR"):
        s.frontend_dir = Path(env["WT_FRONTEND_DIR"])
    if s.mode not in MODES:
        raise ValueError(f"mode must be one of {MODES}, not {s.mode!r}")
    if s.frontend_dir is None:
        guess = Path(__file__).resolve().parents[2] / "frontend" / "dist"
        s.frontend_dir = guess if guess.exists() else None
    if s.firmware_dir is None:
        s.firmware_dir = s.data_dir / "firmware"
    return s
