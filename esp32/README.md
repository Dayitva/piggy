# Piggy bank radio (ESP32)

An ESP32 dev board (ESP32-WROOM-32) that sits next to the Dabao. The Dabao has no radio; it
repeats everything it says on a one-wire serial link (115200 baud, from its PB2 pin), and this
board listens. It never sees the Dabao's key, only signed messages.

When it hears a signed coin total it posts it to the hosted relay (`../relay`) over Wi-Fi, then
lights green if the purchase went through or red if not, and beeps. If it is offline the coin is
kept: it blinks red twice and tries again every 15 seconds. Totals are cumulative, so one later
message settles everything that was missed.

Every few seconds it also asks the relay whether a friend has fed the pig, or a new sponsor has
pledged. A gift sounds short, short, long; a pledge is two long beeps; both flash green. Network work runs in a background task, so a coin always beeps
at once even while a request is in flight.

It checks the relay's HTTPS certificate against the roots in `src/roots.h`, and sets its clock
from the internet first, since certificates are only valid between two dates.

| ESP32 pin | Goes to |
| --- | --- |
| RX2 (GPIO16) | Dabao PB2 |
| GND | Dabao GND (shared ground) |
| D4 (GPIO4) | Active buzzer +, buzzer - to GND |
| D18 (GPIO18) | Green LED through a 1k resistor, to GND |
| D19 (GPIO19) | Red LED through a 1k resistor, to GND |
| D21 (GPIO21) | Optional "ready" LED through a 1k resistor, to GND. The blue on-board LED shows the same. |
| VIN | Optional: to the Dabao's VSYS pad, to run both boards from the ESP32's USB cable |

Copy `src/secrets.example.h` to `src/secrets.h` and fill in the Wi-Fi name, password and relay
address. The network must be 2.4 GHz.

Build and load with [PlatformIO](https://platformio.org): `pio run -t upload`.

Over USB serial (115200 baud) it accepts: `status`, `beep`, `beep3`, `gift`, `pledge`, `green`, `red`, and two wiring
checks: `wirecheck` (blue LED shows whether the link wire is connected, for 5 minutes) and
`watch` (counts voltage changes on the link pin).

On the Dabao, `piggy linktest` holds the link pin low for a moment and reads it back, which
shows whether the transmitter is driving the pin.
