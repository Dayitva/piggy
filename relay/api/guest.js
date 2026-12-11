// Feed a pig with play money, no wallet needed. Test networks only: the "dollars" there are
// stand-ins anyone can mint, so the relay mints some and pays the gift itself. The stock still
// goes to the pig's owner, and the physical pig still oinks.
//   POST /api/guest  {"pig":"0x..","usd":5,"name":"Asha","note":"happy birthday","ticker":"AAPL"}
//   ticker is optional: without it the gift buys the stock the pig is set to.
//   POST /api/guest  {"kind":"pledge","pig":"0x..","usdPerCoin":1,"coins":10,"ticker":"AAPL"}
//   pledges to match the pig's next coins, also in play money.
import { parseUnits } from "viem";
import { abi, dep, erc20, giftStock, isAddress, pub, reason, relayer } from "../lib/chain.js";

const lastGift = new Map(); // pig -> time of the last guest action served by this instance
const clean = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") return res.status(405).json({ ok: false, reason: "POST only" });
    if (!/sepolia|test/i.test(dep.chainName)) return res.status(403).json({ ok: false, reason: "play-money gifts exist on test networks only" });
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body ?? {};
    const device = body.pig || dep.defaultPig;
    if (!isAddress(device)) return res.status(400).json({ ok: false, reason: "which pig?" });
    const isPledge = body.kind === "pledge";
    let stock = null, amount, per, coins;
    if (isPledge) {
      // "Match every coin": the relay becomes the sponsor, paying in play money
      per = Number(body.usdPerCoin); coins = Number(body.coins);
      if (![0.5, 1, 2, 5].includes(per) || ![5, 10, 25, 50].includes(coins)) return res.status(400).json({ ok: false, reason: "pick one of the listed amounts" });
      try { stock = giftStock(body.ticker); } catch { return res.status(400).json({ ok: false, reason: "unknown stock" }); }
    } else {
      try { stock = giftStock(body.ticker); } catch { return res.status(400).json({ ok: false, reason: "unknown stock" }); }
      if (![1, 5, 10, 25].includes(Number(body.usd))) return res.status(400).json({ ok: false, reason: "pick 1, 5, 10 or 25" });
      amount = parseUnits(String(Number(body.usd)), 6);
    }
    const key = device.toLowerCase();
    if (Date.now() - (lastGift.get(key) ?? 0) < 4000) return res.status(429).json({ ok: false, reason: "someone just did that; try again in a few seconds" });
    lastGift.set(key, Date.now());

    const { account, wallet } = relayer();
    const wait = (hash) => pub.waitForTransactionReceipt({ hash, timeout: 40_000 });
    const [balance, allowance] = await Promise.all([
      pub.readContract({ address: dep.usdc, abi: erc20, functionName: "balanceOf", args: [account.address] }),
      pub.readContract({ address: dep.usdc, abi: erc20, functionName: "allowance", args: [account.address, dep.bank] }),
    ]);
    const floor = parseUnits("1000", 6); // keep plenty of play money on hand for pledges to draw on
    if (balance < floor) await wait(await wallet.writeContract({ address: dep.usdc, abi: erc20, functionName: "mint", args: [account.address, parseUnits("5000", 6)] }));
    if (allowance < floor) await wait(await wallet.writeContract({ address: dep.usdc, abi: erc20, functionName: "approve", args: [dep.bank, parseUnits("1000000", 6)] }));

    let call;
    if (isPledge) {
      // one address can hold one pledge per stock on a pig, so play-money pledges at the same rate add up
      const perUnits = parseUnits(String(per), 6);
      const list = await pub.readContract({ address: dep.bank, abi, functionName: "pledges", args: [device] });
      // the pig's own stock (or none chosen) means "whatever the pig buys"
      const pig = await pub.readContract({ address: dep.bank, abi, functionName: "piggy", args: [device] });
      if (stock && stock.toLowerCase() === pig.stock.toLowerCase()) stock = null;
      const slot = (stock ?? "0x0000000000000000000000000000000000000000").toLowerCase();
      const mine = list.find((p) => p.sponsor.toLowerCase() === account.address.toLowerCase() && p.stock.toLowerCase() === slot);
      const total = Math.min(1000, coins + (mine && mine.usdcPerCoin === perUnits ? mine.coinsLeft : 0));
      call = stock
        ? { address: dep.bank, abi, functionName: "pledgeStock", args: [device, stock, perUnits, total], account }
        : { address: dep.bank, abi, functionName: "pledge", args: [device, perUnits, total], account };
    } else {
      const name = clean(body.name, 20) || "A friend";
      const text = clean(body.note, 90);
      const note = text ? `${name}: ${text}` : name;
      call = stock
        ? { address: dep.bank, abi, functionName: "feedStock", args: [device, stock, amount, note], account }
        : { address: dep.bank, abi, functionName: "feed", args: [device, amount, note], account };
    }
    let request;
    try {
      ({ request } = await pub.simulateContract(call));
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
