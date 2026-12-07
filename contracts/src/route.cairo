//! Route validation shared by the contracts that swap through the Ekubo Router.

use starknet::ContractAddress;
use crate::ekubo::RouteNode;

pub const BAD_ROUTE: felt252 = 'BAD_ROUTE';

/// Asserts that `route` is a non-empty chain of pools leading from `token_in` to
/// `token_out`, hop by hop, the way Ekubo walks an exact-input route. Panics `'BAD_ROUTE'`
/// otherwise, and when `token_in == token_out`.
///
/// A route that ends anywhere but `token_out` would leave its output in the Ekubo Router,
/// where anyone can clear it.
pub fn assert_route(route: Span<RouteNode>, token_in: ContractAddress, token_out: ContractAddress) {
    assert(route.len() > 0 && token_in != token_out, BAD_ROUTE);
    let mut current = token_in;
    for node in route {
        let key = *node.pool_key;
        current =
            if current == key.token0 {
                key.token1
            } else {
                assert(current == key.token1, BAD_ROUTE);
                key.token0
            };
    }
    assert(current == token_out, BAD_ROUTE);
}
