// Live page for the piggy bank: runs the relay and serves a page that shows every coin as it
// is signed by the chip and settled on chain, plus friends feeding the pig and matching coins.
//   npm run live            local chain, real board over USB
//   npm run live -- --sim   local chain, software stand-in
//   npm run live:sepolia    Base Sepolia (settings from .env), real board
// Then open http://localhost:3005
//
// The server only listens on this machine. It holds the relayer key and (if it matches the
// pig's owner) the owner key, so every write endpoint is limited to same-origin requests.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { encodeFunctionData, formatUnits, isAddress, parseUnits, toHex, type Address, type Hex } from "viem";
import { STOCKS, STOCK_DECIMALS, USDC_DECIMALS, stockByTicker, type Ticker } from "./stocks";
import { erc20Abi, piggyAbi, swapAbi } from "./abi";
import { LOCAL_FRIENDS, chainId, chainName, explorer, isLocal, loadDeployment, ownerKey, relayerKey, rpcUrl } from "./config";
import { NO_DAILY_LIMIT, ask, clients, relay } from "./piggy";
import { withBuilderCode } from "./builder";
import { findBoardPort, serialTransport, simTransport, type Transport } from "./transport";

const PORT = Number(process.env.PORT ?? 3005);
const sim = process.argv.includes("--sim");
const dep = loadDeployment();
const bank = dep.contracts.PiggyBank;
const { pub } = clients(relayerKey());
const owner = clients(ownerKey());
const usdcOf = (v: bigint) => Number(formatUnits(v, USDC_DECIMALS));
const stockOf = (v: bigint) => formatUnits(v, STOCK_DECIMALS);
const toUsdc = (n: number) => parseUnits(n.toFixed(2), USDC_DECIMALS);
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

// Known names for addresses: only the local stand-in friends. Everyone else is shown by address.
const friends = isLocal ? LOCAL_FRIENDS.map((f) => ({ name: f.name, ...clients(f.key) })) : [];
const nameOf = (addr: string) => friends.find((f) => same(f.account.address, addr))?.name ?? null;

// ---- server-sent events
const streams = new Set<http.ServerResponse>();
const send = (event: Record<string, unknown>) => {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  streams.forEach((s) => s.write(data));
};

// ---- the device
let linkUp = true;
let t: Transport & { drop?: () => void };
// With no board on USB the page still works: it watches the chain for a pig that is running on
// its own (through the ESP32 and the hosted relay). That pig is the last one this computer saw,
// or `--watch 0x...`.
let watchOnly = false;
const lastDeviceFile = path.resolve(process.cwd(), `.piggy/last-device-${chainId()}.txt`);
const boardPort = sim ? null : await findBoardPort();
if (sim) t = simTransport();
else if (!boardPort) {
  watchOnly = true;
  linkUp = false;
  t = { send: () => {}, onLine: () => {}, close: async () => {} };
} else {
  const port = boardPort;
  t = await serialTransport(port, (up) => {
    linkUp = up;
    send({ type: "link", up });
    console.log(up ? "board connected" : "board disconnected; waiting for it to come back");
    if (up) setTimeout(() => t.send("piggy coins"), 2500); // settle anything dropped while we were apart
  });
}

let device: Address;
let counted = 0n; // coins the chip has counted
if (watchOnly) {
  const at = process.argv.indexOf("--watch");
  const given = at >= 0 ? process.argv[at + 1] : fs.existsSync(lastDeviceFile) ? fs.readFileSync(lastDeviceFile, "utf8").trim() : "";
  if (!isAddress(given)) {
    console.error("no Baochip board found on USB, and no pig to watch. Plug the board in, pass --watch 0x<address>, or run with --sim.");
    process.exit(1);
  }
  device = given;
  console.log(`no board on USB: watching ${device} on chain`);
} else {
  const id = await ask(t, "piggy id", "id");
  device = id.addr;
  counted = id.total;
  if (!sim) {
    fs.mkdirSync(path.dirname(lastDeviceFile), { recursive: true });
    fs.writeFileSync(lastDeviceFile, device);
  }
}
const coinSeenAt = new Map<string, number>();

