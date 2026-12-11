# Storage: what is recorded and how long it stays

The tunnel records every channel all the time, on the tunnel computer's SSD: you never have
to start a recording, and nothing is lost when you forget a run. This page says how much
space that takes, what happens while the tunnel stands idle, when old data is deleted, and
how to keep a run for good.

## What is recorded {#what}

* **Every channel, all the time:** the airspeed, the fan output and setpoint, the forces and
  coefficients, every sensor on the nodes (also their raw readings), and the formulas, each
  sample with its time and status.
* **Runs:** a name, notes and a time range in that recording. A run is only a label: the
  samples are recorded with or without it.
* **Results tables** of sequences, **events** (stops of the fan, alarms, the steps and marks of
  sequences), **calibrations** and **settings**.

At full rate this is about **40 MB per hour** (roughly 300 to 500 samples a second while
the nodes send).

## While the tunnel stands idle {#idle}

When the fan is off, no run is open and no sequence runs **for more than 10 minutes**, every
channel is stored as **one mean per second** instead of every sample. A tunnel left switched
on overnight thus fills the disk much more slowly.

Full rate comes back at once when the fan starts, a run starts or a sequence starts. Nothing
is lost while the tunnel is in use. While it is idle, the [Data](app:data) screen's
**Storage** panel shows an *Idle* line.

## The Storage panel {#panel}

[Data](app:data) → **Storage** shows:

| Line | What it says |
|---|---|
| The bar and **Disk** | How much of the SSD is used, e.g. *48 GB of 470 GB used* |
| **Measurement data** | The size of the recording, and about how much one hour of recording takes on average |
| **Retention** | *Keep everything; the oldest data is deleted only when less than 10 % of the disk is free* |
| **Idle** | Only while the tunnel is idle (above): *Nothing running for 10 min: every channel is stored as 1 s means* |
| **Lost** | Only if samples could not be written (shown in red) |

## When old data is deleted {#retention}

Nothing is deleted while there is room. Once an hour the tunnel computer checks the free
space; when **less than 10 % of the disk is free**, it deletes the **oldest day of samples**,
then checks again, until 10 % is free.

* Samples inside a run marked **Keep** are never deleted to free space (see below).
* Only samples are deleted: runs, results tables, calibrations and settings stay.
* If kept runs fill the disk, nothing more can be deleted and the disk fills up. Then new
  samples cannot be stored: the chip at the top turns red, *Recording error*, and the Data
  screen counts them as **Lost**. Export the kept runs you have saved elsewhere, un-tick
  **Keep** on them, and the next hourly check frees the space.

## Keep a run {#keep}

1. Open [Data](app:data). In **Runs**, tap **Edit** beside the run.
2. Tick **Keep this run when old data is deleted to free space**.
3. Tap **Save**.

Use it for the runs that matter, like the final measurements of a project. Even so, export
them: the SSD is not a backup.

## Exports use no space on the Pi {#exports}

* **Download to this device** streams the file: the Pi writes the rows while your device
  receives them, and nothing is stored on the Pi.
* **Save to USB stick** writes straight to the stick.

So a large export never fills the tunnel computer's disk. See
[Exporting data](help:measuring/data-export).

## Updates {#updates}

An update that changes the database's layout first copies the database to
`/var/lib/windtunnel/backups/`. Only the newest copy is kept, and none is made when the disk
would get too full. See [Updating the software](help:system/updates#what-it-does).
