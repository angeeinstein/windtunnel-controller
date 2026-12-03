"""`windtunnel-backend serve` entry point (one Uvicorn process, one worker; D42)."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import logging
from collections.abc import Iterator

import uvicorn

from .app import create_app
from .config import Settings, load_settings

log = logging.getLogger("windtunnel")


class _HttpsServer(uvicorn.Server):
    """The HTTPS listener beside the main one: the same app, without its own lifespan (the Core
    starts once) and without signal handlers (the main server stops it)."""

    @contextlib.contextmanager
    def capture_signals(self) -> Iterator[None]:
        yield


class _MainServer(uvicorn.Server):
    """The HTTP listener, which runs the app's lifespan and stops the HTTPS one with it."""

    companion: uvicorn.Server | None = None

    def __init__(self, config: uvicorn.Config) -> None:
        super().__init__(config)
        self.up = asyncio.Event()  # set once the app has started and the socket listens

    async def startup(self, sockets: list | None = None) -> None:  # type: ignore[override]
        await super().startup(sockets)
        if not self.should_exit:
            self.up.set()

    def handle_exit(self, sig: int, frame: object) -> None:  # type: ignore[override]
        if self.companion:
            self.companion.should_exit = True
        super().handle_exit(sig, frame)  # type: ignore[arg-type]


def make_servers(settings: Settings, app: object, **common: object) -> tuple[_MainServer, _HttpsServer | None]:
    """HTTP on settings.port; HTTPS on settings.https_port too when the certificate is there (D54)."""
    main = _MainServer(uvicorn.Config(app, host=settings.host, port=settings.port, **common))  # type: ignore[arg-type]
    cert, key = settings.tls_cert, settings.tls_key
    if not (cert and key and cert.exists() and key.exists()):
        if cert or key:
            log.warning("HTTPS is off: the certificate %s or its key %s is missing", cert, key)
        return main, None
    https = _HttpsServer(uvicorn.Config(app, host=settings.host, port=settings.https_port, lifespan="off",  # type: ignore[arg-type]
                                        ssl_certfile=str(cert), ssl_keyfile=str(key), **common))
    main.companion = https
    return main, https


async def run_servers(main: _MainServer, https: _HttpsServer | None) -> None:
    """Runs both; the HTTPS server starts once the app has started (it never sees a request
    before) and stops with the main one."""
    if https is None:
        await main.serve()
        return
    task = asyncio.create_task(main.serve())
    up = asyncio.create_task(main.up.wait())
    await asyncio.wait({task, up}, return_when=asyncio.FIRST_COMPLETED)
    up.cancel()
    companion = asyncio.create_task(https.serve()) if main.up.is_set() and not task.done() else None
    try:
        await task
    finally:
        https.should_exit = True
        if companion:
            await companion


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
    servers = make_servers(settings, app, log_level=args.log_level, ws_ping_interval=5, ws_ping_timeout=15,
                           proxy_headers=False,
                           # Node messages are at most 16 KiB (node protocol), the UI's are small: a larger
                           # message is refused before it is read into memory (the default allows 16 MiB).
                           ws_max_size=64 * 1024)
    asyncio.run(run_servers(*servers))


if __name__ == "__main__":
    main()
