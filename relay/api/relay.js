// Hosted relay for the piggy bank. A radio board next to the pig posts the chip's signed coin
// total here; this function submits it to the PiggyBank contract and says how it went.
//
// It holds one key, RELAYER_KEY, which only pays gas. The relay cannot change what is bought
// or who receives it: the contract accepts nothing that the pig's chip did not sign. Requests
// that would not buy anything are answered from a simulation and cost no gas.
//
//   POST /api/relay  {"device":"0x..","total":123,"sig":"0x.."}
//     -> {"ok":true,"coins":1,"usd":"1","settledTotal":123,"hash":"0x.."}
//     -> {"ok":true,"already":true,"settledTotal":123}        nothing new to buy
//     -> {"ok":false,"reason":"DailyCapReached"}              not bought; the coin stays owed
//   GET  /api/relay?device=0x..  -> {"ok":true,"fed":["0xhash",...]}  gifts and new pledges in the last ~5 minutes,
//                                   so the pig can oink when a friend feeds it
//   GET  /api/relay              -> {"ok":true,"relay":"piggy",...}   health check
import { formatUnits } from "viem";
import { abi, dep, isAddress, pub, reason, recentLogs, relayer } from "../lib/chain.js";

export async function relay(body) {
  const { device, sig } = body ?? {};
  if (!isAddress(device)) return { ok: false, reason: "BadRequest" };
  if (typeof sig !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(sig)) return { ok: false, reason: "BadRequest" };
  if (!/^\d{1,19}$/.test(String(body.total))) return { ok: false, reason: "BadRequest" };
  const total = BigInt(body.total);
  const { wallet, account } = relayer();

  const p = await pub.readContract({ address: dep.bank, abi, functionName: "piggy", args: [device] });
  if (total <= p.settled) return { ok: true, already: true, settledTotal: Number(p.settled) };

  let request;
  try {
    ({ request } = await pub.simulateContract({ address: dep.bank, abi, functionName: "settle", args: [device, total, sig], account }));
  } catch (e) {
    return { ok: false, reason: reason(e) };
  }
  const hash = await wallet.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 45_000 });
  if (receipt.status !== "success") return { ok: false, reason: "Reverted", hash };
  const logs = await pub.getContractEvents({
    address: dep.bank, abi, eventName: "CoinsSettled", args: { device }, fromBlock: receipt.blockNumber, toBlock: receipt.blockNumber,
  });
  const a = logs.find((l) => l.transactionHash === hash)?.args;
  return {
    ok: true, hash,
    // false when the coins were counted but nobody paid (a sponsor-only pig with no pledge)
    bought: a ? a.usdcIn > 0n : true,
    coins: a ? Number(a.coins) : null,
    usd: a ? formatUnits(a.usdcIn, 6) : null,
    settledTotal: a ? Number(a.settledTotal) : Number(total),
  };
}

export default async function handler(req, res) {
  try {
    if (req.method === "GET") {
      if (isAddress(req.query.device)) {
        const logs = await recentLogs(req.query.device, 160);
        res.setHeader("cache-control", "public, s-maxage=2, stale-while-revalidate=3");
        // "fed" lists gifts and new pledges together (all an older pig firmware looks at);
        // "pledged" says which of them are pledges, so a newer one can sound them differently.
        const hashes = (name) => logs.filter((l) => l.eventName === name).map((l) => l.transactionHash);
        return res.status(200).json({ ok: true, fed: [...hashes("Fed"), ...hashes("Pledged")], pledged: hashes("Pledged") });
      }
      return res.status(200).json({ ok: true, relay: "piggy", chainId: dep.chainId, bank: dep.bank, relayer: relayer().account.address });
    }
    if (req.method !== "POST") return res.status(405).json({ ok: false, reason: "MethodNotAllowed" });
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body;
    return res.status(200).json(await relay(body));
  } catch (e) {
    return res.status(500).json({ ok: false, reason: "RelayError", detail: (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 160) });
  }
}
