// Run with `scarb test`. Results are signed inside the test with Starknet ECDSA (the same scheme
// tools/kart-result-sign.js uses), so the contract's check_ecdsa_signature is exercised for real.
use core::ec::stark_curve::{GEN_X, GEN_Y, ORDER};
use core::ec::{EcPointTrait, NonZeroEcPoint};
use core::math::{u256_inv_mod, u256_mul_mod_n};
use openzeppelin_token::erc20::interface::{IERC20Dispatcher, IERC20DispatcherTrait};
use openzeppelin_token::erc721::interface::{IERC721Dispatcher, IERC721DispatcherTrait};
use starknet::syscalls::deploy_syscall;
use starknet::testing::{set_block_timestamp, set_chain_id, set_contract_address};
use starknet::{ContractAddress, SyscallResultTrait};
use crate::karts::{DegenzKarts, IDegenzKartsDispatcher, IDegenzKartsDispatcherTrait, KartStats};
use crate::mocks::{IMintableDispatcher, IMintableDispatcherTrait, MockToken};
use crate::result_hash::result_hash;
use crate::tournaments::{DegenzTournaments, IDegenzTournamentsDispatcher, IDegenzTournamentsDispatcherTrait, Status};

const KEY: felt252 = 0x1234567890abcdef1234567890abcdef;
const OTHER_KEY: felt252 = 0x7777;
const FEE: u256 = 100;
const START: u64 = 1_000_000;
const SEPOLIA: felt252 = 'SN_SEPOLIA';

fn addr(x: felt252) -> ContractAddress {
    x.try_into().unwrap()
}
fn owner() -> ContractAddress {
    addr('owner')
}
fn operator() -> ContractAddress {
    addr('operator')
}
// caps given to the mock token at deploy: entry fee up to 1000, pool up to 8000 (8 players at the max fee)
const MAX_FEE: u256 = 1000;
const MAX_POOL: u256 = 8000;
fn p(i: felt252) -> ContractAddress {
    addr('player' + i)
}

fn gen() -> NonZeroEcPoint {
    EcPointTrait::new_nz(GEN_X, GEN_Y).unwrap()
}
fn public_key(private_key: felt252) -> felt252 {
    let q: NonZeroEcPoint = EcPointTrait::mul(gen().into(), private_key).try_into().unwrap();
    q.x()
}
/// Starknet ECDSA: r = x(kG), s = k^-1 (z + r d) mod n. Test use only (fixed nonce from the hash).
fn sign(private_key: felt252, z: felt252) -> (felt252, felt252) {
    let n: u256 = ORDER.into();
    let n_nz: NonZero<u256> = n.try_into().unwrap();
    let k: felt252 = core::poseidon::poseidon_hash_span(array![private_key, z].span());
    let k_u: u256 = k.into() % n;
    let rp: NonZeroEcPoint = EcPointTrait::mul(gen().into(), k_u.try_into().unwrap()).try_into().unwrap();
    let r = rp.x();
    let r_u: u256 = r.into() % n;
    let d: u256 = private_key.into();
    let z_u: u256 = z.into() % n;
    let sum = (z_u + u256_mul_mod_n(r_u, d, n_nz)) % n;
    let k_inv: u256 = u256_inv_mod(k_u, n_nz).unwrap().into();
    let s = u256_mul_mod_n(k_inv, sum, n_nz);
    (r, s.try_into().unwrap())
}

#[derive(Copy, Drop)]
struct Setup {
    t: IDegenzTournamentsDispatcher,
    token: IERC20Dispatcher,
}

