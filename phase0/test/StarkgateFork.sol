// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IStarkgateManager} from "./interfaces/IStarkgate.sol";

/// Shared mainnet-fork setup for the Phase 0 gate tests.
abstract contract StarkgateFork is Test {
    address constant MANAGER = 0x0c5aE94f8939182F2D06097025324D1E537d5B60;
    address constant REGISTRY = 0x1268cc171c54F2000402DfF20E93E60DF4c96812;

    /// Pinned for reproducibility. Needs an archive RPC once the block leaves the
    /// non-archive window of pruned public endpoints.
    uint256 constant FORK_BLOCK = 26_580_128;

    struct Ticker {
        string symbol;
        string underlying;
        address l1;
    }

    function _fork() internal {
        vm.createSelectFork("mainnet", FORK_BLOCK);
    }

    /// StarkgateManager.bridge() is internal; the multi-bridge address lives in named storage.
    function _bridge() internal view returns (address) {
        return address(uint160(uint256(vm.load(MANAGER, keccak256("STARKGATE_MANAGER_BRIDGE_SLOT_TAG")))));
    }

    function _tickers() internal view returns (Ticker[] memory) {
        return abi.decode(vm.parseJson(vm.readFile("tickers.json")), (Ticker[]));
    }

    function _ticker(string memory symbol) internal view returns (Ticker memory) {
        Ticker[] memory all = _tickers();
        for (uint256 i = 0; i < all.length; i++) {
            if (keccak256(bytes(all[i].symbol)) == keccak256(bytes(symbol))) return all[i];
        }
        revert(string.concat("unknown ticker ", symbol));
    }

    function _assertManagerWiring() internal view {
        assertGt(_bridge().code.length, 0, "bridge not deployed");
        assertEq(IStarkgateManager(MANAGER).getRegistry(), REGISTRY, "registry mismatch");
    }
}
