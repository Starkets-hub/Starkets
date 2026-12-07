// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test, console2} from "forge-std/Test.sol";
import {IStarkgateManager, IStarkgateRegistry} from "./interfaces/IStarkgate.sol";
import {IGMToken, ITokenPauseManager} from "./interfaces/IGMToken.sol";

contract TickerStatusTest is Test {
    address constant MANAGER = 0x0c5aE94f8939182F2D06097025324D1E537d5B60;
    address constant REGISTRY = 0x1268cc171c54F2000402DfF20E93E60DF4c96812;
    bytes32 constant BEACON_SLOT = 0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50;

    struct Ticker {
        string symbol;
        string underlying;
        address l1;
    }

    function test_tickerStatus() public {
        vm.createSelectFork(vm.rpcUrl("mainnet"));
        console2.log("fork block", block.number);

        // StarkgateManager exposes bridge() only as internal; the address lives in named storage.
        bytes32 raw = vm.load(MANAGER, keccak256("STARKGATE_MANAGER_BRIDGE_SLOT_TAG"));
        address bridge = address(uint160(uint256(raw)));
        assertGt(bridge.code.length, 0, "bridge not deployed");
        assertEq(IStarkgateManager(MANAGER).getRegistry(), REGISTRY, "registry mismatch");

        Ticker[] memory tickers = abi.decode(
            vm.parseJson(vm.readFile("tickers.json")), (Ticker[])
        );
        assertEq(tickers.length, 5, "ticker count");

        address refBeacon = address(uint160(uint256(vm.load(tickers[1].l1, BEACON_SLOT))));
        assertTrue(refBeacon != address(0), "NVDAon not a beacon proxy");

        for (uint256 i = 0; i < tickers.length; i++) {
            IGMToken t = IGMToken(tickers[i].l1);
            assertGt(address(t).code.length, 0, "no code");
            assertEq(address(uint160(uint256(vm.load(address(t), BEACON_SLOT)))), refBeacon, "beacon mismatch");
            // Gate finding, not an assertion: a name over 31 bytes cannot be enrolled on StarkGate as-is.
            uint256 nameLen = bytes(t.name()).length;
            assertLe(bytes(t.symbol()).length, 31, "symbol > 31");
            assertEq(t.symbol(), tickers[i].symbol, "symbol mismatch");
            assertEq(t.decimals(), 18, "decimals");

            address b = IStarkgateRegistry(REGISTRY).getBridge(address(t));
            string memory status = b == address(0)
                ? "UNKNOWN"
                : b == address(1) ? "BLOCKED" : string.concat("ENROLLED ", vm.toString(b));
            ITokenPauseManager pm = ITokenPauseManager(t.tokenPauseManager());
            bool paused = pm.isTokenPaused(address(t)) || pm.allTokensPaused();
            console2.log(
                string.concat(
                    tickers[i].symbol,
                    nameLen <= 31
                        ? " | name<=31 ok"
                        : string.concat(" | name<=31 FAIL (", vm.toString(nameLen), " bytes)"),
                    " | dec 18 | bridge ", status, " | paused ",
                    paused ? "true" : "false"
                )
            );
        }
    }
}
