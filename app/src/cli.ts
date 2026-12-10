// Piggy bank host tool.
//   npm run ports                     list serial ports
//   npm run setup -- [--sim] [--stock NVDA] [--per-coin 1] [--budget 100] [--max-per-day 20]
//   npm run relay -- [--sim]          listen for coins and buy stock (in --sim, Enter drops a coin)
//   npm run status -- [--sim]
// Without --sim the tool talks to the Baochip board over USB (override the port with PIGGY_PORT).
import readline from "node:readline";
import { formatUnits } from "viem";
import { STOCK_DECIMALS, USDC_DECIMALS, stockByTicker, type Ticker } from "./stocks";
import { loadDeployment, ownerKey, relayerKey } from "./config";
import { ask, relay, setup, status } from "./piggy";
import { findBoardPort, listPorts, serialTransport, simTransport, type Transport } from "./transport";

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

async function open(): Promise<Transport & { drop?: () => void }> {
  if (flag("sim")) return simTransport();
  const port = await findBoardPort();
  if (!port) throw new Error("no Baochip board found on USB. Plug it in, or pass --sim to use the software stand-in.");
  console.log(`board on ${port}`);
  return serialTransport(port);
}

async function main() {
  if (cmd === "ports") {
    for (const p of await listPorts()) console.log(p.path, p.manufacturer ?? "", p.serialNumber ?? "");
    return;
  }
  const t = await open();
  if (cmd === "setup") {
    const r = await setup(t, {
      ownerKey: ownerKey(),
      ticker: opt("stock", "NVDA") as Ticker,
      usdPerCoin: opt("per-coin", "1"),
      maxCoinsPerDay: args.includes("--max-per-day") ? Number(opt("max-per-day", "20")) : undefined,
      budgetUsd: opt("budget", "100"),
      mintTestUsdc: "100", // every deployment so far uses test dollars
    });
    console.log(`piggy bank ${r.device} now belongs to ${r.owner}`);
    const limit = args.includes("--max-per-day") ? `up to ${opt("max-per-day", "20")} coins a day` : "no daily limit";
    console.log(r.perCoin === 0n
      ? `sponsors only: the owner pays nothing, pledges buy ${opt("stock", "NVDA")} for each coin, ${limit}`
      : `each coin buys $${formatUnits(r.perCoin, USDC_DECIMALS)} of ${opt("stock", "NVDA")}, ${limit}`);
    console.log(`budget: $${formatUnits(r.allowance, USDC_DECIMALS)} (the most this pig can ever spend until you raise it)`);
    await t.close();
  } else if (cmd === "status") {
    const id = await ask(t, "piggy id", "id");
    console.log({ device: id.addr, coinsCounted: id.total, ...(await status(id.addr)) });
    await t.close();
  } else if (cmd === "relay") {
    const dep = loadDeployment();
    const symbolOf = (addr: string) => {
      const ticker = Object.entries(dep.stocks).find(([, a]) => a.toLowerCase() === addr.toLowerCase())?.[0];
      return (ticker && stockByTicker(ticker as Ticker)?.symbol) || "stock";
    };
    const { device } = await relay(t, relayerKey(), {
      onCoin: (total) => console.log(`clink — coin #${total}`),
      onSettled: (s) =>
        console.log(
          `  bought ${formatUnits(s.stockOut, STOCK_DECIMALS)} ${symbolOf(s.stock)} for $${formatUnits(s.usdcIn, USDC_DECIMALS)}` +
            ` (${s.coins} coin${s.coins === 1n ? "" : "s"}) tx ${s.hash}`,
        ),
      onSkip: (why) => console.log(`  not bought: ${why}`),
    });
    console.log(`listening to piggy bank ${device}`);
    if (t.drop) {
      console.log("software stand-in: press Enter to drop a coin, Ctrl+C to stop");
      readline.createInterface({ input: process.stdin }).on("line", () => t.drop!());
    }
  } else {
    console.log("usage: tsx src/cli.ts ports | setup | relay | status   [--sim]");
    await t.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
