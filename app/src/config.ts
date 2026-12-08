import fs from "node:fs";
import path from "node:path";
import { toHex, type Address, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import type { Deployment } from "./stocks";

// anvil's PUBLIC dev accounts, derived from its well-known test phrase. Local chains only.
const devKey = (index: number): Hex =>
  toHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: index }).getHdKey().privateKey!);
export const ANVIL_KEYS = { deployer: devKey(0), relayer: devKey(1), owner: devKey(2) };
/** Stand-in friends for the local chain, so feeding and matching can be tried without real wallets. */
export const LOCAL_FRIENDS = [
  { name: "Asha", key: devKey(3) },
  { name: "Kabir", key: devKey(4) },
];

// Which network a command talks to. Local is the default so tests and day-to-day runs can never
// touch a public chain by accident. `PIGGY_NET=sepolia` (or `--sepolia`) switches to the settings
// in app/.env: CHAIN_ID, RPC_URL, OWNER_KEY, RELAYER_KEY.
export const net: "local" | "sepolia" =
  process.env.PIGGY_NET === "sepolia" || process.argv.includes("--sepolia") ? "sepolia" : "local";
const fileEnv: Record<string, string> = {};
if (net === "sepolia") {
  const file = path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(file)) throw new Error("app/.env is missing (copy .env.example)");
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*"?([^"#]*?)"?\s*(#.*)?$/);
    if (m) fileEnv[m[1]] = m[2].trim();
  }
  for (const k of ["CHAIN_ID", "RPC_URL", "OWNER_KEY", "RELAYER_KEY"]) if (!fileEnv[k]) throw new Error(`${k} is not set in app/.env`);
  if (fileEnv.CHAIN_ID !== "84532") throw new Error("CHAIN_ID in .env must be 84532 (Base Sepolia). Mainnet is not enabled.");
}
const key = (v: string): Hex => (v.startsWith("0x") ? v : `0x${v}`) as Hex;

export const isLocal = net === "local";
export const rpcUrl = () => (isLocal ? "http://127.0.0.1:8550" : fileEnv.RPC_URL);
export const chainId = () => (isLocal ? 31337 : Number(fileEnv.CHAIN_ID));
export const ownerKey = () => (isLocal ? ANVIL_KEYS.owner : key(fileEnv.OWNER_KEY));
export const relayerKey = () => (isLocal ? ANVIL_KEYS.relayer : key(fileEnv.RELAYER_KEY));
export const chainName = () => (isLocal ? "Local test chain" : "Base Sepolia testnet");
export const explorer = () => (isLocal ? null : "https://sepolia.basescan.org");

export function loadDeployment(): Deployment & { contracts: { PiggyBank: Address } } {
  const file = path.resolve(process.cwd(), `deployments/${chainId()}.json`);
  if (!fs.existsSync(file)) throw new Error(`no deployment at ${file} — run \`npm run deploy:local\` first`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
