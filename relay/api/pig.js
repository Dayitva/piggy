// What the public page shows for one pig: its settings, holdings and its latest
// purchases. Read-only, cached for a few seconds so many viewers cost one read of the chain.
//   GET /api/pig?pig=0x..   (no pig given: the default one)
import { dep, fedRow, isAddress, readPig, historyLogs, historySource, relayer, shares, symbolOf, usd } from "../lib/chain.js";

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
        // sponsors who chose their own stock: what each bought in this settlement
        extras: logs.filter((m) => m.eventName === "MatchedStock" && m.transactionHash === l.transactionHash)
          .map((m) => ({ sponsor: m.args.sponsor, name: null, usd: usd(m.args.usdcIn), stock: shares(m.args.stockOut), symbol: symbolOf(m.args.stock) })),
      });
    // Every sponsor so far: what their pledges have paid for, and what is still promised.
    const paid = new Map();
    for (const m of matched) {
      const key = m.args.sponsor.toLowerCase();
      const sum = paid.get(key) ?? { coins: 0, usd: 0, perTx: new Map() };
      // one sponsor can match the same coins with pledges in several stocks: count those coins once
      const before = sum.perTx.get(m.transactionHash) ?? 0, now = Math.max(before, Number(m.args.coins));
      sum.perTx.set(m.transactionHash, now);
      sum.coins += now - before; sum.usd += usd(m.args.usdcIn);
      paid.set(key, sum);
    }
    for (const pl of state.pledges) if (!paid.has(pl.sponsor.toLowerCase())) paid.set(pl.sponsor.toLowerCase(), { coins: 0, usd: 0, perTx: new Map() });
    state.sponsors = [...paid].map(([addr, sum]) => {
      const mine = state.pledges.filter((x) => x.sponsor.toLowerCase() === addr);
      return { sponsor: mine[0]?.sponsor ?? addr, name: relayerAddress && addr === relayerAddress.toLowerCase() ? "Play-money sponsors" : null,
        coins: sum.coins, usd: Math.round(sum.usd * 100) / 100, coinsLeft: mine.reduce((m, x) => Math.max(m, x.coinsLeft), 0),
        standing: mine.map((x) => ({ usdPerCoin: x.usdPerCoin, coinsLeft: x.coinsLeft, symbol: x.symbol })) };
    }).sort((a, b) => b.usd - a.usd || b.coinsLeft - a.coinsLeft);
    res.setHeader("cache-control", "public, s-maxage=3, stale-while-revalidate=5");
    return res.status(200).json({ state, history: history.slice(-40), historySource });
  } catch (e) {
    return res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 160) });
  }
}
