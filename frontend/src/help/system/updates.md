# Updating the software

The tunnel's software comes from its repository on GitHub. An update gets the newest
version, installs it and restarts the tunnel software; recorded data, calibrations and
settings stay. You can update from the System screen or from a terminal on the Pi, go back
to the version before (roll back), and set the installed version up again (repair). An
update needs internet on the Pi.

![The Software update panel on the System screen](img/system-update.webp "System → Software update")

## Before you update {#before}

* **Stop the fan and any sequence.** The update restarts the tunnel software, which stops
  the fan. The buttons refuse while the fan or a sequence runs (*Stop the fan first …*,
  *Stop the sequence "…" first …*). An open run ends.
* **Internet:** the *Internet* line of the panel must say *connected*. If it says *offline*,
  turn on the phone hotspot (saved network) or USB tethering; see
  [The tunnel's Wi-Fi and internet](help:system/network#uplink).
* Updating needs the [admin PIN](help:system/pin-and-access).

## Update from the System screen {#update-ui}

1. Open [System](app:system). The **Software update** panel shows **Installed** (the
   version, its branch and commit), the **Node firmware** that comes with it, and the
   **Internet**.
2. Tap **Check for updates**. It says *Up to date*, or *3 updates available* with the list of
   changes.
3. Tap **Install update**, then **Install** in the question. The log of the update appears
   under the buttons, with *Installing the update…*.
4. Wait. Near the end the tunnel software restarts: *Restarting the tunnel software…*. The
   page reconnects and reloads by itself. The fan cannot be started meanwhile.
5. At the end the panel says *✓ Update installed. Running version main @ abc1234 (before:
   …). Node firmware …* Tap **OK** to hide the message (it hides by itself after 6 hours).

A first update can take several minutes: packages, the web pages and new node firmware may
be built or downloaded.

If it fails, the panel says *✗ … failed* with the reason, and the log shows where it
stopped. Most often the internet was gone. Fix the cause, then tap **Repair**.

## Update from a terminal {#update-cli}

On the Pi (in a terminal, or over SSH from a laptop on the tunnel's Wi-Fi:
`ssh <your user>@10.42.0.1`):

```bash
cd ~/windtunnel-controller
./windtunnel update
```

It gets the newest version of the branch the Pi follows, lists the new changes, remembers
the version it replaced (for a rollback) and applies the new one. It asks for your
password once (sudo). Without internet it says *Could not fetch updates (offline?)* and
repairs the current version instead.

Only one update, repair or rollback runs at a time, from the screen or a terminal: a second
one says *an update, repair or setup is already running* and stops.

## What an update does {#what-it-does}

* It installs the new version of everything the repository describes: the tunnel software,
  the web pages, the settings of the Pi, and the node firmware that version needs.
* **Measurement data, runs, results, calibrations and settings stay.** They are kept outside
  the software, in `/var/lib/windtunnel/`.
* When a new version changes how the database is laid out, the update first copies the
  database to `/var/lib/windtunnel/backups/` (only the newest copy is kept, and none when the
  disk would get too full).
* If it fails halfway, the running version stays where possible: downloads and the web
  pages are made before anything is replaced. **Repair** finishes the job once the cause is
  fixed.

## Node firmware {#node-firmware}

Each software version comes with the node firmware it needs (*Node firmware 1.0.3 bundled*
on the System screen). When an update brings a new one:

1. Open [Nodes](app:nodes). The button **Update all nodes** appears when an online node runs
   another firmware than the one bundled.
2. Stop the fan (a node restarts after its update), tap **Update all nodes**, then **Start
   update** (admin PIN).
3. Each node downloads the firmware from the Pi, restarts, and must then stay connected for
   45 s. The dialog shows the steps for each node and ends with *Updated.*

A node that does not come up with the new firmware goes back to its old one by itself.

## Roll back {#rollback}

If something is wrong after an update, go back to the version that was installed before it:

* on the System screen: **Roll back**, then **Roll back** in the question (admin PIN);
* or in a terminal: `./windtunnel rollback`.

After a rollback, the Pi is *not on a branch* and **updates are paused**:

* `./windtunnel update` (or Check and Install on the System screen) returns to the newest
  version;
* `./windtunnel rollback` again returns to where the rollback started.

A rollback changes the software only; recorded data stays. The nodes may then run a newer
firmware than the rolled-back version bundles: **Update all nodes** offers to put them on
the bundled one.

> **Warning:** If the newer version had changed the database layout, the older version
> refuses to start on it rather than write into a layout it does not know. The page then
> does not load. `./windtunnel update` brings the newer version back. Going back to the
> database copy from before the update loses everything recorded since: only do it after
> exporting that data, and ask the person responsible for the tunnel.

## Repair {#repair}

**Repair** (System screen) or `./windtunnel apply` (terminal) sets the installed version up
again, as the installer does: it puts back anything that was changed or broken. It is safe
to run at any time and needs no internet when nothing has changed. Use it when something
is wrong and you don't know what, and after a failed update once its cause is fixed.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *Could not check for updates: …* | The Pi has no internet, or GitHub cannot be reached. Check the *Internet* line; see [the uplink](help:system/network#uplink). |
| **Install update** is grey | There is nothing new: tap **Check for updates** first. |
| *Stop the fan first …* / *Stop the sequence … first* | The update restarts the tunnel software. Stop the fan or the sequence, then try again. |
| *"…" is still running* | Another job (an update, flashing a node) is running. Wait until it has finished. |
| *✗ Update failed* | Read the log in the panel. Fix the cause (often: no internet), then tap **Repair**. |
| *the checkout has local changes …* (terminal) | Someone changed files in `~/windtunnel-controller`. `git status` shows which. |
| The page does not load after a rollback | See the warning above: `./windtunnel update`. |

More in [Common problems](help:troubleshooting/common-problems#update-fails).
