// Single source of truth for the stocks every product supports.
// Mainnet addresses are the Coinbase-issued tokens on Base (verified via RPC: symbol + 8 decimals).
// These tokens are offered only to eligible users outside the US.

export const STOCK_DECIMALS = 8;
export const USDC_DECIMALS = 6;
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

export type Ticker =
  | "NVDA" | "GOOGL" | "MSFT" | "AMZN" | "AAPL" | "META" | "TSLA" | "MSTR" | "SNDK" | "SPCX";

export interface Stock {
  ticker: Ticker;
  /** Onchain symbol, e.g. NVDAc */
  symbol: string;
  name: string;
  /** Coinbase tokenized stock on Base mainnet */
  mainnet: `0x${string}`;
  /** Brand colour for UI */
  color: string;
  /** Rough USD price used ONLY to seed the local mock venue */
  seedPriceUsd: number;
  /** Web properties owned by this company (used for activity/brand matching) */
  domains: string[];
}

export const STOCKS: Stock[] = [
  { ticker: "NVDA", symbol: "NVDAc", name: "NVIDIA", mainnet: "0xb20000000000000000000078ee7ce2fE4908108C", color: "#76B900", seedPriceUsd: 180, domains: ["nvidia.com"] },
  { ticker: "GOOGL", symbol: "GOOGLc", name: "Alphabet", mainnet: "0xb2000000000000000000002D0BA3164cc74f58B7", color: "#4285F4", seedPriceUsd: 290, domains: ["google.com", "youtube.com", "gemini.google.com", "cloud.google.com"] },
  { ticker: "MSFT", symbol: "MSFTc", name: "Microsoft", mainnet: "0xB200000000000000000000Ab99cFa739E253872B", color: "#00A4EF", seedPriceUsd: 500, domains: ["bing.com", "github.com", "linkedin.com", "copilot.microsoft.com", "azure.microsoft.com"] },
  { ticker: "AMZN", symbol: "AMZNc", name: "Amazon", mainnet: "0xb200000000000000000000d9192b6B456483C2E8", color: "#FF9900", seedPriceUsd: 230, domains: ["amazon.com", "twitch.tv", "aws.amazon.com", "primevideo.com"] },
  { ticker: "AAPL", symbol: "AAPLc", name: "Apple", mainnet: "0xb200000000000000000000C2e324d24d7eEcd1fb", color: "#A2AAAD", seedPriceUsd: 270, domains: ["apple.com", "music.apple.com", "tv.apple.com"] },
  { ticker: "META", symbol: "METAc", name: "Meta", mainnet: "0xb2000000000000000000008bC8786B856E61707C", color: "#0866FF", seedPriceUsd: 620, domains: ["facebook.com", "instagram.com", "threads.net", "whatsapp.com", "meta.ai"] },
  { ticker: "TSLA", symbol: "TSLAc", name: "Tesla", mainnet: "0xb2000000000000000000001e800a7f5189430cD0", color: "#E82127", seedPriceUsd: 400, domains: ["tesla.com"] },
  { ticker: "MSTR", symbol: "MSTRc", name: "Strategy", mainnet: "0xb2000000000000000000004884b426556b92883d", color: "#D9232E", seedPriceUsd: 250, domains: ["strategy.com"] },
  { ticker: "SNDK", symbol: "SNDKc", name: "SanDisk", mainnet: "0xb200000000000000000000397293Cb8cda9a10c5", color: "#ED1C24", seedPriceUsd: 200, domains: ["sandisk.com"] },
  { ticker: "SPCX", symbol: "SPCXc", name: "SpaceX", mainnet: "0xb2000000000000000000007b9fcbd005511aCBd5", color: "#005288", seedPriceUsd: 400, domains: ["spacex.com", "starlink.com"] },
];

export const stockByTicker = (t: string) => STOCKS.find((s) => s.ticker === t);

/** Match a hostname (e.g. "www.youtube.com") to the company that owns it. Longest domain wins. */
export function stockForHost(host: string): Stock | undefined {
  const h = host.toLowerCase().replace(/^www\./, "");
  let best: { s: Stock; len: number } | undefined;
  for (const s of STOCKS) {
    for (const d of s.domains) {
      if ((h === d || h.endsWith("." + d)) && (!best || d.length > best.len)) best = { s, len: d.length };
    }
  }
  return best?.s;
}

/**
 * Deployment file each product writes after deploying to a chain:
 * apps/<product>/deployments/<chainId>.json
 */
export interface Deployment {
  chainId: number;
  usdc: `0x${string}`;
  swap: `0x${string}`;
  /** ticker -> token address on this chain (mock tokens locally, Coinbase tokens on mainnet) */
  stocks: Record<string, `0x${string}`>;
  /** product-specific contracts */
  contracts: Record<string, `0x${string}`>;
}
