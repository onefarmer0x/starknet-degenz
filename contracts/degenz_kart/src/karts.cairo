// DegenzKarts: kart NFTs that players earn (a tournament win, a lap record, a streak). The contract never
// sells them: only the minter (the site's minting account, set by the owner) can mint, and minting is free.
// Tokens are ordinary ERC-721s once minted: they can be transferred and traded.
//
// stats(token_id) gives the kart's type, its speed / acceleration / handling (1-10) and a cosmetic id
// (paint, decals). IMPORTANT: these stats are for casual modes and display only. Ranked races and
// tournaments use the same fixed kart for everyone, so a tradable NFT can never buy an advantage
// (docs/onchain-time-trials-plan.md, settled decisions; the Corsair lesson).
//
// Kart types and their stats are fixed once added: the owner can add new types but never change an
// existing one, so a token's stats can't be changed after it's minted.
use starknet::ContractAddress;

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct KartStats {
    pub kart_type: felt252,
    pub spd: u8,
    pub acc: u8,
    pub hnd: u8,
    pub cosmetic: u32,
}

#[starknet::interface]
pub trait IDegenzKarts<TState> {
    // minter only
    fn mint(ref self: TState, to: ContractAddress, kart_type: felt252, cosmetic: u32) -> u256;
    // owner only
    fn set_minter(ref self: TState, minter: ContractAddress);
    fn add_kart_type(ref self: TState, kart_type: felt252, spd: u8, acc: u8, hnd: u8);
    fn set_base_uri(ref self: TState, base_uri: ByteArray);
    // views
    fn stats(self: @TState, token_id: u256) -> KartStats;
    fn type_stats(self: @TState, kart_type: felt252) -> (u8, u8, u8);
    fn total_minted(self: @TState) -> u256;
    fn minter(self: @TState) -> ContractAddress;
}

#[starknet::contract]
pub mod DegenzKarts {
    use openzeppelin_access::ownable::OwnableComponent;
    use openzeppelin_introspection::src5::SRC5Component;
    use openzeppelin_token::erc721::{
        ERC721Component, ERC721HooksEmptyImpl, ERC721OwnerOfDefaultImpl, ERC721TokenURIDefaultImpl,
    };
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_caller_address};
    use super::KartStats;

    component!(path: ERC721Component, storage: erc721, event: ERC721Event);
    component!(path: SRC5Component, storage: src5, event: SRC5Event);
    component!(path: OwnableComponent, storage: ownable, event: OwnableEvent);

    #[abi(embed_v0)]
    impl ERC721MixinImpl = ERC721Component::ERC721MixinImpl<ContractState>;
    impl ERC721InternalImpl = ERC721Component::InternalImpl<ContractState>;
    #[abi(embed_v0)]
    impl OwnableMixinImpl = OwnableComponent::OwnableMixinImpl<ContractState>;
    impl OwnableInternalImpl = OwnableComponent::InternalImpl<ContractState>;

    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc721: ERC721Component::Storage,
        #[substorage(v0)]
        src5: SRC5Component::Storage,
        #[substorage(v0)]
        ownable: OwnableComponent::Storage,
        minter_addr: ContractAddress,
        types: Map<felt252, (u8, u8, u8)>,
        tokens: Map<u256, KartStats>,
        minted: u256,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        #[flat]
        ERC721Event: ERC721Component::Event,
        #[flat]
        SRC5Event: SRC5Component::Event,
        #[flat]
        OwnableEvent: OwnableComponent::Event,
        KartMinted: KartMinted,
        KartTypeAdded: KartTypeAdded,
        MinterChanged: MinterChanged,
    }

    #[derive(Drop, starknet::Event)]
    pub struct KartMinted {
        #[key]
        pub to: ContractAddress,
        #[key]
        pub token_id: u256,
        pub kart_type: felt252,
        pub cosmetic: u32,
    }
    #[derive(Drop, starknet::Event)]
    pub struct KartTypeAdded {
        #[key]
        pub kart_type: felt252,
        pub spd: u8,
        pub acc: u8,
        pub hnd: u8,
    }
    #[derive(Drop, starknet::Event)]
    pub struct MinterChanged {
        pub minter: ContractAddress,
    }

    #[constructor]
    fn constructor(ref self: ContractState, owner: ContractAddress, minter: ContractAddress, base_uri: ByteArray) {
        self.erc721.initializer("Degenz Karts", "DGZK", base_uri);
        self.ownable.initializer(owner);
        self.minter_addr.write(minter);
        // the starting line-up: (speed, acceleration, handling)
        self.add_type('degenz', 7, 7, 7);
        self.add_type('slay', 9, 5, 6);
        self.add_type('brother', 6, 9, 7);
        self.add_type('launchy', 10, 6, 4);
        self.add_type('schizodio', 6, 7, 9);
        self.add_type('alf', 7, 8, 8);
    }

    #[generate_trait]
    impl Internal of InternalTrait {
        fn add_type(ref self: ContractState, kart_type: felt252, spd: u8, acc: u8, hnd: u8) {
            assert(kart_type != 0, 'No kart type');
            assert(spd >= 1 && spd <= 10 && acc >= 1 && acc <= 10 && hnd >= 1 && hnd <= 10, 'Stats are 1-10');
            let (s, _, _) = self.types.read(kart_type);
            assert(s == 0, 'Type exists');
            self.types.write(kart_type, (spd, acc, hnd));
            self.emit(KartTypeAdded { kart_type, spd, acc, hnd });
        }
    }

    #[abi(embed_v0)]
    impl DegenzKartsImpl of super::IDegenzKarts<ContractState> {
        fn mint(ref self: ContractState, to: ContractAddress, kart_type: felt252, cosmetic: u32) -> u256 {
            assert(get_caller_address() == self.minter_addr.read(), 'Only the minter');
            let (spd, acc, hnd) = self.types.read(kart_type);
            assert(spd != 0, 'Unknown kart type');
            let token_id = self.minted.read() + 1;
            self.minted.write(token_id);
            self.tokens.write(token_id, KartStats { kart_type, spd, acc, hnd, cosmetic });
            self.erc721.mint(to, token_id);
            self.emit(KartMinted { to, token_id, kart_type, cosmetic });
            token_id
        }

        fn set_minter(ref self: ContractState, minter: ContractAddress) {
            self.ownable.assert_only_owner();
            self.minter_addr.write(minter);
            self.emit(MinterChanged { minter });
        }

        fn add_kart_type(ref self: ContractState, kart_type: felt252, spd: u8, acc: u8, hnd: u8) {
            self.ownable.assert_only_owner();
            self.add_type(kart_type, spd, acc, hnd);
        }

        fn set_base_uri(ref self: ContractState, base_uri: ByteArray) {
            self.ownable.assert_only_owner();
            self.erc721._set_base_uri(base_uri);
        }

        fn stats(self: @ContractState, token_id: u256) -> KartStats {
            self.erc721._require_owned(token_id);
            self.tokens.read(token_id)
        }
        fn type_stats(self: @ContractState, kart_type: felt252) -> (u8, u8, u8) {
            self.types.read(kart_type)
        }
        fn total_minted(self: @ContractState) -> u256 {
            self.minted.read()
        }
        fn minter(self: @ContractState) -> ContractAddress {
            self.minter_addr.read()
        }
    }
}
