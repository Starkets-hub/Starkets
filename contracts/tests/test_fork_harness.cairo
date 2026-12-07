use openzeppelin::interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
use starkets::constants::WAD;
use starkets::ekubo::{IPositionsDispatcher, IPositionsDispatcherTrait};
use super::fork_utils::{ETH, POSITIONS, POSITIONS_NFT, STRK, USDC, USER, fund};

#[test]
#[fork("MAINNET")]
fn test_fork_reads_ekubo() {
    let positions = IPositionsDispatcher { contract_address: POSITIONS() };
    assert(positions.get_nft_address() == POSITIONS_NFT(), 'nft address');
}

#[test]
#[fork("MAINNET")]
fn test_fund_sets_balance() {
    fund(USDC(), USER(), 1_000_000_000);
    assert(
        IERC20Dispatcher { contract_address: USDC() }.balance_of(USER()) == 1_000_000_000, 'funded',
    );
}

#[test]
#[fork("MAINNET")]
fn test_fund_sets_balance_strk_and_eth() {
    fund(STRK(), USER(), 5 * WAD);
    fund(ETH(), USER(), 7 * WAD);
    assert(IERC20Dispatcher { contract_address: STRK() }.balance_of(USER()) == 5 * WAD, 'strk');
    assert(IERC20Dispatcher { contract_address: ETH() }.balance_of(USER()) == 7 * WAD, 'eth');
}
