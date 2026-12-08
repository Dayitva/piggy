#!/bin/sh
# Loads firmware/out/*.uf2 onto the Dabao board and starts it.
#   ./flash.sh         all three images     ./flash.sh apps    app only (faster)
# If the piggy bank firmware is already running, this needs no button press: it asks the board
# to drop into its bootloader. Otherwise put the board in bootloader mode yourself (press RESET,
# or hold PROG while plugging in) so it shows up as a USB drive called BAOCHIP.
cd "$(dirname "$0")"
VOL=/Volumes/BAOCHIP
say() { (cd ../app && npx tsx scripts/serial-send.ts "$1" "$2" "${3:-3}" 2>/dev/null); }
port() { ls /dev/cu.usbmodem* 2>/dev/null | head -1; }

AUTOSTART=off
if [ ! -d "$VOL" ] && [ -n "$(port)" ]; then
  case "$(say "$(port)" "piggy autostart" 2)" in
    *"autostart on"*) AUTOSTART=on; say "$(port)" "piggy autostart off" 2 >/dev/null ;;
  esac
  say "$(port)" "piggy reboot" 2 >/dev/null
fi
echo "waiting for the BAOCHIP drive..."
i=0; while [ ! -d "$VOL" ]; do i=$((i+1)); [ $i -gt 600 ] && { echo "gave up waiting"; exit 1; }; sleep 1; done
sleep 1
FILES="loader.uf2 xous.uf2 apps.uf2"; [ "$1" = "apps" ] && FILES="apps.uf2"
for f in $FILES; do cp -X "out/$f" "$VOL/" && echo "copied $f"; sync; sleep 2; done
diskutil unmount "$VOL" >/dev/null
say "$(port)" "boot" 3 >/dev/null
echo "started; waiting for the piggy bank to come up..."
sleep 6
[ "$AUTOSTART" = on ] && say "$(port)" "piggy autostart on" 2
say "$(port)" "piggy id" 4