// ---- an in-memory index of this pig's events. Public RPCs cap how many blocks one log query
// may span, so scan forward in chunks from the contract's deploy block and remember the rest.
const deployBlock = await pub.readContract({ address: bank, abi: piggyAbi, functionName: "deployBlock" });
// Base's public node allows 200 blocks per log query; the local chain has no limit.
const CHUNK = isLocal ? 5000n : 200n;
async function fetchLogs(fromBlock: bigint, toBlock: bigint) {
  return pub.getContractEvents({ address: bank, abi: piggyAbi, fromBlock, toBlock });
}
type AnyLog = Awaited<ReturnType<typeof fetchLogs>>[number];
type LogOf<N extends AnyLog["eventName"]> = Extract<AnyLog, { eventName: N }>;
const index: AnyLog[] = [];
const fresh: AnyLog[] = []; // seen by sync() but not yet announced to the page
let scanned = deployBlock - 1n;

// The index is saved between runs so a restart resumes where it stopped instead of rescanning.
const cacheFile = path.resolve(process.cwd(), `.piggy/index-${chainId()}-${bank.slice(2, 10)}-${device.slice(2, 10)}.json`);
const big = { stringify: (_: string, v: unknown) => (typeof v === "bigint" ? { $big: v.toString() } : v),
  parse: (_: string, v: unknown) => (v && typeof v === "object" && "$big" in v ? BigInt((v as { $big: string }).$big) : v) };
if (!isLocal && fs.existsSync(cacheFile)) {
  try {
    const saved = JSON.parse(fs.readFileSync(cacheFile, "utf8"), big.parse) as { scanned: bigint; logs: AnyLog[] };
    index.push(...saved.logs);
    scanned = saved.scanned;
  } catch { /* unreadable cache: rescan */ }
}
const saveIndex = () => {
  if (isLocal) return; // local chains are wiped and redeployed all the time
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({ scanned, logs: index }, big.stringify));
};

let savedAt = scanned;
let syncing: Promise<void> = Promise.resolve();
function sync(): Promise<void> {
  syncing = syncing.then(async () => {
    const latest = await pub.getBlockNumber({ cacheTime: 0 }); // never a cached height: we need the block just mined
    const before = index.length;
    while (scanned < latest) {
      // up to five ranges at a time, kept in order
      const ranges: [bigint, bigint][] = [];
      for (let from = scanned + 1n; from <= latest && ranges.length < 5; from += CHUNK) {
        ranges.push([from, from + CHUNK - 1n < latest ? from + CHUNK - 1n : latest]);
      }
      const found = await Promise.all(ranges.map(([from, to]) => fetchLogs(from, to)));
      const logs = found.flat().filter((l) => same((l.args as { device?: string }).device, device));
      index.push(...logs);
      fresh.push(...logs);
      scanned = ranges[ranges.length - 1][1];
    }
    if (index.length !== before || scanned - savedAt > 5000n) {
      saveIndex();
      savedAt = scanned;
    }
  }).catch((e) => console.error("log scan failed:", (e as { details?: string }).details ?? (e instanceof Error ? e.message.split("\n")[0] : e)));
  return syncing;
}
const of = <N extends AnyLog["eventName"]>(name: N) => index.filter((l): l is LogOf<N> => l.eventName === name);

