// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Signatures checked against starkware-libs/starkgate-contracts (src/solidity/*.sol, HEAD)
// and against the deployed contracts on Ethereum mainnet.

interface IStarkgateManager {
    function enrollTokenBridge(address token) external payable;
    function getRegistry() external view returns (address);
    // NOTE: StarkgateManager.bridge() is `internal` in source and reverts on mainnet.
    // The bridge address is read from named storage slot keccak256("STARKGATE_MANAGER_BRIDGE_SLOT_TAG").
}

interface IStarkgateRegistry {
    // address(0) = unknown token, address(1) = blocked/deactivated, else the bridge.
    function getBridge(address token) external view returns (address);
}

interface IStarknetTokenBridge {
    function deposit(address token, uint256 amount, uint256 l2Recipient) external payable;
    function estimateDepositFeeWei() external pure returns (uint256);
    function estimateEnrollmentFeeWei() external pure returns (uint256);
    function getStatus(address token) external view returns (uint8);
    function getMaxTotalBalance(address token) external view returns (uint256);
}
