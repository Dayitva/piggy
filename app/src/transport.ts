// Two ways to reach a piggy bank: a real board on a serial port, or a software stand-in.
import fs from "node:fs";
import path from "node:path";
import { SerialPort } from "serialport";
import { generatePrivateKey, privateKeyToAccount, sign } from "viem/accounts";
import { serializeSignature } from "viem";
import type { Hex } from "viem";
import { adoptDigest, coinsDigest } from "./protocol";

export interface Transport {
  send(line: string): void;
  onLine(cb: (line: string) => void): void;
  close(): Promise<void>;
}

export async function listPorts() {
  return SerialPort.list();
}

/** Find the Baochip's serial port, or use PIGGY_PORT. */
export async function findBoardPort(): Promise<string | null> {
  if (process.env.PIGGY_PORT) return process.env.PIGGY_PORT;
  const ports = await SerialPort.list();
  const hit = ports.find((p) => /baochip/i.test(p.manufacturer ?? "") || p.vendorId?.toLowerCase() === "1d50");
  return hit ? hit.path.replace("/dev/tty.", "/dev/cu.") : null;
}

/**
 * Serial link to the board. If the board is unplugged or restarts, the link is re-opened
 * automatically (the board's port name can change between boots), so the relay keeps running.
 */
export async function serialTransport(portPath: string, onLink?: (up: boolean) => void): Promise<Transport> {
  const listeners: ((l: string) => void)[] = [];
  let port: SerialPort | null = null;
  let closed = false;
  let buf = "";
  let queue: Promise<void> = Promise.resolve();

  const open = (p: string) =>
    new Promise<void>((resolve, reject) => {
      const sp = new SerialPort({ path: p, baudRate: 1_000_000 }, (err) => {
        if (err) return reject(err);
        port = sp;
        onLink?.(true);
        resolve();
      });
      sp.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        let nl: number;
        while ((nl = buf.search(/[\r\n]/)) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) listeners.forEach((cb) => cb(line));
        }
      });
      sp.on("error", () => {});
      sp.on("close", () => {
        if (port !== sp) return;
        port = null;
        buf = "";
        onLink?.(false);
        if (!closed) void reconnect();
      });
    });

  const reconnect = async () => {
    while (!closed && !port) {
      await new Promise((r) => setTimeout(r, 1000));
      const p = await findBoardPort();
      if (p) await open(p).catch(() => {});
    }
  };

  await open(portPath);
  return {
    // Lines are written one after another, a byte at a time: the board reads slowly, and two
    // lines sent at once must not interleave.
    send: (line) => {
      queue = queue.then(
        () =>
          new Promise<void>((done) => {
            const sp = port;
            if (!sp) return done();
            const bytes = Buffer.from(line + "\n");
            let i = 0;
            const tick = () => {
              if (i >= bytes.length || port !== sp) return setTimeout(done, 30);
              sp.write(bytes.subarray(i, i + 1));
              i++;
              setTimeout(tick, 4);
            };
            tick();
          }),
      );
    },
    onLine: (cb) => listeners.push(cb),
    close: () =>
      new Promise<void>((r) => {
        closed = true;
        port ? port.close(() => r()) : r();
      }),
  };
}

/**
 * Software piggy bank: same protocol, key and coin count kept in a local file.
 * Stands in for the board in tests and when no board is attached.
 */
export function simTransport(stateFile = path.resolve(process.cwd(), ".piggy/sim-device.json")): Transport & { drop(): void } {
  type State = { key: Hex; total: string; domain: Hex };
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const state: State = fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, "utf8"))
    : { key: generatePrivateKey(), total: "0", domain: `0x${"00".repeat(32)}` };
  const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  save();
  const account = privateKeyToAccount(state.key);
  const listeners: ((l: string) => void)[] = [];
  const say = (line: string) => setImmediate(() => listeners.forEach((cb) => cb(line)));
  const signHex = async (hash: Hex) => serializeSignature(await sign({ hash, privateKey: state.key }));
  const emitCoins = async () =>
    say(`PIGGY coins total=${state.total} sig=${await signHex(coinsDigest(state.domain, BigInt(state.total)))}`);
  const drop = () => {
    state.total = (BigInt(state.total) + 1n).toString();
    save();
    void emitCoins();
  };

  return {
    drop,
    onLine: (cb) => listeners.push(cb),
    close: async () => {},
    send: (line) => {
      const [verb, cmd, arg] = line.trim().split(/\s+/);
      if (verb !== "piggy") return;
      void (async () => {
        if (cmd === "id") say(`PIGGY id addr=${account.address} total=${state.total} domain=${state.domain}`);
        else if (cmd === "domain" && /^[0-9a-fA-F]{64}$/.test(arg ?? "")) {
          state.domain = `0x${arg}`;
          save();
          say("PIGGY domain ok");
        } else if (cmd === "adopt" && /^[0-9a-fA-F]{40}$/.test(arg ?? "")) {
          const owner = `0x${arg}` as Hex;
          const sig = await signHex(adoptDigest(state.domain, owner, BigInt(state.total)));
          say(`PIGGY adopt owner=${owner} total=${state.total} sig=${sig}`);
        } else if (cmd === "coins") await emitCoins();
        else if (cmd === "drop") drop();
        else say("PIGGY error bad command");
      })();
    },
  };
}