async function snapshot() {
  await sync();
  const [p, block, pledgeList] = await Promise.all([
    pub.readContract({ address: bank, abi: piggyAbi, functionName: "piggy", args: [device] }),
    pub.getBlock(),
    pub.readContract({ address: bank, abi: piggyAbi, functionName: "pledges", args: [device] }),
  ]);
  const adopted = p.owner !== "0x0000000000000000000000000000000000000000";
  const ticker = Object.entries(dep.stocks).find(([, a]) => same(a, p.stock))?.[0] as Ticker | undefined;
  const info = ticker ? stockByTicker(ticker) : undefined;
  const [price, allowance, balance] = adopted
    ? await Promise.all([
        pub.readContract({ address: dep.swap, abi: swapAbi, functionName: "priceOf", args: [p.stock] }),
        pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "allowance", args: [p.owner, bank] }),
        pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "balanceOf", args: [p.owner] }),
      ])
    : [0n, 0n, 0n];
  // What this piggy bank has received of its current stock: coins plus gifts.
  const holding =
    of("CoinsSettled").filter((l) => same(l.args.stock, p.stock)).reduce((s, l) => s + l.args.stockOut!, 0n) +
    of("Fed").filter((l) => same(l.args.stock, p.stock)).reduce((s, l) => s + l.args.stockOut!, 0n) +
    of("MatchedStock").filter((l) => same(l.args.stock, p.stock)).reduce((s, l) => s + l.args.stockOut!, 0n);
  // Gifts can be in any stock, so list what it has received besides its own.
  const otherSums = new Map<string, bigint>();
  for (const l of [...of("CoinsSettled"), ...of("Fed"), ...of("MatchedStock")]) {
    if (same(l.args.stock, p.stock)) continue;
    const key = l.args.stock!.toLowerCase();
    otherSums.set(key, (otherSums.get(key) ?? 0n) + l.args.stockOut!);
  }
  const others = [...otherSums].map(([addr, sum]) => ({ symbol: symbolOf(addr), amount: stockOf(sum) }));
  // Every stock the pig has received, with what each is worth now. Its own stock is always
  // listed, even at zero, so the page can say which one coins buy.
  const heldSums = new Map<string, bigint>(otherSums);
  if (adopted) heldSums.set(p.stock.toLowerCase(), holding);
  const heldPrices = await Promise.all([...heldSums.keys()].map((addr) =>
    pub.readContract({ address: dep.swap, abi: swapAbi, functionName: "priceOf", args: [addr as Address] })));
  const holdings = [...heldSums].map(([addr, sum], i) => {
    const t = Object.entries(dep.stocks).find(([, a]) => same(a, addr))?.[0] as Ticker | undefined;
    const meta = t ? stockByTicker(t) : undefined;
    const priceUsd = usdcOf(heldPrices[i]);
    return {
      ticker: t ?? null, symbol: meta?.symbol ?? "stock", name: meta?.name ?? "Unknown", color: meta?.color ?? "#999999",
      amount: stockOf(sum), priceUsd, valueUsd: Number(stockOf(sum)) * priceUsd, own: same(addr, p.stock),
    };
  }).sort((a, b) => b.valueUsd - a.valueUsd || Number(b.own) - Number(a.own));

  const pledges = pledgeList.map((pl) => ({
    sponsor: pl.sponsor, name: nameOf(pl.sponsor), usdPerCoin: usdcOf(pl.usdcPerCoin), coinsLeft: pl.coinsLeft,
    // what this sponsor's money buys: their own choice, or whatever the pig is set to
    symbol: /^0x0+$/.test(pl.stock) ? info?.symbol ?? null : symbolOf(pl.stock),
  }));  const today = block.timestamp / 86_400n;
  return {
    device,
    sim,
    local: isLocal,
    linkUp,
    watchOnly,
    adopted,
    chain: chainName(),
    explorer: explorer(),
    owner: p.owner,
    contract: bank,
    // This machine holds the owner's key, so the page may offer the owner's controls.
    ownerMode: adopted && same(p.owner, owner.account.address),
    ticker: ticker ?? null,
    symbol: info?.symbol ?? null,
    company: info?.name ?? null,
    color: info?.color ?? "#d9a441",
    usdPerCoin: usdcOf(p.usdcPerCoin),
    maxCoinsPerDay: p.maxCoinsPerDay,
    dailyLimit: p.maxCoinsPerDay < NO_DAILY_LIMIT,
    // What the pig can still spend: the smaller of what the owner approved and what they hold.
    budgetLeft: usdcOf(allowance < balance ? allowance : balance),
    coinsToday: p.day === today ? p.coinsToday : 0,
    coinsCounted: Number(watchOnly ? p.settled : counted),
    coinsPaid: Number(p.settled),
    paused: p.paused,
    holding: stockOf(holding),
    others,
    holdings,
    priceUsd: usdcOf(price),
    pledges,
    sponsors: sponsorBoard(of("Matched"), pledges, nameOf, usdcOf),
    friends: friends.map((f) => f.name),
    stocks: STOCKS.filter((s) => dep.stocks[s.ticker]).map((s) => ({ ticker: s.ticker, name: s.name })),
  };
}

/**
 * Every sponsor this pig has had: what their pledges have paid for so far, and what is still
 * promised. Built from the contract's Matched events plus the pledges standing now.
 */
