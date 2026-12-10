// Feed a pig with play money, no wallet needed. Test networks only: the "dollars" there are
// stand-ins anyone can mint, so the relay mints some and pays the gift itself. The stock still
// goes to the pig's owner, and the physical pig still oinks.
//   POST /api/guest  {"pig":"0x..","usd":5,"name":"Asha","note":"happy birthday","ticker":"AAPL"}
//   ticker is optional: without it the gift buys the stock the pig is set to.
import { parseUnits } from "viem";
import { abi, dep, erc20, giftStock, isAddress, pub, reason, relayer } from "../lib/chain.js";

const lastGift = new Map(); // pig -> time of the last guest gift served by this instance
const clean = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") return res.status(405).json({ ok: false, reason: "POST only" });
    if (!/sepolia|test/i.test(dep.chainName)) return res.status(403).json({ ok: false, reason: "play-money gifts exist on test networks only" });
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body ?? {};
    const device = body.pig || dep.defaultPig;
    if (!isAddress(device)) return res.status(400).json({ ok: false, reason: "which pig?" });
    let stock;
    try { stock = giftStock(body.ticker); } catch { return res.status(400).json({ ok: false, reason: "unknown stock" }); }
    const usdAmount = Number(body.usd);
    if (![1, 5, 10, 25].includes(usdAmount)) return res.status(400).json({ ok: false, reason: "pick 1, 5, 10 or 25" });
    const key = device.toLowerCase();
    if (Date.now() - (lastGift.get(key) ?? 0) < 4000) return res.status(429).json({ ok: false, reason: "someone just fed this pig; try again in a few seconds" });
    lastGift.set(key, Date.now());

    const name = clean(body.name, 20) || "A friend";
    const text = clean(body.note, 90);
    const note = text ? `${name}: ${text}` : name;
    const amount = parseUnits(String(usdAmount), 6);
    const { account, wallet } = relayer();
    const wait = (hash) => pub.waitForTransactionReceipt({ hash, timeout: 40_000 });
    const [balance, allowance] = await Promise.all([
      pub.readContract({ address: dep.usdc, abi: erc20, functionName: "balanceOf", args: [account.address] }),
      pub.readContract({ address: dep.usdc, abi: erc20, functionName: "allowance", args: [account.address, dep.bank] }),
    ]);
    if (balance < amount) await wait(await wallet.writeContract({ address: dep.usdc, abi: erc20, functionName: "mint", args: [account.address, parseUnits("5000", 6)] }));
    if (allowance < amount) await wait(await wallet.writeContract({ address: dep.usdc, abi: erc20, functionName: "approve", args: [dep.bank, parseUnits("1000000", 6)] }));
    let request;
    try {
      ({ request } = stock
        ? await pub.simulateContract({ address: dep.bank, abi, functionName: "feedStock", args: [device, stock, amount, note], account })
        : await pub.simulateContract({ address: dep.bank, abi, functionName: "feed", args: [device, amount, note], account }));
    } catch (e) {
      return res.status(200).json({ ok: false, reason: reason(e) });
    }
    const hash = await wallet.writeContract(request);
    const receipt = await wait(hash);
    return res.status(200).json({ ok: receipt.status === "success", hash });
  } catch (e) {
    return res.status(500).json({ ok: false, reason: (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 160) });
  }
}
