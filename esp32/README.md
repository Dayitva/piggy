# Piggy bank radio (ESP32)

An ESP32 dev board (ESP32-WROOM-32) that sits next to the Dabao. The Dabao has no radio; it
repeats everything it says on a one-wire serial link (115200 baud, from its PB2 pin), and this
board listens. It never sees the Dabao's key, only signed messages.

Today it beeps an active buzzer once per coin and on `PIGGY oink n`. Relaying over Wi-Fi is next.

| ESP32 pin | Goes to |
| --- | --- |
| RX2 (GPIO16) | Dabao PB2 |
| GND | Dabao GND (shared ground) |
| D4 (GPIO4) | Active buzzer +, buzzer - to GND |

Build and load with [PlatformIO](https://platformio.org): `pio run -t upload`.

Over USB serial (115200 baud) it accepts: `beep`, `beep3`, `status`, and three wiring checks:
`wirecheck` (blue LED shows whether the link wire is connected, for 5 minutes), `watch` (counts
voltage changes on the link pin) and `probe`.

On the Dabao, `piggy linktest` holds the link pin low for a moment and reads it back, which
shows whether the transmitter is driving the pin.
