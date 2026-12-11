# Piggy bank firmware

Rust firmware for the Baochip Dabao board, running on Xous. Source is in `piggybank/`:

| File | What it holds |
| --- | --- |
| `src/main.rs` | Start-up, the coin thread, the USB serial command loop |
| `src/pigbio.rs` | The two BIO programs (coin latch, voice) and their host-side driver |
| `src/piggy.rs` | Key, coin count, signing, persistent state, the optional one-way counter |

## Build

Needs Rust (tested with 1.97.1), git, and about 2 GB of disk.

```sh
./build.sh
```

The first run clones [xous-core](https://github.com/betrusted-io/xous-core) at the commit in
`XOUS_COMMIT` and installs the Xous target into your Rust toolchain. Xous apps are built inside
the xous-core tree, so the script copies `piggybank/` into `xous-core/apps-dabao/` and runs
`cargo xtask dabao piggybank`. The three images land in `out/`.

If your Rust version has no matching Xous target, `cargo xtask install-toolkit` will say so;
install a Rust version listed at https://github.com/betrusted-io/rust/releases.

## Load it onto the board

```sh
./flash.sh          # loader, kernel and app (first time)
./flash.sh apps     # app only
```

The script is written for macOS (it looks for the `BAOCHIP` drive under `/Volumes` and the
board's serial port under `/dev/cu.usbmodem*`). The board must be in bootloader mode the first
time: plug it in, or press RESET, and it appears as a USB drive called `BAOCHIP`. Once the piggy
bank firmware is running, later updates need no button press.

On other systems: copy `out/*.uf2` onto the `BAOCHIP` drive, eject it, then send `boot` on the
board's serial port (1,000,000 baud) or press PROG.

The images are signed with Xous's public developer key, so the board runs in developer mode.

## Talk to it

Open the board's serial port at 1,000,000 baud and type, ending each line with a newline:

```
piggy id          address, coin count and the contract it is bound to
piggy hw          which chip features are in use
piggy selftest    fire a ~93 microsecond pulse at the coin latch; no coin is counted
piggy drop        count one coin, as if the sensor fired
piggy oink 3      three beeps
piggy autostart on    start the piggy bank as soon as the board has power
piggy linktest    hold the link pin low for a moment and read it back
piggy key test    try the chip's key wrapping on a throwaway value (changes nothing)
```

The full list is at the top of `piggybank/src/main.rs`.

## Wiring

The pads named here are printed on the Dabao's edge. Everything runs at 3.3 V.

| What | Where | Notes |
| --- | --- | --- |
| Coin contacts | PB4 and the GND pad next to it | Two bare tips a few mm apart. Any contact, however brief, counts one coin. PB5 and PB3, the pads either side, are left as inputs. |
| Green LED | PB1, through a 1k resistor, to GND | Lit by the relay when a purchase goes through. |
| Red LED | PB12, through a 1k resistor, to GND | Lit when a coin was not bought. Blinks twice by itself if no answer comes within 8 s: the coin is counted and saved for later. |
| Serial link | PB2 to an ESP32's RX2, plus a shared GND | 115200 baud, one way. Everything the pig says over USB is repeated here. See `../esp32`. |

No soldering is needed: lay the board on a breadboard and push a jumper's pin through a pad's
hole into the breadboard beneath. Check each one with a multimeter, since the pin can sit loose.

Two 1k resistors side by side (500 ohm) make an LED brighter and stay inside the 4 mA the pins
are set to supply.

## Power

Use the board's own USB-C socket. That is the setup that has been run and measured.

In principle it can also take 5 V on the **VSYS** pad (for example the
VIN pin of an ESP32 dev board that is itself on USB). VSYS sits behind a diode from the USB
socket. Do not feed the VBUS or 3.3V pads: VBUS is wired straight to the USB socket, and 3.3V
is the regulator's output.

Sharing one supply this way was tried once, through a solderless jumper, and was not stable: the
board started, then restarted repeatedly, and afterwards did not start from a cold plug-in until
it had been brought up once through the bootloader (hold PROG while plugging in). Nothing was
damaged. With soldered connections it may be fine; with pins resting in holes, give each board
its own cable.

If the board ever fails to appear on USB, hold PROG while plugging it in. The bootloader does
not depend on the firmware, and `boot` on its serial console (or `./flash.sh`) starts it again.

## Two permanent options

Both are off by default, and neither has been switched on on a board yet.

- `piggy counter hardware PERMANENT` moves the coin count into the chip's one-way counters.
- `piggy key wrap PERMANENT` keeps the signing key wrapped by the chip's key store and erases
  the plain copy. If the chip's own root key ever changes, the pig's key is gone: it would
  start again with a new address and need adopting again.
