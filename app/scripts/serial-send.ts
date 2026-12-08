// Debug helper: send one line to a serial port and print whatever comes back for a few seconds.
//   npx tsx scripts/serial-send.ts /dev/cu.usbmodemXXXX "audit" [seconds]
import { SerialPort } from "serialport";

const [path, line, secs] = process.argv.slice(2);
if (!path) throw new Error("usage: serial-send <port> [line] [seconds]");
const port = new SerialPort({ path, baudRate: 1_000_000 });
port.on("data", (d: Buffer) => process.stdout.write(d.toString("utf8")));
port.on("error", (e) => { console.error("serial error:", e.message); process.exit(1); });
port.on("open", () => {
  if (line) setTimeout(() => port.write(line + "\r\n"), 300);
  setTimeout(() => port.close(() => process.exit(0)), Number(secs ?? 4) * 1000);
});
