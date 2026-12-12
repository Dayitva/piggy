// Shared by the hosted functions: chain clients, the contract interface, and reading a pig.
import { concat, createPublicClient, createWalletClient, defineChain, formatUnits, http, parseAbi, parseEventLogs, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import dep from "./deployment.js";

export { dep };
export const NO_DAILY_LIMIT = 4_294_967_295;

// Base Builder Code (ERC-8021): appended to every transaction sent or prepared here, so Base
// can attribute it to the project. The code as ASCII, its length, schema id 0, then the marker.
export const BUILDER_CODE = process.env.PIGGY_BUILDER_CODE || "bc_4528vzrb";
export const BUILDER_SUFFIX = concat([toHex(BUILDER_CODE), toHex(BUILDER_CODE.length, { size: 1 }), "0x00", "0x80218021802180218021802180218021"]);
export const withBuilderCode = (data) => concat([data, BUILDER_SUFFIX]);

export const abi = parseAbi([
  "struct Piggy { address owner; uint64 settled; bool paused; address stock; uint96 usdcPerCoin; uint32 maxCoinsPerDay; uint16 maxSlippageBps; uint64 day; uint32 coinsToday; }",
  "struct Pledge { address sponsor; uint96 usdcPerCoin; uint32 coinsLeft; address stock; }",
  "function piggy(address device) view returns (Piggy)",
  "function pledges(address device) view returns (Pledge[])",
  "function settle(address device, uint64 total, bytes sig) returns (uint64 coins, uint256 stockOut)",
  "function feed(address device, uint256 usdcAmount, string note) returns (uint256 stockOut)",
  "function feedStock(address device, address stock, uint256 usdcAmount, string note) returns (uint256 stockOut)",
  "function pledge(address device, uint96 usdcPerCoin, uint32 coins)",
  "function pledgeStock(address device, address stock, uint96 usdcPerCoin, uint32 coins)",
  "event CoinsSettled(address indexed device, address indexed owner, address indexed stock, uint64 coins, uint64 settledTotal, uint256 usdcIn, uint256 stockOut)",
  "event Fed(address indexed device, address indexed from, address indexed owner, address stock, uint256 usdcIn, uint256 stockOut, string note)",
  "event Matched(address indexed device, address indexed sponsor, uint64 coins, uint256 usdcIn)",
  "event MatchedStock(address indexed device, address indexed sponsor, address indexed stock, uint64 coins, uint256 usdcIn, uint256 stockOut)",
  "event Pledged(address indexed device, address indexed sponsor, address stock, uint96 usdcPerCoin, uint32 coins)",
  "error BadSignature()", "error NotAdopted()", "error Paused()", "error NothingToSettle()", "error DailyCapReached()",
  "error NoPrice()", "error ZeroOutput()", "error ZeroAmount()", "error InvalidConfig()", "error NoteTooLong()", "error TooManyPledges()", "error PledgeTooSmall()",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
]);
export const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount)",
]);
const swapAbi = parseAbi(["function priceOf(address stock) view returns (uint256)"]);

const chain = defineChain({
  id: dep.chainId, name: dep.chainName, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC_URL || dep.rpcUrl] } },
});
// batch: several reads travel as one request to the public node
export const pub = createPublicClient({ chain, transport: http(undefined, { batch: true }) });

export function relayer() {
  const key = process.env.RELAYER_KEY;
  if (!key) throw new Error("relay is not configured");
  const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
  return { account, wallet: createWalletClient({ chain, transport: http(), account, dataSuffix: BUILDER_SUFFIX }) };
}

export function relayerAddress() {
  try { return relayer().account.address; } catch { return null; }
}

