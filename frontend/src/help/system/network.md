# The tunnel's Wi-Fi and internet

The tunnel computer (a Raspberry Pi) makes its own Wi-Fi network, the **access point**.
The nodes connect to it, and so can laptops and phones to run the tunnel from there. It has
no internet. For updates and the clock, the Pi gets internet separately, through a phone:
a USB Wi-Fi stick on the phone's hotspot, or USB tethering. This page says how to connect,
which addresses to open, and how to change the network.

![The Tunnel network panel on the System screen](img/system-network.webp "System → Tunnel network")

## Connect a laptop or phone {#connect}

1. Find the network's name and password: [System](app:system) → **Tunnel network** shows
   the **Network name** (normally `windtunnel`) and, once the admin PIN is entered, the
   **Password**. On the Pi, `./windtunnel info` shows both too.
2. Join that Wi-Fi on the laptop or phone.
3. Open `http://10.42.0.1/` in the browser (or `http://windtunnel.local/`, or
   `http://windtunnel/`).

The page works there exactly as on the touchscreen: you can run the tunnel, and STOP works
from there too.

* The access point gives **no internet**, and it says so: a laptop that is also on a network
  cable keeps its internet over the cable, and a phone keeps its mobile data. So you can stay
  on both at once. A phone may still warn *No internet*: tell it to stay connected.
* If a name ending in `.local` does not open (some phones and company laptops), use the
  address `10.42.0.1`.

## The access point {#access-point}

| | |
|---|---|
| Name | `windtunnel` (can be changed) |
| Security | WPA2 with a password of 8 to 63 characters, made at the installation |
| Band | 2.4 GHz (the ESP32 nodes cannot use 5 GHz), channel 6 unless changed |
| The Pi's address | always `10.42.0.1`; also `windtunnel.local` and `windtunnel` |
| Addresses it hands out | `10.42.0.10` to `10.42.0.250` |

The **Connected** table in the panel lists the nodes on the network, with their address and
signal strength (in dBm: −50 is strong, −80 weak).

## Change the name, password or channel {#change}

A change takes effect at once and is **undone after 3 minutes unless you confirm it**, so a
typo cannot lock everyone out.

1. [System](app:system) → **Tunnel network** → **Change network** (admin PIN).
2. Enter the **Network name**, a **New password** (8 to 63 characters; leave it empty to keep
   the current one) and the **Channel** (1 to 11).
3. Tap **Apply**. The nodes are told the new settings first, so they follow by themselves.
4. The dialog says *New settings are active* and counts down. Laptops and phones on the
   access point lose it now: join the new network with them.
5. Tap **Keep new settings** within the 3 minutes, on the touchscreen (it does not use the
   Wi-Fi) or on a device that has joined the new network.

If nobody confirms, the old name, password and channel come back after 3 minutes, and the
nodes are given the old settings back too. While a change waits for its confirmation,
another change is refused: *An earlier change of the network waits for confirmation.*

> **Note:** A node that was switched off during the change still knows only the old
> network. Change the network back, or flash that node again (see
> [Adding a node](help:nodes/adding-a-node)).

## Internet for the Pi {#uplink}

The Pi needs internet only for updates and to set its clock. By default it does not share it
with the access point (`wt_ap_share_internet: true` in `config/local.yml` lets laptops on it
use the uplink), and the access point is never its way out. Any one of these works; the
*Internet* line under **Software update** says whether it has internet (*connected*, *no
internet*, *offline*).

* **USB tethering:** connect a phone by USB and turn on USB tethering on the phone. No
  setup needed.
* **Phone hotspot through a USB Wi-Fi stick:** plug the stick into the Pi. **Tunnel network**
  → **USB WiFi stick** says *found* once the Pi sees it (with its name, e.g. `wlan1`), and
  which network it is connected to; *not plugged in* if the Pi does not see it. Save the
  hotspot once: **Internet uplink networks** (admin PIN) lists the **Networks in range**;
  tap **Choose** next to the hotspot (or type its **Network name**), enter the **Password**
  and tap **Add network**. From then on the Pi joins it by itself whenever it is in range.
  **Look again** searches once more; **Forget** removes a saved network.

  ![Saving the phone hotspot for the USB Wi-Fi stick](img/system-uplink.webp "Tunnel network → Internet uplink networks")
* **A network cable**, if there is one at the tunnel.

## Open the page from the phone's network {#other-networks}

A laptop or phone on the same network as the Pi's internet (for example on your phone's
hotspot) can also open the page, with full control, and keeps its own internet. **Open on
other devices** on the System screen lists every address: by name
(`http://windtunnel.local`) and by network. Some hotspots keep their devices apart; then
only the access point works.

## HTTPS and the certificate warning {#https}

Every address also works with `https://`. It is needed only to **flash a node plugged into
a laptop** (in Chrome or Edge, see
[Adding a node](help:nodes/adding-a-node#flash-laptop)); everything else works over
`http://`.

The Pi uses its own certificate, which browsers do not know. The first time on each device
the browser warns (*Your connection is not private*): choose **Advanced**, then
**Proceed**. That is expected here.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| The network `windtunnel` is not in the list | Wait a minute after switching the Pi on. If a change was made, look for the new name, or wait 3 minutes for the old one to come back. See [Common problems](help:troubleshooting/common-problems#access-point). |
| The laptop joins but the page does not open | Use `http://10.42.0.1/` (not `https://` unless needed, and not a `.local` name). |
| *No internet* on the phone | Intended: the access point has none. Keep the phone on it. |
| **USB WiFi stick** says *not plugged in*, but it is | Plug it in again (another USB port), wait 10 s, reload the page. If it still is not found, Linux has no driver for this stick: use another stick, or USB tethering. |
| The Internet line says *offline* | Turn on the hotspot or USB tethering; check that the hotspot is saved under **Internet uplink networks**. |
| *no internet*: the uplink is connected, but GitHub cannot be reached | The phone itself has no data, or the network blocks GitHub. |
| *Node network* instead of *Tunnel network* | This is a test setup whose nodes use another Wi-Fi, set in `config/local.yml` on the computer. |
