# Spec: network and time

Status: **agreed draft** (decisions D18, D26–D29 in [06-decisions](../06-decisions.md)).

## Topology

```
                     ┌──────────────────────────── Raspberry Pi 5 ───────────────────────────┐
  ESP32 nodes ~~~~~~ │ wlan0 (built-in)  AP "windtunnel"  10.42.0.1/24   DHCP · DNS · mDNS · NTP│
  laptops/phones ~~~ │                                                                         │
  (optional)         │ backend  :80   UI · REST API · /api/ui/ws · /api/nodes/ws · /firmware   │
                     │                                                                         │
  phone hotspot ~~~~ │ wlan1 (USB WiFi stick)  or  usb0 (USB tethering)   ← internet uplink      │
                     │                                                    (updates, NTP only)  │
                     └─────────────────────────────────────────────────────────────────────────┘
```

## Access point (tunnel network)

| Item | Value |
|---|---|
| Interface | `wlan0` (built-in radio), used **only** as the AP |
| SSID / security | `windtunnel` (configurable), WPA2-PSK. The password is not considered secret (D12), but it is not committed to git; it is generated or set at install time. |
| Band / channel | 2.4 GHz (the ESP32 does not support 5 GHz), fixed channel (default 6), regulatory country `AT` |
| Pi address | **`10.42.0.1/24`** (fixed) |
| DHCP | NetworkManager "shared" mode (dnsmasq). Range `10.42.0.10–10.42.0.250`. |
| Name resolution | mDNS `windtunnel.local` (avahi). dnsmasq also answers `windtunnel` → 10.42.0.1. |
| Routing | By default, no forwarding or NAT from the AP to the uplink: nodes and clients on the AP get no internet. The option `wt_ap_share_internet` can enable it for laptops (see [deployment](deployment.md)). The AP never becomes the Pi's default route, and without that option its DHCP offers no gateway either, so a device on the AP keeps its other way to the internet (a laptop's cable, a phone's mobile data). The nodes need none: the server is on the same network. |

Node IP addresses are irrelevant to the system. Nodes connect *to* the Pi and
are identified by their device ID ([node-protocol](node-protocol.md#identity)).

## Internet uplink (updates only)

* Two supported uplinks: a **USB WiFi stick** (`wlan1`) that joins saved networks such as the owner's phone hotspot, or **USB tethering** from a phone (`usb0`). Whichever is present gets the default route.
* The AP must never become the default route.
* The UI shows the uplink state (none / connected / internet reachable) on the update page.
* Saved uplink networks are managed in the admin settings. The uplink is used for:
  * backend and frontend updates;
  * node firmware images, which are part of the release;
  * NTP;
  * nothing else.

## Server endpoints used by nodes

| Endpoint | Purpose |
|---|---|
| `http://<server>/api/nodes/probe` | Whether this is a wind tunnel server, asked before connecting |
| `ws://<server>/api/nodes/ws` | The persistent node link ([node-protocol](node-protocol.md)) |
| `http://<server>/firmware/<file>` | OTA images for nodes (read-only static files with a manifest) |
| `udp://<server>:123` | NTP/SNTP time |

How a node finds `<server>`, in this order:

1. the host configured in its provisioning data (default `10.42.0.1`);
2. the **DHCP gateway** address of its WiFi connection;
3. the mDNS name `windtunnel.local`.

Before it opens its WebSocket to a candidate, the node asks `GET http://<candidate>/api/nodes/probe`
with a plain request that follows no redirect, and goes on only when the answer is
`{"service":"windtunnel",…}`. A router on the gateway address often answers port 80 with a redirect
to its login page, and the WebSocket client follows redirects without closing the connection it
leaves; ten of them took all of a node's sockets (firmware 1.0.8), and it could not reach the Pi
again until it was reset. Should a node still run out of sockets, it restarts by itself.

## Time

* **Pi clock.** The Pi 5 RTC has a **backup battery** fitted: the official rechargeable ML‑2020 cell. Charging is enabled with `dtparam=rtc_bbat_vchg=3000000` in `config.txt`. Only enable it for a rechargeable cell.
* **Sync from the internet.** **chrony** syncs from internet NTP pools whenever the uplink has internet. Otherwise the RTC carries the time.
* **Serving time to nodes.** chrony also **serves time** on the AP (`allow 10.42.0.0/24`, `local stratum 10`), so nodes get time even when the Pi has never been online since boot.
* **Node clocks.** Nodes use ESP-IDF SNTP against the server and re-sync every 10 min. The first SNTP result steps the clock; after that, corrections under 100 ms are slewed, so the sample timestamps of a synced node never jump or go backwards, and larger ones step the clock. A node reports `time_synced` and its last sync offset in its status. Expected accuracy on the local AP is a few ms.
* **Timestamps.** All timestamps are **Unix time in microseconds (int64, UTC)**. Nodes timestamp samples at acquisition; a value that averages over a time window (a sensor's own averaging, or several conversions) at the middle of that window. The backend also records the receive time, so it can detect and correct a badly synced node: each `state` (every 5 s) carries the node's clock at sending (`ts`), and the smallest gap between it and the receive time over the last 4 is the node's offset. A node more than 250 ms behind (until it is back under 100 ms), or any amount ahead, has its sample times shifted by it, so after the Pi's clock steps its values stay current until its next sync. When either clock steps (the Pi's, seen against its monotonic clock; the node's, from the `time_offset_us` of its next `state`), the gaps measured before move with it, so the offset is right at once. The offset is not taken from the samples: an averaged sample is stamped well before it is sent.
* **Display.** The UI shows the system clock and warns when it is clearly wrong, for example a year before the software release date (RTC battery dead and never synced).
* **Clock steps.** When the wall clock steps back (time set by hand, or chrony stepping a wrong boot time once online), the backend notices it against the monotonic clock and resets its live buffers. Otherwise the samples from before the step would lie in the future and keep counting as fresh, and the controller could keep using a frozen airspeed. Stored data is kept, and screens reload their plots. A sample more than 1 s ahead of the clock never counts as live.
