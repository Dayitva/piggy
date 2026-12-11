import { parseAbi } from "viem";

export const piggyAbi = parseAbi([
  "struct Piggy { address owner; uint64 settled; bool paused; address stock; uint96 usdcPerCoin; uint32 maxCoinsPerDay; uint16 maxSlippageBps; uint64 day; uint32 coinsToday; }",
  "function DOMAIN() view returns (bytes32)",
  "function deployBlock() view returns (uint256)",
  "function piggy(address device) view returns (Piggy)",
  "function adopt(address device, uint64 total, bytes sig, address stock, uint96 usdcPerCoin, uint32 maxCoinsPerDay, uint16 maxSlippageBps)",
  "function configure(address device, address stock, uint96 usdcPerCoin, uint32 maxCoinsPerDay, uint16 maxSlippageBps)",
  "function setPaused(address device, bool paused)",
  "function release(address device)",
  "function settle(address device, uint64 total, bytes sig) returns (uint64 coins, uint256 stockOut)",
  "struct Pledge { address sponsor; uint96 usdcPerCoin; uint32 coinsLeft; address stock; }",
  "function feed(address device, uint256 usdcAmount, string note) returns (uint256 stockOut)",
  "function feedStock(address device, address stock, uint256 usdcAmount, string note) returns (uint256 stockOut)",
  "function pledge(address device, uint96 usdcPerCoin, uint32 coins)",
  "function pledgeStock(address device, address stock, uint96 usdcPerCoin, uint32 coins)",
  "function removePledge(address device, address sponsor)",
  "function pledges(address device) view returns (Pledge[])",
  "event Fed(address indexed device, address indexed from, address indexed owner, address stock, uint256 usdcIn, uint256 stockOut, string note)",
  "event Pledged(address indexed device, address indexed sponsor, address stock, uint96 usdcPerCoin, uint32 coins)",
  "event Matched(address indexed device, address indexed sponsor, uint64 coins, uint256 usdcIn)",
  "event MatchedStock(address indexed device, address indexed sponsor, address indexed stock, uint64 coins, uint256 usdcIn, uint256 stockOut)",
  // raised by the dollar token inside settle() when the owner's budget or balance runs out
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ZeroAmount()", "error NoteTooLong()", "error TooManyPledges()", "error PledgeTooSmall()", "error NoSuchPledge()",
  "event CoinsSettled(address indexed device, address indexed owner, address indexed stock, uint64 coins, uint64 settledTotal, uint256 usdcIn, uint256 stockOut)",
  "error ZeroAddress()", "error BadSignature()", "error AlreadyAdopted()", "error NotOwner()", "error NotAdopted()",
  "error Paused()", "error StaleCount()", "error NothingToSettle()", "error DailyCapReached()", "error InvalidConfig()",
  "error NoPrice()", "error ZeroOutput()",
]);

export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount)",
]);

export const swapAbi = parseAbi(["function priceOf(address stock) view returns (uint256)"]);