fn setup() -> Setup {
    set_chain_id(SEPOLIA);
    set_block_timestamp(START - 1000);
    let (token_addr, _) = deploy_syscall(MockToken::TEST_CLASS_HASH.try_into().unwrap(), 0, array![].span(), false)
        .unwrap_syscall();
    let (t_addr, _) = deploy_syscall(
        DegenzTournaments::TEST_CLASS_HASH.try_into().unwrap(),
        0,
        array![
            owner().into(), operator().into(), public_key(KEY), token_addr.into(), MAX_FEE.low.into(), MAX_FEE.high.into(),
            MAX_POOL.low.into(), MAX_POOL.high.into(),
        ]
            .span(),
        false,
    )
        .unwrap_syscall();
    let mint = IMintableDispatcher { contract_address: token_addr };
    let token = IERC20Dispatcher { contract_address: token_addr };
    let mut i = 1;
    while i != 9 {
        mint.mint(p(i), 1000);
        set_contract_address(p(i));
        token.approve(t_addr, 1000);
        i += 1;
    }
    Setup { t: IDegenzTournamentsDispatcher { contract_address: t_addr }, token }
}

fn create(s: @Setup, max_players: u32) -> u64 {
    set_contract_address(owner());
    (*s.t).create_event((*s.token).contract_address, FEE, max_players, START, "Rug Race", 'bonfire', 0, 3, owner())
}

fn join(s: @Setup, event_id: u64, players: u32) {
    let mut i: u32 = 1;
    while i <= players {
        set_contract_address(p(i.into()));
        (*s.t).join(event_id);
        i += 1;
    }
}

const LOGS: felt252 = 'run-logs-commitment';
fn times_for(n: u32) -> Array<u32> {
    let mut t = array![];
    let mut i = 0;
    while i != n {
        t.append(40000 + i * 1500);
        i += 1;
    }
    t
}

fn settle_with(s: @Setup, key: felt252, event_id: u64, ranking: Array<ContractAddress>) {
    let times = times_for(ranking.len());
    let z = (*s.t).result_hash(event_id, ranking.clone(), times.clone(), LOGS);
    let (r, sig) = sign(key, z);
    set_contract_address(addr('anyone'));
    (*s.t).settle(event_id, ranking, times, LOGS, r, sig);
}

fn bal(s: @Setup, who: ContractAddress) -> u256 {
    (*s.token).balance_of(who)
}

// ---------- signing scheme ----------

#[test]
fn hash_matches_node_tool() {
    // the same inputs as `node tools/kart-result-sign.js --selftest`
    let h = result_hash(SEPOLIA, addr(0x123), 7, array![addr(0xa), addr(0xb), addr(0xc)].span(), array![41200, 44900, 50000].span(), 0x1234);
    assert_eq!(h, 0x14bc46c407b7a5e0e21c8712ecc533372ec463cfe087ed930abac7386c741f9);
    // and the signature the Node tool makes with the test key passes the contract's check
    let r = 0x2cbe7716a575003fa44014ce998f8125591d9e4588b6f37aeef98040695cb60;
    let s = 0x5a460f2a9d631804e549cc46821e24f87065724cd7444dcdcdc151034632c07;
    assert(core::ecdsa::check_ecdsa_signature(h, public_key(KEY), r, s), 'node sig');
}

#[test]
fn test_signer_round_trips() {
    let z = 0x1234;
    let (r, s) = sign(KEY, z);
    assert(core::ecdsa::check_ecdsa_signature(z, public_key(KEY), r, s), 'sig');
    assert(!core::ecdsa::check_ecdsa_signature(z + 1, public_key(KEY), r, s), 'tampered');
}

// ---------- tournaments: payouts ----------

#[test]
fn three_players_split_50_30_20() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    assert_eq!(s.t.event(id).pool, 300);
    assert_eq!(bal(@s, s.t.contract_address), 300);
    set_block_timestamp(START + 60);
    settle_with(@s, KEY, id, array![p(2), p(3), p(1)]);
    assert_eq!(bal(@s, p(2)), 900 + 150);
    assert_eq!(bal(@s, p(3)), 900 + 90);
    assert_eq!(bal(@s, p(1)), 900 + 60);
    assert_eq!(bal(@s, s.t.contract_address), 0);
    let e = s.t.event(id);
    assert_eq!(e.status, Status::Settled);
    assert_eq!(e.pool, 0);
}

