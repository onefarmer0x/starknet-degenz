// Degenz Kart tournaments: entry fees held in escrow, paid out on a signed result.
//
// Lifecycle of an event:
//   create_event (owner)  -> Open. Players join() until the start time, each paying the entry fee in the
//                            event's ERC-20 (they approve this contract first). The fees are the prize pool.
//   settle (anyone)       -> Settled. Takes the final ranking plus a signature from the result key over it
//                            (see result_hash.cairo). Pays the pool at once: 1st 50%, 2nd 30%, 3rd 20%.
//                            With fewer than 3 finishers, the unpaid shares go to 1st. Rounding dust goes to 1st.
//   cancel (owner)        -> Cancelled. Every player can claim_refund() their entry fee.
//   no result in time     -> Expired: if nobody settles within EXPIRY of the start time, every player can
//                            claim_refund(). Nobody needs to do anything for an event to expire.
//
// Trust: the result key decides who wins (the site's server replays every race and signs the ranking it
// computed). It holds no funds and can't move any: it can only sign a ranking of players who actually joined,
// once per event. There is no withdraw, no rake, and no way for anyone to take the pool except through settle
// or refunds.
//
// Roles (v3):
//   owner     (a wallet the project keeps offline): replaces the result key and the operator, allows tokens and
//             sets their caps, unpauses. Can also do everything the operator can.
//   operator  (the site's hot relayer account): creates and cancels events, and can pause. A leaked operator key
//             can only make events within the caps, cancel open ones (players then get refunds) or pause.
//   anyone:   settle with a valid signature, and refund_many on a cancelled or expired event (fees only ever go
//             back to the players who paid them).
// Caps: an event's token must be allowed by the owner, its entry fee at most that token's max_fee, and its whole
// possible pool (fee × max players) at most max_pool. That bounds what a leaked result key could misdirect.
// Pause (kill switch): stops create_event, join and settle. Cancel and refunds always work, and an event that stays
// paused past EXPIRY becomes refundable, so a pause can never lock funds in.
use starknet::ContractAddress;

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub enum Status {
    #[default]
    None,
    Open,
    Settled,
    Cancelled,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct EventInfo {
    pub token: ContractAddress,
    pub entry_fee: u256,
    pub max_players: u32,
    pub start_time: u64,
    pub players: u32,
    pub pool: u256,
    pub status: Status,
    // what the race is (kept onchain so the history makes sense without the site):
    pub map: felt252, // map id as a short string, e.g. 'bonfire'
    pub mode: u8, // 0 race, 1 arena
    pub length: u8, // laps (race) or minutes (arena)
    pub creator: ContractAddress, // the wallet that made the tournament on the site
}

#[starknet::interface]
pub trait IDegenzTournaments<TState> {
    // owner only
    fn create_event(
        ref self: TState,
        token: ContractAddress,
        entry_fee: u256,
        max_players: u32,
        start_time: u64,
        title: ByteArray,
        map: felt252,
        mode: u8,
        length: u8,
        creator: ContractAddress,
    ) -> u64;
    fn cancel(ref self: TState, event_id: u64);
    fn set_result_signer(ref self: TState, public_key: felt252);
    // v3: roles, caps and the kill switch
    fn set_operator(ref self: TState, operator: ContractAddress); // owner
    /// owner: allow a token for entry fees with its caps (both in the token's base units). max_pool 0 = not allowed.
    fn set_token_cap(ref self: TState, token: ContractAddress, max_fee: u256, max_pool: u256);
    fn pause(ref self: TState); // owner or operator
    fn unpause(ref self: TState); // owner only
    // players
    fn join(ref self: TState, event_id: u64);
    fn claim_refund(ref self: TState, event_id: u64);
    /// anyone, on a cancelled or expired event: sends each listed player's entry fee back to that player. Players
    /// who didn't join or were already refunded are skipped, so a stale list is harmless.
    fn refund_many(ref self: TState, event_id: u64, players: Array<ContractAddress>);
    // anyone (normally the site, right after the race)
    /// ranking: finishers, 1st first. times: each one's verified time in ms (same order). logs_hash: the
    /// server's commitment to the run logs it replayed. All three are signed by the result key.
    fn settle(
        ref self: TState,
        event_id: u64,
        ranking: Array<ContractAddress>,
        times: Array<u32>,
        logs_hash: felt252,
        r: felt252,
        s: felt252,
    );
    // views
    fn event(self: @TState, event_id: u64) -> EventInfo;
    fn title(self: @TState, event_id: u64) -> ByteArray;
    fn logs_hash(self: @TState, event_id: u64) -> felt252;
    fn event_count(self: @TState) -> u64;
    fn has_joined(self: @TState, event_id: u64, player: ContractAddress) -> bool;
    fn has_refunded(self: @TState, event_id: u64, player: ContractAddress) -> bool;
    fn is_expired(self: @TState, event_id: u64) -> bool;
    fn result_signer(self: @TState) -> felt252;
    fn operator(self: @TState) -> ContractAddress;
    fn is_paused(self: @TState) -> bool;
    /// (max_fee, max_pool) for a token; (0, 0) when it is not allowed
    fn token_cap(self: @TState, token: ContractAddress) -> (u256, u256);
    fn result_hash(
        self: @TState, event_id: u64, ranking: Array<ContractAddress>, times: Array<u32>, logs_hash: felt252,
    ) -> felt252;
}

#[starknet::contract]
pub mod DegenzTournaments {
    use core::ecdsa::check_ecdsa_signature;
    use openzeppelin_access::ownable::OwnableComponent;
    use openzeppelin_token::erc20::interface::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_block_timestamp, get_caller_address, get_contract_address, get_tx_info};
    use super::{EventInfo, Status};

    component!(path: OwnableComponent, storage: ownable, event: OwnableEvent);

    #[abi(embed_v0)]
    impl OwnableMixinImpl = OwnableComponent::OwnableMixinImpl<ContractState>;
    impl OwnableInternalImpl = OwnableComponent::InternalImpl<ContractState>;

    /// How long after the start time a result can still be settled. After that, players get their fees back.
    pub const EXPIRY: u64 = 7 * 24 * 3600;
    /// Prize shares in percent, by place.
    const SHARES: [u256; 3] = [50, 30, 20];
    /// Most players an event can take (keeps every loop and refund list small).
    pub const MAX_PLAYERS: u32 = 64;

    #[storage]
    struct Storage {
        #[substorage(v0)]
        ownable: OwnableComponent::Storage,
        signer_key: felt252,
        count: u64,
        events: Map<u64, EventInfo>,
        joined: Map<(u64, ContractAddress), bool>,
        refunded: Map<(u64, ContractAddress), bool>,
        ranked: Map<(u64, ContractAddress), bool>,
        titles: Map<u64, ByteArray>,
        logs: Map<u64, felt252>,
        operator_addr: ContractAddress,
        paused: bool,
        fee_cap: Map<ContractAddress, u256>,
        pool_cap: Map<ContractAddress, u256>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        #[flat]
        OwnableEvent: OwnableComponent::Event,
        EventCreated: EventCreated,
        Joined: Joined,
        Settled: Settled,
        Paid: Paid,
        Cancelled: Cancelled,
        Refunded: Refunded,
        SignerChanged: SignerChanged,
        OperatorChanged: OperatorChanged,
        TokenCapSet: TokenCapSet,
        Paused: Paused,
        Unpaused: Unpaused,
    }

    #[derive(Drop, starknet::Event)]
    pub struct EventCreated {
        #[key]
        pub event_id: u64,
        pub token: ContractAddress,
        pub entry_fee: u256,
        pub max_players: u32,
        pub start_time: u64,
        pub title: ByteArray,
        pub map: felt252,
        pub mode: u8,
        pub length: u8,
        #[key]
        pub creator: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Joined {
        #[key]
        pub event_id: u64,
        #[key]
        pub player: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Settled {
        #[key]
        pub event_id: u64,
        pub ranking: Array<ContractAddress>,
        pub times: Array<u32>,
        pub logs_hash: felt252,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Paid {
        #[key]
        pub event_id: u64,
        #[key]
        pub player: ContractAddress,
        pub place: u32,
        pub amount: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Cancelled {
        #[key]
        pub event_id: u64,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Refunded {
        #[key]
        pub event_id: u64,
        #[key]
        pub player: ContractAddress,
        pub amount: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct SignerChanged {
        pub public_key: felt252,
    }
    #[derive(Drop, starknet::Event)]
    pub struct OperatorChanged {
        pub operator: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct TokenCapSet {
        #[key]
        pub token: ContractAddress,
        pub max_fee: u256,
        pub max_pool: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Paused {
        pub by: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Unpaused {
        pub by: ContractAddress,
    }

    /// operator: the site's relayer. token / max_fee / max_pool: the first allowed entry-fee token and its caps.
    #[constructor]
    fn constructor(
        ref self: ContractState,
        owner: ContractAddress,
        operator: ContractAddress,
        result_signer: felt252,
        token: ContractAddress,
        max_fee: u256,
        max_pool: u256,
    ) {
        assert(result_signer != 0, 'No signer');
        self.ownable.initializer(owner);
        self.signer_key.write(result_signer);
        self.operator_addr.write(operator);
        if token.into() != 0 {
            self.fee_cap.write(token, max_fee);
            self.pool_cap.write(token, max_pool);
        }
    }

    #[generate_trait]
    impl Internal of InternalTrait {
        /// the operator, or the owner (assert_only_owner gives the usual 'Caller is not the owner' otherwise)
        fn assert_operator(self: @ContractState) {
            if get_caller_address() != self.operator_addr.read() {
                self.ownable.assert_only_owner();
            }
        }
        fn assert_live(self: @ContractState) {
            assert(!self.paused.read(), 'Paused');
        }
        /// pays one player's entry back (the caller checked the event is refundable); false if nothing was owed
        fn refund_one(ref self: ContractState, event_id: u64, ref e: EventInfo, player: ContractAddress) -> bool {
            if !self.joined.read((event_id, player)) || self.refunded.read((event_id, player)) {
                return false;
            }
            self.refunded.write((event_id, player), true);
            e.pool -= e.entry_fee;
            if e.entry_fee > 0 {
                assert(IERC20Dispatcher { contract_address: e.token }.transfer(player, e.entry_fee), 'Refund failed');
            }
            self.emit(Refunded { event_id, player, amount: e.entry_fee });
            true
        }
        fn get_event(self: @ContractState, event_id: u64) -> EventInfo {
            let e = self.events.read(event_id);
            assert(e.status != Status::None, 'No such event');
            e
        }
        fn expired(self: @ContractState, e: @EventInfo) -> bool {
            *e.status == Status::Open && get_block_timestamp() > *e.start_time + EXPIRY
        }
        fn hash_of(
            self: @ContractState, event_id: u64, ranking: Span<ContractAddress>, times: Span<u32>, logs_hash: felt252,
        ) -> felt252 {
            crate::result_hash::result_hash(
                get_tx_info().unbox().chain_id, get_contract_address(), event_id, ranking, times, logs_hash,
            )
        }
    }

    #[abi(embed_v0)]
    impl DegenzTournamentsImpl of super::IDegenzTournaments<ContractState> {
        fn create_event(
            ref self: ContractState,
            token: ContractAddress,
            entry_fee: u256,
            max_players: u32,
            start_time: u64,
            title: ByteArray,
            map: felt252,
            mode: u8,
            length: u8,
            creator: ContractAddress,
        ) -> u64 {
            self.assert_operator();
            self.assert_live();
            assert(token.into() != 0, 'No token');
            assert(max_players >= 2, 'Need 2+ players');
            assert(max_players <= MAX_PLAYERS, 'Too many players');
            let max_pool = self.pool_cap.read(token);
            assert(max_pool > 0, 'Token not allowed');
            assert(entry_fee <= self.fee_cap.read(token), 'Fee over cap');
            assert(entry_fee * max_players.into() <= max_pool, 'Pool over cap');
            assert(start_time > get_block_timestamp(), 'Start in the past');
            assert(title.len() >= 1 && title.len() <= 64, 'Title 1-64 bytes');
            assert(map != 0, 'No map');
            assert(mode <= 1, 'Bad mode');
            assert(length >= 1, 'Bad length');
            let event_id = self.count.read() + 1;
            self.count.write(event_id);
            self
                .events
                .write(
                    event_id,
                    EventInfo {
                        token,
                        entry_fee,
                        max_players,
                        start_time,
                        players: 0,
                        pool: 0,
                        status: Status::Open,
                        map,
                        mode,
                        length,
                        creator,
                    },
                );
            self.titles.write(event_id, title.clone());
            self.emit(EventCreated { event_id, token, entry_fee, max_players, start_time, title, map, mode, length, creator });
            event_id
        }

        fn join(ref self: ContractState, event_id: u64) {
            self.assert_live();
            let player = get_caller_address();
            let mut e = self.get_event(event_id);
            assert(e.status == Status::Open, 'Event not open');
            assert(get_block_timestamp() < e.start_time, 'Already started');
            assert(e.players < e.max_players, 'Event full');
            assert(!self.joined.read((event_id, player)), 'Already joined');
            // state first, then the token call
            self.joined.write((event_id, player), true);
            e.players += 1;
            e.pool += e.entry_fee;
            self.events.write(event_id, e);
            if e.entry_fee > 0 {
                let ok = IERC20Dispatcher { contract_address: e.token }
                    .transfer_from(player, get_contract_address(), e.entry_fee);
                assert(ok, 'Fee transfer failed');
            }
            self.emit(Joined { event_id, player });
        }

        fn settle(
            ref self: ContractState,
            event_id: u64,
            ranking: Array<ContractAddress>,
            times: Array<u32>,
            logs_hash: felt252,
            r: felt252,
            s: felt252,
        ) {
            self.assert_live();
            let mut e = self.get_event(event_id);
            assert(e.status == Status::Open, 'Event not open');
            assert(get_block_timestamp() >= e.start_time, 'Not started');
            assert(!self.expired(@e), 'Event expired');
            let n = ranking.len();
            assert(n >= 1, 'Empty ranking');
            assert(n <= e.players, 'Ranking too long');
            assert(times.len() == n, 'One time per player');
            assert(
                check_ecdsa_signature(
                    self.hash_of(event_id, ranking.span(), times.span(), logs_hash), self.signer_key.read(), r, s,
                ),
                'Bad result signature',
            );
            self.logs.write(event_id, logs_hash);
            // every ranked wallet must have joined, and appear once
            for player in ranking.span() {
                assert(self.joined.read((event_id, *player)), 'Ranked non-player');
                assert(!self.ranked.read((event_id, *player)), 'Ranked twice');
                self.ranked.write((event_id, *player), true);
            }
            let pool = e.pool;
            e.status = Status::Settled;
            e.pool = 0;
            self.events.write(event_id, e);
            self.emit(Settled { event_id, ranking: ranking.clone(), times, logs_hash });

            // places 2 and 3 get their share; 1st gets the rest (its 50%, any unfilled places, rounding dust)
            let shares = SHARES.span();
            let paid_places = if n < 3 { n } else { 3 };
            let token = IERC20Dispatcher { contract_address: e.token };
            let mut others: u256 = 0;
            let mut place = 1;
            while place < paid_places {
                let amount = pool * *shares.at(place) / 100;
                others += amount;
                if amount > 0 {
                    assert(token.transfer(*ranking.at(place), amount), 'Payout failed');
                }
                self.emit(Paid { event_id, player: *ranking.at(place), place: place + 1, amount });
                place += 1;
            }
            let first = pool - others;
            if first > 0 {
                assert(token.transfer(*ranking.at(0), first), 'Payout failed');
            }
            self.emit(Paid { event_id, player: *ranking.at(0), place: 1, amount: first });
        }

        fn cancel(ref self: ContractState, event_id: u64) {
            self.assert_operator();
            let mut e = self.get_event(event_id);
            assert(e.status == Status::Open, 'Event not open');
            e.status = Status::Cancelled;
            self.events.write(event_id, e);
            self.emit(Cancelled { event_id });
        }

        fn claim_refund(ref self: ContractState, event_id: u64) {
            let player = get_caller_address();
            let mut e = self.get_event(event_id);
            assert(e.status == Status::Cancelled || self.expired(@e), 'No refunds');
            assert(self.joined.read((event_id, player)), 'Not a player');
            assert(!self.refunded.read((event_id, player)), 'Already refunded');
            self.refund_one(event_id, ref e, player);
            self.events.write(event_id, e);
        }

        fn refund_many(ref self: ContractState, event_id: u64, players: Array<ContractAddress>) {
            let mut e = self.get_event(event_id);
            assert(e.status == Status::Cancelled || self.expired(@e), 'No refunds');
            assert(players.len() <= MAX_PLAYERS, 'List too long');
            for player in players.span() {
                self.refund_one(event_id, ref e, *player);
            }
            self.events.write(event_id, e);
        }

        fn set_operator(ref self: ContractState, operator: ContractAddress) {
            self.ownable.assert_only_owner();
            self.operator_addr.write(operator);
            self.emit(OperatorChanged { operator });
        }

        fn set_token_cap(ref self: ContractState, token: ContractAddress, max_fee: u256, max_pool: u256) {
            self.ownable.assert_only_owner();
            assert(token.into() != 0, 'No token');
            self.fee_cap.write(token, max_fee);
            self.pool_cap.write(token, max_pool);
            self.emit(TokenCapSet { token, max_fee, max_pool });
        }

        fn pause(ref self: ContractState) {
            self.assert_operator();
            self.paused.write(true);
            self.emit(Paused { by: get_caller_address() });
        }

        fn unpause(ref self: ContractState) {
            self.ownable.assert_only_owner();
            self.paused.write(false);
            self.emit(Unpaused { by: get_caller_address() });
        }

        /// Replaces the result key. Results signed by the old key stop working at once.
        fn set_result_signer(ref self: ContractState, public_key: felt252) {
            self.ownable.assert_only_owner();
            assert(public_key != 0, 'No signer');
            self.signer_key.write(public_key);
            self.emit(SignerChanged { public_key });
        }

        fn event(self: @ContractState, event_id: u64) -> EventInfo {
            self.events.read(event_id)
        }
        fn title(self: @ContractState, event_id: u64) -> ByteArray {
            self.titles.read(event_id)
        }
        fn logs_hash(self: @ContractState, event_id: u64) -> felt252 {
            self.logs.read(event_id)
        }
        fn event_count(self: @ContractState) -> u64 {
            self.count.read()
        }
        fn has_joined(self: @ContractState, event_id: u64, player: ContractAddress) -> bool {
            self.joined.read((event_id, player))
        }
        fn has_refunded(self: @ContractState, event_id: u64, player: ContractAddress) -> bool {
            self.refunded.read((event_id, player))
        }
        fn is_expired(self: @ContractState, event_id: u64) -> bool {
            self.expired(@self.events.read(event_id))
        }
        fn result_signer(self: @ContractState) -> felt252 {
            self.signer_key.read()
        }
        fn operator(self: @ContractState) -> ContractAddress {
            self.operator_addr.read()
        }
        fn is_paused(self: @ContractState) -> bool {
            self.paused.read()
        }
        fn token_cap(self: @ContractState, token: ContractAddress) -> (u256, u256) {
            (self.fee_cap.read(token), self.pool_cap.read(token))
        }
        /// The value the result key must sign for this ranking (handy for checking the server's signer).
        fn result_hash(
            self: @ContractState, event_id: u64, ranking: Array<ContractAddress>, times: Array<u32>, logs_hash: felt252,
        ) -> felt252 {
            self.hash_of(event_id, ranking.span(), times.span(), logs_hash)
        }
    }
}
