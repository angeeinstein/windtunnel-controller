# The admin PIN

Anyone at the tunnel can run it: start and stop the fan, record runs, zero and tare, run
sequences, export data. Changes to the **setup** need the **admin PIN**, a number of 4 to 8
digits: it says "think before you change this" rather than guarding a secret. This page
says what needs it, how to unlock, how to change it, and where to find it.

## What needs the PIN {#what-needs-it}

| Needs the PIN | Needs no PIN |
|---|---|
| Adding, adopting, configuring, restarting and updating nodes | Starting and stopping the fan, STOP |
| New calibrations: airspeed, force balance, fan output, controller tuning | Zero airspeed and Tare balance |
| Adding and changing channels and what the tunnel uses | Starting, ending and naming runs; exporting |
| Making and changing sequences | Running, pausing and stopping sequences |
| Software updates, repair, rollback | Switching node outputs: lights, the model's servo |
| The tunnel's Wi-Fi and the internet uplink networks | The display settings (theme, airspeed unit, decimal separator) |
| Setting the clock, restarting and shutting down the Pi | Answering the power button's question |

Buttons that need it show a small lock.

## Unlock {#unlock}

1. Tap the **lock** at the top right (beside STOP), or a button with a lock.
2. Enter the PIN on the keypad. The dots show how many digits it has.
3. *Admin unlocked for 10 minutes*. The lock in the header is now open.

* The unlock lasts **10 minutes** and starts again with each change you make, so it does
  not run out while you work.
* It is for **this device and browser only**: unlocking on a laptop does not unlock the
  touchscreen.
* When it has run out in the middle of a change, the page asks for the PIN again; what you
  entered is kept.
* After a restart of the tunnel software, every device is locked again.
* **Lock** at once: tap the open lock in the header, or **Lock admin now** under
  System → *Admin & power*. Do it when you leave the tunnel.

A wrong PIN says *Wrong PIN. Try again.* There is no lockout after several tries.

## Change the PIN {#change}

1. [System](app:system) → **Admin & power** → **Change PIN** (enter the current PIN if
   asked).
2. Enter the new PIN, 4 to 8 digits, then enter it again.
3. *PIN changed.* Tell the new PIN to the person responsible for the tunnel.

## Forgot the PIN? {#forgot}

On the Pi, in a terminal or over SSH (`ssh <your user>@10.42.0.1` from a laptop on the
tunnel's Wi-Fi):

```bash
cd ~/windtunnel-controller
./windtunnel info
```

The line `Admin PIN:` shows the current PIN. The same command also shows the addresses, the
Wi-Fi name and password, the versions and whether the services run. Logging in to the Pi
needs the account set up when it was installed.

The first PIN is made at the installation: 4 random digits. In the demo it is `1234`, and
the keypad shows it.
