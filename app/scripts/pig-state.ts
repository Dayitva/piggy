// Prints a pig's on-chain state and the owner's remaining budget.
//   PIGGY_NET=sepolia npx tsx scripts/pig-state.ts <device address>
import { formatUnits, type Address } from "viem";
import { erc20Abi, piggyAbi } from "../src/abi";
import { loadDeployment, relayerKey } from "../src/config";
import { NO_DAILY_LIMIT, clients } from "../src/piggy";
const device = process.argv[2] as Address;
const dep = loadDeployment();
const { pub } = clients(relayerKey());
const p = await pub.readContract({ address: dep.contracts.PiggyBank, abi: piggyAbi, functionName: "piggy", args: [device] });
const [allowance, balance] = await Promise.all([
  pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "allowance", args: [p.owner, dep.contracts.PiggyBank] }),
  pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "balanceOf", args: [p.owner] }),
]);
console.log({
  coinsPaid: Number(p.settled), paused: p.paused, perCoin: formatUnits(p.usdcPerCoin, 6),
  dailyLimit: p.maxCoinsPerDay < NO_DAILY_LIMIT ? p.maxCoinsPerDay : "none", coinsToday: p.coinsToday,
  allowanceLeft: formatUnits(allowance, 6), ownerBalance: formatUnits(balance, 6),
});
