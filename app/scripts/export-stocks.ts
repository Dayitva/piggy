// Writes contracts/script/stocks.json from src/stocks.ts.
import fs from "node:fs";
import path from "node:path";
import { STOCKS, STOCK_DECIMALS, USDC_DECIMALS } from "../src/stocks";

const out = path.resolve(process.cwd(), "../contracts/script/stocks.json");
const json = {
  _generated: "by app/scripts/export-stocks.ts from app/src/stocks.ts — do not edit",
  stockDecimals: STOCK_DECIMALS,
  usdcDecimals: USDC_DECIMALS,
  tickers: STOCKS.map((s) => s.ticker),
  symbols: STOCKS.map((s) => s.symbol),
  names: STOCKS.map((s) => s.name),
  seedPricesUsd: STOCKS.map((s) => s.seedPriceUsd),
};
fs.writeFileSync(out, JSON.stringify(json, null, 2) + "\n");
console.log(`wrote ${out} (${STOCKS.length} stocks)`);