function sponsorBoard(
  matched: { transactionHash: string | null; args: { sponsor?: string; coins?: bigint | number; usdcIn?: bigint } }[],
  standing: { sponsor: string; usdPerCoin: number; coinsLeft: number; symbol: string | null }[],
  name: (a: string) => string | null, usd: (v: bigint) => number,
) {
  const paid = new Map<string, { coins: number; usdc: bigint; perTx: Map<string, number> }>();
  for (const l of matched) {
    const key = l.args.sponsor!.toLowerCase();
    const sum = paid.get(key) ?? { coins: 0, usdc: 0n, perTx: new Map() };
    // one sponsor can match the same coins with pledges in several stocks: count those coins once
    const tx = l.transactionHash ?? "", before = sum.perTx.get(tx) ?? 0, now = Math.max(before, Number(l.args.coins));
    sum.perTx.set(tx, now);
    sum.coins += now - before; sum.usdc += l.args.usdcIn!;
    paid.set(key, sum);
  }
  for (const pl of standing) if (!paid.has(pl.sponsor.toLowerCase())) paid.set(pl.sponsor.toLowerCase(), { coins: 0, usdc: 0n, perTx: new Map() });
  return [...paid].map(([addr, sum]) => {
    const mine = standing.filter((x) => x.sponsor.toLowerCase() === addr);
    return { sponsor: mine[0]?.sponsor ?? addr, name: name(addr), coins: sum.coins, usd: usd(sum.usdc),
      coinsLeft: mine.reduce((m, x) => Math.max(m, x.coinsLeft), 0),
      standing: mine.map((x) => ({ usdPerCoin: x.usdPerCoin, coinsLeft: x.coinsLeft, symbol: x.symbol })) };
  }).sort((a, b) => b.usd - a.usd || b.coinsLeft - a.coinsLeft);
}

// Which stock an address is, and how a giver's chosen ticker maps to one.
const symbolOf = (addr?: string) => {
  const t = Object.entries(dep.stocks).find(([, a]) => same(a, addr))?.[0] as Ticker | undefined;
  return (t && stockByTicker(t)?.symbol) ?? "stock";
};
function giftStock(ticker: unknown): Address | null {
  if (ticker === undefined || ticker === null || ticker === "") return null; // the pig's own stock
  const addr = dep.stocks[String(ticker)] as Address | undefined;
  if (!addr) throw new Error("unknown stock");
  return addr;
}

const matchesFor = (hash: Hex) =>
  of("Matched").filter((l) => l.transactionHash === hash)
    .map((l) => ({ sponsor: l.args.sponsor!, name: nameOf(l.args.sponsor!), usd: usdcOf(l.args.usdcIn!) }));
// Sponsors who chose their own stock: what each bought in this settlement.
const extrasFor = (hash: Hex) =>
  of("MatchedStock").filter((l) => l.transactionHash === hash).map((l) => ({
    sponsor: l.args.sponsor!, name: nameOf(l.args.sponsor!), usd: usdcOf(l.args.usdcIn!),
    stock: stockOf(l.args.stockOut!), symbol: symbolOf(l.args.stock),
  }));
const fedRow = (l: LogOf<"Fed">) => ({
  kind: "fed" as const, from: l.args.from!, name: nameOf(l.args.from!), usd: usdcOf(l.args.usdcIn!),
  stock: stockOf(l.args.stockOut!), symbol: symbolOf(l.args.stock), note: l.args.note ?? "", hash: l.transactionHash,
});

async function history() {
  await sync();
  return index
    .filter((l): l is LogOf<"CoinsSettled"> | LogOf<"Fed"> => l.eventName === "CoinsSettled" || l.eventName === "Fed")
    .slice(-40)
    .map((l) =>
      l.eventName === "Fed"
        ? fedRow(l)
        : {
            kind: "coins" as const, coins: Number(l.args.coins), settledTotal: Number(l.args.settledTotal),
            usd: usdcOf(l.args.usdcIn!), stock: stockOf(l.args.stockOut!), symbol: symbolOf(l.args.stock),
            hash: l.transactionHash, matches: matchesFor(l.transactionHash), extras: extrasFor(l.transactionHash),
          });
}

