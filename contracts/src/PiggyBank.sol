// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IStockSwap} from "./interfaces/IStockSwap.sol";

/// @title PiggyBank — a physical coin slot that buys tokenized stock
/// @notice A piggy bank is a small signing device (a Baochip) behind a coin slot. The device holds
///         a secp256k1 key that never leaves it and keeps one number: how many coins have ever
///         been dropped in. After each coin it signs that running total. Anyone may relay the
///         signed total here; the contract buys stock for every coin it has not paid for yet,
///         using the owner's USDC, and sends the stock to the owner.
///
/// Why a running total rather than one message per coin: a single signature settles every coin
/// dropped while the piggy was offline, lost messages do not matter, and replay is impossible
/// because the settled count only moves forward.
///
/// Who pays is up to the owner. They can pay a price per coin themselves, or set it to zero and
/// let sponsors' pledges pay: then the person at the slot spends nothing, and the device's
/// signature is the sponsor's proof that a real coin went in.
///
/// Custody model
/// - The owner never deposits. They approve USDC to this contract and set a price per coin and
///   a daily coin cap. The most a stolen or faulty device can spend is cap × price per day.
/// - Friends can `feed` a pig (pay for stock for its owner) or `pledge` to match coins. Both
///   spend only the friend's own USDC.
/// - Stock always goes to the owner. The relayer is untrusted and can only submit what the
///   device signed.
/// - The swap venue is immutable.
///
/// The tokens bought are tokenized stocks: price exposure only, no shareholder rights.
contract PiggyBank is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Piggy {
        address owner;
        uint64 settled; // coins already paid for
        bool paused;
        address stock;
        uint96 usdcPerCoin; // USDC (6dp) spent per coin
        uint32 maxCoinsPerDay;
        uint16 maxSlippageBps;
        uint64 day; // UTC day of `coinsToday`
        uint32 coinsToday;
    }

    /// A promise by `sponsor` to add `usdcPerCoin` of their own USDC to each of the next
    /// `coinsLeft` coins dropped into a pig.
    /// `stock` is what the sponsor's money buys: zero means "whatever the pig is set to".
    /// A sponsor can hold one pledge per stock on a pig.
    struct Pledge {
        address sponsor;
        uint96 usdcPerCoin;
        uint32 coinsLeft;
        address stock;
    }

    uint16 public constant MAX_SLIPPAGE_BPS = 1_000;
    /// Bounds the work `settle` does. Owners can clear pledges they do not want.
    uint256 public constant MAX_PLEDGES = 12;
    uint96 public constant MIN_PLEDGE_PER_COIN = 1e4; // $0.01
    uint256 public constant MAX_NOTE_BYTES = 140;
    uint256 internal constant BPS = 10_000;
    // secp256k1 group order / 2, to reject malleable signatures
    uint256 internal constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    IERC20 public immutable usdc;
    IStockSwap public immutable swap;
    /// 32-byte value every device message starts with. Binds signatures to this chain and
    /// this contract. The device stores it once at setup.
    bytes32 public immutable DOMAIN;
    uint256 public immutable deployBlock;

    mapping(address device => Piggy) internal _piggies;
    mapping(address device => Pledge[]) internal _pledges;

    event Adopted(address indexed device, address indexed owner, uint64 startCount);
    event Released(address indexed device, address indexed owner);
    event Configured(
        address indexed device, address stock, uint96 usdcPerCoin, uint32 maxCoinsPerDay, uint16 maxSlippageBps
    );
    event PausedSet(address indexed device, bool paused);
    event CoinsSettled(
        address indexed device,
        address indexed owner,
        address indexed stock,
        uint64 coins,
        uint64 settledTotal,
        uint256 usdcIn,
        uint256 stockOut
    );

    /// Someone other than the owner paid to buy stock for the pig's owner.
    event Fed(
        address indexed device,
        address indexed from,
        address indexed owner,
        address stock,
        uint256 usdcIn,
        uint256 stockOut,
        string note
    );
    event Pledged(address indexed device, address indexed sponsor, address stock, uint96 usdcPerCoin, uint32 coins);
    /// A sponsor's pledge paid toward coins in a settlement (same transaction as CoinsSettled).
    event Matched(address indexed device, address indexed sponsor, uint64 coins, uint256 usdcIn);
    /// A match whose sponsor chose a different stock from the pig's: bought on its own, in the
    /// same transaction. Emitted as well as `Matched`.
    event MatchedStock(
        address indexed device, address indexed sponsor, address indexed stock, uint64 coins, uint256 usdcIn, uint256 stockOut
    );

    error ZeroAddress();
    error ZeroAmount();
    error NoteTooLong();
    error TooManyPledges();
    error PledgeTooSmall();
    error NoSuchPledge();
    error BadSignature();
    error AlreadyAdopted();
    error NotOwner();
    error NotAdopted();
    error Paused();
    error StaleCount();
    error NothingToSettle();
    error DailyCapReached();
    error InvalidConfig();
    error NoPrice();
    error ZeroOutput();

    constructor(address usdc_, address swap_) {
        if (usdc_ == address(0) || swap_ == address(0)) revert ZeroAddress();
        usdc = IERC20(usdc_);
        swap = IStockSwap(swap_);
        DOMAIN = keccak256(abi.encode("PiggyBank.v1", block.chainid, address(this)));
        deployBlock = block.number;
    }

    // ---------------------------------------------------------------- device messages

    /// Digest the device signs after each coin: its running coin total.
    function coinsDigest(uint64 total) public view returns (bytes32) {
        return keccak256(abi.encodePacked(DOMAIN, "coins", total));
    }

    /// Digest the device signs to hand itself to `owner`, stating its current coin total so
    /// the new owner is not charged for coins dropped before adoption.
    function adoptDigest(address owner, uint64 total) public view returns (bytes32) {
        return keccak256(abi.encodePacked(DOMAIN, "adopt", owner, total));
    }

    // ---------------------------------------------------------------- owner controls

    /// @notice Claim a piggy bank. Needs a signature from the device naming you as owner.
    function adopt(
        address device,
        uint64 total,
        bytes calldata sig,
        address stock,
        uint96 usdcPerCoin,
        uint32 maxCoinsPerDay,
        uint16 maxSlippageBps
    ) external {
        Piggy storage p = _piggies[device];
        if (p.owner != address(0)) revert AlreadyAdopted();
        if (total < p.settled) revert StaleCount();
        if (_recover(adoptDigest(msg.sender, total), sig) != device) revert BadSignature();
        p.owner = msg.sender;
        p.settled = total;
        p.paused = false;
        emit Adopted(device, msg.sender, total);
        _configure(device, p, stock, usdcPerCoin, maxCoinsPerDay, maxSlippageBps);
    }

    function configure(
        address device,
        address stock,
        uint96 usdcPerCoin,
        uint32 maxCoinsPerDay,
        uint16 maxSlippageBps
    ) external {
        Piggy storage p = _owned(device);
        _configure(device, p, stock, usdcPerCoin, maxCoinsPerDay, maxSlippageBps);
    }

    function setPaused(address device, bool paused) external {
        _owned(device).paused = paused;
        emit PausedSet(device, paused);
    }

    /// @notice Give the piggy up so someone else can adopt it. Coin history is kept so old
    ///         signatures stay useless.
    function release(address device) external {
        Piggy storage p = _owned(device);
        p.owner = address(0);
        delete _pledges[device]; // pledges were made to this owner
        emit Released(device, msg.sender);
    }

    // ---------------------------------------------------------------- settlement

    /// @notice Relay a signed coin total. Callable by anyone. Buys stock for as many unpaid
    ///         coins as today's cap allows; the rest stay unpaid and can be settled later
    ///         with the same signature.
    function settle(address device, uint64 total, bytes calldata sig)
        external
        nonReentrant
        returns (uint64 coins, uint256 stockOut)
    {
        Piggy storage p = _piggies[device];
        address owner = p.owner;
        if (owner == address(0)) revert NotAdopted();
        if (p.paused) revert Paused();
        if (total <= p.settled) revert NothingToSettle();
        if (_recover(coinsDigest(total), sig) != device) revert BadSignature();

        uint64 today = uint64(block.timestamp / 1 days);
        if (p.day != today) {
            p.day = today;
            p.coinsToday = 0;
        }
        uint64 room = p.maxCoinsPerDay - p.coinsToday;
        if (room == 0) revert DailyCapReached();
        coins = total - p.settled;
        if (coins > room) coins = room;

        p.settled += coins;
        p.coinsToday += uint32(coins);

        address stock = p.stock;
        // The owner's own share may be zero: a pig can run purely on what sponsors pledge.
        uint256 usdcIn = uint256(coins) * p.usdcPerCoin;
        if (usdcIn > 0) usdc.safeTransferFrom(owner, address(this), usdcIn);
        // Sponsors who chose their own stock have it bought here, apart; the rest is pooled.
        (uint256 pooled, uint256 apart) = _collectMatches(device, coins, stock, p.maxSlippageBps, owner);
        usdcIn += pooled;
        // With no money from anyone the coins are still counted, so a pledge made later pays
        // only for coins dropped after it, never for a backlog.
        if (usdcIn > 0) stockOut = _buy(stock, usdcIn, p.maxSlippageBps, owner);

        // usdcIn is everything spent on these coins; stockOut is the pig's own stock only
        // (other stocks are in MatchedStock).
        emit CoinsSettled(device, owner, stock, coins, p.settled, usdcIn + apart, stockOut);
    }

    // ---------------------------------------------------------------- friends

    /// @notice Buy stock for a pig's owner with your own USDC. Anyone can call this. Buys the
    ///         stock the pig is set to.
    function feed(address device, uint256 usdcAmount, string calldata note) external returns (uint256 stockOut) {
        return _feed(device, _piggies[device].stock, usdcAmount, note);
    }

    /// @notice Like `feed`, but the giver picks the stock. Any stock the venue can price is
    ///         allowed: it is a gift to the owner, bought with the giver's money.
    function feedStock(address device, address stock, uint256 usdcAmount, string calldata note)
        external
        returns (uint256 stockOut)
    {
        if (stock == address(0) || stock == address(usdc)) revert InvalidConfig();
        return _feed(device, stock, usdcAmount, note);
    }

    function _feed(address device, address stock, uint256 usdcAmount, string calldata note)
        internal
        nonReentrant
        returns (uint256 stockOut)
    {
        Piggy storage p = _piggies[device];
        address owner = p.owner;
        if (owner == address(0)) revert NotAdopted();
        if (usdcAmount == 0) revert ZeroAmount();
        if (bytes(note).length > MAX_NOTE_BYTES) revert NoteTooLong();
        usdc.safeTransferFrom(msg.sender, address(this), usdcAmount);
        stockOut = _buy(stock, usdcAmount, p.maxSlippageBps, owner);
        emit Fed(device, msg.sender, owner, stock, usdcAmount, stockOut, note);
    }

    /// @notice Promise to add `usdcPerCoin` of your USDC to each of the next `coins` coins
    ///         dropped into this pig, buying whatever stock the pig is set to. Replaces any
    ///         such pledge you already have on it; `coins = 0` cancels. You must also approve
    ///         this contract for the USDC. If your approval or balance runs short the pig
    ///         still settles, just without your match.
    function pledge(address device, uint96 usdcPerCoin, uint32 coins) external {
        _pledge(device, address(0), usdcPerCoin, coins);
    }

    /// @notice Like `pledge`, but your money buys the stock you choose, for the pig's owner.
    ///         You can hold one pledge per stock.
    function pledgeStock(address device, address stock, uint96 usdcPerCoin, uint32 coins) external {
        if (stock == address(0) || stock == address(usdc)) revert InvalidConfig();
        if (coins != 0 && swap.priceOf(stock) == 0) revert NoPrice();
        _pledge(device, stock, usdcPerCoin, coins);
    }

    function _pledge(address device, address stock, uint96 usdcPerCoin, uint32 coins) internal {
        if (_piggies[device].owner == address(0)) revert NotAdopted();
        Pledge[] storage list = _pledges[device];
        uint256 n = list.length;
        uint256 i;
        while (i < n && !(list[i].sponsor == msg.sender && list[i].stock == stock)) ++i;
        if (coins == 0) {
            if (i == n) revert NoSuchPledge();
            _removePledge(list, i);
        } else {
            if (usdcPerCoin < MIN_PLEDGE_PER_COIN) revert PledgeTooSmall();
            if (i == n) {
                if (n >= MAX_PLEDGES) revert TooManyPledges();
                list.push(Pledge(msg.sender, usdcPerCoin, coins, stock));
            } else {
                list[i].usdcPerCoin = usdcPerCoin;
                list[i].coinsLeft = coins;
            }
        }
        emit Pledged(device, msg.sender, stock, usdcPerCoin, coins);
    }

    /// @notice The owner can turn away a sponsor: all of that sponsor's pledges on this pig.
    function removePledge(address device, address sponsor) external {
        _owned(device);
        Pledge[] storage list = _pledges[device];
        bool found;
        uint256 i;
        while (i < list.length) {
            if (list[i].sponsor == sponsor) {
                emit Pledged(device, sponsor, list[i].stock, 0, 0);
                _removePledge(list, i);
                found = true;
            } else {
                ++i;
            }
        }
        if (!found) revert NoSuchPledge();
    }

    function pledges(address device) external view returns (Pledge[] memory) {
        return _pledges[device];
    }

    // ---------------------------------------------------------------- views

    function piggy(address device) external view returns (Piggy memory) {
        return _piggies[device];
    }

    // ---------------------------------------------------------------- internals

    function _owned(address device) internal view returns (Piggy storage p) {
        p = _piggies[device];
        if (p.owner != msg.sender) revert NotOwner();
    }

    function _configure(
        address device,
        Piggy storage p,
        address stock,
        uint96 usdcPerCoin,
        uint32 maxCoinsPerDay,
        uint16 maxSlippageBps
    ) internal {
        if (stock == address(0) || stock == address(usdc)) revert InvalidConfig();
        if (maxCoinsPerDay == 0 || maxSlippageBps > MAX_SLIPPAGE_BPS) revert InvalidConfig();
        if (swap.priceOf(stock) == 0) revert NoPrice();
        p.stock = stock;
        p.usdcPerCoin = usdcPerCoin;
        p.maxCoinsPerDay = maxCoinsPerDay;
        p.maxSlippageBps = maxSlippageBps;
        emit Configured(device, stock, usdcPerCoin, maxCoinsPerDay, maxSlippageBps);
    }

    function _buy(address stock, uint256 usdcIn, uint16 slippageBps, address to) internal returns (uint256 out) {
        uint256 price = swap.priceOf(stock);
        if (price == 0) revert NoPrice();
        uint256 quoted = (usdcIn * 10 ** IERC20Metadata(stock).decimals()) / price;
        uint256 minOut = (quoted * (BPS - slippageBps)) / BPS;
        if (minOut == 0) revert ZeroOutput();
        usdc.forceApprove(address(swap), usdcIn);
        out = swap.buy(stock, usdcIn, minOut, to);
    }

    /// Pull each sponsor's match for `coins` coins. Money for the pig's own stock is returned
    /// as `pooled`, to be bought in one go; a sponsor's own choice of stock is bought here and
    /// counted in `apart`. A sponsor who cannot pay, or whose chosen stock the venue no longer
    /// prices, is skipped and keeps their pledge; they never block the owner's own purchase.
    function _collectMatches(address device, uint64 coins, address own, uint16 slippageBps, address owner)
        internal
        returns (uint256 pooled, uint256 apart)
    {
        Pledge[] storage list = _pledges[device];
        uint256 i;
        while (i < list.length) {
            Pledge storage pl = list[i];
            uint64 n = coins < pl.coinsLeft ? coins : pl.coinsLeft;
            uint256 amount = uint256(n) * pl.usdcPerCoin;
            address sponsor = pl.sponsor;
            address stock = pl.stock;
            bool separate = stock != address(0) && stock != own;
            if ((!separate || _priced(stock)) && _tryPull(sponsor, amount)) {
                pl.coinsLeft -= uint32(n);
                emit Matched(device, sponsor, n, amount);
                if (separate) {
                    apart += amount;
                    emit MatchedStock(device, sponsor, stock, n, amount, _buy(stock, amount, slippageBps, owner));
                } else {
                    pooled += amount;
                }
                if (pl.coinsLeft == 0) {
                    _removePledge(list, i);
                    continue; // the last pledge moved into slot i
                }
            }
            ++i;
        }
    }

    function _priced(address stock) internal view returns (bool) {
        try swap.priceOf(stock) returns (uint256 price) {
            return price != 0;
        } catch {
            return false;
        }
    }

    function _tryPull(address from, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory ret) =
            address(usdc).call(abi.encodeCall(IERC20.transferFrom, (from, address(this), amount)));
        return ok && (ret.length == 0 || abi.decode(ret, (bool)));
    }

    function _removePledge(Pledge[] storage list, uint256 i) internal {
        list[i] = list[list.length - 1];
        list.pop();
    }

    /// 65-byte r || s || v signature, v = 27/28 (0/1 also accepted). Low-s only.
    function _recover(bytes32 digest, bytes calldata sig) internal pure returns (address signer) {
        if (sig.length != 65) revert BadSignature();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if ((v != 27 && v != 28) || uint256(s) > HALF_N) revert BadSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert BadSignature();
    }
}
