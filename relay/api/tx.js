// Prepares the transactions for a visitor's own wallet to feed a pig or pledge to match its
// coins. Nothing is signed here: the wallet signs and sends them.
//   POST /api/tx  {"kind":"feed","pig":"0x..","from":"0x..","usd":5,"note":"..."}
//   POST /api/tx  {"kind":"pledge","pig":"0x..","from":"0x..","usdPerCoin":1,"coins":10}
import { encodeFunctionData, parseUnits, toHex } from "viem";
import { abi, dep, erc20, giftStock, isAddress, pub, withBuilderCode } from "../lib/chain.js";

const amount = (v, min, max, what) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${what} must be between ${min} and ${max}`);
  return n;
};

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body ?? {};
    const device = body.pig || dep.defaultPig;
    if (!isAddress(device)) throw new Error("which pig?");
    if (!isAddress(body.from)) throw new Error("connect a wallet first");
    let need, action;
    if (body.kind === "feed") {
      need = parseUnits(amount(body.usd, 0.01, 1000, "amount").toFixed(2), 6);
      const stock = giftStock(body.ticker);
      const note = String(body.note ?? "").slice(0, 120);
      action = {
        label: "Feed the pig",
        data: stock
          ? encodeFunctionData({ abi, functionName: "feedStock", args: [device, stock, need, note] })
          : encodeFunctionData({ abi, functionName: "feed", args: [device, need, note] }),
      };
    } else if (body.kind === "pledge") {
      const per = parseUnits(amount(body.usdPerCoin, 0.01, 100, "amount per coin").toFixed(2), 6);
      const coins = Math.round(amount(body.coins, 1, 1000, "number of coins"));
      need = per * BigInt(coins);
      let stock = giftStock(body.ticker);
      const pig = await pub.readContract({ address: dep.bank, abi, functionName: "piggy", args: [device] });
      if (stock && stock.toLowerCase() === pig.stock.toLowerCase()) stock = null; // "whatever the pig buys"
      action = { label: "Make the pledge", data: stock
        ? encodeFunctionData({ abi, functionName: "pledgeStock", args: [device, stock, per, coins] })
        : encodeFunctionData({ abi, functionName: "pledge", args: [device, per, coins] }) };
    } else throw new Error("unknown kind");
    const [balance, allowance] = await Promise.all([
      pub.readContract({ address: dep.usdc, abi: erc20, functionName: "balanceOf", args: [body.from] }),
      pub.readContract({ address: dep.usdc, abi: erc20, functionName: "allowance", args: [body.from, dep.bank] }),
    ]);
    const steps = [];
    // the dollars on this network are play money that anyone can mint
    if (balance < need) steps.push({ label: "Get test dollars", to: dep.usdc, data: encodeFunctionData({ abi: erc20, functionName: "mint", args: [body.from, need - balance + parseUnits("100", 6)] }) });
    if (allowance < need) steps.push({ label: "Allow the piggy bank to take the payment", to: dep.usdc, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [dep.bank, need] }) });
    steps.push({ label: action.label, to: dep.bank, data: action.data });
    for (const step of steps) step.data = withBuilderCode(step.data);
    return res.status(200).json({
      chain: {
        chainId: toHex(dep.chainId), chainName: dep.chainName, rpcUrls: [dep.rpcUrl],
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        ...(dep.explorer ? { blockExplorerUrls: [dep.explorer] } : {}),
      },
      steps,
    });
  } catch (e) {
    return res.status(400).json({ error: (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 160) });
  }
}