if (!watchOnly) await relay(t, relayerKey(), {
  onCoin: (total: bigint, sig: Hex) => {
    const isNew = total > counted;
    if (isNew) counted = total;
    if (!coinSeenAt.has(total.toString())) coinSeenAt.set(total.toString(), Date.now());
    if (isNew) send({ type: "coin", total: Number(total), sig });
  },
  onSettled: async (s) => {
    // counted but nobody paid (a sponsor-only pig with no pledge) is not a purchase
    t.send(s.usdcIn > 0n ? "piggy light green" : "piggy light red");
    const seen = coinSeenAt.get(s.settledTotal.toString());
    const ms = seen ? Date.now() - seen : null;
    const state = await snapshot();
    send({
      type: "settled", kind: "coins",
      coins: Number(s.coins), settledTotal: Number(s.settledTotal),
      usd: usdcOf(s.usdcIn), stock: stockOf(s.stockOut), hash: s.hash,
      matches: matchesFor(s.hash), extras: extrasFor(s.hash), ms, state,
    });
  },
  onSkip: async (why) => {
    if (why === "already paid for") return;
    t.send("piggy light red");
    send({ type: "skip", why, state: await snapshot() });
  },
});

// Watch for friends: a gift makes the physical pig react; a pledge refreshes the page.
await sync();
fresh.length = 0;
setInterval(async () => {
  await sync();
  const batch = fresh.splice(0);
  if (!batch.length) return;
  let state: Awaited<ReturnType<typeof snapshot>> | null = null;
  for (const l of batch) {
    if (l.eventName === "CoinsSettled" && watchOnly) {
      // The pig settled these itself. Show the coin going in, then the purchase.
      const row = {
        coins: Number(l.args.coins), settledTotal: Number(l.args.settledTotal), usd: usdcOf(l.args.usdcIn!),
        stock: stockOf(l.args.stockOut!), symbol: symbolOf(l.args.stock), hash: l.transactionHash,
        matches: matchesFor(l.transactionHash), extras: extrasFor(l.transactionHash),
      };
      send({ type: "coin", total: row.settledTotal, sig: null });
      const st = (state ??= await snapshot());
      setTimeout(() => send({ type: "settled", kind: "coins", ...row, ms: null, state: st }), 600);
    } else if (l.eventName === "Fed") {
      t.send("piggy oink 3");
      t.send("piggy light green");
      send({ type: "fed", ...fedRow(l), state: (state ??= await snapshot()) });
    } else if (l.eventName !== "CoinsSettled" && l.eventName !== "Matched" && l.eventName !== "MatchedStock") {
      send({ type: "pledged", state: (state ??= await snapshot()) });
    }
  }
}, isLocal ? 700 : 2500);

