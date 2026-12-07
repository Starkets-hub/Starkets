// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Ondo Global Markets token. Signatures checked against the Sourcify-verified implementation
// (0xebBcb2cEE51c2FeE4062c9C1270dcb98B0b22250) and the pause manager 0xfD48112E448417CA79305a518c4186dF4b0A200a.
// The token has no paused(); pausing is delegated to a shared TokenPauseManager.
interface IGMToken {
    function name() external view returns (string memory);
    function symbol() external view returns (string memory);
    function decimals() external view returns (uint8);
    function tokenPauseManager() external view returns (address);
    // OndoComplianceGMView (0x54a8757c2FEF8649830b158a8C19D3a670e80318 for all five tickers).
    function compliance() external view returns (address);
}

interface ITokenPauseManager {
    function isTokenPaused(address token) external view returns (bool);
    function allTokensPaused() external view returns (bool);
}
