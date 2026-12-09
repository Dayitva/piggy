// Hosted relay for the piggy bank. A radio board next to the pig posts the chip's signed coin
// total here; this function submits it to the PiggyBank contract and says how it went.
//
// It holds one key, RELAYER_KEY, which only pays gas. The relay cannot change what is bought
// or who receives it: the contract accepts nothing that the pig's chip did not sign. Requests
// that would not buy anything are answered from a simulation and cost no gas.
//
// Environment: RELAYER_KEY, RPC_URL, CHAIN_ID, PIGGY_BANK
//   POST /api/relay  {"device":"0x..","total":123,"sig":"0x.."}
//     -> {"ok":true,"coins":1,"usd":"1","settledTotal":123,"hash":"0x.."}
//     -> {"ok":true,"already":true,"settledTotal":123}        nothing new to buy
//     -> {"ok":false,"reason":"DailyCapReached"}              not bought; the coin stays owed
//   GET  /api/relay  -> {"ok":true,"relay":"piggy",...}        health check
import { createPublicClient, createWalletClient, defineChain, formatUnits, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const abi = parseAbi([
  "struct Piggy { address owner; uint64 settled; bool paused; address stock; uint96 usdcPerCoin; uint32 maxCoinsPerDay; uint16 maxSlippageBps; uint64 day; uint32 coinsToday; }",
  "function piggy(address device) view returns (Piggy)",
  "function settle(address device, uint64 total, bytes sig) returns (uint64 coins, uint256 stockOut)",
  "event CoinsSettled(address indexed device, address indexed owner, address indexed stock, uint64 coins, uint64 settledTotal, uint256 usdcIn, uint256 stockOut)",
  "error BadSignature()", "error NotAdopted()", "error Paused()", "error NothingToSettle()", "error DailyCapReached()",
  "error NoPrice()", "error ZeroOutput()",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
]);

function setup() {
  const { RELAYER_KEY, RPC_URL, CHAIN_ID, PIGGY_BANK } = process.env;
  if (!RELAYER_KEY || !RPC_URL || !CHAIN_ID || !PIGGY_BANK) throw new Error("relay is not configured");
  const chain = defineChain({
    id: Number(CHAIN_ID), name: "piggy", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [RPC_URL] } },
  });
  const account = privateKeyToAccount(RELAYER_KEY.startsWith("0x") ? RELAYER_KEY : `0x${RELAYER_KEY}`);
  return {
    bank: PIGGY_BANK, account, chainId: chain.id,
    pub: createPublicClient({ chain, transport: http() }),
    wallet: createWalletClient({ chain, transport: http(), account }),
  };
}

export async function relay(body) {
  const { device, sig } = body ?? {};
  if (typeof device !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(device)) return { ok: false, reason: "BadRequest" };
  if (typeof sig !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(sig)) return { ok: false, reason: "BadRequest" };
  if (!/^\d{1,19}$/.test(String(body.total))) return { ok: false, reason: "BadRequest" };
  const total = BigInt(body.total);
  const { bank, pub, wallet, account } = setup();

  const p = await pub.readContract({ address: bank, abi, functionName: "piggy", args: [device] });
  if (total <= p.settled) return { ok: true, already: true, settledTotal: Number(p.settled) };

  let request;
  try {
    ({ request } = await pub.simulateContract({ address: bank, abi, functionName: "settle", args: [device, total, sig], account }));
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: text.match(/Error:\s*(\w+)\(/)?.[1] ?? "Reverted" };
  }
  const hash = await wallet.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 45_000 });
  if (receipt.status !== "success") return { ok: false, reason: "Reverted", hash };
  const logs = await pub.getContractEvents({
    address: bank, abi, eventName: "CoinsSettled", args: { device }, fromBlock: receipt.blockNumber, toBlock: receipt.blockNumber,
  });
  const a = logs.find((l) => l.transactionHash === hash)?.args;
  return {
    ok: true, hash,
    coins: a ? Number(a.coins) : null,
    usd: a ? formatUnits(a.usdcIn, 6) : null,
    settledTotal: a ? Number(a.settledTotal) : Number(total),
  };
}

export default async function handler(req, res) {
  try {
    if (req.method === "GET") {
      const s = setup();
      return res.status(200).json({ ok: true, relay: "piggy", chainId: s.chainId, bank: s.bank, relayer: s.account.address });
    }
    if (req.method !== "POST") return res.status(405).json({ ok: false, reason: "MethodNotAllowed" });
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body;
    return res.status(200).json(await relay(body));
  } catch (e) {
    return res.status(500).json({ ok: false, reason: "RelayError", detail: (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 160) });
  }
}