// ---- request helpers
const amount = (v: unknown, min: number, max: number, what: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${what} must be between ${min} and ${max}`);
  return n;
};
const readJson = (req: http.IncomingMessage) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 4096) reject(new Error("too large")); });
    req.on("end", () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error("bad JSON")); } });
  });
/** Write endpoints: this machine only, same origin only, JSON only (so other sites can't post here). */
function guard(req: http.IncomingMessage) {
  const hosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
  const origin = req.headers.origin;
  if (!hosts.includes(req.headers.host ?? "")) throw new Error("wrong host");
  if (origin && !hosts.includes(origin.replace(/^https?:\/\//, ""))) throw new Error("wrong origin");
  if (!(req.headers["content-type"] ?? "").includes("application/json")) throw new Error("JSON only");
}
const wait = (hash: Hex) => pub.waitForTransactionReceipt({ hash });

// ---- transactions for a visitor's own wallet. The server only prepares them; the wallet signs.
async function walletSteps(from: unknown, need: bigint, action: { label: string; data: Hex }) {
  if (typeof from !== "string" || !isAddress(from)) throw new Error("connect a wallet first");
  const [balance, allowance] = await Promise.all([
    pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "balanceOf", args: [from] }),
    pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "allowance", args: [from, bank] }),
  ]);
  const steps: { label: string; to: Address; data: Hex }[] = [];
  if (balance < need) {
    // Every deployment so far uses test dollars that anyone can mint.
    steps.push({
      label: "Get test dollars", to: dep.usdc,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "mint", args: [from, need - balance + toUsdc(100)] }),
    });
  }
  if (allowance < need) {
    steps.push({
      label: "Allow the piggy bank to take the payment", to: dep.usdc,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [bank, need] }),
    });
  }
  steps.push({ label: action.label, to: bank, data: action.data });
  for (const step of steps) step.data = withBuilderCode(step.data);
  return {
    chain: {
      chainId: toHex(chainId()), chainName: chainName(), rpcUrls: [rpcUrl()],
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      ...(explorer() ? { blockExplorerUrls: [explorer()] } : {}),
    },
    steps,
  };
}
function feedTx(body: Record<string, unknown>) {
  const usd = toUsdc(amount(body.usd, 0.01, 1000, "amount"));
  const note = String(body.note ?? "").slice(0, 120);
  const stock = giftStock(body.ticker);
  return walletSteps(body.from, usd, {
    label: "Feed the pig",
    data: stock
      ? encodeFunctionData({ abi: piggyAbi, functionName: "feedStock", args: [device, stock, usd, note] })
      : encodeFunctionData({ abi: piggyAbi, functionName: "feed", args: [device, usd, note] }),
  });
}
// A pledge can name its stock. The pig's own stock (or none) means "whatever the pig buys".
async function pledgeStock(ticker: unknown): Promise<Address | null> {
  const stock = giftStock(ticker);
  if (!stock) return null;
  const p = await pub.readContract({ address: bank, abi: piggyAbi, functionName: "piggy", args: [device] });
  return same(stock, p.stock) ? null : stock;
}
async function pledgeTx(body: Record<string, unknown>) {
  const per = toUsdc(amount(body.usdPerCoin, 0.01, 100, "amount per coin"));
  const coins = Math.round(amount(body.coins, 1, 1000, "number of coins"));
  const stock = await pledgeStock(body.ticker);
  return walletSteps(body.from, per * BigInt(coins), {
    label: "Make the pledge",
    data: stock
      ? encodeFunctionData({ abi: piggyAbi, functionName: "pledgeStock", args: [device, stock, per, coins] })
      : encodeFunctionData({ abi: piggyAbi, functionName: "pledge", args: [device, per, coins] }),
  });
}

// ---- local-chain stand-in friends (never available on a public chain)
async function friendClient(who: unknown, needUsdc: bigint) {
  const f = friends.find((x) => x.name === who);
  if (!isLocal || !f) throw new Error("stand-in friends only exist on the local test chain");
  const [balance, allowance] = await Promise.all([
    pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "balanceOf", args: [f.account.address] }),
    pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "allowance", args: [f.account.address, bank] }),
  ]);
  if (balance < needUsdc) await wait(await f.wallet.writeContract({ address: dep.usdc, abi: erc20Abi, functionName: "mint", args: [f.account.address, needUsdc + toUsdc(100)] }));
  if (allowance < needUsdc) await wait(await f.wallet.writeContract({ address: dep.usdc, abi: erc20Abi, functionName: "approve", args: [bank, needUsdc] }));
  return f;
}
async function localFeed(body: Record<string, unknown>) {
  const usd = toUsdc(amount(body.usd, 0.01, 1000, "amount"));
  const stock = giftStock(body.ticker);
  const note = String(body.note ?? "").slice(0, 120);
  const f = await friendClient(body.who, usd);
  await wait(stock
    ? await f.wallet.writeContract({ address: bank, abi: piggyAbi, functionName: "feedStock", args: [device, stock, usd, note] })
    : await f.wallet.writeContract({ address: bank, abi: piggyAbi, functionName: "feed", args: [device, usd, note] }));
}
async function localPledge(body: Record<string, unknown>) {
  const per = toUsdc(amount(body.usdPerCoin, 0.01, 100, "amount per coin"));
  const coins = Math.round(amount(body.coins, 1, 1000, "number of coins"));
  const stock = await pledgeStock(body.ticker);
  const f = await friendClient(body.who, per * BigInt(coins));
  await wait(stock
    ? await f.wallet.writeContract({ address: bank, abi: piggyAbi, functionName: "pledgeStock", args: [device, stock, per, coins] })
    : await f.wallet.writeContract({ address: bank, abi: piggyAbi, functionName: "pledge", args: [device, per, coins] }));
}

// ---- owner controls: only when this machine's owner key really owns the pig
async function asOwner() {
  const p = await pub.readContract({ address: bank, abi: piggyAbi, functionName: "piggy", args: [device] });
  if (!same(p.owner, owner.account.address)) throw new Error("this machine does not hold the owner's key");
  return p;
}
async function ownerConfigure(body: Record<string, unknown>) {
  const p = await asOwner();
  const stock = dep.stocks[String(body.ticker)] as Address | undefined;
  if (!stock) throw new Error("unknown stock");
  // zero is allowed: the owner pays nothing and sponsors' pledges fund every coin
  const per = toUsdc(amount(body.usdPerCoin, 0, 100, "amount per coin"));
  // an empty daily limit means none
  const noLimit = body.maxCoinsPerDay === null || body.maxCoinsPerDay === undefined || body.maxCoinsPerDay === "";
  const max = noLimit ? NO_DAILY_LIMIT : Math.round(amount(body.maxCoinsPerDay, 1, 100000, "daily limit"));
  const budget = toUsdc(amount(body.budgetUsd, 0, 100000, "budget"));
  await wait(await owner.wallet.writeContract({
    address: bank, abi: piggyAbi, functionName: "configure", args: [device, stock, per, max, p.maxSlippageBps],
  }));
  // The budget is the allowance: the most the pig can ever take from the owner.
  await wait(await owner.wallet.writeContract({ address: dep.usdc, abi: erc20Abi, functionName: "approve", args: [bank, budget] }));
  // Test networks: make sure the owner actually holds the test dollars they budgeted.
  const balance = await pub.readContract({ address: dep.usdc, abi: erc20Abi, functionName: "balanceOf", args: [owner.account.address] });
  if (balance < budget) {
    await wait(await owner.wallet.writeContract({ address: dep.usdc, abi: erc20Abi, functionName: "mint", args: [owner.account.address, budget - balance] }));
  }
  t.send("piggy coins"); // buy anything that was waiting on a limit or the budget
}
async function ownerPause(body: Record<string, unknown>) {
  await asOwner();
  await wait(await owner.wallet.writeContract({ address: bank, abi: piggyAbi, functionName: "setPaused", args: [device, body.paused === true] }));
  if (body.paused !== true) t.send("piggy coins"); // buy anything that waited while paused
}
async function ownerRemovePledge(body: Record<string, unknown>) {
  await asOwner();
  if (typeof body.sponsor !== "string" || !isAddress(body.sponsor)) throw new Error("unknown sponsor");
  await wait(await owner.wallet.writeContract({ address: bank, abi: piggyAbi, functionName: "removePledge", args: [device, body.sponsor] }));
}

const page = path.resolve(process.cwd(), "web/index.html");
const posts: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
  "/api/drop": async () => {
    if (watchOnly) throw new Error("the board is not attached to this computer");
    t.send("piggy drop"); // counts a coin exactly as the sensor would
  },
  "/api/tx/feed": feedTx,
  "/api/tx/pledge": pledgeTx,
  "/api/local/feed": localFeed,
  "/api/local/pledge": localPledge,
  "/api/owner/configure": ownerConfigure,
  "/api/owner/pause": ownerPause,
  "/api/owner/remove-pledge": ownerRemovePledge,
};
http
  .createServer(async (req, res) => {
    const url = (req.url ?? "/").split("?")[0];
    try {
      if (req.method === "POST" && posts[url]) {
        guard(req);
        const out = await posts[url](await readJson(req));
        if (out) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(out));
        } else res.writeHead(204).end();
        if (url.startsWith("/api/owner/")) send({ type: "pledged", state: await snapshot() });
      } else if (url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ state: await snapshot(), history: await history() }));
      } else if (url === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(": connected\n\n");
        streams.add(res);
        req.on("close", () => streams.delete(res));
      } else if (url === "/" || url === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(fs.readFileSync(page));
      } else res.writeHead(404).end();
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: text.match(/Error:\s*(\w+)\(/)?.[1] ?? text.split("\n")[0] }));
    }
  })
  .listen(PORT, "127.0.0.1", () =>
    console.log(`piggy bank ${device} on ${chainName()}, live at http://localhost:${PORT}${sim ? " (software stand-in)" : watchOnly ? " (watching; board not attached)" : ""}`));

setInterval(() => streams.forEach((s) => s.write(": ping\n\n")), 20_000);
