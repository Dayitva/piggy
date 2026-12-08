// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal venue interface every product swaps through.
/// Testnet/local: MockStockSwap. Mainnet: an adapter over Aerodrome with the same shape.
interface IStockSwap {
    /// @notice Spend `usdcIn` USDC (pulled from msg.sender) for `stock`, sent to `to`.
    function buy(address stock, uint256 usdcIn, uint256 minOut, address to) external returns (uint256 stockOut);
    /// @notice Sell `stockIn` of `stock` (pulled from msg.sender) for USDC, sent to `to`.
    function sell(address stock, uint256 stockIn, uint256 minOut, address to) external returns (uint256 usdcOut);
    /// @notice USDC (6 decimals) per one whole stock token.
    function priceOf(address stock) external view returns (uint256);
}
