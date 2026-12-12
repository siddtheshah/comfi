# ComFi open findings

## COMFI-AUD-21 — Escrow and ordinary refunds use different shortfall rules

**Conditional · reachability unverified.** In [pool settlement](programs/comfi/src/pool.rs), ordinary senior claims share a shortfall proportionally while eviction escrow requests its full face value. With a vault of 50 and senior claims of 60 plus 40 escrow, the ordinary claim calculates 30. Paying escrow first leaves only 10. Paying the ordinary claim first leaves too little to transfer 40. The [eviction regression](scripts/test-closure-claims.mjs) covers a fully funded vault only.

Establish whether a supported flow or legacy pool can enter this state. Define one priority rule for both handlers and check both claim orders against that rule.

## COMFI-AUD-22 — Enrollment accepts unknown operations as capacity increases

**Medium · reproduced in the HTTP adapter.** [The enrollment route](services/sponsor-api/src/http.ts) passes unchecked input to [issueEnrollmentQuote](services/sponsor-api/src/service.ts). For a registered pool with cap 10, an unknown operation with requested cap 12 and one additional sponsored slot returned HTTP 201 and a signed capacity quote. A null body returned HTTP 500. These enrollment quotes are off-chain only.

Validate the request shape and operation before pricing. Assert HTTP 422 for null, missing, and unknown operations and verify the signer is never called.
