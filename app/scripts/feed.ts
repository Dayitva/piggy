// Feed a pig from the command line, paying with OWNER_KEY's test dollars.
//   PIGGY_NET=sepolia npx tsx scripts/feed.ts <device address> <usd> [note]
import { parseUnits, type Address } from "viem";
import { erc20Abi, piggyAbi } from "../src/abi";
import { loadDeployment, ownerKey } from "../src/config";
import { clients } from "../src/piggy";
const [device, usd, note = ""] = process.argv.slice(2);
const dep = loadDeployment();
const { account, pub, wallet } = clients(ownerKey());
const amount = parseUnits(usd, 6);
const send = async (req: Parameters<typeof wallet.writeContract>[0]) => pub.waitForTransactionReceipt({ hash: await wallet.writeContract(req) });
await send({ address: dep.usdc, abi: erc20Abi, functionName: "mint", args: [account.address, amount] } as never);
const allowance = await pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "allowance", args: [account.address, dep.contracts.PiggyBank] });
await send({ address: dep.usdc, abi: erc20Abi, functionName: "approve", args: [dep.contracts.PiggyBank, allowance + amount] } as never);
const r = await send({ address: dep.contracts.PiggyBank, abi: piggyAbi, functionName: "feed", args: [device as Address, amount, note] } as never);
console.log("fed in tx", r.transactionHash);
