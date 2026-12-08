// Deploys mock USDC, mock stocks, the stand-in exchange and PiggyBank, and writes
// deployments/<chainId>.json.
//   npm run deploy:local     local anvil chain (port 8550), anvil's public dev key
//   npm run deploy:sepolia   Base Sepolia, paid for by OWNER_KEY from .env
// Test tokens only: there is no mainnet path here.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { ANVIL_KEYS, isLocal, ownerKey, rpcUrl } from "../src/config";

const contractsDir = path.resolve(process.cwd(), "../contracts");
execFileSync("npx", ["tsx", "scripts/export-stocks.ts"], { stdio: "inherit" });
const args = ["script", "script/Deploy.s.sol:Deploy", "--rpc-url", rpcUrl(), "--broadcast"];
if (isLocal) args.push("--private-key", ANVIL_KEYS.deployer);
else args.push("--slow"); // wait for each transaction on a real network
execFileSync("forge", args, {
  cwd: contractsDir,
  stdio: "inherit",
  // the key goes through the environment so it never appears in the process list or logs
  env: isLocal ? process.env : { ...process.env, DEPLOYER_KEY: ownerKey() },
});
