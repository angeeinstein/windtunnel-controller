# Common problems

What to do when something does not work, sorted by what you see. Each section names the
likely causes and the steps to try, the simplest first. Some steps need a terminal on the
tunnel computer: see [Where to look](help:troubleshooting/logs-and-info#terminal) for how to
open one and what to send when asking for help.

> **Warning:** When people or the tunnel are in danger, press the red **NOT-AUS** on the
> drive cabinet, not a button on the screen.

## The screen does not load {#screen}

**On the touchscreen.** After switching on, the page waits for the tunnel software and
appears by itself; give it a minute. After an update it reloads by itself.

**On a laptop or phone:**

1. Check that it is on the tunnel's Wi-Fi (normally `windtunnel`).
2. Open `http://10.42.0.1/`. A name ending in `.local` does not work on every device.
3. With `https://`, accept the certificate warning (**Advanced**, then **Proceed**), or use
   `http://`.

**A red bar says the connection was lost:** the values on the screen are the last ones
received. It reconnects by itself when the tunnel software is back.

**If it stays blank**, in a terminal on the Pi:

```bash
./windtunnel logs                 # the tunnel software's log
systemctl status windtunnel       # is it running?
./windtunnel apply                # repairs whatever is broken (safe to repeat)
```

If the tunnel software stops or hangs, the system restarts it within a few seconds. The first
start after an update can take several minutes while the database is copied. After a rollback, see [Updating the software](help:system/updates#rollback).

## A node does not appear or goes offline {#node-offline}

The [Nodes](app:nodes) screen shows each node's state.

1. **Power:** is the node's USB cable or supply plugged in? Look at its LED (see
   [The node's LED](help:nodes/adding-a-node#led)): fast blue blink, it does not find the
   Wi-Fi; yellow double blink, it is on the Wi-Fi but the Pi does not answer.
2. **Distance:** bring it closer to the Pi. The **Connected** table under System →
   *Tunnel network* shows each node's signal.
3. **Network changed:** if the tunnel's Wi-Fi was renamed while the node was off, it still
   looks for the old one: flash it again ([Adding a node](help:nodes/adding-a-node)).
4. **A new board** that never appeared: it must be flashed and adopted first.

What a node going offline does while measuring:

* the **pitot node** in airspeed mode: the fan holds its power for up to 5 s, then stops
  (*Airspeed signal lost*);
* a node whose output a **sequence** sets: the sequence fails when it reaches that output;
* a **motor's** node: its failsafe stops the motor within 1 s.

The node's own log lines reach the tunnel software's log: `./windtunnel logs`.

## Flashing fails {#flashing}

See also [Adding a node](help:nodes/adding-a-node#troubleshooting).

1. *No ESP32 found:* try another USB cable (charge-only cables are common), then
   **Search again**; try another port.
2. *The ESP32 does not answer* or *Flashing failed:* try another cable, then hold the board's
   **BOOT** button while it connects (or hold BOOT, tap **EN**, let go of BOOT), and flash again. Flashing already retries at a lower speed by itself.
3. *The node restarts again and again:* its power drops. Another port or cable, or a
   powered hub.
4. From a laptop: only Chrome or Edge on a computer, and only over `https://`.

In a terminal on the Pi: `ls /dev/serial/by-id/` lists the boards it sees, and
`./windtunnel logs agent` shows the log of the part that flashes them.

## Airspeed reads negative or zero {#airspeed}

**Negative** (clearly below 0 with the fan running): the two pitot tubes are swapped on the
pressure sensor. Swap them. Airspeed mode refuses to start while it reads negative (*The
airspeed reads negative: the pitot tubes are probably swapped*) and stops the fan if it
happens while running.

**Slightly off zero with the fan stopped:** zero it. With the fan stopped and the air still,
[Tunnel](app:tunnel) → **Zero airspeed** → **Zero now**. *There is still flow in the
tunnel* means: wait until the air is still.

**Zero while the fan runs:**

* the drive cabinet is not on *external setpoint*, so the fan does not follow the screen;
* a pitot tube is off or kinked;
* the pitot node is offline (then there is no airspeed at all: *No current airspeed
  reading. Check that the Pitot node is online.*);
* no pressure sensor is chosen for the airspeed: [Channels](app:channels) → *Airspeed*
  (*No pitot pressure is chosen*).

**Lower than expected:** with a measured fan curve, the tunnel warns *… but the airspeed
reads … Check the pitot tubes for a leak or a kink.*

## The fan does not react {#fan}

1. **Start is refused:** the message says why.

   | Message | What to do |
   |---|---|
   | *… is in progress. The fan can start when it is done.* | An update, zero or tare runs. Wait. |
   | *No current airspeed reading …* | Airspeed mode needs the pitot node. Check it, or use fan power mode. |
   | *The fan can't start. …* under **Start**, or *The fan output is not ready …* | It says why: no output is chosen for the fan, the fan node is offline, or its output is not set up safely. See [The fan output and the drive](help:calibration/fan-output#fan-node). |

2. **The screen says it runs, but the fan does not turn:** the drive cabinet must be on
   **external setpoint** and switched on, and the BNC cable plugged in.
3. **Check the output voltage** (fan off, BNC unplugged from the drive, multimeter on the
   output): System → Calibration → *Fan* → **Measure output voltage**. It should follow the
   fan power: 0 V stopped, 10 V full.
4. On the **Nodes** screen the fan node must be *online*, and its output must say
   *drives the fan*. Below it, it shows the value it drives now.

## An alarm stopped the fan {#alarm}

A red bar under the header says why. Tap **Dismiss** once you know the cause. The full table
is in [STOP and what stops by itself](help:tunnel/stop-and-safety#automatic).

| The bar says | Likely cause |
|---|---|
| *Airspeed signal lost …* | The pitot node dropped off the Wi-Fi for more than 5 s, or lost power. |
| *The airspeed reads negative …* | The pitot tubes are swapped. |
| *The fan output was above 40 % for 10 s but the airspeed stayed near 0* | The cabinet is not on external setpoint, or a pitot tube is off. |
| *The airspeed was above … m/s* | More than 3 m/s over the maximum airspeed for 3 s. |
| *No screen connected: the fan was stopped.* | For 60 s no page was open: the touchscreen's browser crashed, a laptop was closed, the Wi-Fi was lost. |
| *The fan output could not be written* | A fault of the fan output on the Pi. See `./windtunnel logs`. |

## Load cell readings are noisy or jumping {#load-cells}

1. **Is the node online,** and is each cell's channel changing when you press its cell by
   hand? A cell that stays flat: check the pins under **Configure** on the Nodes screen,
   and the wiring. HX711 boards go on **3.3 V**, not 5 V.
2. **Tare** after every change: [Tunnel](app:tunnel) → **Tare balance** (fan stopped, air
   still, nobody touching the model or the balance). The model's own weight shifts when it
   is changed or its angle is turned.
3. **See what the cells really do:** export a range with the layout *Every sample*
   ([Exporting data](help:measuring/data-export#every-sample)): every reading with its
   status (`saturated`, `out of range`, `sensor error` …) and no averaging.
4. **Measure the noise:** the sequence in
   [Repeat and average](help:sequences/examples#noise-check) gives each channel's spread
   at one operating point.

## The balance reads wrong {#balance}

1. **Tare it** where it is mounted, with the fan stopped and the air still. A balance
   calibrated the other way up reads its own weight the wrong way until it is tared in
   place.
2. **Calibrated?** The Calibration screen says whether the balance uses *cell scales* from a
   calibration, and the Tunnel and Model screens mark loads that are still nominal. See
   [Quick calibration of the force balance](help:balance/quick-calibration).
3. **Drag tilting the lift cells:** the quick calibration does not measure how the loads
   mix. Only the full calibration in the tunnel does.
4. **Coefficients wrong, forces right:** the reference area and length come from the model:
   check them on the [Model](app:model) screen.

## The export is large or slow {#export}

* The **Every 0.1 s** layout grows with time × channels; **Every sample** with every stored
  sample (a fast pressure sensor gives 100 rows a second). Look at the **Preview** before
  saving, and choose the shorter range or *Every 0.1 s* when you can.
* **Include raw node values** adds many columns; leave it off unless you need them.
* A download streams: it may take a while to start. Leave the page open until the browser
  says it is complete.
* A FAT32 stick cannot hold files above 4 GB: use exFAT, or a shorter range.

See [Exporting data](help:measuring/data-export).

## The update fails {#update-fails}

1. Read the log in the **Software update** panel: its last lines say where it stopped.
2. **No internet** is the most common cause: the *Internet* line must say *connected*. Turn
   on the phone's tethering or hotspot.
3. Then tap **Repair**: it finishes the job with the version that is installed.
4. *Stop the fan first …*: the update restarts the tunnel software. Stop the fan and any
   sequence.
5. *"…" is still running*, or in a terminal *an update, repair or setup is already running*:
   another job runs (maybe started elsewhere). Wait for it.

In a terminal, the logs of past updates: `sudo ls /var/lib/windtunnel-agent/jobs/`, or
`sudo journalctl -u 'windtunnel-job-*'`. See [Updating the software](help:system/updates).

## The access point is gone {#access-point}

1. **Wait 3 minutes** if someone just changed the network: an unconfirmed change goes back
   by itself. Look for the new name too.
2. `./windtunnel info` shows the network's name and password.
3. In a terminal: `nmcli connection show wt-ap`, then `sudo nmcli connection up wt-ap`.
4. `./windtunnel apply` sets the network up again.
5. Still missing: check the Wi-Fi country (`wt_wifi_country` in `config/local.yml`) and
   `journalctl -u NetworkManager`.

By default the access point gives no internet to laptops and phones: that is intended
(`wt_ap_share_internet: true` in `config/local.yml` changes it, see
[The tunnel's Wi-Fi and internet](help:system/network#uplink)).
