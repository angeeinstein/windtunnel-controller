"""Live UI WebSocket (spec backend §10): snapshot on connect, 10 Hz state, subscribed samples, events."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from fastapi import WebSocket, WebSocketDisconnect

from .channels import is_valid
from .clock import now_us

if TYPE_CHECKING:
    from .app import Core

log = logging.getLogger("windtunnel.ui")
MAX_SUBSCRIPTIONS = 32


@dataclass(eq=False)
class Client:
    ws: WebSocket
    token: str | None
    subs: set[str] = field(default_factory=set)
    sent_t: dict[str, int] = field(default_factory=dict)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    async def send(self, msg: dict) -> None:
        async with self.lock:
            await self.ws.send_text(json.dumps(msg, separators=(",", ":"), allow_nan=False))


SEND_TIMEOUT_S = 1.0  # one live frame to one screen


class UiHub:
    def __init__(self, core: Core) -> None:
        self.core = core
        self.clients: set[Client] = set()
        self._stats_cache: dict[str, dict] = {}
        self._frame = 0
        self.loop: asyncio.AbstractEventLoop | None = None

    def event(self, kind: str, data: dict) -> None:
        """Broadcast an event; safe to call from the event loop or from worker threads."""
        msg = {"t": "event", "kind": kind, "data": data}
        loop = self.loop
        if loop is None or loop.is_closed():
            return
        for c in list(self.clients):
            loop.call_soon_threadsafe(lambda c=c: loop.create_task(self._safe_send(c, msg)))

    async def _safe_send(self, c: Client, msg: dict) -> None:
        try:
            await c.send(msg)
        except Exception:  # noqa: BLE001 - client went away
            self.clients.discard(c)

    def values(self, with_stats: bool) -> dict[str, Any]:
        store = self.core.store
        now = now_us()
        out: dict[str, Any] = {}
        for key, ch in store.channels.items():
            s = store.latest.get(key)
            fresh = bool(s and now - s[0] <= ch.max_age_ms * 1000)
            item: dict[str, Any] = {
                "v": None if not s or s[1] is None else round(s[1], 6),
                "st": s[2] if s else None, "t": s[0] if s else None, "fresh": fresh and bool(s and is_valid(s[2])),
            }
            if with_stats:
                self._stats_cache[key] = store.stats(key, 5.0, now).as_dict()
            item["stats"] = self._stats_cache.get(key)
            out[key] = item
        return out

    def clock_stepped(self) -> None:
        """The live buffers were reset: every client continues its sample stream from now."""
        now = now_us()
        for c in self.clients:
            for k in c.sent_t:
                c.sent_t[k] = now

    def snapshot(self, token: str | None) -> dict:
        core = self.core
        return {
            "t": "snapshot", "server_time": now_us(), "mode": core.settings.mode,
            "simulated": core.settings.simulated,
            "channels": [c.meta() for c in core.store.channels.values()],
            "values": self.values(True),
            "control": core.control.state_dict(), "controller": core.control.settings_dict(),
            "nodes": core.hub.summary(), "run": core.runs.open_run(), "sequence": core.sequences.status(),
            "constants": core.deriver.constants_dict(), "admin_remaining": core.auth.remaining(token),
            "pin": core.auth.info(core.settings.simulated),
            "display": core.db.get_setting("display", {"theme": "auto", "vunit": "m/s", "decimal": "."}),
            "system": core.system_flags(), "version": core.version(),
            "jobs": [j.as_dict(20) for j in core.jobs.jobs.values()],
        }

    async def handle(self, ws: WebSocket) -> None:
        await ws.accept()
        c = Client(ws=ws, token=ws.cookies.get("wt_admin"))
        self.clients.add(c)
        self.core.control.ui_clients = len(self.clients)
        try:
            await c.send(self.snapshot(c.token))
            while True:
                msg = json.loads(await ws.receive_text())
                await self._on_message(c, msg)
        except (WebSocketDisconnect, RuntimeError):
            pass
        except ValueError:
            log.warning("UI client sent invalid JSON")
        finally:
            self.clients.discard(c)
            self.core.control.ui_clients = len(self.clients)

    async def _on_message(self, c: Client, msg: dict) -> None:
        t = msg.get("t")
        ctl = self.core.control
        if t == "subscribe":
            keys = [k for k in (msg.get("channels") or []) if k in self.core.store.channels][:MAX_SUBSCRIPTIONS]
            new = set(keys) - c.subs
            c.subs = set(keys)
            now = now_us()
            for k in new:
                c.sent_t[k] = now
        elif t == "stop":
            ctl.stop("user")
        elif t == "target":
            if msg.get("axis") == "fan":
                ctl.set_manual(float(msg.get("value", 0)))
            else:
                ctl.set_target(float(msg.get("value", 0)))
        elif t == "ping":
            await c.send({"t": "pong", "server_time": now_us()})

    async def run(self) -> None:
        while True:
            await asyncio.sleep(0.1)
            self._frame += 1
            if not self.clients:
                continue
            try:
                await self._send_frame()
            except Exception:  # one bad frame must not end live updates for good
                log.exception("UI frame failed")

    async def _send_frame(self) -> None:
        core = self.core
        with_stats = self._frame % 5 == 0
        state = {"t": "state", "server_time": now_us(), "values": self.values(with_stats),
                 "control": core.control.state_dict(), "sequence": core.sequences.status()}
        if self._frame % 10 == 0:
            state["nodes"] = core.hub.summary()
            state["run"] = core.runs.open_run()
            state["system"] = core.system_flags()
        # All screens at once, each with a time limit: a slow one (a phone on poor WiFi) must not
        # hold up the others, least of all the touchscreen at the tunnel.
        await asyncio.gather(*(self._send_frame_to(c, state) for c in list(self.clients)))
        core.control.ui_clients = len(self.clients)

    async def _send_frame_to(self, c: Client, state: dict) -> None:
        try:
            msg = {**state, "admin_remaining": self.core.auth.remaining(c.token) if self._frame % 10 == 0 else None}
            async with asyncio.timeout(SEND_TIMEOUT_S):
                await c.send(msg)
                if c.subs:
                    await c.send({"t": "samples", "ch": self._new_samples(c)})
        except Exception:  # noqa: BLE001 - gone or too slow: drop it, its page reconnects by itself
            self.clients.discard(c)
            with contextlib.suppress(Exception):
                await asyncio.wait_for(c.ws.close(code=1013), 0.5)

    def _new_samples(self, c: Client) -> dict[str, list]:
        out: dict[str, list] = {}
        now = now_us()
        for k in c.subs:
            since = c.sent_t.get(k, now)
            if since > now:  # the clock stepped back: continue from the new "now"
                since = c.sent_t[k] = now
            # Oldest first, at most 400 per frame: the watermark only moves past what was sent,
            # so a burst (e.g. 500 Hz with 1 s node batches) continues in the next frame.
            rows = self.core.store.range(k, since + 1, now)[:400]
            if rows:
                c.sent_t[k] = rows[-1][0]
                out[k] = [[t, None if v is None else round(v, 6), st] for t, v, st in rows]
        return out