#[test]
fn only_top_three_paid_and_dust_to_first() {
    let s = setup();
    set_contract_address(owner());
    let id = s.t.create_event(s.token.contract_address, 33, 8, START, "Rug Race", 'bonfire', 0, 3, owner()); // pool 5*33 = 165
    join(@s, id, 5);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2), p(3), p(4)]);
    // 30% of 165 = 49 (49.5), 20% = 33; first = 165 - 82 = 83
    assert_eq!(bal(@s, p(2)), 1000 - 33 + 49);
    assert_eq!(bal(@s, p(3)), 1000 - 33 + 33);
    assert_eq!(bal(@s, p(1)), 1000 - 33 + 83);
    assert_eq!(bal(@s, p(4)), 1000 - 33);
    assert_eq!(bal(@s, p(5)), 1000 - 33);
    assert_eq!(bal(@s, s.t.contract_address), 0);
}

#[test]
fn two_finishers_first_gets_unfilled_share() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2)]);
    assert_eq!(bal(@s, p(1)), 900 + 140);
    assert_eq!(bal(@s, p(2)), 900 + 60);
}

#[test]
fn one_finisher_takes_all() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 4);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(3)]);
    assert_eq!(bal(@s, p(3)), 900 + 400);
}

#[test]
fn free_event_settles_with_no_transfers() {
    let s = setup();
    set_contract_address(owner());
    let id = s.t.create_event(s.token.contract_address, 0, 4, START, "Rug Race", 'bonfire', 0, 3, owner());
    join(@s, id, 3);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2), p(3)]);
    assert_eq!(bal(@s, p(1)), 1000);
    assert_eq!(s.t.event(id).status, Status::Settled);
}

// ---------- tournaments: what settle refuses ----------

#[test]
#[should_panic(expected: ('Bad result signature', 'ENTRYPOINT_FAILED'))]
fn wrong_key_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_block_timestamp(START);
    settle_with(@s, OTHER_KEY, id, array![p(1), p(2), p(3)]);
}

#[test]
#[should_panic(expected: ('Bad result signature', 'ENTRYPOINT_FAILED'))]
fn reordered_ranking_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_block_timestamp(START);
    let z = s.t.result_hash(id, array![p(1), p(2), p(3)], times_for(3), LOGS);
    let (r, sig) = sign(KEY, z);
    s.t.settle(id, array![p(2), p(1), p(3)], times_for(3), LOGS, r, sig);
}

#[test]
#[should_panic(expected: ('Bad result signature', 'ENTRYPOINT_FAILED'))]
fn signature_for_other_event_rejected() {
    let s = setup();
    let a = create(@s, 8);
    let b = create(@s, 8);
    join(@s, a, 3);
    join(@s, b, 3);
    set_block_timestamp(START);
    let z = s.t.result_hash(a, array![p(1), p(2), p(3)], times_for(3), LOGS);
    let (r, sig) = sign(KEY, z);
    s.t.settle(b, array![p(1), p(2), p(3)], times_for(3), LOGS, r, sig);
}

#[test]
#[should_panic(expected: ('Bad result signature', 'ENTRYPOINT_FAILED'))]
fn signature_for_other_chain_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_block_timestamp(START);
    let ranking = array![p(1), p(2), p(3)];
    let z = result_hash('SN_MAIN', s.t.contract_address, id, ranking.span(), times_for(3).span(), LOGS);
    let (r, sig) = sign(KEY, z);
    s.t.settle(id, ranking, times_for(3), LOGS, r, sig);
}

#[test]
#[should_panic(expected: ('Ranked non-player', 'ENTRYPOINT_FAILED'))]
fn non_player_in_ranking_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(7), p(1)]);
}

#[test]
#[should_panic(expected: ('Ranked twice', 'ENTRYPOINT_FAILED'))]
fn duplicate_in_ranking_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(1), p(2)]);
}

