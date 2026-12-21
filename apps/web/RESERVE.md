# Transaction SOL cost review

Before signing any pool or account transaction, the web wallet estimates the
Solana network fee, required account creation rent (including membership and
token accounts when missing), and the wallet's required rent-exempt remaining
balance.

- **Sufficient SOL**: The review dialog displays the wallet address on the
  selected network, current SOL balance, network fee, account creation cost,
  estimated SOL debit, required remaining balance, and the full USDC
  contribution and charges separately. Explicit approval is required before
  signing.
- **Insufficient SOL (low or zero)**: The dialog displays the exact estimated
  SOL shortfall and the wallet address on the selected network. Pool
  transactions never initiate a quote or swap, reduce the contribution, or debit
  the pool. Users may cancel or fund the wallet directly and click **Recheck
  balance** to refresh blockhash, balances, fees, and account state before
  approving.
- **Wallet or network changes**: Changing the connected wallet, account, or
  network during review immediately cancels the stale review and prevents
  signing or broadcast.
