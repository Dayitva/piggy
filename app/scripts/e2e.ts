// End-to-end check against a local chain, using the software piggy bank.
//   npm run chain   (in another shell)   then   npm run e2e
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseUnits, type Address } from "viem";
import { erc20Abi, piggyAbi } from "../src/abi";
import { ANVIL_KEYS, LOCAL_FRIENDS, loadDeployment } from "../src/config";
import { ask, clients, relay, setup, status, type Settlement } from "../src/piggy";
import { coinsDigest, domainFor } from "../src/protocol";
import { simTransport } from "../src/transport";

let passed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) {
    console.error(`FAIL ${name} ${detail}`);
    process.exit(1);
  }
  passed++;
  console.log(`ok   ${name}`);
}
const until = async (f: () => boolean, ms = 10_000) => {
  const start = Date.now();
  while (!f()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
};

execFileSync("npx", ["tsx", "scripts/deploy-local.ts"], { stdio: "ignore" });
const dep = loadDeployment();
const bank = dep.contracts.PiggyBank;
const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "piggy-e2e-")), "device.json");
const dev = simTransport(stateFile);
const owner = clients(ANVIL_KEYS.owner);
const nvda = dep.stocks.NVDA as Address;

// coins dropped before anyone owns the piggy
dev.drop();
dev.drop();

const s = await setup(dev, { ownerKey: ANVIL_KEYS.owner, ticker: "NVDA", usdPerCoin: "1", maxCoinsPerDay: 5, mintTestUsdc: "100" });
check("setup adopts the device for the owner", s.owner === owner.account.address);
const id = await ask(dev, "piggy id", "id");
check("device stores the contract's domain", id.domain === domainFor(dep.chainId, bank));
const p0 = await owner.pub.readContract({ address: bank, abi: piggyAbi, functionName: "piggy", args: [id.addr] });
check("coins dropped before adoption are not charged", p0.settled === 2n);

const settled: Settlement[] = [];
const skipped: string[] = [];
await relay(dev, ANVIL_KEYS.relayer, { onSettled: (x) => settled.push(x), onSkip: (w) => { skipped.push(w); if (process.env.DEBUG) console.log("skip:", w); } });
await until(() => skipped.length === 1);
check("nothing to buy on start-up", skipped[0] === "already paid for");

const usdc0 = await owner.pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "balanceOf", args: [owner.account.address] });
dev.drop();
await until(() => settled.length === 1);
check("one coin buys $1 of stock", settled[0].coins === 1n && settled[0].usdcIn === parseUnits("1", 6));
const bal = await owner.pub.readContract({ address: nvda, abi: erc20Abi, functionName: "balanceOf", args: [owner.account.address] });
check("stock lands in the owner's wallet", bal === settled[0].stockOut && bal > 0n);
const usdc1 = await owner.pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "balanceOf", args: [owner.account.address] });
check("owner paid exactly $1", usdc0 - usdc1 === parseUnits("1", 6));
check("relayer holds nothing", (await owner.pub.readContract({ address: nvda, abi: erc20Abi, functionName: "balanceOf", args: [clients(ANVIL_KEYS.relayer).account.address] })) === 0n);

// burst: three quick coins end up fully settled, in one or more transactions
dev.drop(); dev.drop(); dev.drop();
await until(() => settled.reduce((n, x) => n + x.coins, 0n) === 4n);
check("a burst of coins is all settled", true);

// daily cap of 5: coin 5 buys, coins 6 and 7 wait
dev.drop(); dev.drop(); dev.drop();
await until(() => skipped.some((w) => w.includes("today's coin limit")));
const p1 = await owner.pub.readContract({ address: bank, abi: piggyAbi, functionName: "piggy", args: [id.addr] });
check("daily cap stops spending at 5 coins", p1.coinsToday === 5 && p1.settled === 7n);
const st = await status(id.addr);
check("status reports holding", st.symbol === "NVDAc" && Number(st.holding) > 0);

// a forged total signed by the wrong key is rejected on chain
const forged = await clients(ANVIL_KEYS.deployer).account.sign({ hash: coinsDigest(id.domain, 999n) });
let rejected = false;
try {
  await owner.pub.simulateContract({ address: bank, abi: piggyAbi, functionName: "settle", args: [id.addr, 999n, forged] });
} catch (e) {
  rejected = String(e).includes("BadSignature");
}
check("a total signed by another key is rejected", rejected);

// next day the saved coins are bought with the signature already issued
await owner.pub.request({ method: "evm_increaseTime" as never, params: [86_400] as never });
await owner.pub.request({ method: "evm_mine" as never, params: [] as never });
const before = settled.length;
dev.send("piggy coins");
await until(() => settled.length > before);
const p2 = await owner.pub.readContract({ address: bank, abi: piggyAbi, functionName: "piggy", args: [id.addr] });
check("saved coins are bought the next day", p2.settled === 9n);

