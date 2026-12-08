// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IStockSwap} from "../interfaces/IStockSwap.sol";
import {MockERC20} from "./MockERC20.sol";

/// @notice Fixed-price venue for local/testnet. Mints stock on buy, mints USDC on sell.
contract MockStockSwap is IStockSwap {
    using SafeERC20 for IERC20;

    uint256 internal constant STOCK_UNIT = 1e8;

    address public immutable usdc;
    address public owner;
    mapping(address => uint256) public priceOf; // USDC (6dp) per whole stock token

    error UnknownStock();
    error Slippage();
    error NotOwner();

    constructor(address usdc_) {
        usdc = usdc_;
        owner = msg.sender;
    }

    function setPrice(address stock, uint256 usdcPerShare) external {
        if (msg.sender != owner) revert NotOwner();
        priceOf[stock] = usdcPerShare;
    }

    function buy(address stock, uint256 usdcIn, uint256 minOut, address to) external returns (uint256 stockOut) {
        uint256 price = priceOf[stock];
        if (price == 0) revert UnknownStock();
        stockOut = (usdcIn * STOCK_UNIT) / price;
        if (stockOut < minOut) revert Slippage();
        IERC20(usdc).safeTransferFrom(msg.sender, address(this), usdcIn);
        MockERC20(stock).mint(to, stockOut);
    }

    function sell(address stock, uint256 stockIn, uint256 minOut, address to) external returns (uint256 usdcOut) {
        uint256 price = priceOf[stock];
        if (price == 0) revert UnknownStock();
        usdcOut = (stockIn * price) / STOCK_UNIT;
        if (usdcOut < minOut) revert Slippage();
        MockERC20(stock).burn(msg.sender, stockIn);
        MockERC20(usdc).mint(to, usdcOut);
    }
}
