# Your first sequence

A sequence is a small program that runs a measurement by itself: it sets the airspeed, the
model's angle and outputs on the nodes, waits until the air is steady, and **captures**
averaged values into a results table. You can build it from blocks (easiest on the
touchscreen) or write it as code; both are the same program, and switching between them
keeps everything. This page makes a first sequence step by step, runs it, and says what
happens when it ends or when you press STOP.

## The editor {#editor}

![The sequence editor in Blocks: the program on the left, the Check panel on the right](img/seq-editor-blocks.webp "The editor, Blocks view")

Open [Sequences](app:sequences) and tap a sequence to open it in the editor:

* **Blocks | Code** switches between the two views of the program. **Undo** and **Redo**
  are beside them.
* At the top right: whether it can run (**Ready to run**, *Can run · 1 warning*, or the
  number of problems), **Run**, and **⋯** with **Rename** and **Delete this sequence**.
* The side panel has three tabs: **Check** (the problems, and what was checked),
  **Timeline** (what each output does over time, and about how long it takes) and
  **At the end** (what each output does when the sequence is over).
* Changes are **saved as you go** (*Changes are saved as you go* under the toolbar).
  Changing a sequence needs the [admin PIN](help:system/pin-and-access): without it the
  editor says *Changing it needs the admin PIN* and asks for the PIN when you change
  something.

The three examples that come with the tunnel (*Polar at three speeds*, *Speed sweep*,
*Smoke visualisation*) are a good start: tap **Duplicate** in the list and change the copy.

## Make it from blocks {#blocks}

This builds a sequence that measures at 10, 15 and 20 m/s.

1. On the [Sequences](app:sequences) screen, tap **New sequence** (enter the admin PIN if
   asked). The editor opens with a note and three blocks: *set airspeed to 10 over 10 s*,
   *wait until steady at most 2 min*, *capture 10 s as results*.
2. Tap the pencil beside the name and give it a name, for example *First try*. Tap the
   note at the top (*What this sequence is for*) and say what it does.
3. Tap the small **+** just above the *set* block. In **Add a block**, choose **Control**, then
   **For each value in a list**. A loop block *for v in 10, 15, 20 · 3 values* appears,
   empty inside.
4. Move the three blocks into the loop: tap the **⋯** of the *set* block and choose **Move
   up (into the loop above)**. Do the same for the *wait* and the *capture* block. (You can
   also drag a block by its grip ⠿.)
5. In the *set* block, tap the value **10**. The keypad *Set airspeed to* shows the loop's
   value **v** as a button: tap it. The block now reads *set airspeed to v over 10 s*.
6. Tap the table's name *results* in the capture block and call it `first`.
7. Look at the **Check** tab: it should say **Ready to run**, with ticks for *Names*,
   *Units match*, *Limits* and *Every wait and loop has a limit*, and the summary *Takes
   about …*, *Captures 3*, *Results first*.

