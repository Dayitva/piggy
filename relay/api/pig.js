// What the public page shows for one pig: its settings, holdings and its latest
// purchases. Read-only, cached for a few seconds so many viewers cost one read of the chain.
//   GET /api/pig?pig=0x..   (no pig given: the default one)
import { dep, fedRow, isAddress, readPig, historyLogs, relayer, shares, symbolOf, usd } from "../lib/chain.js";

export default async function handler(req, res) {
  try {
    const device = req.query.pig || dep.defaultPig;
    if (!isAddress(device)) return res.status(400).json({ error: "which pig? add ?pig=0x… to the address" });
    const [state, logs] = await Promise.all([readPig(device), historyLogs(device)]);
    let relayerAddress = null; // gifts paid by the relay carry the giver's name in the note
    try { relayerAddress = relayer().account.address; } catch { /* relay key not set: names stay hidden */ }
    const matched = logs.filter((l) => l.eventName === "Matched");
    const history = logs.filter((l) => l.eventName === "CoinsSettled" || l.eventName === "Fed").map((l) =>
      l.eventName === "Fed" ? fedRow(l, relayerAddress) : {
        kind: "coins", coins: Number(l.args.coins), settledTotal: Number(l.args.settledTotal),
        usd: usd(l.args.usdcIn), stock: shares(l.args.stockOut), symbol: symbolOf(l.args.stock), hash: l.transactionHash,
        matches: matched.filter((m) => m.transactionHash === l.transactionHash)
          .map((m) => ({ sponsor: m.args.sponsor, name: null, usd: usd(m.args.usdcIn) })),
      });
    res.setHeader("cache-control", "public, s-maxage=3, stale-while-revalidate=5");
    return res.status(200).json({ state, history: history.slice(-40) });
  } catch (e) {
    return res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 160) });
  }
}