#[test]
#[should_panic(expected: ('Ranking too long', 'ENTRYPOINT_FAILED'))]
fn ranking_longer_than_field_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2), p(3)]);
}

#[test]
#[should_panic(expected: ('Not started', 'ENTRYPOINT_FAILED'))]
fn settle_before_start_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    settle_with(@s, KEY, id, array![p(1), p(2), p(3)]);
}

#[test]
#[should_panic(expected: ('Event not open', 'ENTRYPOINT_FAILED'))]
fn settle_twice_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2), p(3)]);
    settle_with(@s, KEY, id, array![p(1), p(2), p(3)]);
}

#[test]
#[should_panic(expected: ('Event expired', 'ENTRYPOINT_FAILED'))]
fn settle_after_expiry_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_block_timestamp(START + DegenzTournaments::EXPIRY + 1);
    settle_with(@s, KEY, id, array![p(1), p(2), p(3)]);
}

#[test]
#[should_panic(expected: ('Bad result signature', 'ENTRYPOINT_FAILED'))]
fn old_key_stops_working_after_rotation() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_contract_address(owner());
    s.t.set_result_signer(public_key(OTHER_KEY));
    assert_eq!(s.t.result_signer(), public_key(OTHER_KEY));
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2), p(3)]);
}

#[test]
fn new_key_works_after_rotation() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_contract_address(owner());
    s.t.set_result_signer(public_key(OTHER_KEY));
    set_block_timestamp(START);
    settle_with(@s, OTHER_KEY, id, array![p(1), p(2), p(3)]);
    assert_eq!(bal(@s, p(1)), 900 + 150);
}

#[test]
#[should_panic(expected: ('Bad result signature', 'ENTRYPOINT_FAILED'))]
fn changed_times_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_block_timestamp(START);
    let ranking = array![p(1), p(2), p(3)];
    let z = s.t.result_hash(id, ranking.clone(), times_for(3), LOGS);
    let (r, sig) = sign(KEY, z);
    s.t.settle(id, ranking, array![1, 2, 3], LOGS, r, sig);
}

#[test]
#[should_panic(expected: ('Bad result signature', 'ENTRYPOINT_FAILED'))]
fn changed_logs_hash_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_block_timestamp(START);
    let ranking = array![p(1), p(2), p(3)];
    let z = s.t.result_hash(id, ranking.clone(), times_for(3), LOGS);
    let (r, sig) = sign(KEY, z);
    s.t.settle(id, ranking, times_for(3), 'other logs', r, sig);
}

#[test]
#[should_panic(expected: ('One time per player', 'ENTRYPOINT_FAILED'))]
fn times_must_match_ranking() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_block_timestamp(START);
    let ranking = array![p(1), p(2), p(3)];
    let z = s.t.result_hash(id, ranking.clone(), times_for(2), LOGS);
    let (r, sig) = sign(KEY, z);
    s.t.settle(id, ranking, times_for(2), LOGS, r, sig);
}

#[test]
fn race_info_and_logs_kept_onchain() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    let e = s.t.event(id);
    assert_eq!(s.t.title(id), "Rug Race");
    assert_eq!(e.map, 'bonfire');
    assert_eq!(e.mode, 0);
    assert_eq!(e.length, 3);
    assert_eq!(e.creator, owner());
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2)]);
    assert_eq!(s.t.logs_hash(id), LOGS);
}

#[test]
#[should_panic(expected: ('Title 1-64 bytes', 'ENTRYPOINT_FAILED'))]
fn empty_title_rejected() {
    let s = setup();
    set_contract_address(owner());
    s.t.create_event(s.token.contract_address, FEE, 8, START, "", 'bonfire', 0, 3, owner());
}

// ---------- tournaments: joining ----------

#[test]
#[should_panic(expected: ('Event full', 'ENTRYPOINT_FAILED'))]
fn join_full_rejected() {
    let s = setup();
    let id = create(@s, 2);
    join(@s, id, 3);
}

