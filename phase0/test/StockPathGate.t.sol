// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {console2} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";
import {IStarkgateManager, IStarkgateRegistry, IStarknetTokenBridge} from "./interfaces/IStarkgate.sol";
import {IGMToken, ITokenPauseManager} from "./interfaces/IGMToken.sol";
import {StarkgateFork} from "./StarkgateFork.sol";

/// Phase 0 gate: can StarkGate's multi-bridge enroll, take deposits of, and pay out Ondo GM tokens
/// under Ondo's transfer-compliance hook? Each step records OK or REVERT <origin>: <reason>.
/// A revert whose origin cannot be attributed fails the test.
contract StockPathGateTest is StarkgateFork {
    uint256 constant AMOUNT = 1e18;
    uint256 constant L2_RECIPIENT = 0x1234;
    // StarkgateConstants.BLOCKED_TOKEN
    address constant BLOCKED_TOKEN = address(1);

    // StarknetTokenStorage.TokenStatus
    uint8 constant STATUS_PENDING = 1;
    uint8 constant STATUS_ACTIVE = 2;

    // StarknetTokenStorage: mapping(address => TokenSettings) at keccak256("TokenSettings_Storage_Slot");
    // tokenStatus is the first struct member, so it sits alone in the mapping entry's base slot.
    bytes32 constant TOKEN_SETTINGS_SLOT = 0xc59c20aaa96597268f595db30ec21108a505370e3266ed3a6515637f16b8b689;

    // StarkgateConstants.HANDLE_TOKEN_DEPLOYMENT_SELECTOR
    uint256 constant HANDLE_TOKEN_DEPLOYMENT_SELECTOR =
        1737780302748468118210503507461757847859991634169290761669750067796330642876;
    // IStarknetMessagingEvents.LogMessageToL2
    bytes32 constant LOG_MESSAGE_TO_L2 =
        keccak256("LogMessageToL2(address,uint256,uint256,uint256[],uint256,uint256)");

    // Ondo custom errors: OndoCompliance (0x156F73fc73197555e950743Cb2B23F411c751002, behind the
    // OndoComplianceGMView 0x54a8757c2FEF8649830b158a8C19D3a670e80318 all five tokens use) and
    // TokenPauseManagerClientUpgradeable.
    bytes4 constant ONDO_USER_BLOCKED = bytes4(keccak256("UserBlocked()"));
    bytes4 constant ONDO_USER_SANCTIONED = bytes4(keccak256("UserSanctioned()"));
    bytes4 constant ONDO_TOKEN_PAUSED = bytes4(keccak256("TokenPaused()"));
    bytes4 constant ERROR_STRING = bytes4(keccak256("Error(string)"));

    // Largest EOA holder of each token at FORK_BLOCK. Found by replaying every Transfer log of the five
    // tokens from deployment (block 22929298) to FORK_BLOCK (eth_getLogs in <=10k-block chunks),
    // ranking net balances, keeping the first address with empty code at FORK_BLOCK, and confirming
    // the replayed balance equals balanceOf at FORK_BLOCK. Balances at FORK_BLOCK in the comments.
    address constant HOLDER_SPYon = 0x77761815608e56920b5FDA76f0B9b59EF5EB7666; // 10898.04, rank 1
    address constant HOLDER_NVDAon = 0x3cd7caa5109d1634b5EA7DC9D469314439981a69; // 46520.19, rank 1
    address constant HOLDER_TSLAon = 0x74839E54bfe6190c7A8B409918249321a862b4d0; // 8013.58, rank 2 (1 is a contract)
    address constant HOLDER_AAPLon = 0x5b3593e984BcA50D9ED0680B90394f213E7DD9Ed; // 742.66, rank 1
    address constant HOLDER_COINon = 0xC882b111A75C0c657fC507C04FbFcD2cC984F071; // 2202.32, rank 1

    struct Step {
        bool ok;
        string text;
        string note;
    }

    address bridge;

    function setUp() public {
        _fork();
        _assertManagerWiring();
        bridge = _bridge();
    }

    // ---------------------------------------------------------------- per-ticker tests

    /// SPYon's name is 33 bytes. The deployed bridge (StarkWare_StarknetTokenBridge_2.0_6) builds the
    /// deploy message with Felt252.safeToFelt, which keeps the first 31 bytes instead of reverting
    /// (only toFelt reverts with STRING_TOO_LONG). Enrollment therefore succeeds and the L2 token gets
    /// a truncated name; _enroll asserts the exact truncated felt in the deploy message.
    function test_enroll_SPYon() public {
        Ticker memory t = _ticker("SPYon");
        assertEq(bytes(IERC20(t.l1).name()).length, 33, "SPYon name length changed");
        _logAndRequire(_stepPrefix("SPYon", "ENROLL"), _enroll(t));
    }

    function test_enroll_NVDAon() public { _testEnroll("NVDAon"); }
    function test_enroll_TSLAon() public { _testEnroll("TSLAon"); }
    function test_enroll_AAPLon() public { _testEnroll("AAPLon"); }
    function test_enroll_COINon() public { _testEnroll("COINon"); }

    function test_depositFromHolder_SPYon() public { _testDepositHolder("SPYon"); }
    function test_depositFromHolder_NVDAon() public { _testDepositHolder("NVDAon"); }
    function test_depositFromHolder_TSLAon() public { _testDepositHolder("TSLAon"); }
    function test_depositFromHolder_AAPLon() public { _testDepositHolder("AAPLon"); }
    function test_depositFromHolder_COINon() public { _testDepositHolder("COINon"); }

    function test_depositFromFresh_SPYon() public { _testDepositFresh("SPYon"); }
    function test_depositFromFresh_NVDAon() public { _testDepositFresh("NVDAon"); }
    function test_depositFromFresh_TSLAon() public { _testDepositFresh("TSLAon"); }
    function test_depositFromFresh_AAPLon() public { _testDepositFresh("AAPLon"); }
    function test_depositFromFresh_COINon() public { _testDepositFresh("COINon"); }

    function test_release_SPYon() public { _testRelease("SPYon"); }
    function test_release_NVDAon() public { _testRelease("NVDAon"); }
    function test_release_TSLAon() public { _testRelease("TSLAon"); }
    function test_release_AAPLon() public { _testRelease("AAPLon"); }
    function test_release_COINon() public { _testRelease("COINon"); }

    /// Reporter for Task 4: runs every step for every ticker from a clean fork state and prints one
    /// line per ticker. Unlike the per-ticker tests it does not fail on an attributed REVERT or SKIPPED
    /// result (those are the line's content); it still fails on an unattributed revert or a broken
    /// post-condition. Use the per-ticker tests for the pass/fail gate.
    function test_summary() public {
        Ticker[] memory all = _tickers();
        string[] memory lines = new string[](all.length);
        for (uint256 i = 0; i < all.length; i++) {
            lines[i] = _runTicker(all[i]);
        }
        console2.log("---- summary @ block", FORK_BLOCK);
        for (uint256 i = 0; i < lines.length; i++) {
            console2.log(lines[i]);
        }
    }

    /// Negative controls: proves each revert origin is decoded and attributed correctly.
    function test_control_revertAttribution() public {
        Ticker memory t = _ticker("NVDAon");
        address user = _freshFunded(t);

        // StarkGate: deposit of a token the bridge does not service.
        Step memory s = _deposit(t, user);
        assertEq(s.text, "REVERT StarkGate: TOKEN_NOT_SERVICED");
        console2.log(string.concat("control unenrolled deposit -> ", s.text));

        assertTrue(_enroll(t).ok, "control enroll");
        uint256 enrolled = vm.snapshotState();

        // Ondo pause, raised inside transferFrom and re-raised by StarkGate's token-call wrapper.
        vm.mockCall(
            IGMToken(t.l1).tokenPauseManager(),
            abi.encodeCall(ITokenPauseManager.isTokenPaused, (t.l1)),
            abi.encode(true)
        );
        s = _deposit(t, user);
        console2.log(string.concat("control paused deposit -> ", s.text));
        assertTrue(_startsWith(bytes(s.text), "REVERT Ondo pause: TokenPaused()"), "pause attribution");
        vm.clearMockedCalls();

        // Ondo compliance: the bridge blocklisted.
        vm.mockCallRevert(
            IGMToken(t.l1).compliance(),
            abi.encodeWithSignature("checkIsCompliant(address)", bridge),
            abi.encodeWithSelector(ONDO_USER_BLOCKED)
        );
        s = _deposit(t, user);
        console2.log(string.concat("control blocked-bridge deposit -> ", s.text));
        assertTrue(_startsWith(bytes(s.text), "REVERT Ondo compliance: UserBlocked()"), "deposit compliance attribution");
        vm.clearMockedCalls();

        vm.revertToState(enrolled);
        assertTrue(_deposit(t, user).ok, "control deposit");
        vm.mockCallRevert(
            IGMToken(t.l1).compliance(),
            abi.encodeWithSignature("checkIsCompliant(address)", bridge),
            abi.encodeWithSelector(ONDO_USER_BLOCKED)
        );
        s = _release(t);
        console2.log(string.concat("control blocked-bridge release -> ", s.text));
        assertEq(s.text, "REVERT Ondo compliance: UserBlocked()");
    }

    /// Controls: the registry branches of _enroll are reachable and print the right summary line.
    function test_control_registryStates() public {
        Ticker memory t = _ticker("NVDAon");

        // BLOCKED: registry returns address(1).
        vm.mockCall(REGISTRY, abi.encodeCall(IStarkgateRegistry.getBridge, (t.l1)), abi.encode(BLOCKED_TOKEN));
        string memory line = _runTicker(t);
        console2.log(string.concat("control blocked -> ", line));
        assertTrue(_startsWith(bytes(line), bytes(string.concat(
            "NVDAon | ENROLL BLOCKED (registry getBridge == 0x1) -> NO-GO",
            " | DEPOSIT_HOLDER SKIPPED (not enrollable)"
        ))), "blocked line");
        vm.clearMockedCalls();

        // ALREADY ENROLLED: a real enrollment first, then the gate runs against the serving bridge.
        assertTrue(_enroll(t).ok, "control enroll");
        line = _runTicker(t);
        console2.log(string.concat("control already enrolled -> ", line));
        assertTrue(_startsWith(
            bytes(line), "NVDAon | ENROLL ALREADY ENROLLED -> GO | DEPOSIT_HOLDER OK | DEPOSIT_FRESH OK | RELEASE OK"
        ), "already-enrolled line");
    }

    /// Controls: a per-token pause and a global pause each turn the deposit steps into a PAUSED skip.
    function test_control_pauseStates() public {
        Ticker memory t = _ticker("NVDAon");
        address pm = IGMToken(t.l1).tokenPauseManager();
        string memory expected = string.concat(
            "NVDAon | ENROLL OK | DEPOSIT_HOLDER SKIPPED (PAUSED at block 26580128)",
            " | DEPOSIT_FRESH SKIPPED (PAUSED at block 26580128) | RELEASE SKIPPED (PAUSED at block 26580128)"
        );

        vm.mockCall(pm, abi.encodeCall(ITokenPauseManager.isTokenPaused, (t.l1)), abi.encode(true));
        assertEq(_pausedLine(t), "NVDAon PAUSED at block 26580128");
        string memory line = _runTicker(t);
        console2.log(string.concat("control token paused -> ", line));
        assertEq(line, expected);
        vm.clearMockedCalls();

        vm.mockCall(pm, abi.encodeCall(ITokenPauseManager.allTokensPaused, ()), abi.encode(true));
        assertEq(_pausedLine(t), "NVDAon PAUSED at block 26580128");
        line = _runTicker(t);
        console2.log(string.concat("control all tokens paused -> ", line));
        assertEq(line, expected);
    }

    // Per-ticker tests are the gate: every step they depend on must be OK, and a failure carries
    // the step's attributed result (REVERT <origin>: <reason>) as its message.

    function _testEnroll(string memory symbol) internal {
        _logAndRequire(_stepPrefix(symbol, "ENROLL"), _enroll(_ticker(symbol)));
    }

    function _testDepositHolder(string memory symbol) internal {
        Ticker memory t = _ticker(symbol);
        _logAndRequire(_stepPrefix(symbol, "ENROLL"), _enroll(t));
        _skipIfPaused(t);
        _logAndRequire(_stepPrefix(symbol, "DEPOSIT_HOLDER"), _deposit(t, _holder(symbol)));
    }

    function _testDepositFresh(string memory symbol) internal {
        Ticker memory t = _ticker(symbol);
        _logAndRequire(_stepPrefix(symbol, "ENROLL"), _enroll(t));
        _skipIfPaused(t);
        _logAndRequire(_stepPrefix(symbol, "DEPOSIT_FRESH"), _deposit(t, _freshFunded(t)));
    }

    function _testRelease(string memory symbol) internal {
        Ticker memory t = _ticker(symbol);
        _logAndRequire(_stepPrefix(symbol, "ENROLL"), _enroll(t));
        _skipIfPaused(t);
        _logAndRequire(_stepPrefix(symbol, "DEPOSIT_FRESH"), _deposit(t, _freshFunded(t)));
        _logAndRequire(_stepPrefix(symbol, "RELEASE"), _release(t));
    }

    function _stepPrefix(string memory symbol, string memory step) internal pure returns (string memory) {
        return string.concat(symbol, " ", step, " ");
    }

    /// A paused token (per-token or global pause on its TokenPauseManager) cannot move, so deposit and
    /// release tests are skipped rather than reported as an Ondo revert.
    function _skipIfPaused(Ticker memory t) internal {
        string memory paused = _pausedLine(t);
        if (bytes(paused).length == 0) return;
        console2.log(paused);
        vm.skip(true, paused);
    }

    function _pausedLine(Ticker memory t) internal view returns (string memory) {
        ITokenPauseManager pm = ITokenPauseManager(IGMToken(t.l1).tokenPauseManager());
        if (!pm.isTokenPaused(t.l1) && !pm.allTokensPaused()) return "";
        return string.concat(t.symbol, " PAUSED at block ", vm.toString(FORK_BLOCK));
    }

    /// Logs "<SYM> <STEP> <result> (<note>)" and fails the test with that line unless the step is OK.
    function _logAndRequire(string memory prefix, Step memory step) internal pure {
        string memory line = string.concat(prefix, step.text, _suffix(step.note));
        console2.log(line);
        assertTrue(step.ok, line);
    }

    function _runTicker(Ticker memory t) internal returns (string memory out) {
        bridge = _bridge();
        uint256 clean = vm.snapshotState();
        Step memory e = _enroll(t);
        string memory line = string.concat(t.symbol, " | ENROLL ", e.text);
        string memory paused = e.ok ? _pausedLine(t) : "";
        if (!e.ok) {
            out = _skippedLine(line, "SKIPPED (not enrollable)", e.note);
        } else if (bytes(paused).length != 0) {
            console2.log(paused);
            out = _skippedLine(
                line, string.concat("SKIPPED (PAUSED at block ", vm.toString(FORK_BLOCK), ")"), e.note
            );
        } else {
            out = string.concat(line, _runDeposits(t, e.note));
        }
        vm.revertToState(clean);
    }

    /// Holder deposit, then (from the same enrolled state) fresh deposit and release.
    function _runDeposits(Ticker memory t, string memory notes) internal returns (string memory) {
        uint256 enrolled = vm.snapshotState();
        uint8 statusBefore = IStarknetTokenBridge(bridge).getStatus(t.l1);
        Step memory h = _deposit(t, _holder(t.symbol));
        vm.revertToState(enrolled);
        Step memory f = _deposit(t, _freshFunded(t));
        Step memory r = f.ok ? _release(t) : Step(false, "SKIPPED (no deposit)", "");

        notes = _join(notes, string.concat("holder ", vm.toString(_holder(t.symbol))));
        notes = _join(notes, _join(h.note, _join(f.note, r.note)));
        if ((h.ok || f.ok) && !_contains(notes, "STATUS_FORCED")) {
            string memory which = h.ok && f.ok ? "holder+fresh deposits" : h.ok ? "holder deposit" : "fresh deposit";
            notes = _join(notes, string.concat(_statusName(statusBefore), " status accepted ", which, ", no STATUS_FORCED"));
        }
        return string.concat(
            " | DEPOSIT_HOLDER ", h.text,
            " | DEPOSIT_FRESH ", f.text,
            " | RELEASE ", r.text,
            " | ", notes
        );
    }

    function _skippedLine(string memory line, string memory skipped, string memory notes)
        internal
        pure
        returns (string memory)
    {
        return string.concat(
            line,
            " | DEPOSIT_HOLDER ", skipped,
            " | DEPOSIT_FRESH ", skipped,
            " | RELEASE ", skipped,
            _suffix(notes)
        );
    }

    // ---------------------------------------------------------------- steps

    function _enroll(Ticker memory t) internal returns (Step memory s) {
        IStarkgateRegistry registry = IStarkgateRegistry(REGISTRY);
        // Registry: address(0) unknown, address(1) blocked/deactivated, anything else the serving bridge.
        address current = registry.getBridge(t.l1);
        if (current == BLOCKED_TOKEN) {
            s.text = "BLOCKED (registry getBridge == 0x1) -> NO-GO";
            return s;
        }
        if (current != address(0)) {
            bridge = current; // deposit and release go through the bridge that already serves the token
            s.ok = true;
            s.text = "ALREADY ENROLLED -> GO";
            s.note = string.concat("registry bridge ", vm.toString(current));
            return s;
        }
        IStarknetTokenBridge b = IStarknetTokenBridge(bridge);

        uint256 fee = b.estimateEnrollmentFeeWei();
        address enroller = makeAddr("enroller");
        vm.deal(enroller, fee);
        vm.recordLogs();
        vm.prank(enroller);
        (bool ok, bytes memory ret) =
            MANAGER.call{value: fee}(abi.encodeCall(IStarkgateManager.enrollTokenBridge, (t.l1)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        if (!ok) return _reverted(ret);

        assertEq(registry.getBridge(t.l1), bridge, "registry does not point at the multi-bridge");
        assertEq(b.getStatus(t.l1), STATUS_PENDING, "status not Pending after enrollment");

        // The L1->L2 deploy message carries [token, name felt, symbol felt, decimals].
        uint256[] memory payload = _deployPayload(logs);
        assertEq(payload.length, 4, "deploy payload length");
        assertEq(payload[0], uint256(uint160(t.l1)), "deploy payload token");
        string memory name = IERC20(t.l1).name();
        assertEq(payload[1], _shortStringFelt(name), "deploy payload name felt");
        assertEq(payload[2], _shortStringFelt(IERC20(t.l1).symbol()), "deploy payload symbol felt");
        assertEq(payload[3], 18, "deploy payload decimals");

        _logMaxTotalBalance(t);
        s.ok = true;
        s.text = "OK";
        if (bytes(name).length > 31) {
            s.note = string.concat("L2 name truncated ", vm.toString(bytes(name).length), "->31 bytes by safeToFelt");
        }
    }

    /// StarkGate governance can cap the total balance the bridge accepts per token; record it at the fork block.
    function _logMaxTotalBalance(Ticker memory t) internal view {
        uint256 cap = IStarknetTokenBridge(bridge).getMaxTotalBalance(t.l1);
        console2.log(string.concat(t.symbol, " StarkGate max total balance ", vm.toString(cap)));
    }

    function _deposit(Ticker memory t, address user) internal returns (Step memory s) {
        IStarknetTokenBridge b = IStarknetTokenBridge(bridge);
        IERC20 token = IERC20(t.l1);
        assertGe(token.balanceOf(user), AMOUNT, "depositor holds less than 1e18");

        uint256 fee = b.estimateDepositFeeWei();
        vm.deal(user, 2 * fee);
        vm.prank(user);
        assertTrue(token.approve(bridge, AMOUNT), "approve returned false");

        uint256 before = token.balanceOf(bridge);
        (bool ok, bytes memory ret) = _callDeposit(user, t.l1, fee);
        if (!ok) {
            (, string memory reason,) = _classify(ret);
            // Only StarkGate's status revert on a freshly enrolled (Pending) token justifies forcing
            // the status; anything else is recorded as the step result.
            if (
                keccak256(bytes(reason)) != keccak256("TOKEN_NOT_SERVICED")
                    || b.getStatus(t.l1) != STATUS_PENDING
            ) return _reverted(ret);
            console2.log(string.concat(t.symbol, " deposit reverted TOKEN_NOT_SERVICED, status ",
                vm.toString(b.getStatus(t.l1))));
            vm.store(bridge, _statusSlot(t.l1), bytes32(uint256(STATUS_ACTIVE)));
            assertEq(b.getStatus(t.l1), STATUS_ACTIVE, "status force failed");
            console2.log(string.concat(t.symbol, " STATUS_FORCED"));
            s.note = "STATUS_FORCED";
            (ok, ret) = _callDeposit(user, t.l1, fee);
            if (!ok) {
                Step memory r = _reverted(ret);
                r.note = s.note;
                return r;
            }
        }
        assertEq(token.balanceOf(bridge), before + AMOUNT, "bridge balance did not rise by exactly 1e18");
        s.ok = true;
        s.text = "OK";
    }

    /// Simulates a withdrawal payout: StarknetTokenBridge.withdraw ends in Transfers.transferOut,
    /// i.e. token.transfer(recipient, amount) with the bridge as msg.sender.
    function _release(Ticker memory t) internal returns (Step memory s) {
        IERC20 token = IERC20(t.l1);
        address recipient = makeAddr(string.concat("recipient-", t.symbol));
        assertEq(token.balanceOf(recipient), 0, "recipient not fresh");
        vm.prank(bridge);
        (bool ok, bytes memory ret) = t.l1.call(abi.encodeCall(IERC20.transfer, (recipient, AMOUNT)));
        if (!ok) return _reverted(ret);
        assertEq(token.balanceOf(recipient), AMOUNT, "recipient balance != 1e18");
        s.ok = true;
        s.text = "OK";
    }

    // ---------------------------------------------------------------- helpers

    function _callDeposit(address user, address token, uint256 fee) internal returns (bool, bytes memory) {
        vm.prank(user);
        return bridge.call{value: fee}(
            abi.encodeCall(IStarknetTokenBridge.deposit, (token, AMOUNT, L2_RECIPIENT))
        );
    }

    function _freshFunded(Ticker memory t) internal returns (address user) {
        user = makeAddr("fresh");
        deal(t.l1, user, AMOUNT);
    }

    function _holder(string memory symbol) internal pure returns (address h) {
        bytes32 k = keccak256(bytes(symbol));
        if (k == keccak256("SPYon")) h = HOLDER_SPYon;
        else if (k == keccak256("NVDAon")) h = HOLDER_NVDAon;
        else if (k == keccak256("TSLAon")) h = HOLDER_TSLAon;
        else if (k == keccak256("AAPLon")) h = HOLDER_AAPLon;
        else if (k == keccak256("COINon")) h = HOLDER_COINon;
        else revert(string.concat("no holder for ", symbol));
    }

    function _statusName(uint8 status) internal pure returns (string memory) {
        if (status == 0) return "Unknown";
        if (status == STATUS_PENDING) return "Pending";
        if (status == STATUS_ACTIVE) return "Active";
        return "Deactivated";
    }

    function _statusSlot(address token) internal pure returns (bytes32) {
        return keccak256(abi.encode(token, TOKEN_SETTINGS_SLOT));
    }

    function _deployPayload(Vm.Log[] memory logs) internal view returns (uint256[] memory payload) {
        address messaging = address(uint160(uint256(
            vm.load(bridge, keccak256("STARKNET_TOKEN_BRIDGE_MESSAGING_CONTRACT"))
        )));
        uint256 found;
        for (uint256 i = 0; i < logs.length; i++) {
            Vm.Log memory l = logs[i];
            if (l.emitter != messaging || l.topics.length != 4 || l.topics[0] != LOG_MESSAGE_TO_L2) continue;
            assertEq(address(uint160(uint256(l.topics[1]))), bridge, "deploy message sender");
            assertEq(uint256(l.topics[3]), HANDLE_TOKEN_DEPLOYMENT_SELECTOR, "deploy message selector");
            (payload,,) = abi.decode(l.data, (uint256[], uint256, uint256));
            found++;
        }
        assertEq(found, 1, "expected exactly one LogMessageToL2 from enrollment");
    }

    /// Felt252.safeToFelt: first min(31, len) bytes, big-endian.
    function _shortStringFelt(string memory str) internal pure returns (uint256 v) {
        bytes memory b = bytes(str);
        uint256 n = b.length < 31 ? b.length : 31;
        for (uint256 i = 0; i < n; i++) {
            v = (v << 8) | uint8(b[i]);
        }
    }

    function _reverted(bytes memory ret) internal pure returns (Step memory s) {
        (string memory origin, string memory reason, bool known) = _classify(ret);
        if (!known) revert(string.concat("UNATTRIBUTED REVERT ", vm.toString(ret)));
        s.text = string.concat("REVERT ", origin, ": ", reason);
    }

    /// Attributes revert data to StarkGate, Ondo compliance, Ondo pause, or the token's ERC20 core.
    function _classify(bytes memory ret)
        internal
        pure
        returns (string memory origin, string memory reason, bool known)
    {
        if (ret.length < 4) return ("unknown", "empty revert data", false);
        bytes4 sel = bytes4(ret);
        if (sel == ONDO_USER_BLOCKED) return ("Ondo compliance", "UserBlocked()", true);
        if (sel == ONDO_USER_SANCTIONED) return ("Ondo compliance", "UserSanctioned()", true);
        if (sel == ONDO_TOKEN_PAUSED) return ("Ondo pause", "TokenPaused()", true);
        if (sel != ERROR_STRING) return ("unknown", vm.toString(ret), false);

        string memory msg_ = abi.decode(_dropSelector(ret), (string));
        bytes memory m = bytes(msg_);
        // StarkGate's token-call wrapper re-raises the token's raw revert data as an Error(string).
        if (m.length >= 4) {
            bytes4 inner = bytes4(m);
            if (inner == ONDO_USER_BLOCKED || inner == ONDO_USER_SANCTIONED || inner == ONDO_TOKEN_PAUSED) {
                (origin, reason, known) = _classify(m);
                return (origin, string.concat(reason, " (re-raised by StarkGate)"), known);
            }
        }
        if (_startsWith(m, "ERC20:")) return ("Ondo GM ERC20", msg_, true);
        if (_isStarkgateReason(msg_)) return ("StarkGate", msg_, true);
        return ("unknown", msg_, false);
    }

    function _isStarkgateReason(string memory r) internal pure returns (bool) {
        bytes32 h = keccak256(bytes(r));
        return h == keccak256("TOKEN_NOT_SERVICED") || h == keccak256("TOKEN_ALREADY_ENROLLED")
            || h == keccak256("DEPLOYMENT_MESSAGE_NOT_EXIST") || h == keccak256("MAX_BALANCE_EXCEEDED")
            || h == keccak256("INSUFFICIENT_FEE_VALUE") || h == keccak256("FEE_VALUE_TOO_HIGH")
            || h == keccak256("L2_BRIDGE_NOT_SET") || h == keccak256("ZERO_DEPOSIT")
            || h == keccak256("L2_ADDRESS_OUT_OF_RANGE") || h == keccak256("CANNOT_DEPLOY_BRIDGE")
            || h == keccak256("STRING_TOO_LONG") || h == keccak256("ONLY_MANAGER")
            || h == keccak256("INCORRECT_AMOUNT_TRANSFERRED");
    }

    function _dropSelector(bytes memory data) internal pure returns (bytes memory out) {
        out = new bytes(data.length - 4);
        for (uint256 i = 0; i < out.length; i++) {
            out[i] = data[i + 4];
        }
    }

    function _startsWith(bytes memory s, bytes memory prefix) internal pure returns (bool) {
        if (s.length < prefix.length) return false;
        for (uint256 i = 0; i < prefix.length; i++) {
            if (s[i] != prefix[i]) return false;
        }
        return true;
    }

    function _contains(string memory s, string memory part) internal pure returns (bool) {
        bytes memory a = bytes(s);
        bytes memory b = bytes(part);
        if (b.length > a.length) return false;
        for (uint256 i = 0; i + b.length <= a.length; i++) {
            bool hit = true;
            for (uint256 j = 0; j < b.length && hit; j++) {
                if (a[i + j] != b[j]) hit = false;
            }
            if (hit) return true;
        }
        return false;
    }

    function _join(string memory a, string memory b) internal pure returns (string memory) {
        if (bytes(b).length == 0) return a;
        if (bytes(a).length == 0) return b;
        return string.concat(a, "; ", b);
    }

    function _suffix(string memory note) internal pure returns (string memory) {
        return bytes(note).length == 0 ? "" : string.concat(" (", note, ")");
    }
}
