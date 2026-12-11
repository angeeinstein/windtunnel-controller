# The screens at a glance

The wind tunnel is run from one web page: on the touchscreen at the tunnel, or on a laptop or
phone on the tunnel's Wi-Fi. Every screen is in the navigation (on the left; at the bottom on
phones and on the small touchscreen, where on a phone Nodes, System and Help are under
**More**). This page says what each screen is for
and where to find things.

![The Tunnel screen: navigation on the left, the status at the top, STOP at the top right](img/screen-tunnel.webp "The Tunnel screen")

## The header {#header}

* **Status chips**: the fan, each node (green: online), recording, the internet. Tap one to
  open its screen.
* **The lock** asks for the **admin PIN**. Changes to the setup (nodes, calibrations,
  software, network) need it; buttons that need it show a small lock. Once unlocked, it
  stays unlocked for 10 minutes; tap the open lock to lock again. See
  [The admin PIN](help:start/what-is-what#admin-pin).
* **STOP** stops the fan from every screen, also while a dialog is open. See
  [STOP and what stops by itself](help:tunnel/stop-and-safety).
* A red bar under the header says why the fan was stopped, or that the connection to the
  tunnel computer was lost (the values shown are then the last ones received). See
  [Alarms and warnings](help:tunnel/alarms).

## Tunnel {#tunnel}

Running the tunnel. **Fan control**: choose **Airspeed** (the controller holds the airspeed
you set) or **Fan power** (a fixed power, without the controller), set the value with the
slider, the ± buttons or by tapping the number, then **Start** and **Stop fan**. **Now**
shows the airspeed, how far it is from the target, whether it is steady, and the model and
its angle of attack. See [Running the fan](help:tunnel/fan-control).
**Measurement** starts and ends a **run** (a named time range in the recording; see
[Runs](help:measuring/runs)) and has **Zero airspeed** and **Tare balance** (only with the
fan stopped and no flow; see [Zero and tare](help:tunnel/zero-and-tare)). The
[plots](help:measuring/plots) show the airspeed and the forces live; the cards on the right
show every main value.

## Model {#model}

The model in the tunnel: choose it from the library (**Change model**) or enter its
dimensions (**Edit**), and set its angle of attack. The drawing shows where lift, drag and
the moment act. The reference values (area, length) are used for the coefficients. See
[The model and the model library](help:balance/models).

## Data {#data}

Everything is recorded all the time. Here you see the history, select a range by dragging
across it, save a range as a **run**, open runs in a plot, and **export** them as CSV to a
USB stick or as a download. See [Runs](help:measuring/runs),
[Exporting data](help:measuring/data-export), [USB stick](help:measuring/usb-stick) and
[Storage](help:system/storage).

## Sequences {#sequences}

Programs that run measurements by themselves: set the airspeed, the model's angle and
outputs on the nodes, wait until the air is steady, and capture results into a table. A
sequence is built from blocks (on the touchscreen) or written as code; both are the same
program. **STOP** ends a running sequence at once.
See [Your first sequence](help:sequences/first-sequence) and
[Results tables](help:sequences/results).

## Channels {#channels}

Every value the tunnel knows: what the nodes measure, how it is turned into a physical value
(scaled sensors, formulas), and which channel the tunnel uses for the airspeed, the air
temperature and the forces. **Constants** such as the ambient pressure and the air
temperature are typed in here. **New channel** adds a scaled sensor or a formula (admin
PIN). See [Channels](help:channels/channels) and [Formulas](help:channels/formulas).

## Nodes {#nodes}

The ESP32 boards that measure and switch: each one's state, parts, pins and channels, and
the controls of its outputs. **Add node** flashes and adopts a new board (admin PIN); see
[Adding a node](help:nodes/adding-a-node) and [Configuring a node](help:nodes/configuring).

## System {#system}

**Calibration** (the next section), software updates, the tunnel's Wi-Fi and the internet
uplink, the addresses to open the page on other devices, the display (theme, airspeed unit,
decimal separator: anyone can change these), the time, and the admin PIN and power.
See [Updating the software](help:system/updates),
[The tunnel's Wi-Fi and internet](help:system/network), [The admin PIN](help:system/pin-and-access)
and [The clock, restarting and switching off](help:system/clock-and-power).

## Calibration {#calibration}

Opened from System → *Calibration*. **Airspeed**: the pressure sensor's calibration curve
(see [Airspeed](help:calibration/airspeed)). **Airspeed controller**: its settings and the
automatic **tuning** that measures the tunnel and proposes settings, with the test section
empty (see [Tuning the airspeed controller](help:calibration/controller-tuning)). **Fan**:
measure the output voltage with a multimeter (see
[The fan output and the drive](help:calibration/fan-output)). **Force balance**: tare, its
setup and the weight calibration; see [Setting up the force balance](help:balance/balance-setup)
and [Quick calibration of the force balance](help:balance/quick-calibration). Each panel's
**?** opens its page. New calibrations and the tuning need the admin PIN; zero and tare do
not.

## Help {#help}

This help. The **?** button beside a screen's title opens the page about that screen; the
**?** in a dialog opens it above the dialog, and **Back to the dialog** returns to it with
everything as it was. **Search the help** looks through every page.
