# The clock, restarting and switching off

Every recorded value is stamped with the time, so the tunnel computer's clock matters. It
keeps the time with a battery when switched off, sets itself from the internet when it has
internet, and gives the time to the nodes. This page also says how to restart and switch
off the tunnel computer safely: from the System screen or with its power button.

## The clock {#clock}

[System](app:system) → **Time** shows:

* **Now:** the tunnel computer's date and time.
* **Clock:** *Synced from the internet* while the Pi follows a time server, else *Set
  (battery-backed clock, synced from the internet when available)*, or in red *Not set: set
  the time by hand*.
* **Nodes:** *get their time from the Pi*, or in red the nodes that are *not synced yet*.

How the time is kept:

* With internet (the phone's tethering or hotspot), the Pi sets its clock from time servers
  on the internet within about a minute.
* Without internet, a small **battery** on the Pi (the RTC battery) keeps the clock running
  while it is switched off.
* The nodes ask the Pi for the time every 10 minutes, also when the Pi has no internet.

The clock counts as **not set** when it is before 2026, or earlier than the newest data
already recorded: then the battery is empty and there was no internet since.

## Set the time by hand {#set-time}

Only needed without internet and with an empty clock battery.

1. [System](app:system) → **Time** → **Set time by hand** (admin PIN).
2. Enter the **Date and time (local)**, for example from your phone.
3. Tap **Set time**. *Time set.*

* Recorded data keeps the times it was stored with.
* While the clock is synced from the internet, it is not set by hand: **Set time by hand** is
  greyed out, with the reason under it (the Pi checks this every 10 s).
* Simpler, if a phone is at hand: turn on USB tethering or the hotspot for a minute; the
  clock sets itself.

## The clock battery {#rtc-battery}

The battery is a small cell plugged into the Pi. The official rechargeable
ML-2020 cell is charged by the Pi only when the setting `wt_rtc_rechargeable: true` is in
`config/local.yml` (then `./windtunnel apply` and a restart).

> **Warning:** Never switch on charging for a non-rechargeable cell such as a CR2032.

If *Not set* comes back after every power cut, the cell is empty or missing.

## Restart or shut down from the screen {#restart}

[System](app:system) → **Admin & power** (admin PIN):

* **Restart Pi:** the fan stops, the touchscreen goes dark for about 40 s, and the nodes
  connect again by themselves.
* **Shut down:** the fan stops and the Pi switches off. Press its power button to switch it
  on again.

Neither works while an update, repair or the flashing of a node runs: wait until it has
finished.

## The power button {#power-button}

* **Pi off:** a press switches it on.
* **Pi on:** a short press asks on every screen *Shut down or restart the wind tunnel
  computer?* Tap **Shut down**, or press the button a second time, to switch it off; tap
  **Restart** to start it again (no PIN: whoever pressed it is at the tunnel). **Cancel**, or
  30 s without an answer, keeps it running. If the fan runs, it is stopped first.
* If no screen is connected, nobody could answer: a press then shuts down at once.
* While an update runs, it neither shuts down nor restarts, and the screens say why. Press again
  once it is done.
* **Holding the button down** cuts the power without shutting down. Use it only when the Pi
  no longer responds, and stop the drive at the cabinet first.

Switch the power off at the wall only once the screen has gone dark. See also
[STOP and what stops by itself](help:tunnel/stop-and-safety#power-button).

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *Not set: set the time by hand* | Connect the internet for a minute (phone tethering or hotspot), or **Set time by hand**. |
| A node is *not synced yet* | A node gets the time about a minute after it connects. If it stays, check on the [Nodes](app:nodes) screen that it is online. |
| *the clock is synchronised over the internet* | The clock is right: nothing to set. |
| *The computer cannot shut down now: …* | An update or another job runs. Press the button again once it is done. |
| The Pi does not react at all | Stop the drive at the cabinet, then hold the power button down until it switches off. |
