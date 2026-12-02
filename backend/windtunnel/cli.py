"""`windtunnel-backend serve` entry point (one Uvicorn process, one worker; D42)."""

from __future__ import annotations

import argparse
import logging

import uvicorn

from .app import create_app
from .config import load_settings


def main() -> None:
    ap = argparse.ArgumentParser(prog="windtunnel-backend")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("serve", help="run the backend")
    s.add_argument("--config", help="path to config.toml (default: $WT_CONFIG)")
    s.add_argument("--mode", choices=["hardware", "demo", "dev"])
    s.add_argument("--port", type=int)
    s.add_argument("--data-dir")
    s.add_argument("--log-level", default="info")
    args = ap.parse_args()
    logging.basicConfig(level=args.log_level.upper(), format="%(levelname)s %(name)s: %(message)s")
    settings = load_settings(args.config)
    if args.mode:
        settings.mode = args.mode
    if args.port:
        settings.port = args.port
    if args.data_dir:
        from pathlib import Path
        settings.data_dir = Path(args.data_dir)
        settings.firmware_dir = settings.data_dir / "firmware"
    app = create_app(settings)
    uvicorn.run(app, host=settings.host, port=settings.port, workers=1, log_level=args.log_level,
                ws_ping_interval=5, ws_ping_timeout=15, proxy_headers=False,
                # Node messages are at most 16 KiB (node protocol), the UI's are small: a larger
                # message is refused before it is read into memory (the default allows 16 MiB).
                ws_max_size=64 * 1024)


if __name__ == "__main__":
    main()