#[test]
#[should_panic(expected: ('Already joined', 'ENTRYPOINT_FAILED'))]
fn join_twice_rejected() {
    let s = setup();
    let id = create(@s, 8);
    set_contract_address(p(1));
    s.t.join(id);
    s.t.join(id);
}

#[test]
#[should_panic(expected: ('Already started', 'ENTRYPOINT_FAILED'))]
fn join_after_start_rejected() {
    let s = setup();
    let id = create(@s, 8);
    set_block_timestamp(START);
    join(@s, id, 1);
}

#[test]
#[should_panic(expected: ('No such event', 'ENTRYPOINT_FAILED'))]
fn join_unknown_event_rejected() {
    let s = setup();
    join(@s, 42, 1);
}

#[test]
#[should_panic(expected: ('Caller is not the owner', 'ENTRYPOINT_FAILED'))]
fn only_owner_creates() {
    let s = setup();
    set_contract_address(p(1));
    s.t.create_event(s.token.contract_address, FEE, 8, START, "Rug Race", 'bonfire', 0, 3, owner());
}

#[test]
#[should_panic(expected: ('Start in the past', 'ENTRYPOINT_FAILED'))]
fn create_in_past_rejected() {
    let s = setup();
    set_contract_address(owner());
    s.t.create_event(s.token.contract_address, FEE, 8, START - 2000, "Rug Race", 'bonfire', 0, 3, owner());
}

// ---------- tournaments: cancel, expiry, refunds ----------

#[test]
fn cancel_refunds_everyone() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_contract_address(owner());
    s.t.cancel(id);
    let mut i = 1;
    while i != 4 {
        set_contract_address(p(i));
        s.t.claim_refund(id);
        assert_eq!(bal(@s, p(i)), 1000);
        i += 1;
    }
    assert_eq!(bal(@s, s.t.contract_address), 0);
    assert_eq!(s.t.event(id).pool, 0);
}

#[test]
#[should_panic(expected: ('Already refunded', 'ENTRYPOINT_FAILED'))]
fn refund_twice_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 1);
    set_contract_address(owner());
    s.t.cancel(id);
    set_contract_address(p(1));
    s.t.claim_refund(id);
    s.t.claim_refund(id);
}

#[test]
#[should_panic(expected: ('Not a player', 'ENTRYPOINT_FAILED'))]
fn refund_non_player_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 1);
    set_contract_address(owner());
    s.t.cancel(id);
    set_contract_address(p(5));
    s.t.claim_refund(id);
}

#[test]
#[should_panic(expected: ('No refunds', 'ENTRYPOINT_FAILED'))]
fn no_refund_while_open() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 1);
    set_block_timestamp(START + DegenzTournaments::EXPIRY);
    s.t.claim_refund(id);
}

#[test]
#[should_panic(expected: ('No refunds', 'ENTRYPOINT_FAILED'))]
fn no_refund_after_settle() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2)]);
    set_block_timestamp(START + DegenzTournaments::EXPIRY + 1);
    set_contract_address(p(2));
    s.t.claim_refund(id);
}

#[test]
fn expired_event_refunds() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    assert(!s.t.is_expired(id), 'not yet');
    set_block_timestamp(START + DegenzTournaments::EXPIRY + 1);
    assert(s.t.is_expired(id), 'expired');
    set_contract_address(p(1));
    s.t.claim_refund(id);
    assert_eq!(bal(@s, p(1)), 1000);
    assert(s.t.has_refunded(id, p(1)), 'flag');
}

#[test]
#[should_panic(expected: ('Caller is not the owner', 'ENTRYPOINT_FAILED'))]
fn only_owner_cancels() {
    let s = setup();
    let id = create(@s, 8);
    set_contract_address(p(1));
    s.t.cancel(id);
}

#[test]
#[should_panic(expected: ('Event not open', 'ENTRYPOINT_FAILED'))]
fn cannot_cancel_settled() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2)]);
    set_contract_address(owner());
    s.t.cancel(id);
}

