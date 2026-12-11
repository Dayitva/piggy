// Deploys a fresh PiggyBank on a public test network, keeping the dollar token, the stock
// tokens and the stand-in exchange that are already there (so everyone's balances stay).
//   PIGGY_NET=sepolia npx tsx scripts/redeploy-bank.ts
// Afterwards the pig must be adopted again on the new contract: npm run setup:sepolia
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Hex } from "viem";
import { chainId, isLocal, loadDeployment, ownerKey } from "../src/config";
import { clients } from "../src/piggy";

if (isLocal) throw new Error("on the local chain use: npm run deploy:local");
const contractsDir = path.resolve(process.cwd(), "../contracts");
execFileSync("forge", ["build"], { cwd: contractsDir, stdio: "inherit" });
const artifact = JSON.parse(fs.readFileSync(path.join(contractsDir, "out/PiggyBank.sol/PiggyBank.json"), "utf8"));
const dep = loadDeployment();
const owner = clients(ownerKey());
const hash = await owner.wallet.deployContract({
  abi: artifact.abi, bytecode: artifact.bytecode.object as Hex, args: [dep.usdc, dep.swap],
} as never);
const receipt = await owner.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
if (receipt.status !== "success" || !receipt.contractAddress) throw new Error("deployment failed: " + hash);
const file = path.resolve(process.cwd(), `deployments/${chainId()}.json`);
const json = JSON.parse(fs.readFileSync(file, "utf8"));
console.log("old PiggyBank:", json.contracts.PiggyBank);
json.contracts.PiggyBank = receipt.contractAddress;
fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
console.log("new PiggyBank:", receipt.contractAddress, "(block " + receipt.blockNumber + ")");
