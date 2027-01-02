# Architecture Decision Records (ADRs)

This directory documents the architectural and design decisions for the ComFi Anchor smart contract program (`programs/comfi`).

## Purpose

Architecture Decision Records (ADRs) capture important architectural decisions along with their context, rationale, trade-offs, and consequences. They serve as the source of truth for protocol design, threat models, economic mechanisms, and security invariants.

## Status Lifecycle

- **Proposed**: Under review and community/developer discussion.
- **Accepted**: Approved and scheduled for or actively implemented in code.
- **Implemented**: Merged and verified in the program codebase with unit and integration tests.
- **Superseded**: Replaced by a subsequent ADR (referenced).
- **Deprecated**: Abandoned or removed from the protocol.

## Index of Records

| ADR | Title | Status | Date |
| --- | --- | --- | --- |
| [0001](0001-fair-closure-algorithm.md) | Fair Closure Algorithm | Implemented | 2026-09-23 |
| [0002](0002-low-quorum-pool-locking.md) | Low Quorum Pool Locking and Auto-Closure Mechanism | Proposed | 2026-10-01 |
| [0003](0003-member-voluntary-exit-and-governance-eviction.md) | Member Voluntary Exit, Governance Eviction, and Inviolable Surplus Preservation | Implemented | 2026-10-01 |
| [0004](0004-sybil-resistance-and-governance-takeover-defense.md) | Sybil Resistance and Constrained Pool Admission via Lineage-Vouched Governance | Implemented | 2026-10-01 |
| [0005](0005-user-accounts-wallet-authority-and-social-verification.md) | User Accounts, Wallet Selection, and Social Verification | Proposed | 2026-10-04 |
| [0006](0006-passkey-user-account-administration-and-withdrawal-tickets.md) | Passkey Authorization for User Account Administration and Withdrawal Tickets | Proposed | 2026-10-04 |
| [0007](0007-pool-service-automations.md) | Pool Automations | Proposed | 2026-12-07 |
| [0008](0008-wallet-funding-and-onboarding.md) | Member Wallet Funding and Onboarding | Accepted | 2026-12-21 |
| [0009](0009-execution-and-fee-payers.md) | Execution, Fee Payers and Crank Rewards | Accepted | 2026-12-21 |
| [0010](0010-pool-rebate-eligibility.md) | Pool Rebate Eligibility | Accepted | 2026-12-23 |
| [0011](0011-rollover-liveness.md) | Rollover Liveness and Conditional Proposals | Proposed | 2026-12-29 |
| [0012](0012-wallet-onboarding.md) | Wallet Onboarding and Retirement of Sponsored Enrollment | [Implemented on localnet](0012-verification.md) | 2027-01-01 |
| [0013](0013-closure-objections.md) | Closure nominations and cycle-weighted objections | Proposed | 2027-01-02 |
| [0014](0014-proposal-voting.md) | Count proposal votes one funded cycle at a time | Proposed | 2027-01-02 |

## ADR Template

New ADRs should follow this structure:

```markdown
# ADR [Number]: [Title]

## Status
[Proposed | Accepted | Implemented | Deprecated | Superseded by ADR-XXXX]

## Context and Problem Statement
What is the problem being solved? What forces, constraints, or threat models apply?

## Decision Drivers
What factors influence this decision (e.g. security invariants, Solana compute unit limits, UX)?

## Considered Options
What alternatives were evaluated?

## Decision Outcome
What option was chosen and what is the detailed technical specification?

## Threat Model and Attack Mitigations
How does this decision protect against adversarial behavior (e.g. 51% attacks, front-running)?

## Invariants and Properties
What mathematical and state invariants must hold?

## Consequences
- **Positive**: Advantages gained.
- **Negative / Trade-offs**: Complexities introduced.

## Implementation References
Links to source files, account definitions, and instruction handlers implementing the decision.
```

The standalone localnet bootstrap implementation is documented in [UserAccount](../../user-account/README.md). It does not complete ADRs 0005/0006 or change pool authorization.