// ---- friends
const friend = clients(LOCAL_FRIENDS[0].key);
const nvdaOf = (who: Address) => owner.pub.readContract({ address: nvda, abi: erc20Abi, functionName: "balanceOf", args: [who] });
const usdcBal = (who: Address) => owner.pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "balanceOf", args: [who] });
const sendAs = async (c: typeof friend, req: Parameters<typeof friend.wallet.writeContract>[0]) =>
  owner.pub.waitForTransactionReceipt({ hash: await c.wallet.writeContract(req) });
await sendAs(friend, { address: dep.usdc, abi: erc20Abi, functionName: "mint", args: [friend.account.address, parseUnits("50", 6)] } as never);
await sendAs(friend, { address: dep.usdc, abi: erc20Abi, functionName: "approve", args: [bank, parseUnits("50", 6)] } as never);

const ownerUsdc = await usdcBal(owner.account.address);
const ownerNvda = await nvdaOf(owner.account.address);
await sendAs(friend, { address: bank, abi: piggyAbi, functionName: "feed", args: [id.addr, parseUnits("9", 6), "from the test"] } as never);
check("a friend's gift buys stock for the owner", (await nvdaOf(owner.account.address)) - ownerNvda === 5_000_000n); // $9 at $180
check("the gift costs the owner nothing", (await usdcBal(owner.account.address)) === ownerUsdc);
check("the gift costs the friend $9", (await usdcBal(friend.account.address)) === parseUnits("41", 6));
const fed = await owner.pub.getContractEvents({ address: bank, abi: piggyAbi, eventName: "Fed", args: { device: id.addr }, fromBlock: 0n });
check("the gift carries its note", fed.length === 1 && fed[0].args.note === "from the test");

// a giver can choose a different stock from the one the pig buys
const aapl = dep.stocks.AAPL as Address;
const aaplOf = () => owner.pub.readContract({ address: aapl, abi: erc20Abi, functionName: "balanceOf", args: [owner.account.address] });
const aapl0 = await aaplOf();
await sendAs(friend, { address: bank, abi: piggyAbi, functionName: "feedStock", args: [id.addr, aapl, parseUnits("2.7", 6), "apple for you"] } as never);
check("a gift can buy a stock the giver chose", (await aaplOf()) - aapl0 === 1_000_000n); // $2.70 at $270
const p3 = await owner.pub.readContract({ address: bank, abi: piggyAbi, functionName: "piggy", args: [id.addr] });
check("the pig's own stock is unchanged by that gift", p3.stock.toLowerCase() === nvda.toLowerCase());

await sendAs(friend, { address: bank, abi: piggyAbi, functionName: "pledge", args: [id.addr, parseUnits("2", 6), 2] } as never);
const n0 = settled.length;
dev.drop();
await until(() => settled.length > n0);
check("a pledge adds the sponsor's money to the coin", settled[settled.length - 1].usdcIn === parseUnits("3", 6));
check("the sponsor paid $2", (await usdcBal(friend.account.address)) === parseUnits("36.3", 6));
dev.drop();
await until(() => settled.length > n0 + 1);
dev.drop();
await until(() => settled.length > n0 + 2);
check("a used-up pledge stops matching", settled[settled.length - 1].usdcIn === parseUnits("1", 6));
const left = await owner.pub.readContract({ address: bank, abi: piggyAbi, functionName: "pledges", args: [id.addr] });
check("a used-up pledge is removed", left.length === 0);
check("the contract never holds money", (await usdcBal(bank)) === 0n);

// ---- a sponsor-only pig: the owner pays nothing per coin
await sendAs(owner as never, { address: bank, abi: piggyAbi, functionName: "configure", args: [id.addr, nvda, 0n, 1000, 100] } as never);
const ownerBefore = await usdcBal(owner.account.address);
let n1 = settled.length;
dev.drop();
await until(() => settled.length > n1);
check("with no sponsor a coin is counted but nothing is bought", settled[settled.length - 1].usdcIn === 0n && settled[settled.length - 1].stockOut === 0n);
await sendAs(friend, { address: bank, abi: piggyAbi, functionName: "pledge", args: [id.addr, parseUnits("2", 6), 1] } as never);
n1 = settled.length;
dev.drop();
await until(() => settled.length > n1);
check("a sponsor's pledge alone buys the stock", settled[settled.length - 1].usdcIn === parseUnits("2", 6) && settled[settled.length - 1].stockOut > 0n);
check("the owner of a sponsor-only pig spends nothing", (await usdcBal(owner.account.address)) === ownerBefore);

// ---- a sponsor who chooses their own stock
const aapl1 = await aaplOf();
await sendAs(friend, { address: bank, abi: piggyAbi, functionName: "pledgeStock", args: [id.addr, aapl, parseUnits("2.7", 6), 1] } as never);
n1 = settled.length;
dev.drop();
await until(() => settled.length > n1);
check("a pledge can buy the stock its sponsor chose", (await aaplOf()) - aapl1 === 1_000_000n); // $2.70 at $270
check("and the settlement counts that money", settled[settled.length - 1].usdcIn === parseUnits("2.7", 6) && settled[settled.length - 1].stockOut === 0n);

console.log(`\n${passed} checks passed`);
process.exit(0);