// ---------- karts ----------

fn karts() -> IDegenzKartsDispatcher {
    let mut calldata: Array<felt252> = array![owner().into(), addr('minter').into()];
    let uri: ByteArray = "https://www.starknetdegenz.fun/api/kart/";
    uri.serialize(ref calldata);
    let (a, _) = deploy_syscall(DegenzKarts::TEST_CLASS_HASH.try_into().unwrap(), 0, calldata.span(), false)
        .unwrap_syscall();
    IDegenzKartsDispatcher { contract_address: a }
}

#[test]
fn seed_kart_types() {
    let k = karts();
    assert_eq!(k.type_stats('degenz'), (7, 7, 7));
    assert_eq!(k.type_stats('slay'), (9, 5, 6));
    assert_eq!(k.type_stats('brother'), (6, 9, 7));
    assert_eq!(k.type_stats('launchy'), (10, 6, 4));
    assert_eq!(k.type_stats('schizodio'), (6, 7, 9));
    assert_eq!(k.type_stats('alf'), (7, 8, 8));
    assert_eq!(k.type_stats('nope'), (0, 0, 0));
}

#[test]
fn minter_mints_with_stats() {
    let k = karts();
    set_contract_address(addr('minter'));
    let id = k.mint(p(1), 'launchy', 42);
    assert_eq!(id, 1);
    assert_eq!(k.stats(id), KartStats { kart_type: 'launchy', spd: 10, acc: 6, hnd: 4, cosmetic: 42 });
    assert_eq!(IERC721Dispatcher { contract_address: k.contract_address }.owner_of(id), p(1));
    assert_eq!(k.mint(p(2), 'alf', 0), 2);
    assert_eq!(k.total_minted(), 2);
}

#[test]
#[should_panic(expected: ('Only the minter', 'ENTRYPOINT_FAILED'))]
fn only_minter_mints() {
    let k = karts();
    set_contract_address(owner());
    k.mint(p(1), 'degenz', 0);
}

#[test]
#[should_panic(expected: ('Unknown kart type', 'ENTRYPOINT_FAILED'))]
fn unknown_type_rejected() {
    let k = karts();
    set_contract_address(addr('minter'));
    k.mint(p(1), 'lambo', 0);
}

#[test]
fn owner_adds_type_and_rotates_minter() {
    let k = karts();
    set_contract_address(owner());
    k.add_kart_type('rugpull', 8, 8, 3);
    k.set_minter(addr('minter2'));
    set_contract_address(addr('minter2'));
    let id = k.mint(p(1), 'rugpull', 1);
    assert_eq!(k.stats(id).hnd, 3);
}

#[test]
#[should_panic(expected: ('Type exists', 'ENTRYPOINT_FAILED'))]
fn existing_type_cannot_change() {
    let k = karts();
    set_contract_address(owner());
    k.add_kart_type('slay', 10, 10, 10);
}

#[test]
#[should_panic(expected: ('Stats are 1-10', 'ENTRYPOINT_FAILED'))]
fn stats_out_of_range_rejected() {
    let k = karts();
    set_contract_address(owner());
    k.add_kart_type('op', 11, 1, 1);
}

#[test]
#[should_panic(expected: ('Caller is not the owner', 'ENTRYPOINT_FAILED'))]
fn only_owner_adds_types() {
    let k = karts();
    set_contract_address(p(1));
    k.add_kart_type('x', 5, 5, 5);
}

// ---------- v3: operator role, caps, pause (kill switch), refund_many ----------

fn create_as(s: @Setup, who: ContractAddress, fee: u256, max_players: u32) -> u64 {
    set_contract_address(who);
    (*s.t).create_event((*s.token).contract_address, fee, max_players, START, "Rug Race", 'bonfire', 0, 3, owner())
}

