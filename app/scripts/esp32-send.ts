// Debug helper for the ESP32 radio board (115200 baud):
//   npx tsx scripts/esp32-send.ts /dev/cu.usbserial-0001 "status" [seconds]
import { SerialPort } from "serialport";
const [path, line, secs] = process.argv.slice(2);
if (!path) throw new Error("usage: esp32-send <port> [line] [seconds]");
const port = new SerialPort({ path, baudRate: 115200 });
port.on("data", (d: Buffer) => process.stdout.write(d.toString("utf8")));
port.on("error", (e) => { console.error("serial error:", e.message); process.exit(1); });
port.on("open", () => {
  // opening the port restarts the board; give it time to boot before talking to it
  if (line) setTimeout(() => port.write(line + "\n"), 2500);
  setTimeout(() => port.close(() => process.exit(0)), Number(secs ?? 5) * 1000);
});
