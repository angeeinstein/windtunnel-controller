# Where to look, and what to send

When something does not work, the screens often say why already. If not, the tunnel
computer keeps logs: what its parts did, with the time. This page lists where to look, from
the screens to the terminal, and what to send when you ask someone for help.

## On the screens {#screens}

| Where | What it shows |
|---|---|
| The **header** | The fan, each node (green: online), recording and the internet. A red bar under it says why the fan was stopped, or that the connection was lost. |
| [Nodes](app:nodes) | Each node's state, firmware and signal. When adding a node, step 3 reads its console and says which step hangs. |
| [System](app:system) → **Software update** | The installed version and node firmware, the internet, and the log of the last update, repair or rollback. |
| [System](app:system) → **Tunnel network** | The access point's name and the nodes connected to it, with their addresses and signal. |
| [System](app:system) → **Time** | Whether the clock is set and the nodes synced. |
| [Data](app:data) → **Storage** | The disk, the size of the recording, and samples that could not be written (*Lost*). |
| A sequence's running view | How it ended, with the message and the line. |

## Open a terminal on the Pi {#terminal}

The commands below run on the tunnel computer, in the folder `~/windtunnel-controller`.
The easiest way is from a laptop on the tunnel's Wi-Fi:

```bash
ssh <your user>@10.42.0.1
cd ~/windtunnel-controller
```

`<your user>` is the account made when the Pi was installed. Over SSH you can copy the text
of the output, which is what you want to send.

## ./windtunnel info {#info}

```bash
./windtunnel info
```

One screen with the state of the tunnel computer:

| Line | What it says |
|---|---|
| `Profile`, `Host` | `tunnel` (the real one) or `demo`, and the computer's name |
| `Addresses`, `Open` | Its addresses on each network, and what to open in a browser |
| `Wi-Fi` | The access point's name and password |
| `Admin PIN` | The current [admin PIN](help:system/pin-and-access) |
| `Version` | The installed version and branch (*none: rolled back* after a rollback) |
| `Power` | *ok*, or *UNDERVOLTAGE*: use the official 27 W supply and power the touchscreen separately |
| `Backend`, `Firmware` | The tunnel software's version, and whether the node firmware is downloaded |
| `Service` | Whether `windtunnel` (the tunnel software) and `windtunnel-agent` (its helper for updates, network, USB and flashing) are `active` |
| `Restart needed` | Only when a setting needs a restart: `sudo reboot` |

## ./windtunnel logs {#logs}

```bash
./windtunnel logs           # the tunnel software (the default)
./windtunnel logs agent     # updates, network, USB sticks, flashing, time, restart
./windtunnel logs kiosk     # the touchscreen's browser
```

Each shows the last 200 lines and then follows new ones as they come; **Ctrl+C** stops it.
The nodes' own log lines appear in the tunnel software's log once they are connected.

To save the text instead of watching it:

```bash
./windtunnel logs | tail -100
sudo journalctl -b -u windtunnel --no-pager > ~/backend.log   # everything since the last start
```

The logs of past updates, repairs and flashes are in `/var/lib/windtunnel-agent/jobs/` (the
newest 30; readable with `sudo`), and all of them together with
`sudo journalctl -u 'windtunnel-job-*'`.

## What to send when asking for help {#asking}

1. **What you did and what you saw:** the screen, the button, the exact message (a photo of
   the screen is fine), and the time it happened.
2. The output of `./windtunnel info`.
3. The last lines of the logs:

   ```bash
   ./windtunnel logs | tail -100
   ./windtunnel logs agent | tail -100
   ```

4. For an update, the log shown in the **Software update** panel.
5. For a sequence: its code (Sequences → the sequence → **Code**) and the message it ended
   with.

> **Note:** `./windtunnel info` shows the Wi-Fi password and the admin PIN. Leave those
> lines out when you post the output somewhere public.
