# ComFi open findings

## COMFI-AUD-21 — Escrow and ordinary refunds use different shortfall rules

**Conditional · reachability unverified.** In [pool settlement](programs/comfi/src/pool.rs), ordinary senior claims share a shortfall proportionally while eviction escrow requests its full face value. With a vault of 50 and senior claims of 60 plus 40 escrow, the ordinary claim calculates 30. Paying escrow first leaves only 10. Paying the ordinary claim first leaves too little to transfer 40. The [eviction regression](scripts/test-closure-claims.mjs) covers a fully funded vault only.

Establish whether a supported flow or legacy pool can enter this state. Define one priority rule for both handlers and check both claim orders against that rule.
