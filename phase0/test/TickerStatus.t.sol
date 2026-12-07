// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {console2} from "forge-std/Test.sol";
import {IStarkgateRegistry} from "./interfaces/IStarkgate.sol";
import {IGMToken, ITokenPauseManager} from "./interfaces/IGMToken.sol";
import {StarkgateFork} from "./StarkgateFork.sol";

contract TickerStatusTest is StarkgateFork {
    bytes32 constant BEACON_SLOT = 0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50;

    function test_tickerStatus() public {
        _fork();
        console2.log("fork block", block.number);
        _assertManagerWiring();

        Ticker[] memory tickers = _tickers();
        assertEq(tickers.length, 5, "ticker count");

        address refBeacon = address(uint160(uint256(vm.load(tickers[1].l1, BEACON_SLOT))));
        assertTrue(refBeacon != address(0), "NVDAon not a beacon proxy");

        for (uint256 i = 0; i < tickers.length; i++) {
            IGMToken t = IGMToken(tickers[i].l1);
            assertGt(address(t).code.length, 0, "no code");
            assertEq(address(uint160(uint256(vm.load(address(t), BEACON_SLOT)))), refBeacon, "beacon mismatch");
            // Gate finding, not an assertion: StarkGate's safeToFelt truncates a name over 31 bytes
            // rather than reverting (proved in StockPathGate), so a long name only shortens the L2 name.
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
                        : string.concat(" | name>31 L2 truncated (", vm.toString(nameLen), " bytes)"),
                    " | dec 18 | bridge ", status, " | paused ",
                    paused ? "true" : "false"
                )
            );
        }
    }
}
