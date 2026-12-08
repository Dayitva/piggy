// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IStockSwap} from "./interfaces/IStockSwap.sol";

/// @notice Slipstream (concentrated-liquidity) swap router. Same shape as the Uniswap v3
///         SwapRouter except that a pool is selected by `tickSpacing` instead of `fee`.
interface ISlipstreamRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        int24 tickSpacing;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function factory() external view returns (address);
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface ISlipstreamFactory {
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}

interface ISlipstreamPool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function liquidity() external view returns (uint128);
    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s);
}

/// @title AerodromeStockSwap — IStockSwap over Slipstream USDC/stock pools on Base
/// @notice Buys and sells tokenized stock against the single USDC/stock Slipstream pool the
///         owner has configured for that stock. The adapter never holds funds between calls:
///         input is pulled from the caller, swapped, output goes straight from the pool to
///         `to`, and any unspent input is returned to the caller in the same transaction.
///
/// Quote (`priceOf`)
/// - `priceOf` is a TIME-WEIGHTED AVERAGE price read from the pool's own oracle
///   (`observe`), over a per-stock window chosen by the owner (>= MIN_TWAP_WINDOW). It is NOT
///   the spot price, so it cannot be moved inside one transaction or with a flash loan.
/// - It is a mid price: it ignores the pool's swap fee (dynamic, set by the pool's fee
///   module) and the price impact of the trade. Callers that derive a `minOut` from it must
///   allow for both in their slippage tolerance.
/// - It lags. When the market moves quickly the average trails the spot price by roughly half
///   the move over the window. If the price has risen, a caller's floor derived from this
///   quote is tighter than the market and the buy reverts (fail closed). If it has fallen, the
///   floor is looser than the market by the size of the lag.
/// - It is only as good as the pool. A thin pool can be walked over many blocks by someone
///   willing to hold the price away from the market for the whole window and lose money to
///   arbitrage while doing so. Use a window of minutes, not seconds, and only configure pools
///   with real liquidity. There is no independent reference (e.g. a Chainlink NAV feed) in
///   this contract.
/// - It returns 0 (which callers treat as "no price") for an unconfigured stock, a pool whose
///   oracle cannot serve the window, or a price that rounds to zero.
///
/// The stock tokens are Base B20 tokens: the issuer can block addresses, pause transfers and
/// change the share multiplier. If the issuer blocks this adapter, the router or the pool,
/// swaps revert; nothing here can work around that.
contract AerodromeStockSwap is IStockSwap, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Route {
        address pool; // Slipstream pool for USDC/stock; zero = not configured
        int24 tickSpacing;
        uint32 twapWindow; // seconds
        bool stockIsToken0;
        uint64 stockUnit; // 10 ** stock decimals
    }

    /// Shortest averaging window the owner may configure.
    uint32 public constant MIN_TWAP_WINDOW = 60;
    uint32 public constant MAX_TWAP_WINDOW = 1 days;

    address public immutable usdc;
    ISlipstreamRouter public immutable router;
    /// The factory the router swaps through; pools are resolved from it, never passed in.
    ISlipstreamFactory public immutable factory;

    mapping(address stock => Route) internal _routes;

    event RouteSet(address indexed stock, address indexed pool, int24 tickSpacing, uint32 twapWindow);
    event RouteRemoved(address indexed stock);

    error ZeroAddress();
    error ZeroAmount();
    error UnknownStock();
    error Slippage();
    error InvalidStock();
    error InvalidWindow();
    error PoolNotFound();
    error PoolHasNoLiquidity();
    error UnsupportedDecimals();

    constructor(address usdc_, address router_, address owner_) Ownable(owner_) {
        if (usdc_ == address(0) || router_ == address(0)) revert ZeroAddress();
        usdc = usdc_;
        router = ISlipstreamRouter(router_);
        address f = ISlipstreamRouter(router_).factory();
        if (f == address(0)) revert ZeroAddress();
        factory = ISlipstreamFactory(f);
    }

    // ---------------------------------------------------------------- owner

    /// @notice Route `stock` through the USDC/stock pool with `tickSpacing`, quoting it with a
    ///         `twapWindow`-second average. Reverts unless the pool exists in the router's
    ///         factory, has in-range liquidity now, and its oracle can already serve the
    ///         window.
    /// @dev    Empty pools with stale prices exist for some tick spacings; the liquidity check
    ///         is a guard against picking one by mistake, not a guarantee of depth.
    function setRoute(address stock, int24 tickSpacing, uint32 twapWindow) external onlyOwner {
        if (stock == address(0) || stock == usdc) revert InvalidStock();
        if (twapWindow < MIN_TWAP_WINDOW || twapWindow > MAX_TWAP_WINDOW) revert InvalidWindow();
        address pool = factory.getPool(usdc, stock, tickSpacing);
        if (pool == address(0)) revert PoolNotFound();
        if (ISlipstreamPool(pool).liquidity() == 0) revert PoolHasNoLiquidity();
        uint8 dec = IERC20Metadata(stock).decimals();
        if (dec > 18) revert UnsupportedDecimals();

        bool stockIsToken0 = ISlipstreamPool(pool).token0() == stock;
        _routes[stock] = Route(pool, tickSpacing, twapWindow, stockIsToken0, uint64(10 ** dec));
        _meanTick(pool, twapWindow); // reverts if the oracle has less history than the window
        emit RouteSet(stock, pool, tickSpacing, twapWindow);
    }

    function removeRoute(address stock) external onlyOwner {
        delete _routes[stock];
        emit RouteRemoved(stock);
    }

    /// @notice Recover tokens sent to this contract by mistake. The adapter holds no balance
    ///         of its own between calls, so this can never touch a user's swap.
    function sweep(address token, address to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        IERC20(token).safeTransfer(to, IERC20(token).balanceOf(address(this)));
    }

    // ---------------------------------------------------------------- views

    function routeOf(address stock) external view returns (Route memory) {
        return _routes[stock];
    }

    /// @inheritdoc IStockSwap
    /// @dev Time-weighted average price over the route's window, USDC (6dp) per whole stock
    ///      token. A mid price that excludes swap fee and price impact. See the contract
    ///      notice for what this quote does and does not protect against. Returns 0 when
    ///      there is no usable price.
    function priceOf(address stock) external view returns (uint256) {
        Route memory r = _routes[stock];
        if (r.pool == address(0)) return 0;
        try this.twapTick(r.pool, r.twapWindow) returns (int24 tick) {
            return _quote(tick, r.stockUnit, r.stockIsToken0);
        } catch {
            return 0;
        }
    }

    /// @notice Arithmetic-mean tick of `pool` over the last `window` seconds. External so
    ///         `priceOf` can catch an oracle revert; reads only.
    function twapTick(address pool, uint32 window) external view returns (int24) {
        return _meanTick(pool, window);
    }

    // ---------------------------------------------------------------- swaps

    /// @inheritdoc IStockSwap
    function buy(address stock, uint256 usdcIn, uint256 minOut, address to)
        external
        nonReentrant
        returns (uint256 stockOut)
    {
        Route memory r = _route(stock);
        stockOut = _swap(usdc, stock, r.tickSpacing, usdcIn, minOut, to);
    }

    /// @inheritdoc IStockSwap
    function sell(address stock, uint256 stockIn, uint256 minOut, address to)
        external
        nonReentrant
        returns (uint256 usdcOut)
    {
        Route memory r = _route(stock);
        usdcOut = _swap(stock, usdc, r.tickSpacing, stockIn, minOut, to);
    }

    // ---------------------------------------------------------------- internals

    function _route(address stock) internal view returns (Route memory r) {
        r = _routes[stock];
        if (r.pool == address(0)) revert UnknownStock();
    }

    function _swap(address tokenIn, address tokenOut, int24 tickSpacing, uint256 amountIn, uint256 minOut, address to)
        internal
        returns (uint256 out)
    {
        if (amountIn == 0) revert ZeroAmount();
        if (to == address(0)) revert ZeroAddress();

        IERC20 tIn = IERC20(tokenIn);
        uint256 held = tIn.balanceOf(address(this)); // stray balance, never spent
        tIn.safeTransferFrom(msg.sender, address(this), amountIn);
        tIn.forceApprove(address(router), amountIn);

        uint256 toBefore = IERC20(tokenOut).balanceOf(to);
        router.exactInputSingle(
            ISlipstreamRouter.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                tickSpacing: tickSpacing,
                recipient: to,
                deadline: block.timestamp,
                amountIn: amountIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            })
        );
        // Trust what `to` actually received, not the router's return value.
        out = IERC20(tokenOut).balanceOf(to) - toBefore;
        if (out < minOut) revert Slippage();

        tIn.forceApprove(address(router), 0);
        // The pool takes less than `amountIn` only if it runs out of liquidity; hand the rest back.
        uint256 left = tIn.balanceOf(address(this)) - held;
        if (left != 0) tIn.safeTransfer(msg.sender, left);
    }

    function _meanTick(address pool, uint32 window) internal view returns (int24 tick) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        (int56[] memory cum,) = ISlipstreamPool(pool).observe(ago);
        int56 delta = cum[1] - cum[0];
        int56 w = int56(uint56(window));
        tick = int24(delta / w);
        if (delta < 0 && (delta % w != 0)) --tick; // round toward negative infinity
    }

    /// USDC (6dp) for `stockUnit` raw stock at `tick`. Pool price is token1 per token0.
    function _quote(int24 tick, uint256 stockUnit, bool stockIsToken0) internal pure returns (uint256) {
        uint256 sqrtP = _sqrtRatioAtTick(tick);
        if (sqrtP <= type(uint128).max) {
            uint256 ratioX192 = sqrtP * sqrtP;
            return stockIsToken0 ? _mulDiv(ratioX192, stockUnit, 1 << 192) : _mulDiv(1 << 192, stockUnit, ratioX192);
        }
        uint256 ratioX128 = _mulDiv(sqrtP, sqrtP, 1 << 64);
        return stockIsToken0 ? _mulDiv(ratioX128, stockUnit, 1 << 128) : _mulDiv(1 << 128, stockUnit, ratioX128);
    }

    /// sqrt(1.0001^tick) * 2^96. Uniswap v3 TickMath.getSqrtRatioAtTick, ported to 0.8.
    function _sqrtRatioAtTick(int24 tick) internal pure returns (uint160) {
        unchecked {
            uint256 absTick = tick < 0 ? uint256(-int256(tick)) : uint256(int256(tick));
            require(absTick <= 887272, "T");

            uint256 ratio =
                absTick & 0x1 != 0 ? 0xfffcb933bd6fad37aa2d162d1a594001 : 0x100000000000000000000000000000000;
            if (absTick & 0x2 != 0) ratio = (ratio * 0xfff97272373d413259a46990580e213a) >> 128;
            if (absTick & 0x4 != 0) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdcc) >> 128;
            if (absTick & 0x8 != 0) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0) >> 128;
            if (absTick & 0x10 != 0) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644) >> 128;
            if (absTick & 0x20 != 0) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0) >> 128;
            if (absTick & 0x40 != 0) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861) >> 128;
            if (absTick & 0x80 != 0) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053) >> 128;
            if (absTick & 0x100 != 0) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4) >> 128;
            if (absTick & 0x200 != 0) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54) >> 128;
            if (absTick & 0x400 != 0) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3) >> 128;
            if (absTick & 0x800 != 0) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9) >> 128;
            if (absTick & 0x1000 != 0) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
            if (absTick & 0x2000 != 0) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5) >> 128;
            if (absTick & 0x4000 != 0) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7) >> 128;
            if (absTick & 0x8000 != 0) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6) >> 128;
            if (absTick & 0x10000 != 0) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9) >> 128;
            if (absTick & 0x20000 != 0) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604) >> 128;
            if (absTick & 0x40000 != 0) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98) >> 128;
            if (absTick & 0x80000 != 0) ratio = (ratio * 0x48a170391f7dc42444e8fa2) >> 128;

            if (tick > 0) ratio = type(uint256).max / ratio;

            // Q128.128 -> Q64.96, rounding up
            return uint160((ratio >> 32) + (ratio % (1 << 32) == 0 ? 0 : 1));
        }
    }

    /// floor(a * b / d) with a 512-bit intermediate. Uniswap v3 FullMath.mulDiv, ported to 0.8.
    function _mulDiv(uint256 a, uint256 b, uint256 d) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) {
                require(d > 0);
                assembly {
                    result := div(prod0, d)
                }
                return result;
            }
            require(d > prod1);

            uint256 remainder;
            assembly {
                remainder := mulmod(a, b, d)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = (0 - d) & d;
            assembly {
                d := div(d, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inv = (3 * d) ^ 2;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            result = prod0 * inv;
        }
    }
}
