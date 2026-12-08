// Degenz Kart onchain, phase 0 (docs/onchain-time-trials-plan.md):
//   tournaments.cairo  $DEGENZ (any ERC-20) entry fees into an escrowed pool, paid out 50/30/20 on a
//                      result signed by the site's result key. No rake, no admin withdraw.
//   karts.cairo        DegenzKarts ERC-721: earned (minted by the site's minter), never sold by the contract.
pub mod karts;
pub mod result_hash;
pub mod tournaments;

#[cfg(test)]
mod mocks;
#[cfg(test)]
mod tests;