#[test]
fn constructor_sets_roles_and_caps() {
    let s = setup();
    assert_eq!(s.t.operator(), operator());
    assert(!s.t.is_paused(), 'not paused');
    let (f, p_) = s.t.token_cap(s.token.contract_address);
    assert_eq!(f, MAX_FEE);
    assert_eq!(p_, MAX_POOL);
    let (f2, p2) = s.t.token_cap(addr('other'));
    assert_eq!(f2 + p2, 0);
}

#[test]
fn operator_creates_and_cancels() {
    let s = setup();
    let id = create_as(@s, operator(), FEE, 8);
    join(@s, id, 2);
    set_contract_address(operator());
    s.t.cancel(id);
    assert_eq!(s.t.event(id).status, Status::Cancelled);
}

#[test]
#[should_panic(expected: ('Caller is not the owner', 'ENTRYPOINT_FAILED'))]
fn operator_cannot_change_the_signer() {
    let s = setup();
    set_contract_address(operator());
    s.t.set_result_signer(public_key(OTHER_KEY));
}

#[test]
#[should_panic(expected: ('Caller is not the owner', 'ENTRYPOINT_FAILED'))]
fn operator_cannot_change_caps() {
    let s = setup();
    set_contract_address(operator());
    s.t.set_token_cap(s.token.contract_address, 10_000_000, 10_000_000);
}

#[test]
#[should_panic(expected: ('Caller is not the owner', 'ENTRYPOINT_FAILED'))]
fn operator_cannot_replace_itself() {
    let s = setup();
    set_contract_address(operator());
    s.t.set_operator(p(1));
}

#[test]
fn owner_rotates_the_operator() {
    let s = setup();
    set_contract_address(owner());
    s.t.set_operator(addr('relayer2'));
    assert_eq!(s.t.operator(), addr('relayer2'));
    create_as(@s, addr('relayer2'), FEE, 8);
}

#[test]
#[should_panic(expected: ('Caller is not the owner', 'ENTRYPOINT_FAILED'))]
fn old_operator_stops_working() {
    let s = setup();
    set_contract_address(owner());
    s.t.set_operator(addr('relayer2'));
    create_as(@s, operator(), FEE, 8);
}

#[test]
#[should_panic(expected: ('Token not allowed', 'ENTRYPOINT_FAILED'))]
fn unknown_token_rejected() {
    let s = setup();
    set_contract_address(owner());
    s.t.create_event(addr('other'), FEE, 8, START, "Rug Race", 'bonfire', 0, 3, owner());
}

#[test]
#[should_panic(expected: ('Fee over cap', 'ENTRYPOINT_FAILED'))]
fn fee_over_cap_rejected() {
    let s = setup();
    create_as(@s, owner(), MAX_FEE + 1, 2);
}

#[test]
#[should_panic(expected: ('Pool over cap', 'ENTRYPOINT_FAILED'))]
fn pool_over_cap_rejected() {
    let s = setup();
    create_as(@s, owner(), MAX_FEE, 9); // 9 × 1000 > 8000
}

#[test]
fn pool_at_cap_allowed() {
    let s = setup();
    let id = create_as(@s, owner(), MAX_FEE, 8);
    assert_eq!(s.t.event(id).entry_fee, MAX_FEE);
}

#[test]
#[should_panic(expected: ('Too many players', 'ENTRYPOINT_FAILED'))]
fn too_many_players_rejected() {
    let s = setup();
    create_as(@s, owner(), 0, DegenzTournaments::MAX_PLAYERS + 1);
}

#[test]
fn owner_disallows_a_token() {
    let s = setup();
    set_contract_address(owner());
    s.t.set_token_cap(s.token.contract_address, 0, 0);
    let (f, p_) = s.t.token_cap(s.token.contract_address);
    assert_eq!(f + p_, 0);
}

#[test]
#[should_panic(expected: ('Paused', 'ENTRYPOINT_FAILED'))]
fn pause_stops_joins() {
    let s = setup();
    let id = create(@s, 8);
    set_contract_address(operator());
    s.t.pause();
    join(@s, id, 1);
}