Tapping a part of a block (the output, the value, the time, the condition) opens a picker
for it. The block's **⋯** menu also has **Duplicate**, **Add a note** (a comment shown
under the block), **Delete**, and for a *set* block **Also do it at the end** (see
[At the end](#at-end)).

## Or write it as code {#code}

![The same program in the Code view](img/seq-editor-code.webp "The editor, Code view")

Tap **Code**. The same sequence reads:

```matlab
% First try: three airspeeds
for v = [10 15 20]
    set airspeed to v over 10 s
    wait until steady
    capture 10 s as "first"
end
```

Type in the box: the code is checked a moment after each key. A line with a problem gets a
mark at its number, the word in question is underlined, and the message stands at the end
of the line and in the **Check** tab (**Show** jumps to it). The language is MATLAB-like:
one statement per line, `%` starts a comment, blocks end with `end`. **What you can write**
under the box lists the statements in short; all of them are in
[The sequence language](help:sequences/language).

When the code has a line the server cannot read at all, the Blocks view waits: it says so
and offers **Back to Code** until the line is fixed.

## Check, Timeline, At the end {#side-panel}

* **Check** lists every error (red: it cannot run) and warning (yellow: it can run). A
  sequence with errors is still saved, as a draft: the list shows it with *has problems*
  and its **Run** stays grey.
* **Timeline** draws what each output does, from a model of the tunnel: *About 4 min*, with
  *if every wait goes as estimated* when it contains waits whose length is not known
  (`wait until steady` counts as about 8 s once the airspeed is there, a `wait until` as
  its limit).
* **At the end** is a table *Output | When it finishes | After STOP or a problem*.

## Run it {#run}

1. Check that the test section is ready and nobody is near the fan.
2. Tap **Run** (in the editor, or in the list). The sequence is checked again against the
   tunnel as it is now. With warnings, a dialog lists them: **Run anyway** starts it.
3. The **running view** opens. It shows what it is doing now (*Ramping airspeed to 15.0
   m/s*, *Waiting until the airspeed is steady*, *Capturing 10 s into "first"*), the loop
   counters (*v = 15 (2 of 3)*), a progress bar with the time left, the program with the
   current block or line marked, the live values, the timeline with a line at *now*, and the
   results table filling in.

Starting needs no PIN. A sequence can start when the fan is stopped or running under your
hand: it takes the fan over as it is. It cannot start while another sequence, the
controller tuning or an update is running.

Every sequence records a **run** called *Sequence · First try* on the
[Data](app:data) screen, from its start to its end.

## Pause, Skip wait, STOP {#controls}

| Button | What it does |
|---|---|
| **Pause** | Freezes the program: no line starts, waits stop counting, a ramp holds where it is. The tunnel keeps its state (the fan keeps running). A capture that was running is thrown away and starts again when you tap **Resume**, so its values match its time. |
| **Skip wait** | Ends the current `wait` early and goes on with the next line. Only while it waits, and not while paused. |
| **STOP sequence** | Ends the sequence as *stopped*: the fan turns off at once, then the *at end* lines run. |
| **STOP** (top right, every screen) | Stops the fan, and so also ends the sequence as *stopped*. See [STOP and what stops by itself](help:tunnel/stop-and-safety#stop). |

Pause, Skip wait and STOP are recorded with their time.

**Taking over by hand** also ends a sequence: choosing another mode or changing the
airspeed or fan power on the [Tunnel](app:tunnel) screen ends it as *stopped*, but the fan
stays as you just set it: you hold it now.

## When it ends {#at-end}

When the sequence ends, the running view says how: **Finished**, **Stopped** (a `stop`
line, STOP, Stop or a takeover by hand) or **Failed** (*Stopped by a problem: …*, with the
line). It offers **Open results**, **Run again** and **Edit sequence**.

What the outputs do then:

| Output | At every end |
|---|---|
| The fan | Turns **off**, first of all. Only after a takeover by hand does it keep running as you set it. |
| Motors (propellers through an ESC) | Go to **0 %**, always. |
| Every other output (the model's angle, lights, switches) | **Stays where it is**, unless the sequence sets it under **at end**. |

The **at end** block (*At the end* in Blocks, below the program) holds `set` lines that run
whenever the sequence ends: when it finishes, after its Stop, after STOP and after a
problem. After STOP they run too. They cannot set the airspeed, the fan or a motor: the fan
turns off and motors go to 0 % at every end. A `set` at the end of the program itself runs only when the program
gets there, not after STOP: the Blocks view warns *… only runs when the sequence gets
there, not after STOP* and offers **Also do it after STOP**.

```matlab
at end
    set aoa to 0      % the model back to 0° however the sequence ends
end
```

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| **Run** is grey, *Fix the problems first* | Open **Check** and fix each red line. **Show** takes you to the block or line. |
| *Run with a warning?* | Read it: often a node is offline (its outputs can't be set until it is back). **Run anyway** if that is fine. |
| *This sequence is running. Stop it to change it.* | A running sequence is read only. Stop it, or wait. |
| *… is in progress. Start the sequence when it is done.* | An update, zeroing or tare is running. Try again when it has finished. |
| *Failed: … has no fresh value* | A condition reads a channel that has no current value (node offline, sensor error): the sequence stops rather than act on old data. Check the node on [Nodes](app:nodes). |
| *Failed: The airspeed did not get steady within 2 min.* | The controller did not settle. Give `wait until steady` a longer limit, like `(max 5 min)`, or check the airspeed controller. |
| *Failed: wait until steady needs the airspeed to be controlled* | Put `set airspeed to …` before it: after `set fan to …` the sequence holds fan power, not an airspeed. |
| *Failed: … where it is now is not known, so it can't ramp from there* | Set that output with a step first (`set aoa to 0`), then ramp. |
| *The check did not answer* | Tap **Check again**. The blocks wait until the code has been checked. |
| *Your last changes are not saved yet* | Tap **Try again**. If the admin unlock ran out, unlock again: your changes are kept in the editor. |
