// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockStockSwap} from "../src/mocks/MockStockSwap.sol";
import {PiggyBank} from "../src/PiggyBank.sol";

contract PiggyBankTest is Test {
    MockERC20 usdc;
    MockERC20 nvda;
    MockERC20 aapl;
    MockStockSwap swap;
    PiggyBank bank;

    uint256 constant DEVICE_KEY = 0xB0A0;
    address device;
    address owner = address(0xA11CE);
    address relayer = address(0xBEEF);

    uint96 constant PER_COIN = 1e6; // 1 USDC

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockERC20("USDC", "USDC", 6);
        nvda = new MockERC20("NVDA", "NVDAc", 8);
        aapl = new MockERC20("AAPL", "AAPLc", 8);
        swap = new MockStockSwap(address(usdc));
        swap.setPrice(address(nvda), 200e6);
        swap.setPrice(address(aapl), 250e6);
        bank = new PiggyBank(address(usdc), address(swap));
        device = vm.addr(DEVICE_KEY);
        usdc.mint(owner, 1_000e6);
        vm.prank(owner);
        usdc.approve(address(bank), type(uint256).max);
    }

    function _sig(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _coins(uint64 total) internal view returns (bytes memory) {
        return _sig(DEVICE_KEY, bank.coinsDigest(total));
    }

    function _adopt(address who, uint64 total) internal {
        bytes memory sig = _sig(DEVICE_KEY, bank.adoptDigest(who, total));
        vm.prank(who);
        bank.adopt(device, total, sig, address(nvda), PER_COIN, 10, 100);
    }

    function test_domainBindsChainAndContract() public view {
        assertEq(bank.DOMAIN(), keccak256(abi.encode("PiggyBank.v1", block.chainid, address(bank))));
        assertEq(bank.coinsDigest(7), keccak256(abi.encodePacked(bank.DOMAIN(), "coins", uint64(7))));
    }

    function test_adoptAndSettleOneCoin() public {
        _adopt(owner, 0);
        vm.prank(relayer);
        (uint64 coins, uint256 out) = bank.settle(device, 1, _coins(1));
        assertEq(coins, 1);
        assertEq(out, 0.005e8); // 1 USDC at $200
        assertEq(nvda.balanceOf(owner), 0.005e8);
        assertEq(usdc.balanceOf(owner), 999e6);
        assertEq(usdc.balanceOf(address(bank)), 0);
        assertEq(bank.piggy(device).settled, 1);
    }

    function test_oneSignatureSettlesManyOfflineCoins() public {
        _adopt(owner, 0);
        bank.settle(device, 4, _coins(4));
        assertEq(usdc.balanceOf(owner), 996e6);
        assertEq(bank.piggy(device).settled, 4);
    }

    function test_replayAndStaleTotalsRejected() public {
        _adopt(owner, 0);
        bank.settle(device, 3, _coins(3));
        {
            bytes memory s_ = _coins(3);
            vm.expectRevert(PiggyBank.NothingToSettle.selector);
            bank.settle(device, 3, s_);
        }
        {
            bytes memory s_ = _coins(2);
            vm.expectRevert(PiggyBank.NothingToSettle.selector);
            bank.settle(device, 2, s_);
        }
    }

    function test_adoptSkipsCoinsDroppedBefore() public {
        _adopt(owner, 50);
        {
            bytes memory s_ = _coins(50);
            vm.expectRevert(PiggyBank.NothingToSettle.selector);
            bank.settle(device, 50, s_);
        }
        bank.settle(device, 51, _coins(51));
        assertEq(usdc.balanceOf(owner), 999e6);
    }

    function test_dailyCapSettlesPartiallyThenResumes() public {
        _adopt(owner, 0); // cap 10
        (uint64 coins,) = bank.settle(device, 25, _coins(25));
        assertEq(coins, 10);
        {
            bytes memory s_ = _coins(25);
            vm.expectRevert(PiggyBank.DailyCapReached.selector);
            bank.settle(device, 25, s_);
        }
        vm.warp(1_800_000_000 + 1 days); // literal: via-IR caches block.timestamp
        (coins,) = bank.settle(device, 25, _coins(25));
        assertEq(coins, 10);
        vm.warp(1_800_000_000 + 2 days);
        (coins,) = bank.settle(device, 25, _coins(25));
        assertEq(coins, 5);
        assertEq(usdc.balanceOf(owner), 975e6);
    }

    function test_wrongSignerRejected() public {
        _adopt(owner, 0);
        bytes memory bad = _sig(0xDEAD, bank.coinsDigest(1));
        vm.expectRevert(PiggyBank.BadSignature.selector);
        bank.settle(device, 1, bad);
    }

    function test_signatureForOtherTotalRejected() public {
        _adopt(owner, 0);
        bytes memory sig = _coins(1);
        vm.expectRevert(PiggyBank.BadSignature.selector);
        bank.settle(device, 9, sig);
    }

    function test_malleableSignatureRejected() public {
        _adopt(owner, 0);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(DEVICE_KEY, bank.coinsDigest(1));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory flipped = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(PiggyBank.BadSignature.selector);
        bank.settle(device, 1, flipped);
    }

    function test_vZeroOneAccepted() public {
        _adopt(owner, 0);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(DEVICE_KEY, bank.coinsDigest(1));
        bank.settle(device, 1, abi.encodePacked(r, s, uint8(v - 27)));
        assertEq(bank.piggy(device).settled, 1);
    }

    function test_signatureFromOtherDeploymentRejected() public {
        _adopt(owner, 0);
        PiggyBank other = new PiggyBank(address(usdc), address(swap));
        bytes memory sig = _sig(DEVICE_KEY, other.coinsDigest(1));
        vm.expectRevert(PiggyBank.BadSignature.selector);
        bank.settle(device, 1, sig);
    }

    function test_adoptNeedsDeviceSignatureForCaller() public {
        bytes memory sig = _sig(DEVICE_KEY, bank.adoptDigest(owner, 0));
        vm.prank(relayer); // someone else trying to use the owner's adoption signature
        vm.expectRevert(PiggyBank.BadSignature.selector);
        bank.adopt(device, 0, sig, address(nvda), PER_COIN, 10, 100);
    }

    function test_cannotAdoptTwice() public {
        _adopt(owner, 0);
        bytes memory sig = _sig(DEVICE_KEY, bank.adoptDigest(relayer, 0));
        vm.prank(relayer);
        vm.expectRevert(PiggyBank.AlreadyAdopted.selector);
        bank.adopt(device, 0, sig, address(nvda), PER_COIN, 10, 100);
    }

    function test_releaseThenNewOwnerAdopts() public {
        _adopt(owner, 0);
        bank.settle(device, 2, _coins(2));
        vm.prank(owner);
        bank.release(device);
        {
            bytes memory s_ = _coins(3);
            vm.expectRevert(PiggyBank.NotAdopted.selector);
            bank.settle(device, 3, s_);
        }

        // a new owner cannot rewind the count
        bytes memory stale = _sig(DEVICE_KEY, bank.adoptDigest(relayer, 1));
        vm.prank(relayer);
        vm.expectRevert(PiggyBank.StaleCount.selector);
        bank.adopt(device, 1, stale, address(nvda), PER_COIN, 10, 100);

        usdc.mint(relayer, 10e6);
        vm.prank(relayer);
        usdc.approve(address(bank), type(uint256).max);
        _adopt(relayer, 3);
        bank.settle(device, 4, _coins(4));
        assertEq(usdc.balanceOf(relayer), 9e6);
        assertEq(usdc.balanceOf(owner), 998e6);
    }

    function test_pauseStopsSpending() public {
        _adopt(owner, 0);
        vm.prank(owner);
        bank.setPaused(device, true);
        {
            bytes memory s_ = _coins(1);
            vm.expectRevert(PiggyBank.Paused.selector);
            bank.settle(device, 1, s_);
        }
        vm.prank(owner);
        bank.setPaused(device, false);
        bank.settle(device, 1, _coins(1));
    }

    function test_onlyOwnerConfigures() public {
        _adopt(owner, 0);
        vm.expectRevert(PiggyBank.NotOwner.selector);
        bank.configure(device, address(aapl), PER_COIN, 10, 100);
        vm.prank(owner);
        bank.configure(device, address(aapl), 5e6, 3, 50);
        bank.settle(device, 1, _coins(1));
        assertEq(aapl.balanceOf(owner), 0.02e8); // 5 USDC at $250
    }

    function test_invalidConfigRejected() public {
        _adopt(owner, 0);
        vm.startPrank(owner);
        vm.expectRevert(PiggyBank.InvalidConfig.selector);
        bank.configure(device, address(nvda), PER_COIN, 0, 100);
        vm.expectRevert(PiggyBank.InvalidConfig.selector);
        bank.configure(device, address(nvda), PER_COIN, 10, 1001);
        vm.expectRevert(PiggyBank.InvalidConfig.selector);
        bank.configure(device, address(usdc), PER_COIN, 10, 100);
        vm.expectRevert(PiggyBank.NoPrice.selector);
        bank.configure(device, address(0x1234), PER_COIN, 10, 100);
        vm.stopPrank();
    }

    function test_failedPaymentLeavesCoinsUnsettled() public {
        _adopt(owner, 0);
        vm.prank(owner);
        usdc.approve(address(bank), 0);
        {
            bytes memory s_ = _coins(2);
            vm.expectRevert();
            bank.settle(device, 2, s_);
        }
        assertEq(bank.piggy(device).settled, 0);
        vm.prank(owner);
        usdc.approve(address(bank), type(uint256).max);
        bank.settle(device, 2, _coins(2));
        assertEq(bank.piggy(device).settled, 2);
    }

    function testFuzz_neverSpendsMoreThanCap(uint64 total, uint32 cap, uint96 perCoin) public {
        cap = uint32(bound(cap, 1, 1000));
        perCoin = uint96(bound(perCoin, 1e4, 5e6));
        total = uint64(bound(total, 1, type(uint64).max));
        usdc.mint(owner, 10_000e6);
        bytes memory sig = _sig(DEVICE_KEY, bank.adoptDigest(owner, 0));
        vm.prank(owner);
        bank.adopt(device, 0, sig, address(nvda), perCoin, cap, 100);
        uint256 before = usdc.balanceOf(owner);
        (uint64 coins,) = bank.settle(device, total, _coins(total));
        assertLe(coins, cap);
        assertEq(before - usdc.balanceOf(owner), uint256(coins) * perCoin);
        assertEq(usdc.balanceOf(address(bank)), 0);
    }

    // ---------------------------------------------------------------- friends

    address friend = address(0xF00D);
    address friend2 = address(0xCAFE);

    function _fund(address who, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.prank(who);
        usdc.approve(address(bank), type(uint256).max);
    }

    function test_feedBuysStockForOwnerWithFriendsMoney() public {
        _adopt(owner, 0);
        _fund(friend, 50e6);
        vm.prank(friend);
        uint256 out = bank.feed(device, 5e6, "happy birthday");
        assertEq(out, 0.025e8);
        assertEq(nvda.balanceOf(owner), 0.025e8);
        assertEq(nvda.balanceOf(friend), 0);
        assertEq(usdc.balanceOf(friend), 45e6);
        assertEq(usdc.balanceOf(owner), 1_000e6); // owner paid nothing
        assertEq(bank.piggy(device).settled, 0); // not a coin
    }

    function _sponsorOnly() internal {
        _adopt(owner, 0);
        vm.prank(owner);
        bank.configure(device, address(nvda), 0, 10, 100); // the owner pays nothing per coin
        vm.prank(owner);
        usdc.approve(address(bank), 0); // and has approved nothing
    }

    function test_sponsorOnlyPigBuysWithSponsorMoneyAlone() public {
        _sponsorOnly();
        _fund(friend, 50e6);
        vm.prank(friend);
        bank.pledge(device, 2e6, 3);
        (uint64 coins, uint256 out) = bank.settle(device, 2, _coins(2));
        assertEq(coins, 2);
        assertEq(out, 0.02e8); // $4 at $200, all from the sponsor
        assertEq(nvda.balanceOf(owner), 0.02e8);
        assertEq(usdc.balanceOf(owner), 1_000e6); // the saver spent nothing
        assertEq(usdc.balanceOf(friend), 46e6);
        assertEq(usdc.balanceOf(address(bank)), 0);
    }

    function test_sponsorOnlyCoinWithNoSponsorIsCountedNotBought() public {
        _sponsorOnly();
        (uint64 coins, uint256 out) = bank.settle(device, 3, _coins(3));
        assertEq(coins, 3);
        assertEq(out, 0);
        assertEq(bank.piggy(device).settled, 3);
        assertEq(nvda.balanceOf(owner), 0);
        // a pledge made afterwards pays for the next coin only, not the three already dropped
        _fund(friend, 50e6);
        vm.prank(friend);
        bank.pledge(device, 1e6, 5);
        bank.settle(device, 4, _coins(4));
        assertEq(usdc.balanceOf(friend), 49e6);
        assertEq(bank.pledges(device)[0].coinsLeft, 4);
    }

    function test_sponsorOnlyPledgeCoversOnlyItsCoins() public {
        _sponsorOnly();
        _fund(friend, 50e6);
        vm.prank(friend);
        bank.pledge(device, 1e6, 1); // one coin only
        (uint64 coins, uint256 out) = bank.settle(device, 3, _coins(3));
        assertEq(coins, 3);
        assertEq(out, 0.005e8); // $1 at $200: one of the three coins was sponsored
        assertEq(usdc.balanceOf(friend), 49e6);
    }

    function test_feedStockLetsTheGiverChoose() public {
        _adopt(owner, 0); // the pig itself buys NVDA
        _fund(friend, 50e6);
        vm.prank(friend);
        uint256 out = bank.feedStock(device, address(aapl), 5e6, "have some apple");
        assertEq(out, 0.02e8); // $5 at $250
        assertEq(aapl.balanceOf(owner), 0.02e8);
        assertEq(nvda.balanceOf(owner), 0);
        assertEq(usdc.balanceOf(friend), 45e6);
        assertEq(usdc.balanceOf(address(bank)), 0);
        // the pig's own setting is untouched: coins still buy NVDA
        assertEq(bank.piggy(device).stock, address(nvda));
        bank.settle(device, 1, _coins(1));
        assertEq(nvda.balanceOf(owner), 0.005e8);
    }

    function test_feedStockRejectsBadStocks() public {
        _adopt(owner, 0);
        _fund(friend, 50e6);
        vm.startPrank(friend);
        vm.expectRevert(PiggyBank.InvalidConfig.selector);
        bank.feedStock(device, address(usdc), 5e6, "");
        vm.expectRevert(PiggyBank.InvalidConfig.selector);
        bank.feedStock(device, address(0), 5e6, "");
        vm.expectRevert(PiggyBank.NoPrice.selector); // something the venue does not trade
        bank.feedStock(device, address(0x1234), 5e6, "");
        vm.stopPrank();
        assertEq(usdc.balanceOf(friend), 50e6);
    }

    function test_feedRejectsBadInput() public {
        _fund(friend, 50e6);
        vm.startPrank(friend);
        vm.expectRevert(PiggyBank.NotAdopted.selector);
        bank.feed(device, 1e6, "");
        vm.stopPrank();
        _adopt(owner, 0);
        vm.startPrank(friend);
        vm.expectRevert(PiggyBank.ZeroAmount.selector);
        bank.feed(device, 0, "");
        bytes memory long = new bytes(141);
        vm.expectRevert(PiggyBank.NoteTooLong.selector);
        bank.feed(device, 1e6, string(long));
        vm.stopPrank();
    }

    function test_pledgeMatchesEachCoin() public {
        _adopt(owner, 0);
        _fund(friend, 50e6);
        vm.prank(friend);
        bank.pledge(device, 2e6, 3);
        bank.settle(device, 2, _coins(2));
        // owner 2 x $1, friend 2 x $2 => $6 at $200
        assertEq(nvda.balanceOf(owner), 0.03e8);
        assertEq(usdc.balanceOf(owner), 998e6);
        assertEq(usdc.balanceOf(friend), 46e6);
        assertEq(bank.pledges(device)[0].coinsLeft, 1);
        // only one matched coin left; pledge then disappears
        bank.settle(device, 5, _coins(5));
        assertEq(usdc.balanceOf(friend), 44e6);
        assertEq(bank.pledges(device).length, 0);
        assertEq(usdc.balanceOf(address(bank)), 0);
    }

    function test_brokeSponsorNeverBlocksTheOwner() public {
        _adopt(owner, 0);
        vm.prank(friend); // no money, no approval
        bank.pledge(device, 2e6, 3);
        _fund(friend2, 10e6);
        vm.prank(friend2);
        bank.pledge(device, 1e6, 10);
        bank.settle(device, 1, _coins(1));
        assertEq(usdc.balanceOf(owner), 999e6);
        assertEq(usdc.balanceOf(friend2), 9e6);
        assertEq(nvda.balanceOf(owner), 0.01e8); // $1 owner + $1 friend2
        // the unpaid pledge is kept, untouched, for when the sponsor funds it
        PiggyBank.Pledge[] memory list = bank.pledges(device);
        assertEq(list.length, 2);
        assertEq(list[0].coinsLeft, 3);
        _fund(friend, 10e6);
        bank.settle(device, 2, _coins(2));
        assertEq(usdc.balanceOf(friend), 8e6);
    }

    function test_pledgeCanChooseItsOwnStock() public {
        _sponsorOnly(); // the pig buys NVDA; the owner pays nothing
        _fund(friend, 50e6);
        _fund(friend2, 50e6);
        vm.prank(friend);
        bank.pledgeStock(device, address(aapl), 5e6, 2); // grandma wants Apple
        vm.prank(friend2);
        bank.pledge(device, 2e6, 10); // whatever the pig buys
        bank.settle(device, 1, _coins(1));
        assertEq(aapl.balanceOf(owner), 0.02e8); // $5 at $250
        assertEq(nvda.balanceOf(owner), 0.01e8); // $2 at $200
        assertEq(usdc.balanceOf(friend), 45e6);
        assertEq(usdc.balanceOf(friend2), 48e6);
        assertEq(usdc.balanceOf(address(bank)), 0);
        // the Apple pledge runs out after its second coin and is removed
        bank.settle(device, 3, _coins(3));
        assertEq(aapl.balanceOf(owner), 0.04e8);
        assertEq(nvda.balanceOf(owner), 0.03e8);
        assertEq(bank.pledges(device).length, 1);
    }

    function test_onePledgePerStockAndChoosingThePigsStockPools() public {
        _adopt(owner, 0);
        _fund(friend, 50e6);
        vm.startPrank(friend);
        bank.pledge(device, 1e6, 5);
        bank.pledgeStock(device, address(aapl), 1e6, 5);
        bank.pledgeStock(device, address(nvda), 1e6, 5); // same as the pig's: pooled
        assertEq(bank.pledges(device).length, 3);
        bank.pledgeStock(device, address(aapl), 2e6, 1); // replaces the Apple one
        assertEq(bank.pledges(device).length, 3);
        vm.expectRevert(PiggyBank.InvalidConfig.selector);
        bank.pledgeStock(device, address(usdc), 1e6, 1);
        vm.expectRevert(); // a stock the venue cannot price
        bank.pledgeStock(device, address(0xDEAD), 1e6, 1);
        vm.stopPrank();
        bank.settle(device, 1, _coins(1));
        assertEq(nvda.balanceOf(owner), 0.015e8); // $1 owner + $1 + $1 pooled, at $200
        assertEq(aapl.balanceOf(owner), 0.008e8); // $2 at $250
        // turning the sponsor away removes every pledge of theirs
        vm.prank(owner);
        bank.removePledge(device, friend);
        assertEq(bank.pledges(device).length, 0);
    }

    function test_unpricedSponsorStockNeverBlocksThePig() public {
        _adopt(owner, 0);
        _fund(friend, 50e6);
        vm.prank(friend);
        bank.pledgeStock(device, address(aapl), 1e6, 5);
        swap.setPrice(address(aapl), 0); // the venue stops pricing it
        bank.settle(device, 1, _coins(1));
        assertEq(nvda.balanceOf(owner), 0.005e8); // the owner's own $1 still buys
        assertEq(usdc.balanceOf(friend), 50e6); // the sponsor paid nothing
        assertEq(bank.pledges(device)[0].coinsLeft, 5); // and keeps the pledge
    }

    function test_pledgeReplaceAndCancel() public {
        _adopt(owner, 0);
        vm.startPrank(friend);
        bank.pledge(device, 1e6, 5);
        bank.pledge(device, 3e6, 2);
        assertEq(bank.pledges(device).length, 1);
        assertEq(bank.pledges(device)[0].usdcPerCoin, 3e6);
        bank.pledge(device, 0, 0);
        assertEq(bank.pledges(device).length, 0);
        vm.expectRevert(PiggyBank.NoSuchPledge.selector);
        bank.pledge(device, 0, 0);
        vm.expectRevert(PiggyBank.PledgeTooSmall.selector);
        bank.pledge(device, 9_999, 1);
        vm.stopPrank();
    }

    function test_pledgeListIsBoundedAndOwnerCanClear() public {
        _adopt(owner, 0);
        for (uint160 i = 1; i <= 12; ++i) {
            vm.prank(address(i + 1000));
            bank.pledge(device, 1e4, 1);
        }
        vm.prank(friend);
        vm.expectRevert(PiggyBank.TooManyPledges.selector);
        bank.pledge(device, 1e6, 1);
        vm.prank(friend);
        vm.expectRevert(PiggyBank.NotOwner.selector);
        bank.removePledge(device, address(1001));
        vm.prank(owner);
        bank.removePledge(device, address(1001));
        vm.prank(friend);
        bank.pledge(device, 1e6, 1);
        assertEq(bank.pledges(device).length, 12);
    }

    function test_releaseClearsPledges() public {
        _adopt(owner, 0);
        vm.prank(friend);
        bank.pledge(device, 1e6, 5);
        vm.prank(owner);
        bank.release(device);
        assertEq(bank.pledges(device).length, 0);
        vm.prank(friend);
        vm.expectRevert(PiggyBank.NotAdopted.selector);
        bank.pledge(device, 1e6, 5);
    }

    function testFuzz_matchingNeverTakesMoreThanPledged(uint64 total, uint32 pledgedCoins, uint96 perCoin) public {
        total = uint64(bound(total, 1, 500));
        pledgedCoins = uint32(bound(pledgedCoins, 1, 50));
        perCoin = uint96(bound(perCoin, 1e4, 3e6));
        _adopt(owner, 0); // cap 10 a day
        _fund(friend, 1_000e6);
        vm.prank(friend);
        bank.pledge(device, perCoin, pledgedCoins);
        (uint64 coins,) = bank.settle(device, total, _coins(total));
        uint256 matchedCoins = coins < pledgedCoins ? coins : pledgedCoins;
        assertEq(1_000e6 - usdc.balanceOf(friend), matchedCoins * perCoin);
        assertEq(usdc.balanceOf(address(bank)), 0);
    }
}
