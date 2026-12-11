# Node firmware updates

All nodes run the same firmware. The Pi keeps one version of it, which comes with the tunnel
software: when the software is updated (System → *Software update*), a newer node firmware
may come along (that panel shows it as *Node firmware 1.1.0 bundled, for ESP32, …*). The
nodes are then updated over Wi-Fi from the Nodes screen; no cable is needed. This needs the admin PIN, and the fan must be stopped: each node restarts after its
update.

## Which version a node runs {#versions}

On each node's card, **Firmware** shows the version the node runs, and:

| Beside it | Meaning |
|---|---|
| *current* | The node runs the version the Pi has. |
| **Update to 1.1.0** | The node runs an older version. The button updates this node (admin PIN). |
| **Install 1.1.0 (older)** | The node runs a newer version than the Pi has, for example after the software was rolled back. The button installs the Pi's version, which goes back to it (admin PIN). |
| *updating 45 %* | An update is running. |

When at least one adopted, online node runs another version than the Pi's, the Nodes screen
shows **Update all nodes** at the top (**Install 1.1.0 on all nodes** when one of them runs a
newer version: the dialog then names those nodes).

## Update the nodes {#update}

1. Stop the fan and wait until no sequence runs. An update is refused while the fan runs:
   *Stop the fan first: a node restarts after its update.*
2. On [Nodes](app:nodes), tap **Update all nodes**, or **Update to …** on one node's card.
   Enter the admin PIN.
3. The dialog *Update node firmware* lists the nodes. Tap **Start update**.
4. The nodes are updated one after another. For each one you see:
   1. **Download**, with the percent: the node downloads the new firmware from the Pi and
      checks it. Its old firmware keeps running meanwhile.
   2. **Restart with …**: it restarts with the new firmware. Its data has a short gap.
   3. **Stay connected for 45 s**: the new firmware counts as good only after it has stayed
      connected to the Pi for 45 s.
5. When all are done, the dialog says **Updated.** and that every node runs the new firmware.

A node keeps its name, its configuration and its channels: the configuration is stored on
the node and on the Pi. Nodes that are offline are not updated; update them when they are
back.

## If an update fails {#failure}

The node protects itself: a firmware that does not work does not stay.

* **The download fails** (Wi-Fi gone, wrong file): the node keeps running its old firmware.
* **The new firmware does not come up**, crashes, or does not stay connected for 45 s within
  150 s of starting: the node goes back to its old firmware by itself.

The dialog then says **The update did not finish.** with the reason, for example *… went back
to 1.0.8: the new firmware did not confirm itself* or *… did not come back with the new
firmware*. Tap **Try again**. If it fails again, look at the node's Wi-Fi signal on its card
(bring it closer to the Pi), or flash it by USB.

| Message | Meaning |
|---|---|
| *Stop the fan first: a node restarts after its update.* | Stop the fan, wait for a running sequence to end, then start the update again. |
| *there is no firmware … for its chip* | The Pi's firmware has no build for this node's chip. |
| *No node firmware image is installed on this system.* | The Pi has no node firmware (System → *Software update* says *no image installed*). The software update installs it. |

## Flash a node by USB again {#usb}

A node that cannot be updated over the air (it does not come online, it was flashed for
another network, it keeps failing) is flashed again by USB, exactly as a new one:

1. Plug it into the Pi (or into a laptop with Chrome or Edge).
2. [Nodes](app:nodes) → **Add node**, and **Flash firmware** (see
   [Adding a node](help:nodes/adding-a-node#flash-pi)).
3. A node that was adopted before comes back with its old name and configuration: nothing
   else is to do.

Flashing by USB always writes the Pi's firmware version, and the tunnel's Wi-Fi settings.