#[test]
#[should_panic(expected: ('Paused', 'ENTRYPOINT_FAILED'))]
fn pause_stops_new_events() {
    let s = setup();
    set_contract_address(owner());
    s.t.pause();
    create(@s, 8);
}

#[test]
#[should_panic(expected: ('Paused', 'ENTRYPOINT_FAILED'))]
fn pause_stops_settle() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    set_contract_address(operator());
    s.t.pause();
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2)]);
}

#[test]
fn refunds_work_while_paused() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    set_contract_address(operator());
    s.t.pause();
    s.t.cancel(id);
    set_contract_address(p(1));
    s.t.claim_refund(id);
    assert_eq!(bal(@s, p(1)), 1000);
}

#[test]
fn paused_past_expiry_becomes_refundable() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    set_contract_address(operator());
    s.t.pause();
    set_block_timestamp(START + DegenzTournaments::EXPIRY + 1);
    set_contract_address(addr('anyone'));
    s.t.refund_many(id, array![p(1), p(2)]);
    assert_eq!(bal(@s, p(1)), 1000);
    assert_eq!(bal(@s, p(2)), 1000);
}

#[test]
fn owner_unpauses() {
    let s = setup();
    let id = create(@s, 8);
    set_contract_address(operator());
    s.t.pause();
    assert(s.t.is_paused(), 'paused');
    set_contract_address(owner());
    s.t.unpause();
    assert(!s.t.is_paused(), 'unpaused');
    join(@s, id, 1);
    assert_eq!(s.t.event(id).players, 1);
}

#[test]
#[should_panic(expected: ('Caller is not the owner', 'ENTRYPOINT_FAILED'))]
fn operator_cannot_unpause() {
    let s = setup();
    set_contract_address(operator());
    s.t.pause();
    s.t.unpause();
}

#[test]
#[should_panic(expected: ('Caller is not the owner', 'ENTRYPOINT_FAILED'))]
fn stranger_cannot_pause() {
    let s = setup();
    set_contract_address(p(1));
    s.t.pause();
}

#[test]
fn refund_many_pays_everyone_once() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 3);
    set_contract_address(operator());
    s.t.cancel(id);
    set_contract_address(p(2));
    s.t.claim_refund(id); // one already claimed
    set_contract_address(addr('anyone'));
    // p(2) already refunded, p(5) never joined, p(1) listed twice: each player gets exactly their fee back
    s.t.refund_many(id, array![p(1), p(2), p(3), p(5), p(1)]);
    assert_eq!(bal(@s, p(1)), 1000);
    assert_eq!(bal(@s, p(2)), 1000);
    assert_eq!(bal(@s, p(3)), 1000);
    assert_eq!(bal(@s, p(5)), 1000);
    assert_eq!(bal(@s, s.t.contract_address), 0);
    assert_eq!(s.t.event(id).pool, 0);
}

#[test]
#[should_panic(expected: ('No refunds', 'ENTRYPOINT_FAILED'))]
fn refund_many_needs_cancel_or_expiry() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    set_contract_address(addr('anyone'));
    s.t.refund_many(id, array![p(1), p(2)]);
}

#[test]
#[should_panic(expected: ('No refunds', 'ENTRYPOINT_FAILED'))]
fn refund_many_not_after_settle() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    set_block_timestamp(START);
    settle_with(@s, KEY, id, array![p(1), p(2)]);
    s.t.refund_many(id, array![p(1), p(2)]);
}

#[test]
#[should_panic(expected: ('Already refunded', 'ENTRYPOINT_FAILED'))]
fn claim_after_refund_many_rejected() {
    let s = setup();
    let id = create(@s, 8);
    join(@s, id, 2);
    set_contract_address(owner());
    s.t.cancel(id);
    s.t.refund_many(id, array![p(1)]);
    set_contract_address(p(1));
    s.t.claim_refund(id);
}
