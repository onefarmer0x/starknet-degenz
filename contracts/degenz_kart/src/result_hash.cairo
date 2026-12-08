// What the result key signs for a tournament. tools/kart-result-sign.js computes exactly the same value.
//
//   poseidon(TAG, chain id, tournament contract, event id, n, ranked[0..n], times[0..n], logs hash)
//
// n is the number of ranked players; times are their verified times in ms, in the same order; the logs hash
// is the server's commitment to the run logs it replayed. poseidon here is poseidon_hash_span, which is
// starknet.js `hash.computePoseidonHashOnElements`. The chain and the contract are in it so a signed result is
// good on this contract on this chain only, and the event id so it can't be replayed onto another event.
use core::poseidon::poseidon_hash_span;
use starknet::ContractAddress;

pub const TAG: felt252 = 'degenz.kart.result.v2';

pub fn result_hash(
    chain_id: felt252,
    contract: ContractAddress,
    event_id: u64,
    ranking: Span<ContractAddress>,
    times: Span<u32>,
    logs_hash: felt252,
) -> felt252 {
    let mut data: Array<felt252> = array![TAG, chain_id, contract.into(), event_id.into(), ranking.len().into()];
    for player in ranking {
        data.append((*player).into());
    }
    for t in times {
        data.append((*t).into());
    }
    data.append(logs_hash);
    poseidon_hash_span(data.span())
}
