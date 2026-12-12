// Host-side logic shared by the CLI and the end-to-end test.
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  formatUnits,
  http,
  parseUnits,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BUILDER_SUFFIX } from "./builder";
import { STOCK_DECIMALS, USDC_DECIMALS, stockByTicker, type Ticker } from "./stocks";
import { erc20Abi, piggyAbi } from "./abi";
import { chainId, loadDeployment, rpcUrl } from "./config";
import { domainFor, parseLine, type DeviceMsg } from "./protocol";
import type { Transport } from "./transport";

export function clients(key: Hex) {
  const chain = defineChain({
    id: chainId(),
    name: "piggy",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl()] } },
  });
  const account = privateKeyToAccount(key);
  return {
    account,
    pub: createPublicClient({ chain, transport: http() }),
    wallet: createWalletClient({ chain, transport: http(), account, dataSuffix: BUILDER_SUFFIX }),
  };
}

/** Send a command and wait for the device's reply of the given kind. */
export function ask<K extends DeviceMsg["kind"]>(
  t: Transport,
  command: string,
  kind: K,
  timeoutMs = 8000,
): Promise<Extract<DeviceMsg, { kind: K }>> {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      reject(new Error(`the piggy bank did not answer "${command}" within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    t.onLine((line) => {
      if (done) return;
      const msg = parseLine(line);
      if (!msg) return;
      if (msg.kind === "error") {
        done = true;
        clearTimeout(timer);
        reject(new Error(`piggy bank said: ${msg.message}`));
      } else if (msg.kind === kind) {
        done = true;
        clearTimeout(timer);
        resolve(msg as Extract<DeviceMsg, { kind: K }>);
      }
    });
    t.send(command);
  });
}

/** The contract needs some daily limit; this value (the largest it accepts) means "none". */
export const NO_DAILY_LIMIT = 4_294_967_295;

export interface SetupOptions {
  ownerKey: Hex;
  ticker: Ticker;
  usdPerCoin: string; // e.g. "1" or "0.25"
  /** Coins bought per day at most. Leave out for no daily limit. */
  maxCoinsPerDay?: number;
  /** The most the pig may ever spend, in dollars: the USDC allowance. Default 100. */
  budgetUsd?: string;
  slippageBps?: number;
  /** Local chains only: mint mock USDC to the owner so the demo has money to spend. */
  mintTestUsdc?: string;
}

/** Point the device at this deployment, then adopt it for the owner and approve USDC. */
export async function setup(t: Transport, opts: SetupOptions) {
  const dep = loadDeployment();
  const bank = dep.contracts.PiggyBank;
  const { account, pub, wallet } = clients(opts.ownerKey);
  const domain = domainFor(dep.chainId, bank);
  const onchain = await pub.readContract({ address: bank, abi: piggyAbi, functionName: "DOMAIN" });
  if (onchain !== domain) throw new Error("domain mismatch between host and contract");

  await ask(t, `piggy domain ${domain.slice(2)}`, "domain");
  const id = await ask(t, "piggy id", "id");
  if (id.domain.toLowerCase() !== domain) throw new Error("device did not store the domain");

  const stock = dep.stocks[opts.ticker] as Address | undefined;
  if (!stock) throw new Error(`${opts.ticker} is not in this deployment`);
  const perCoin = parseUnits(opts.usdPerCoin, USDC_DECIMALS);
  const slippage = opts.slippageBps ?? 100;
  const maxPerDay = opts.maxCoinsPerDay ?? NO_DAILY_LIMIT;

  if (opts.mintTestUsdc) {
    const h = await wallet.writeContract({
      address: dep.usdc, abi: erc20Abi, functionName: "mint",
      args: [account.address, parseUnits(opts.mintTestUsdc, USDC_DECIMALS)],
    });
    await pub.waitForTransactionReceipt({ hash: h });
  }

  const existing = await pub.readContract({ address: bank, abi: piggyAbi, functionName: "piggy", args: [id.addr] });
  let hash: Hex;
  if (existing.owner.toLowerCase() === account.address.toLowerCase()) {
    hash = await wallet.writeContract({
      address: bank, abi: piggyAbi, functionName: "configure",
      args: [id.addr, stock, perCoin, maxPerDay, slippage],
    });
  } else {
    const adopt = await ask(t, `piggy adopt ${account.address.slice(2)}`, "adopt");
    hash = await wallet.writeContract({
      address: bank, abi: piggyAbi, functionName: "adopt",
      args: [id.addr, adopt.total, adopt.sig, stock, perCoin, maxPerDay, slippage],
    });
  }
  await pub.waitForTransactionReceipt({ hash });

  // The budget is the hard ceiling on what a lost or faulty pig can spend: the contract can
  // never take more than this allowance, whatever the daily limit is.
  const allowance = parseUnits(opts.budgetUsd ?? "100", USDC_DECIMALS);
  const h2 = await wallet.writeContract({ address: dep.usdc, abi: erc20Abi, functionName: "approve", args: [bank, allowance] });
  await pub.waitForTransactionReceipt({ hash: h2 });

  return { device: id.addr, owner: account.address, stock, perCoin, allowance };
}

export interface Settlement {
  coins: bigint;
  settledTotal: bigint;
  usdcIn: bigint;
  stockOut: bigint;
  stock: Address;
  hash: Hex;
}

/**
 * Listen for signed coin totals and submit them. The relayer key only pays gas: it cannot
 * change what gets bought or who receives it.
 */
export async function relay(
  t: Transport,
  relayerKey: Hex,
  hooks: { onSettled?: (s: Settlement) => void; onSkip?: (why: string) => void; onCoin?: (total: bigint, sig: Hex) => void } = {},
) {
  const dep = loadDeployment();
  const bank = dep.contracts.PiggyBank;
  const { pub, wallet } = clients(relayerKey);
  const id = await ask(t, "piggy id", "id");
  let busy = false;
  let latest: Extract<DeviceMsg, { kind: "coins" }> | null = null;

  const pump = async () => {
    if (busy) return;
    busy = true;
    try {
      while (latest) {
        const msg = latest;
        latest = null;
        try {
          const { request } = await pub.simulateContract({
            address: bank, abi: piggyAbi, functionName: "settle",
            args: [id.addr, msg.total, msg.sig], account: wallet.account,
          });
          const hash = await wallet.writeContract(request);
          const receipt = await pub.waitForTransactionReceipt({ hash });
          const logs = await pub.getContractEvents({
            address: bank, abi: piggyAbi, eventName: "CoinsSettled",
            fromBlock: receipt.blockNumber, toBlock: receipt.blockNumber, args: { device: id.addr },
          });
          const a = logs.find((l) => l.transactionHash === hash)?.args;
          if (a) {
            hooks.onSettled?.({
              coins: a.coins!, settledTotal: a.settledTotal!, usdcIn: a.usdcIn!, stockOut: a.stockOut!, stock: a.stock!, hash,
            });
          }
        } catch (e) {
          hooks.onSkip?.(reason(e));
        }
      }
    } finally {
      busy = false;
    }
  };

  t.onLine((line) => {
    const msg = parseLine(line);
    if (msg?.kind !== "coins") return;
    hooks.onCoin?.(msg.total, msg.sig);
    if (!latest || msg.total > latest.total) latest = msg; // only the newest total matters
    void pump();
  });
  t.send("piggy coins"); // settle anything dropped while we were not listening
  return { device: id.addr };
}

function reason(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  const m = text.match(/Error:\s*(\w+)\(/) ?? text.match(/reverted with the following reason:\s*(.+)/i);
  const name = m?.[1] ?? text.split("\n")[0];
  const plain: Record<string, string> = {
    NothingToSettle: "already paid for",
    DailyCapReached: "today's coin limit is reached; the coin is saved and will be bought tomorrow",
    ERC20InsufficientAllowance: "the budget is used up; the coin is saved until the owner tops it up",
    ERC20InsufficientBalance: "the owner's wallet is out of dollars; the coin is saved",
    NotAdopted: "this piggy bank has no owner yet — run setup",
    Paused: "the owner has paused this piggy bank",
    BadSignature: "signature rejected — the device is set up for a different contract; run setup",
  };
  return plain[name] ?? name;
}

export async function status(device: Address) {
  const dep = loadDeployment();
  const { pub } = clients(`0x${"11".repeat(32)}`);
  const p = await pub.readContract({ address: dep.contracts.PiggyBank, abi: piggyAbi, functionName: "piggy", args: [device] });
  const ticker = Object.entries(dep.stocks).find(([, a]) => a.toLowerCase() === p.stock.toLowerCase())?.[0];
  const holding = p.owner === "0x0000000000000000000000000000000000000000" ? 0n
    : await pub.readContract({ address: p.stock, abi: erc20Abi, functionName: "balanceOf", args: [p.owner] });
  return {
    owner: p.owner,
    ticker,
    symbol: ticker ? stockByTicker(ticker as Ticker)?.symbol : undefined,
    coinsPaid: p.settled,
    usdPerCoin: formatUnits(p.usdcPerCoin, USDC_DECIMALS),
    maxCoinsPerDay: p.maxCoinsPerDay,
    paused: p.paused,
    holding: formatUnits(holding, STOCK_DECIMALS),
  };
}
