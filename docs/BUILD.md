# Build your own pig

About an hour, no soldering. You need a Dabao board, an ESP32 dev board and a handful of common
parts.

![Wiring diagram](wiring.svg)

## Parts

| Part | Notes |
| --- | --- |
| Baochip-1x Dabao board | With header pins fitted |
| ESP32-WROOM-32 dev board | The common 30-pin kind |
| Breadboard | Full or half size, with a − rail |
| Jumper wires | About 12, a mix of pin and socket ends |
| Active buzzer | The kind that sounds when given power. A passive one will only click |
| 2 green LEDs, 1 red LED | |
| 3 resistors, 1 kΩ | One per LED |
| 2 USB cables | One per board. Both must carry data, not just power |
| Kitchen foil or copper tape, stiff card, tape | For the coin ramp |
| A box with a coin slot | |

## Wiring

| From | To | Carries |
| --- | --- | --- |
| Dabao **PB4** | Foil strip A on the coin ramp | The coin signal |
| Foil strip B | Ground rail | |
| Dabao **GND** (the pad below PB4) | Ground rail | |
| Dabao **PB2** | ESP32 **RX2** | Signed messages, one way |
| ESP32 **GND** | Ground rail | Shared ground between the boards |
| ESP32 **D4** | Buzzer +, buzzer − to the ground rail | |
| ESP32 **D18** | 1 kΩ, green LED, ground rail | Bought |
| ESP32 **D19** | 1 kΩ, red LED, ground rail | Not bought |
| ESP32 **D21** | 1 kΩ, green LED, ground rail | Ready: the ESP32 can hear the Dabao |

Things that go wrong:

- **RUN is the pad directly below PB2**, and it is the Dabao's reset line. A wire there restarts
  the board over and over.
- **Tape every wire to the box** a few centimetres from the board. Pins resting in holes work
  loose; PB2 is the usual one.
- **Give each board its own USB cable.** Feeding the Dabao from the ESP32's 5 V pin through a
  jumper was tried and was not stable.

## The coin ramp

The chip counts a coin when anything joins PB4 to ground, even for a ten-thousandth of a second.

1. Cut a ramp from stiff card, about 4 cm wide and 7 cm long, and fold a low wall along each
   long edge.
2. Stick two strips of foil down its length, each about 1.5 cm wide, with a 4 to 5 mm bare gap
   between them. The gap must be narrower than your smallest coin.
3. Tape the PB4 wire's bare tip under the top of one strip, and a wire from the ground rail under
   the other.
4. Mount it under the slot at about 45 degrees, so a coin lands on it, slides across both strips
   and falls off the end.

A coin that comes to rest across both strips blocks the ones after it, so make the ramp steep
enough that coins always leave it. Keep foil away from the ESP32's antenna end.

## Load the software

1. Dabao: [firmware/README.md](../firmware/README.md) (`./build.sh`, then `./flash.sh`).
2. ESP32: copy `esp32/src/secrets.example.h` to `secrets.h`, fill in your 2.4 GHz Wi-Fi and the
   relay's address, then `pio run -t upload`. See [esp32/README.md](../esp32/README.md).
3. Adopt the pig and set what it buys: [app/README.md](../app/README.md).

## Check it

Power both boards. The ESP32 flashes its lights and beeps twice, then gives one short beep and a
steady ready light once it hears the Dabao.

| Check | How |
| --- | --- |
| Coin latch | `piggy selftest` on the Dabao's serial console: the chip pulses its own coin pin and must catch it |
| Link pin | `piggy linktest` on the Dabao; `status` on the ESP32 shows clean and damaged message counts |
| Sounds | `beep`, `gift`, `pledge` on the ESP32's serial console |
| A coin | Lay one across the strips: one beep at once, then green within a few seconds |

## What the pig tells you

| Sound or light | Meaning |
| --- | --- |
| One short beep | A coin was counted |
| Green | The coin bought stock |
| Red | Counted, but nothing was bought (no sponsor, out of budget, or paused) |
| Red blinks twice | Offline. The coin is kept and sent when the network is back |
| Short, short, long | A friend fed the pig from the web page |
| Two long beeps | A new sponsor pledged |
| One long beep, ready light off | The ESP32 lost the Dabao: check the PB2 wire |

If the Dabao ever fails to appear on USB, hold PROG while plugging it in. See
[firmware/README.md](../firmware/README.md).
