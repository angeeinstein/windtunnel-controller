# USB stick

The easiest way to take your data home from the touchscreen is a USB stick: plug it in,
save the export, eject it, pull it out. This page says which sticks work, where the file
goes, and why **Eject** matters. On a laptop or phone you can download the file instead
(see [Exporting data](help:measuring/data-export#export)).

![The USB stick panel on the Data screen, with a stick plugged in](img/usb-panel.webp "The USB stick panel")

## Which sticks work {#file-systems}

The stick must be formatted as one of:

| Format | Notes |
|---|---|
| **FAT32** | Most sticks come like this. One file can be at most **4 GB**. |
| **exFAT** | Larger sticks often come like this. No 4 GB limit. |
| **NTFS** | Windows' format. Works. |

Sticks formatted for a Mac (APFS, Mac OS Extended) or Linux (ext4 and others) cannot be
written by the tunnel computer. To use one, format it as **exFAT** on a computer first
(this erases it).

## Plug it in {#insert}

1. Plug the stick into the touchscreen's USB port.
2. Open [Data](app:data). Within about 10 s the *USB stick* panel shows it: its name (or
   its model), its size, and, once something has been saved, how much is free.

If the stick cannot be used, a yellow box in the panel says why, for example *This stick is
formatted as APFS (Mac). Use a stick formatted as FAT32, exFAT or NTFS.*

## Save to it {#save}

1. Tap **Export** (on the Data screen, in a run's row, after a selection, or in the Plot
   dialog's **Export visible range**).
2. Choose what to export (see [Exporting data](help:measuring/data-export)).
3. Tap **Save to USB stick**. A bar shows the progress, and at the end it says
   *Saved … (… rows)*.

The file is written to the top folder of the stick, named like
`windtunnel_2026-12-11_1405_polar-naca-0012.csv`. An export never replaces a file already
there: a second file with the same name gets `_2`, `_3` and so on.

## Eject before you pull it out {#eject}

1. Wait until the export says *Saved*.
2. On the [Data](app:data) screen, in *USB stick*, tap **Eject**.
3. When the message says *You can remove the USB stick now*, pull it out.

Eject makes sure everything is written, closes the stick and switches it off. A stick
pulled out while a file is being written to it can be left with a damaged file.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *Plug a USB stick into the touchscreen's USB port.* or *No USB stick found* | No stick found. Plug it in and wait 10 s. Try another stick. |
| *This stick is formatted as …* | The tunnel computer cannot write that format. Format the stick as exFAT on a computer, or use another stick. |
| *The Pi has already opened this stick somewhere else …* | Unplug it and plug it in again. |
| *This stick cannot be used. Unplug it and plug it in again.* | Do that. If it stays, use another stick. |
| *The export is larger than 4 GB …* | The stick is FAT32. Export a shorter range, use the *Every 0.1 s* layout, or use an exFAT stick. |
| **Eject** fails, *still in use* | An export is still writing. Wait until it says *Saved*, then eject again. |
| The file is not on the stick at home | Was it ejected? Look for names starting with `windtunnel_` in the top folder. |
