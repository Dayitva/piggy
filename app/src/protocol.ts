// The line protocol spoken between the piggy bank (real Baochip firmware or the software
// stand-in) and the host. Everything the device says that matters starts with "PIGGY ".
//
//   host -> device                    device -> host
//   piggy id                          PIGGY id addr=0x.. total=N domain=0x..
//   piggy domain <64 hex>             PIGGY domain ok
//   piggy adopt <40 hex owner>        PIGGY adopt owner=0x.. total=N sig=0x..
//   piggy coins                       PIGGY coins total=N sig=0x..
//   piggy drop                        (counts one coin, as if the sensor fired)
//   (a coin falls)                    PIGGY coins total=N sig=0x..
import { concatHex, encodeAbiParameters, keccak256, numberToHex, stringToHex, type Address, type Hex } from "viem";

export function domainFor(chainId: number, contract: Address): Hex {
  return keccak256(
    encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "address" }], ["PiggyBank.v1", BigInt(chainId), contract]),
  );
}

export const coinsDigest = (domain: Hex, total: bigint): Hex =>
  keccak256(concatHex([domain, stringToHex("coins"), numberToHex(total, { size: 8 })]));

export const adoptDigest = (domain: Hex, owner: Address, total: bigint): Hex =>
  keccak256(concatHex([domain, stringToHex("adopt"), owner, numberToHex(total, { size: 8 })]));

export type DeviceMsg =
  | { kind: "id"; addr: Address; total: bigint; domain: Hex }
  | { kind: "domain" }
  | { kind: "adopt"; owner: Address; total: bigint; sig: Hex }
  | { kind: "coins"; total: bigint; sig: Hex }
  | { kind: "error"; message: string };

/** Parse one line from the device. Returns null for anything that is not a PIGGY message. */
export function parseLine(raw: string): DeviceMsg | null {
  const at = raw.indexOf("PIGGY ");
  if (at < 0) return null;
  const [kind, ...rest] = raw.slice(at + 6).trim().split(/\s+/);
  const kv: Record<string, string> = {};
  for (const part of rest) {
    const eq = part.indexOf("=");
    if (eq > 0) kv[part.slice(0, eq)] = part.slice(eq + 1);
  }
  try {
    switch (kind) {
      case "id":
        return { kind, addr: hex(kv.addr, 20) as Address, total: BigInt(kv.total), domain: hex(kv.domain, 32) };
      case "domain":
        return { kind };
      case "adopt":
        return { kind, owner: hex(kv.owner, 20) as Address, total: BigInt(kv.total), sig: hex(kv.sig, 65) };
      case "coins":
        return { kind, total: BigInt(kv.total), sig: hex(kv.sig, 65) };
      case "error":
        return { kind, message: rest.join(" ") };
    }
  } catch {
    /* fall through: malformed line */
  }
  return null;
}

function hex(v: string | undefined, bytes: number): Hex {
  if (!v || !new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(v)) throw new Error("bad hex");
  return v as Hex;
}