export const usd = (v) => Number(formatUnits(v, 6));
export const shares = (v) => formatUnits(v, 8);
export const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
export const isAddress = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
export const symbolOf = (addr) => dep.stocks.find((s) => same(s.address, addr))?.symbol ?? "stock";
/** A giver may pick the stock by ticker; nothing given means the pig's own. */
export function giftStock(ticker) {
  if (ticker === undefined || ticker === null || ticker === "") return null;
  const hit = dep.stocks.find((s) => s.ticker === String(ticker));
  if (!hit) throw new Error("unknown stock");
  return hit.address;
}
export const reason = (e) => {
  const text = e instanceof Error ? e.message : String(e);
  return text.match(/Error:\s*(\w+)\(/)?.[1] ?? "Reverted";
};

/** The public node allows 200 blocks per log query, so look back in slices of that size. */
export async function recentLogs(device, blocksBack) {
  const latest = await pub.getBlockNumber({ cacheTime: 0 });
  const ranges = [];
  for (let to = latest; to > latest - BigInt(blocksBack) && to > 0n; to -= 200n) {
    ranges.push([to - 199n > 0n ? to - 199n : 0n, to]);
  }
  const found = await Promise.all(ranges.map(([fromBlock, toBlock]) =>
    pub.getContractEvents({ address: dep.bank, abi, fromBlock, toBlock })));
  return found.flat().filter((l) => same(l.args.device, device))
    .sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
}

/**
 * A pig's whole purchase history. The public node only looks back a few hundred blocks per
 * query, so older events come from the block explorer's log index (test network only), and the
 * last few minutes from the node itself, which is never behind. If the explorer is down, the
 * page still gets the recent part.
 */
const LOG_INDEX = { 84532: "https://base-sepolia.blockscout.com/api" };
let lastGood = []; // the explorer's last answer, kept while this function instance stays warm
export let historySource = "node";
async function explorerLogs() {
  const api = LOG_INDEX[dep.chainId];
  if (!api) return [];
  const latest = await pub.getBlockNumber();
  const from = latest > 600000n ? latest - 600000n : 0n; // about two weeks
  const r = await fetch(`${api}?module=logs&action=getLogs&fromBlock=${from}&toBlock=latest&address=${dep.bank}`,
    { signal: AbortSignal.timeout(6000), headers: { accept: "application/json", "user-agent": "piggy-relay" } });
  if (!r.ok) throw new Error("explorer http " + r.status);
  const rows = (await r.json()).result;
  if (!Array.isArray(rows)) throw new Error("explorer gave no list");
  return parseEventLogs({ abi, logs: rows.map((l) => ({
    address: l.address, topics: l.topics.filter(Boolean), data: l.data, blockNumber: BigInt(l.blockNumber),
    logIndex: Number(l.logIndex), transactionHash: l.transactionHash,
  })) });
}
export async function historyLogs(device) {
  const recent = recentLogs(device, 1400);
  try {
    try { lastGood = await explorerLogs(); } catch { lastGood = await explorerLogs(); } // one retry
    historySource = "explorer";
  } catch (e) {
    historySource = (lastGood.length ? "explorer (earlier answer): " : "node only: ") + String(e?.message ?? e).slice(0, 80);
  }
  const old = lastGood.filter((l) => same(l.args.device, device));
  const seen = new Map();
  for (const l of [...old, ...(await recent)]) seen.set(l.transactionHash + ":" + l.logIndex, l);
  return [...seen.values()]
    .sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
}

/** Guest gifts are paid by the relay; the giver's name travels in the note as "Name: note". */
export function fedRow(l, relayerAddress) {
  let name = null, note = l.args.note ?? "";
  if (same(l.args.from, relayerAddress)) {
    const cut = note.indexOf(": ");
    name = (cut > 0 ? note.slice(0, cut) : note) || "A friend";
    note = cut > 0 ? note.slice(cut + 2) : "";
  }
  return { kind: "fed", from: l.args.from, name, usd: usd(l.args.usdcIn), stock: shares(l.args.stockOut), symbol: symbolOf(l.args.stock), note, hash: l.transactionHash };
}

/** Everything the public page shows for one pig, in the same shape the local server uses. */
export async function readPig(device) {
  const [p, pledgeList, block] = await Promise.all([
    pub.readContract({ address: dep.bank, abi, functionName: "piggy", args: [device] }),
    pub.readContract({ address: dep.bank, abi, functionName: "pledges", args: [device] }),
    pub.getBlock(),
  ]);
  const adopted = !same(p.owner, "0x0000000000000000000000000000000000000000");
  const info = dep.stocks.find((s) => same(s.address, p.stock));
  const [price, allowance, balance, holding] = adopted
    ? await Promise.all([
        pub.readContract({ address: dep.swap, abi: swapAbi, functionName: "priceOf", args: [p.stock] }),
        pub.readContract({ address: dep.usdc, abi: erc20, functionName: "allowance", args: [p.owner, dep.bank] }),
        pub.readContract({ address: dep.usdc, abi: erc20, functionName: "balanceOf", args: [p.owner] }),
        pub.readContract({ address: p.stock, abi: erc20, functionName: "balanceOf", args: [p.owner] }),
      ])
    : [0n, 0n, 0n, 0n];
  // Gifts can be in any stock, so list what else the owner holds.
  const rest = adopted ? dep.stocks.filter((s) => !same(s.address, p.stock)) : [];
  const restBalances = await Promise.all(rest.map((s) =>
    pub.readContract({ address: s.address, abi: erc20, functionName: "balanceOf", args: [p.owner] })));
  const others = rest.map((s, i) => ({ symbol: s.symbol, amount: shares(restBalances[i]) })).filter((_, i) => restBalances[i] > 0n);
  // Every stock held, with what each is worth now. The pig's own stock is always listed.
  const held = adopted
    ? [{ s: info, bal: holding, own: true }, ...rest.map((s, i) => ({ s, bal: restBalances[i], own: false })).filter((h) => h.bal > 0n)].filter((h) => h.s)
    : [];
  const heldPrices = await Promise.all(held.map((h) =>
    h.own ? price : pub.readContract({ address: dep.swap, abi: swapAbi, functionName: "priceOf", args: [h.s.address] })));
  const holdings = held.map((h, i) => ({
    ticker: h.s.ticker, symbol: h.s.symbol, name: h.s.name, color: h.s.color, amount: shares(h.bal),
    priceUsd: usd(heldPrices[i]), valueUsd: Number(shares(h.bal)) * usd(heldPrices[i]), own: h.own,
  })).sort((a, b) => b.valueUsd - a.valueUsd || Number(b.own) - Number(a.own));
  const today = block.timestamp / 86_400n;
  return {
    device, sim: false, local: false, linkUp: false, watchOnly: true, hosted: true, ownerMode: false,
    // test networks: gifts can be paid with play money by the relay, so no wallet is needed
    guest: /sepolia|test/i.test(dep.chainName),
    adopted, chain: dep.chainName, explorer: dep.explorer, owner: p.owner, contract: dep.bank,
    ticker: info?.ticker ?? null, symbol: info?.symbol ?? null, company: info?.name ?? null, color: info?.color ?? "#d9a441",
    usdPerCoin: usd(p.usdcPerCoin), maxCoinsPerDay: p.maxCoinsPerDay, dailyLimit: p.maxCoinsPerDay < NO_DAILY_LIMIT,
    budgetLeft: usd(allowance < balance ? allowance : balance),
    coinsToday: p.day === today ? p.coinsToday : 0,
    coinsCounted: Number(p.settled), coinsPaid: Number(p.settled), paused: p.paused,
    holding: shares(holding), holdingIsWallet: true, others, holdings, priceUsd: usd(price),
    // pledges made with play money through the relay all come from the relay's address
    pledges: pledgeList.map((pl) => ({
      sponsor: pl.sponsor, name: same(pl.sponsor, relayerAddress()) ? "Play-money sponsors" : null,
      usdPerCoin: usd(pl.usdcPerCoin), coinsLeft: pl.coinsLeft,
      // what this sponsor's money buys: their own choice, or whatever the pig is set to
      symbol: /^0x0+$/.test(pl.stock) ? info?.symbol ?? null : symbolOf(pl.stock),
    })),
    friends: [], stocks: dep.stocks.map((s) => ({ ticker: s.ticker, name: s.name })),
  };
}
