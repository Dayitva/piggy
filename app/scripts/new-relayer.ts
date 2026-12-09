// Creates a gas-only key for the hosted relay, saves it in .env as HOSTED_RELAYER_KEY (never
// printed), and tops it up with a little test ETH from OWNER_KEY.
//   PIGGY_NET=sepolia npx tsx scripts/new-relayer.ts [eth]
import fs from "node:fs";
import path from "node:path";
import { formatEther, parseEther, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ownerKey } from "../src/config";
import { clients } from "../src/piggy";

const envFile = path.resolve(process.cwd(), ".env");
let env = fs.readFileSync(envFile, "utf8");
let key = env.match(/^HOSTED_RELAYER_KEY=(0x[0-9a-fA-F]{64})\s*$/m)?.[1] as Hex | undefined;
if (!key) {
  key = generatePrivateKey();
  env = env.replace(/\s*$/, "\n") + `# Gas-only key used by the hosted relay. Holds a little test ETH and nothing else.\nHOSTED_RELAYER_KEY=${key}\n`;
  fs.writeFileSync(envFile, env);
}
const relayer = privateKeyToAccount(key);
const { pub, wallet } = clients(ownerKey());
const want = parseEther(process.argv[2] ?? "0.03");
const has = await pub.getBalance({ address: relayer.address });
if (has < want / 2n) {
  const hash = await wallet.sendTransaction({ to: relayer.address, value: want - has });
  await pub.waitForTransactionReceipt({ hash });
}
console.log(`hosted relayer ${relayer.address} has ${formatEther(await pub.getBalance({ address: relayer.address }))} test ETH`);
