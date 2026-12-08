// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {AerodromeStockSwap} from "../src/AerodromeStockSwap.sol";
import {PiggyBank} from "../src/PiggyBank.sol";

/// Fork tests against real Base mainnet pools and the real B20 stock tokens.
///
/// Skipped unless BASE_RPC_URL is set, so a plain `forge test` needs no network.
///
/// The stock tokens are B20 native precompiles (their address holds the single byte 0xef, not
/// a contract). A fork can only execute them if the local EVM implements Base's precompiles:
/// Foundry >= 1.9.0 run with `--hardfork base:Denim`. On an older Foundry, or without that
/// flag, every call to a stock token reverts locally; `test_fork_toolchainRunsB20` then fails
/// with that explanation and the remaining tests are skipped rather than reporting noise.
///
///   BASE_RPC_URL=https://mainnet.base.org forge test --hardfork base:Denim --mc AerodromeStockSwapForkTest
contract AerodromeStockSwapForkTest is Test {
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    /// Slipstream swap router whose factory() is 0x9CB220581b91b0C83223012FE69688b92aD07a76.
    address constant ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
    address constant FACTORY = 0x9CB220581b91b0C83223012FE69688b92aD07a76;
    address constant NVDA = 0xb20000000000000000000078ee7ce2fE4908108C;
    address constant GOOGL = 0xb2000000000000000000002D0BA3164cc74f58B7;
    int24 constant TICK_SPACING = 10;
    uint32 constant WINDOW = 1800;

    uint256 constant DEVICE_KEY = 0xB0A0;

    AerodromeStockSwap swap;
    address admin = makeAddr("admin");
    address buyer = makeAddr("buyer");
    address recipient = makeAddr("recipient");
    address relayer = makeAddr("relayer");

    bool forked;
    bool b20Runs;

    function setUp() public {
        string memory url = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url);
        forked = true;

        (bool ok, bytes memory ret) = NVDA.staticcall(abi.encodeWithSignature("decimals()"));
        b20Runs = ok && ret.length == 32 && abi.decode(ret, (uint8)) == 8;
        if (!b20Runs) return;

        swap = new AerodromeStockSwap(USDC, ROUTER, admin);
        vm.startPrank(admin);
        swap.setRoute(NVDA, TICK_SPACING, WINDOW);
        swap.setRoute(GOOGL, TICK_SPACING, WINDOW);
        vm.stopPrank();

        deal(USDC, buyer, 10_000e6);
        vm.prank(buyer);
        IERC20(USDC).approve(address(swap), type(uint256).max);
    }

    modifier onFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        if (!b20Runs) {
            vm.skip(true);
            return;
        }
        _;
    }

    // ---------------------------------------------------------------- toolchain

    function test_fork_toolchainRunsB20() public {
        if (!forked) {
            vm.skip(true);
            return;
        }
        assertTrue(
            b20Runs,
            "this EVM cannot execute Base B20 precompiles: use Foundry >= 1.9.0 and pass --hardfork base:Denim"
        );
    }

    // ---------------------------------------------------------------- config

    function test_fork_wiring() public onFork {
        assertEq(swap.usdc(), USDC);
        assertEq(address(swap.router()), ROUTER);
        assertEq(address(swap.factory()), FACTORY);
        AerodromeStockSwap.Route memory r = swap.routeOf(NVDA);
        assertTrue(r.pool != address(0));
        assertEq(r.tickSpacing, TICK_SPACING);
        assertEq(r.twapWindow, WINDOW);
        assertFalse(r.stockIsToken0); // USDC sorts below every 0xb2.. token
        assertEq(r.stockUnit, 1e8);
    }

    function test_fork_unconfiguredStockHasNoPriceAndCannotTrade() public onFork {
        address unknown = address(0xb200000000000000000000d9192b6B456483C2E8); // AMZNc, not routed here
        assertEq(swap.priceOf(unknown), 0);
        vm.prank(buyer);
        vm.expectRevert(AerodromeStockSwap.UnknownStock.selector);
        swap.buy(unknown, 1e6, 1, recipient);
    }

    function test_fork_setRouteGuards() public onFork {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, buyer));
        vm.prank(buyer);
        swap.setRoute(NVDA, TICK_SPACING, WINDOW);

        vm.startPrank(admin);
        vm.expectRevert(AerodromeStockSwap.PoolNotFound.selector);
        swap.setRoute(NVDA, 7, WINDOW); // tick spacing the factory does not offer
        vm.expectRevert(AerodromeStockSwap.InvalidWindow.selector);
        swap.setRoute(NVDA, TICK_SPACING, 59);
        vm.expectRevert(AerodromeStockSwap.InvalidStock.selector);
        swap.setRoute(USDC, TICK_SPACING, WINDOW);

        swap.removeRoute(NVDA);
        vm.stopPrank();
        assertEq(swap.priceOf(NVDA), 0);
    }

    // ---------------------------------------------------------------- buy

    function test_fork_buyNvda() public onFork {
        _buyAndCheck(NVDA, 1e6);
        _buyAndCheck(NVDA, 25e6);
    }

    function test_fork_buyGoogl() public onFork {
        _buyAndCheck(GOOGL, 1e6);
        _buyAndCheck(GOOGL, 25e6);
    }

    function _buyAndCheck(address stock, uint256 usdcIn) internal {
        uint256 quote = swap.priceOf(stock);
        assertGt(quote, 1e6, "quote under $1");
        assertLt(quote, 100_000e6, "quote over $100k");

        uint256 usdcBefore = IERC20(USDC).balanceOf(buyer);
        uint256 stockBefore = IERC20(stock).balanceOf(recipient);
        vm.prank(buyer);
        uint256 out = swap.buy(stock, usdcIn, 1, recipient);

        assertGt(out, 0);
        assertEq(IERC20(stock).balanceOf(recipient) - stockBefore, out, "recipient balance");
        assertEq(usdcBefore - IERC20(USDC).balanceOf(buyer), usdcIn, "buyer charged exactly usdcIn");
        _assertAdapterEmpty(stock);

        // realised USDC per whole token vs the TWAP quote: within 2%
        uint256 realised = (usdcIn * 1e8) / out;
        assertApproxEqRel(realised, quote, 0.02e18, "realised price vs priceOf");
    }

    // ---------------------------------------------------------------- sell

    function test_fork_sell() public onFork {
        vm.prank(buyer);
        uint256 bought = swap.buy(NVDA, 25e6, 1, buyer);

        uint256 quote = swap.priceOf(NVDA);
        vm.startPrank(buyer);
        IERC20(NVDA).approve(address(swap), bought);
        uint256 usdcBefore = IERC20(USDC).balanceOf(recipient);
        uint256 usdcOut = swap.sell(NVDA, bought, 1, recipient);
        vm.stopPrank();

        assertEq(IERC20(USDC).balanceOf(recipient) - usdcBefore, usdcOut);
        assertEq(IERC20(NVDA).balanceOf(buyer), 0);
        _assertAdapterEmpty(NVDA);
        // round trip loses two swap fees plus impact, nothing more
        assertApproxEqRel(usdcOut, 25e6, 0.02e18, "round trip");
        assertApproxEqRel((usdcOut * 1e8) / bought, quote, 0.02e18, "realised sell price vs priceOf");
    }

    // ---------------------------------------------------------------- slippage

    function test_fork_buyRevertsBelowMinOut() public onFork {
        uint256 quote = swap.priceOf(NVDA);
        uint256 fair = (25e6 * 1e8) / quote;
        vm.prank(buyer);
        vm.expectRevert(); // router: "Too little received"
        swap.buy(NVDA, 25e6, (fair * 105) / 100, recipient);
        assertEq(IERC20(USDC).balanceOf(buyer), 10_000e6, "nothing spent");
        _assertAdapterEmpty(NVDA);
    }

    function test_fork_sellRevertsBelowMinOut() public onFork {
        vm.startPrank(buyer);
        uint256 bought = swap.buy(NVDA, 25e6, 1, buyer);
        IERC20(NVDA).approve(address(swap), bought);
        vm.expectRevert();
        swap.sell(NVDA, bought, 26e6, recipient);
        vm.stopPrank();
        assertEq(IERC20(NVDA).balanceOf(buyer), bought, "nothing sold");
    }

    // ---------------------------------------------------------------- quote

    /// A large trade in the same block moves the spot price but not the quote, so a floor
    /// derived from `priceOf` makes the next buy revert instead of filling at the pushed price.
    function test_fork_quoteIgnoresSameBlockSpotMove() public onFork {
        address whale = makeAddr("whale");
        deal(USDC, whale, 250_000e6);
        uint256 quoteBefore = swap.priceOf(NVDA);

        vm.startPrank(whale);
        IERC20(USDC).approve(address(swap), type(uint256).max);
        swap.buy(NVDA, 250_000e6, 1, whale);
        vm.stopPrank();

        assertEq(swap.priceOf(NVDA), quoteBefore, "quote moved inside the block");

        // PiggyBank-style floor: quote less 0.5%
        uint256 minOut = ((25e6 * 1e8) / quoteBefore) * 9950 / 10_000;
        vm.prank(buyer);
        vm.expectRevert();
        swap.buy(NVDA, 25e6, minOut, recipient);
    }

    // ---------------------------------------------------------------- PiggyBank end to end

    function test_fork_piggyBankSettlesOneCoin() public onFork {
        PiggyBank bank = new PiggyBank(USDC, address(swap));
        address device = vm.addr(DEVICE_KEY);
        uint96 perCoin = 25e6;

        vm.startPrank(buyer);
        IERC20(USDC).approve(address(bank), type(uint256).max);
        bank.adopt(device, 0, _sig(bank.adoptDigest(buyer, 0)), NVDA, perCoin, 10, 100);
        vm.stopPrank();

        uint256 quote = swap.priceOf(NVDA);
        uint256 usdcBefore = IERC20(USDC).balanceOf(buyer);

        vm.prank(relayer);
        (uint64 coins, uint256 stockOut) = bank.settle(device, 1, _sig(bank.coinsDigest(1)));

        assertEq(coins, 1);
        assertEq(IERC20(NVDA).balanceOf(buyer), stockOut, "stock went to the owner");
        assertEq(usdcBefore - IERC20(USDC).balanceOf(buyer), perCoin);
        assertGe(stockOut, ((uint256(perCoin) * 1e8) / quote) * 9900 / 10_000, "within the pig's 1% tolerance");
        assertEq(IERC20(USDC).balanceOf(address(bank)), 0);
        assertEq(IERC20(NVDA).balanceOf(address(bank)), 0);
        _assertAdapterEmpty(NVDA);
        assertEq(bank.piggy(device).settled, 1);

        bytes memory replay = _sig(bank.coinsDigest(1));
        vm.expectRevert(PiggyBank.NothingToSettle.selector);
        bank.settle(device, 1, replay);
    }

    // ---------------------------------------------------------------- helpers

    function _sig(bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(DEVICE_KEY, digest);
        return abi.encodePacked(r, s, v);
    }

    function _assertAdapterEmpty(address stock) internal view {
        assertEq(IERC20(USDC).balanceOf(address(swap)), 0, "USDC left in adapter");
        assertEq(IERC20(stock).balanceOf(address(swap)), 0, "stock left in adapter");
        assertEq(IERC20(USDC).allowance(address(swap), ROUTER), 0, "USDC allowance left");
        assertEq(IERC20(stock).allowance(address(swap), ROUTER), 0, "stock allowance left");
    }
}
