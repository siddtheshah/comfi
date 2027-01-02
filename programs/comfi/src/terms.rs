//! ADR 0011. Only the policy is caller supplied. The program records the
//! changed fields and target versions once, before any votes can be cast.
use crate::{ComfiError, Pool, Proposal, ProposalAction, ProposalState};
use anchor_lang::prelude::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MergeGroup {
    #[default]
    Independent,
    Budget,
    Closure,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ExecutionPolicy {
    pub blocking: bool,
    /// Offset from first eligibility, never from a retry or late scan.
    pub defer_cycles: Option<u16>,
    /// Offset from terminal failure. None means never.
    pub repropose_after: Option<u16>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProposalTerms {
    pub group: MergeGroup,
    pub policy: ExecutionPolicy,
    pub base_cycle: u64,
    /// Membership joined cycle or installation edit revision. Installations
    /// also retain the generation and deployment bindings in their specs.
    pub target_version: u64,
    pub config_mask: u16,
    pub runtime: crate::ExecutionRecord,
    pub tally: crate::CycleTally,
}

impl ExecutionPolicy {
    pub(crate) fn defaults(action: ProposalAction) -> Self {
        Self {
            repropose_after: matches!(action, ProposalAction::ApproveWithdrawal { .. })
                .then_some(1),
            ..Self::default()
        }
    }
}

impl ProposalTerms {
    pub(crate) const SPACE: usize = 1 + 1 + 3 + 3 + 8 + 8 + 2 + crate::ExecutionRecord::SPACE + crate::CycleTally::SPACE;

    pub(crate) fn bind(
        pool: &Pool,
        action: ProposalAction,
        policy: ExecutionPolicy,
        target_version: u64,
    ) -> Result<Self> {
        for cycles in [policy.defer_cycles, policy.repropose_after]
            .into_iter()
            .flatten()
        {
            require!(
                (1..=366).contains(&cycles),
                ComfiError::InvalidExecutionPolicy
            );
        }
        let mut config_mask = 0;
        let group = match action {
            ProposalAction::ConfigurationModification { .. } => {
                action.validate_configuration()?;
                config_mask = changed_fields(pool, action)?;
                require!(config_mask != 0, ComfiError::InvalidExecutionPolicy);
                if config_mask & FINANCIAL != 0 {
                    MergeGroup::Budget
                } else {
                    MergeGroup::Independent
                }
            }
            ProposalAction::SetSpenderLimit { .. } | ProposalAction::ApproveWithdrawal { .. } => {
                MergeGroup::Budget
            }
            ProposalAction::ClosePool => {
                require!(
                    policy == ExecutionPolicy::default(),
                    ComfiError::InvalidExecutionPolicy
                );
                MergeGroup::Closure
            }
            ProposalAction::AdmitMember { .. }
            | ProposalAction::EvictMember { .. }
            | ProposalAction::InstallAutomation { .. }
            | ProposalAction::UninstallAutomation { .. }
            | ProposalAction::ConfigureAutomation { .. }
            | ProposalAction::InvokeAutomation { .. } => MergeGroup::Independent,
        };
        if policy.blocking {
            require!(
                group == MergeGroup::Independent
                    && config_mask != 0
                    && policy.defer_cycles.is_none(),
                ComfiError::InvalidExecutionPolicy
            );
        }
        Ok(Self {
            group,
            policy,
            base_cycle: pool.current_cycle,
            target_version,
            config_mask,
            runtime: Default::default(),
            tally: crate::CycleTally::new(),
        })
    }

    pub fn execution_deadline(&self, boundary: i64) -> Result<i64> {
        require!(boundary >= 0, ComfiError::InvalidExecutionPolicy);
        boundary
            .checked_add(if self.policy.blocking { 11_700 } else { 4_500 })
            .ok_or_else(|| error!(ComfiError::MathOverflow))
    }

    pub fn last_eligible_cycle(&self, first: u64) -> Result<u64> {
        first
            .checked_add(u64::from(self.policy.defer_cycles.unwrap_or(0)))
            .ok_or_else(|| error!(ComfiError::MathOverflow))
    }
}

// Each version is the cycle in which this field was last published. Writing
// N+1 at staging also detects a second write to the same field in this pass.
// This fixed extension follows the legacy closure tally without moving it.
#[derive(AnchorSerialize, AnchorDeserialize, Default)]
pub(crate) struct EditHistory {
    versions: [u64; 11],
    first_unresolved: u64,
}

impl EditHistory {
    pub(crate) const SPACE: usize = 12 * 8;

    pub(crate) fn load(pool: &AccountInfo) -> Result<Self> {
        let bytes = pool.try_borrow_data()?;
        require!(bytes.len() >= Pool::SPACE, ComfiError::MissingEditHistory);
        Ok(Self::deserialize(&mut &bytes[Pool::HISTORY_OFFSET..])?)
    }

    pub(crate) fn current(&self, terms:&ProposalTerms) -> bool {
        self.versions.iter().enumerate().all(|(bit,v)| terms.config_mask & (1 << bit) == 0 || *v <= terms.base_cycle)
    }

    fn store(&self, pool: &AccountInfo) -> Result<()> {
        let mut bytes = pool.try_borrow_mut_data()?;
        require!(bytes.len() >= Pool::SPACE, ComfiError::MissingEditHistory);
        Ok(self.serialize(&mut &mut bytes[Pool::HISTORY_OFFSET..Pool::SPACE])?)
    }

    pub(crate) fn set_floor(pool: &AccountInfo, first: u64) -> Result<()> {
        let mut history = Self::load(pool)?;
        history.first_unresolved = first;
        history.store(pool)
    }
}

// Bit order is part of the wire format. Derive both the mask and the patch
// from the same list. A vote for an unchanged value never writes that field.
const FINANCIAL: u16 = (1 << 2) | (1 << 9) | (1 << 10);
macro_rules! configuration {
    ($($bit:literal => $field:ident, $pending:ident;)+) => {
        fn changed_fields(pool: &Pool, action: ProposalAction) -> Result<u16> {
            let ProposalAction::ConfigurationModification { $($field,)+ } = action else {
                return err!(ComfiError::WrongProposalAction);
            };
            Ok(0 $(| (u16::from($field != pool.$field) << $bit))+)
        }

        /// Returns false on a verified conflict or invalid merged rules.
        /// The caller retires a stale vote without stalling the scan.
        pub(crate) fn stage_configuration(pool: &mut Account<Pool>, proposal: &mut Proposal) -> Result<bool> {
            let ProposalAction::ConfigurationModification { $(mut $field,)+ } = proposal.action else {
                return err!(ComfiError::WrongProposalAction);
            };
            let mut history = EditHistory::load(&pool.to_account_info())?;
            let mask = proposal.terms.config_mask;
            if mask == 0 || proposal.terms.base_cycle > pool.current_cycle {
                return Ok(false);
            }
            let version = pool.current_cycle.checked_add(1).ok_or(ComfiError::MathOverflow)?;
            $(
                if mask & (1 << $bit) == 0 {
                    $field = if pool.has_pending_config { pool.$pending } else { pool.$field };
                } else if history.versions[$bit] > proposal.terms.base_cycle {
                    return Ok(false);
                } else {
                    history.versions[$bit] = version;
                }
            )+
            let merged = ProposalAction::ConfigurationModification { $($field,)+ };
            if merged.validate_configuration().is_err() {
                return Ok(false);
            }
            history.store(&pool.to_account_info())?;
            $(pool.$pending = $field;)+
            pool.has_pending_config = true;
            proposal.state = ProposalState::Executed;
            Ok(true)
        }
    };
}
configuration! {
    0 => vote_threshold, pending_vote_threshold;
    1 => cycle_duration_seconds, pending_cycle_duration_seconds;
    2 => member_obligation_amount, pending_member_obligation_amount;
    3 => spender_limit_deadline_cycles, pending_spender_limit_deadline_cycles;
    4 => withdrawal_deadline_cycles, pending_withdrawal_deadline_cycles;
    5 => config_modification_deadline_cycles, pending_config_modification_deadline_cycles;
    6 => spender_limit_execution_mode, pending_spender_limit_execution_mode;
    7 => withdrawal_execution_mode, pending_withdrawal_execution_mode;
    8 => config_modification_execution_mode, pending_config_modification_execution_mode;
    9 => rebate_rate, pending_rebate_rate;
    10 => rebate_cap, pending_rebate_cap;
}

fn conflicts(earlier: &Proposal, later: &Proposal) -> bool {
    use ProposalAction::*;
    match (earlier.action, later.action) {
        (ConfigurationModification { .. }, ConfigurationModification { .. }) => {
            earlier.terms.config_mask & later.terms.config_mask != 0
        }
        (
            AdmitMember {
                candidate_wallet: a,
                ..
            },
            AdmitMember {
                candidate_wallet: b,
                ..
            },
        ) => a == b,
        (EvictMember { member: a }, EvictMember { member: b }) => a == b,
        (a, b) => installation(a).is_some() && installation(a) == installation(b),
    }
}

fn installation(action: ProposalAction) -> Option<Pubkey> {
    match action {
        ProposalAction::InstallAutomation { installation, .. }
        | ProposalAction::ConfigureAutomation { installation, .. }
        | ProposalAction::UninstallAutomation { installation } => Some(installation),
        _ => None,
    }
}

/// Outside the sorted rollover pass, prove no earlier unresolved edit can
/// win. Strip the proof prefix before forwarding any provider accounts.
/// Long prefixes can always fall back to the bounded rollover path.
pub(crate) fn standalone<'a, 'info>(
    pool: &Account<Pool>,
    proposal: &Proposal,
    accounts: &'a [AccountInfo<'info>],
) -> Result<&'a [AccountInfo<'info>]> {
    require!(
        proposal.terms.group != MergeGroup::Budget,
        ComfiError::CollectiveBudgetRequired
    );
    if matches!(
        proposal.action,
        ProposalAction::InvokeAutomation { .. } | ProposalAction::ClosePool
    ) {
        return Ok(accounts);
    }
    let first = EditHistory::load(&pool.to_account_info())?.first_unresolved;
    let count = proposal
        .id
        .checked_sub(first)
        .ok_or(ComfiError::InvalidRolloverProposal)?;
    let count = usize::try_from(count).map_err(|_| ComfiError::MathOverflow)?;
    require!(accounts.len() >= count, ComfiError::EarlierProposalRequired);
    let (proof, extras) = accounts.split_at(count);
    for (expected, info) in (first..proposal.id).zip(proof) {
        require_keys_eq!(*info.owner, crate::ID, ComfiError::InvalidRolloverProposal);
        let earlier = Proposal::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        earlier.verify_address(info.key)?;
        require!(
            earlier.pool == pool.key() && earlier.id == expected,
            ComfiError::InvalidRolloverProposal
        );
        if matches!(
            earlier.state,
            ProposalState::Queued | ProposalState::Open | ProposalState::Executable
        ) && conflicts(&earlier, proposal)
        {
            return err!(ComfiError::EarlierProposalRequired);
        }
    }
    Ok(extras)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ExecutionMode::OnDeadline;
    use crate::ProposalAction::*;

    fn info(key: Pubkey, size: usize) -> AccountInfo<'static> {
        AccountInfo::new(
            Box::leak(Box::new(key)),
            false,
            true,
            Box::leak(Box::new(1)),
            Box::leak(vec![0; size].into_boxed_slice()),
            &crate::ID,
            false,
        )
    }

    fn pool() -> Result<Account<'static, Pool>> {
        let mut pool = Account::<Pool>::try_from_unchecked(Box::leak(Box::new(info(
            Pubkey::new_unique(),
            Pool::SPACE,
        ))))?;
        pool.current_cycle = 7;
        pool.vote_threshold = 5001;
        pool.cycle_duration_seconds = 90;
        pool.member_obligation_amount = 10;
        pool.spender_limit_deadline_cycles = 1;
        pool.withdrawal_deadline_cycles = 1;
        pool.config_modification_deadline_cycles = 1;
        Ok(pool)
    }

    fn config(
        vote_threshold: u32,
        cycle_duration_seconds: i64,
        member_obligation_amount: u64,
        rebate_rate: u64,
        rebate_cap: u64,
    ) -> ProposalAction {
        ConfigurationModification {
            vote_threshold,
            cycle_duration_seconds,
            member_obligation_amount,
            spender_limit_deadline_cycles: 1,
            withdrawal_deadline_cycles: 1,
            config_modification_deadline_cycles: 1,
            spender_limit_execution_mode: OnDeadline,
            withdrawal_execution_mode: OnDeadline,
            config_modification_execution_mode: OnDeadline,
            rebate_rate,
            rebate_cap,
        }
    }

    fn proposal(pool: &Account<Pool>, id: u64, action: ProposalAction) -> Result<Proposal> {
        let mut value = Proposal::try_deserialize_unchecked(&mut &vec![0; Proposal::SPACE][..])?;
        value.pool = pool.key();
        value.id = id;
        value.action = action;
        value.state = ProposalState::Executable;
        value.terms = ProposalTerms::bind(pool, action, ExecutionPolicy::defaults(action), 0)?;
        Ok(value)
    }

    #[test]
    fn blocking_is_bounded_and_reserved_for_nonfinancial_config() -> Result<()> {
        let pool = pool()?;
        let independent = config(6667, 90, 10, 0, 0);
        let blocking = ExecutionPolicy {
            blocking: true,
            ..Default::default()
        };
        let terms = ProposalTerms::bind(&pool, independent, blocking, 0)?;
        assert_eq!(terms.group, MergeGroup::Independent);
        assert_eq!(terms.execution_deadline(100)?, 11_800);
        assert_eq!(
            terms.execution_deadline(-1).unwrap_err(),
            ComfiError::InvalidExecutionPolicy.into()
        );
        assert_eq!(
            terms.execution_deadline(i64::MAX).unwrap_err(),
            ComfiError::MathOverflow.into()
        );
        let request = ApproveWithdrawal {
            request: Pubkey::new_unique(),
        };
        assert_eq!(ExecutionPolicy::defaults(request).repropose_after, Some(1));
        assert_eq!(ExecutionPolicy::defaults(independent).repropose_after, None);
        for action in [
            request,
            SetSpenderLimit {
                member: Pubkey::new_unique(),
                cap: 1,
            },
            config(6667, 90, 11, 0, 0),
            config(6667, 90, 10, 1, 0),
            config(6667, 90, 10, 0, 1),
        ] {
            let p = proposal(&pool, 0, action)?;
            assert_eq!(p.terms.group, MergeGroup::Budget);
            assert_eq!(p.terms.execution_deadline(100)?, 4600);
            assert_eq!(
                standalone(&pool, &p, &[]).unwrap_err(),
                ComfiError::CollectiveBudgetRequired.into()
            );
            assert_eq!(
                ProposalTerms::bind(&pool, action, blocking, 0).unwrap_err(),
                ComfiError::InvalidExecutionPolicy.into()
            );
        }
        for action in [
            EvictMember {
                member: Pubkey::new_unique(),
            },
            ClosePool,
            InvokeAutomation {
                installation: Pubkey::new_unique(),
                spec_hash: [0; 32],
            },
        ] {
            assert_eq!(
                ProposalTerms::bind(&pool, action, blocking, 0).unwrap_err(),
                ComfiError::InvalidExecutionPolicy.into()
            );
        }
        assert_eq!(
            ProposalTerms::bind(
                &pool,
                independent,
                ExecutionPolicy {
                    defer_cycles: Some(1),
                    ..blocking
                },
                0
            )
            .unwrap_err(),
            ComfiError::InvalidExecutionPolicy.into()
        );
        Ok(())
    }

    #[test]
    fn windows_are_immutable_bounded_and_checked() -> Result<()> {
        let pool = pool()?;
        let action = ConfigureAutomation {
            installation: Pubkey::new_unique(),
            spec_hash: [1; 32],
        };
        let policy = ExecutionPolicy {
            blocking: false,
            defer_cycles: Some(366),
            repropose_after: Some(2),
        };
        let terms = ProposalTerms::bind(&pool, action, policy, 9)?;
        assert_eq!(terms.last_eligible_cycle(15)?, 381);
        assert_eq!(
            terms.last_eligible_cycle(u64::MAX).unwrap_err(),
            ComfiError::MathOverflow.into()
        );
        assert_eq!(
            ProposalTerms::bind(&pool, ClosePool, policy, 0).unwrap_err(),
            ComfiError::InvalidExecutionPolicy.into()
        );
        for bad in [0, 367, u16::MAX] {
            for invalid in [
                ExecutionPolicy {
                    defer_cycles: Some(bad),
                    ..policy
                },
                ExecutionPolicy {
                    repropose_after: Some(bad),
                    ..policy
                },
            ] {
                assert_eq!(
                    ProposalTerms::bind(&pool, action, invalid, 0).unwrap_err(),
                    ComfiError::InvalidExecutionPolicy.into()
                );
            }
        }
        let mut p = proposal(&pool, 3, action)?;
        p.terms = terms;
        p.action_binding = Some(Pubkey::new_unique());
        let mut data = vec![];
        p.try_serialize(&mut data)?;
        assert_eq!(data.len() + 4 * 8 + 32, Proposal::SPACE); // empty runtime links and tally cursor
        assert_eq!(Proposal::try_deserialize(&mut &data[..])?.terms, terms);
        Ok(())
    }

    #[test]
    fn stale_edits_do_not_overwrite_disjoint_fields_or_partial_budget_patches() -> Result<()> {
        let mut pool = pool()?;
        let mut first = proposal(&pool, 0, config(6000, 90, 10, 0, 0))?;
        let mut stale = proposal(&pool, 1, config(7000, 90, 15, 0, 0))?;
        let mut disjoint = proposal(&pool, 2, config(5001, 60, 10, 0, 0))?;
        let mut financial = proposal(&pool, 3, config(5001, 90, 20, 3, 4))?;
        assert!(stage_configuration(&mut pool, &mut first)?);
        assert!(!stage_configuration(&mut pool, &mut stale)?);
        assert_eq!(pool.pending_member_obligation_amount, 10);
        assert!(stage_configuration(&mut pool, &mut disjoint)?);
        assert!(stage_configuration(&mut pool, &mut financial)?);
        assert_eq!(
            (
                pool.vote_threshold,
                pool.cycle_duration_seconds,
                pool.member_obligation_amount
            ),
            (5001, 90, 10)
        );
        pool.current_cycle += 1;
        pool.apply_pending_config();
        assert_eq!(
            (
                pool.vote_threshold,
                pool.cycle_duration_seconds,
                pool.member_obligation_amount,
                pool.rebate_rate,
                pool.rebate_cap
            ),
            (6000, 60, 20, 3, 4)
        );
        assert!(!stage_configuration(&mut pool, &mut stale)?);
        assert!(!pool.has_pending_config);
        let mut next = proposal(&pool, 4, config(5001, 60, 20, 3, 4))?;
        assert!(stage_configuration(&mut pool, &mut next)?);
        Ok(())
    }

    #[test]
    fn invalid_or_empty_edits_cannot_replace_valid_rules() -> Result<()> {
        let mut pool = pool()?;
        assert_eq!(
            proposal(&pool, 0, config(5001, 90, 0, 0, 0)).err().unwrap(),
            ComfiError::InvalidAmount.into()
        );
        assert_eq!(
            proposal(&pool, 0, config(5001, 90, 10, 0, 0))
                .err()
                .unwrap(),
            ComfiError::InvalidExecutionPolicy.into()
        );
        let mut edit = proposal(&pool, 0, config(6000, 90, 10, 0, 0))?;
        pool.has_pending_config = true;
        pool.pending_member_obligation_amount = 0;
        assert!(!stage_configuration(&mut pool, &mut edit)?);
        assert_eq!(edit.state, ProposalState::Executable);
        assert_eq!(pool.pending_vote_threshold, 0);
        pool.has_pending_config = false;
        assert!(stage_configuration(&mut pool, &mut edit)?);
        let legacy = info(Pubkey::new_unique(), Pool::HISTORY_OFFSET);
        assert_eq!(
            EditHistory::load(&legacy).err().unwrap(),
            ComfiError::MissingEditHistory.into()
        );
        Ok(())
    }

    #[test]
    fn standalone_cannot_overtake_an_earlier_mixed_edit() -> Result<()> {
        for try_standalone_first in [false, true] {
            let mut pool = pool()?;
            EditHistory::set_floor(&pool.to_account_info(), 4)?;
            let mut mixed = proposal(&pool, 4, config(6000, 90, 20, 0, 0))?;
            let mut later = proposal(&pool, 5, config(7000, 90, 10, 0, 0))?;
            let (key, bump) = Pubkey::find_program_address(
                &[Proposal::SEED, pool.key().as_ref(), &4u64.to_le_bytes()],
                &crate::ID,
            );
            mixed.bump = bump;
            let proof = [info(key, Proposal::SPACE)];
            if try_standalone_first {
                mixed.try_serialize(&mut &mut proof[0].try_borrow_mut_data()?[..])?;
                assert_eq!(
                    standalone(&pool, &later, &proof).unwrap_err(),
                    ComfiError::EarlierProposalRequired.into()
                );
                assert!(!pool.has_pending_config);
            }
            assert!(stage_configuration(&mut pool, &mut mixed)?);
            mixed.try_serialize(&mut &mut proof[0].try_borrow_mut_data()?[..])?;
            assert!(standalone(&pool, &later, &proof)?.is_empty());
            assert!(!stage_configuration(&mut pool, &mut later)?);
            assert_eq!(pool.pending_vote_threshold, 6000);
            assert_eq!(pool.pending_member_obligation_amount, 20);
        }
        Ok(())
    }

    #[test]
    fn standalone_requires_ordered_canonical_evidence_and_allows_disjoint_targets() -> Result<()> {
        let pool = pool()?;
        EditHistory::set_floor(&pool.to_account_info(), 4)?;
        let mut prior = proposal(&pool, 4, config(6000, 90, 10, 0, 0))?;
        let later = proposal(&pool, 5, config(7000, 90, 10, 0, 0))?;
        let (key, bump) = Pubkey::find_program_address(
            &[Proposal::SEED, pool.key().as_ref(), &4u64.to_le_bytes()],
            &crate::ID,
        );
        prior.bump = bump;
        let mut proof = [info(Pubkey::new_unique(), Proposal::SPACE)];
        prior.try_serialize(&mut &mut proof[0].try_borrow_mut_data()?[..])?;
        assert_eq!(
            standalone(&pool, &later, &[]).unwrap_err(),
            ComfiError::EarlierProposalRequired.into()
        );
        assert_eq!(
            standalone(&pool, &later, &proof).unwrap_err(),
            ComfiError::InvalidRolloverProposal.into()
        );
        proof[0] = info(key, Proposal::SPACE);
        prior.try_serialize(&mut &mut proof[0].try_borrow_mut_data()?[..])?;
        assert_eq!(
            standalone(&pool, &later, &proof).unwrap_err(),
            ComfiError::EarlierProposalRequired.into()
        );
        let other = proposal(&pool, 5, config(5001, 120, 10, 0, 0))?;
        assert!(standalone(&pool, &other, &proof)?.is_empty());
        prior.state = ProposalState::Rejected;
        prior.try_serialize(&mut &mut proof[0].try_borrow_mut_data()?[..])?;
        assert!(standalone(&pool, &later, &proof)?.is_empty());
        Ok(())
    }
}
