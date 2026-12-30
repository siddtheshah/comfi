//! One frozen inventory, two bounded passes. Stage evidence first. Only the
//! accepted budget authorizes payment, regardless of the disposition cursor.
use crate::*;
use anchor_spl::token::{Token, TokenAccount};

#[derive(
    AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, PartialEq, Eq, Debug, Default,
)]
pub enum BudgetDecision {
    #[default]
    Staging,
    Accepted,
    Shortfall,
    Conflict,
    Deferred,
    Unavailable,
}

#[account]
#[derive(Default, InitSpace)]
pub struct Budget {
    pub schema: u8,
    pub bump: u8,
    pub pool: Pubkey,
    pub transition: u64,
    pub cycle: u64,
    pub expected: u64,
    pub scanned: u64,
    pub distinct: u64,
    pub first: u64,
    pub end: u64,
    pub requested: u128,
    pub reserved: u64,
    pub paid: u64,
    pub charges: u128,
    pub decision: BudgetDecision,
    pub mask: u16,
    pub invalid: bool,
    pub unavailable: bool,
    pub can_defer: bool,
    pub resolved: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Liability {
    pub schema: u8,
    pub bump: u8,
    pub pool: Pubkey,
    pub index: u64,
    pub transition: u64,
    pub amount: u64,
    pub charge: u64,
    pub request: Pubkey,
    pub beneficiary: Pubkey,
    pub destination: Pubkey,
    pub mint: Pubkey,
    pub paid: bool,
}
impl Liability {
    pub const SPACE: usize = 256;
    pub const SEED: &'static [u8] = b"liability";
}

impl Budget {
    pub const SPACE: usize = 256;
    pub const SEED: &'static [u8] = b"budget";

    fn load<'info>(
        info: &AccountInfo<'info>,
        payer: &Signer<'info>,
        p: &RolloverProgress,
        c: &Control,
    ) -> Result<Self> {
        let seeds = &[Self::SEED, p.pool.as_ref(), &c.transition.to_le_bytes()];
        let (address, bump) = Pubkey::find_program_address(seeds, &crate::ID);
        require!(
            info.key() == address
                && info.is_writable
                && p.budget_expected > 0
                && c.transition == p.execution_transition,
            ComfiError::InvalidRolloverProgress
        );
        if p.phase == RolloverPhase::Budget && p.work_cursor == 0 {
            require!(info.data_is_empty(), ComfiError::InvalidRolloverProgress);
            governance::allocate(
                payer,
                info,
                &[seeds[0], seeds[1], seeds[2], &[bump]],
                Self::SPACE,
            )?;
            return Ok(Self {
                schema: 1,
                bump,
                pool: p.pool,
                transition: c.transition,
                cycle: p.ending_cycle,
                expected: p.budget_expected,
                first: c.liability_tail,
                end: c.liability_tail,
                can_defer: true,
                ..Default::default()
            });
        }
        require_keys_eq!(*info.owner, crate::ID, ComfiError::InvalidRolloverProgress);
        let b = Self::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        require!(
            b.schema == 1
                && b.bump == bump
                && b.pool == p.pool
                && b.cycle == p.ending_cycle
                && b.transition == c.transition
                && b.expected == p.budget_expected
                && (b.decision == BudgetDecision::Staging) == (p.phase == RolloverPhase::Budget),
            ComfiError::InvalidRolloverProgress
        );
        Ok(b)
    }

    fn observe(&mut self, terms: &ProposalTerms) -> Result<()> {
        require!(
            self.decision == BudgetDecision::Staging
                && self.scanned < self.expected
                && terms.group == MergeGroup::Budget
                && terms.runtime.transition == self.transition,
            ComfiError::InvalidRolloverProposal
        );
        let first = terms
            .runtime
            .first_eligible
            .ok_or(ComfiError::InvalidRolloverProposal)?;
        let last = terms.last_eligible_cycle(first)?;
        self.invalid |= self.cycle > last || self.mask & terms.config_mask != 0;
        self.can_defer &= self.cycle < last;
        self.mask |= terms.config_mask;
        self.scanned += 1;
        Ok(())
    }

    fn add(&mut self, amount: u64, funded: u32) -> Result<u64> {
        let index = self.end;
        self.end = index.checked_add(1).ok_or(ComfiError::MathOverflow)?;
        self.distinct = self
            .distinct
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;
        self.requested = self
            .requested
            .checked_add(u128::from(amount))
            .ok_or(ComfiError::MathOverflow)?;
        // Match ADR 0010 rounding per expense, across all ending funded
        // voters including the requester. An unfunded pool fails coverage.
        if funded != 0 {
            self.charges = pool_handlers::expense_benefit_index(self.charges, amount, funded)?;
        }
        Ok(index)
    }

    fn decide(
        &mut self,
        p: &mut RolloverProgress,
        c: &mut Control,
        pool: &mut Pool,
        balance: u64,
    ) -> Result<()> {
        require!(
            self.decision == BudgetDecision::Staging
                && self.expected == p.budget_expected
                && self.expected > 0
                && self.scanned == self.expected
                && self.distinct == p.due_requests
                && self.requested == p.due_amount
                && self.first == c.liability_tail
                && self.end.checked_sub(self.first) == Some(self.distinct)
                && c.reserves_match(pool)
                && p.withdrawals_funded.is_none(),
            ComfiError::IncompleteWithdrawalScan
        );
        self.decision = if self.invalid {
            BudgetDecision::Conflict
        } else if self.requested > u128::from(p.spendable) {
            BudgetDecision::Shortfall
        } else if self.unavailable && self.can_defer {
            BudgetDecision::Deferred
        } else if self.unavailable {
            BudgetDecision::Unavailable
        } else {
            BudgetDecision::Accepted
        };
        // Failed ranges remain as evidence and are never reused.
        c.liability_tail = self.end;
        p.withdrawals_funded = Some(self.decision == BudgetDecision::Accepted);
        if self.decision == BudgetDecision::Accepted {
            let amount =
                u64::try_from(self.requested).map_err(|_| error!(ComfiError::MathOverflow))?;
            let total = pool
                .withdrawal_reserve
                .checked_add(amount)
                .ok_or(ComfiError::MathOverflow)?;
            require!(
                total
                    <= balance
                        .saturating_sub(pool.total_non_conferred_capital)
                        .min(pool.total_conferred_capital),
                ComfiError::WithdrawalReserveProtected
            );
            pool.cumulative_benefit_per_member = pool
                .cumulative_benefit_per_member
                .checked_add(self.charges)
                .ok_or(ComfiError::MathOverflow)?;
            pool.withdrawal_reserve = total;
            c.outstanding += u128::from(amount); // bounded by checked combined total
            c.benefits = c
                .benefits
                .checked_add(self.charges)
                .ok_or(ComfiError::MathOverflow)?;
            p.withdrawal_reserve = amount;
            p.outstanding_amount = amount;
            p.outstanding_requests = self.distinct;
            // Acceptance commits each distinct request. Neither the result
            // pass nor a later transfer can add another withdrawal unit.
            p.pending_operations = p.pending_operations.checked_add(self.distinct)
                .ok_or(ComfiError::MathOverflow)?;
            self.reserved = amount;
        } else {
            p.failed_requests = self.distinct;
            p.failed_amount = self.requested;
        }
        Ok(())
    }

    #[inline(never)]
    fn stage_payment<'info>(
        &mut self,
        p: &RolloverProgress,
        pool: &Pool,
        vault: &TokenAccount,
        payer: &Signer<'info>,
        proposal: &Proposal,
        key: Pubkey,
        accounts: &'info [AccountInfo<'info>],
    ) -> Result<()> {
        let [info, liability, recipient, requester, provider @ ..] = accounts else {
            return err!(ComfiError::InvalidWithdrawalAccount);
        };
        let mut r = Account::<WithdrawalRequest>::try_from(info)?;
        require!(
            info.is_writable
                && key == info.key()
                && r.pool == p.pool
                && r.id == proposal.terms.target_version
                && r.requires_proposal
                && r.status == WithdrawalStatus::Pending
                && r.amount > 0
                && r.last_due_cycle == Some(p.ending_cycle)
                && r.liability_index.is_none(),
            ComfiError::InvalidWithdrawalAccount
        );
        require_keys_eq!(recipient.key(), r.recipient, ComfiError::RecipientMismatch);
        // A frozen or absent destination is temporary before acceptance.
        // Once accepted, even permanent destination failure cannot release cash.
        if recipient.key() == pool.vault {
            self.invalid = true;
        } else if recipient.data_is_empty() {
            self.unavailable = true;
        } else if *recipient.owner != Token::id() {
            self.invalid = true;
        } else {
            match TokenAccount::try_deserialize(&mut &recipient.try_borrow_data()?[..]) {
                Ok(to) if to.mint == vault.mint => self.unavailable |= to.is_frozen(),
                _ => self.invalid = true,
            }
        }
        if let Some(inst) = r.installation {
            let [program, data] = provider else {
                return err!(ComfiError::InvalidAutomationProgram);
            };
            require_keys_eq!(
                inst,
                requester.key(),
                ComfiError::InvalidAutomationInstallation
            );
            let a = Account::<AutomationInstallation>::try_from(requester)?;
            require_keys_eq!(a.pool, p.pool, ComfiError::InvalidAutomationInstallation);
            self.invalid |= !governance::eligible_provider(&a, inst, r.requester, program, data)?;
        } else {
            require!(
                provider.is_empty() && requester.key() == r.requester,
                ComfiError::InvalidWithdrawalAccount
            );
            require_keys_eq!(
                *requester.owner,
                crate::ID,
                ComfiError::InvalidWithdrawalAccount
            );
            let m = Member::read_at(&requester.try_borrow_data()?, p.ending_cycle)?;
            require_keys_eq!(m.pool, p.pool, ComfiError::InvalidWithdrawalAccount);
            self.invalid |= m.status != MemberStatus::Active
                || !m.is_funded_for_pool(pool)
                || !m.can_request_spend();
        }
        let index = self.add(r.amount, p.funded_members)?;
        let seeds = &[Liability::SEED, p.pool.as_ref(), &index.to_le_bytes()];
        let (address, bump) = Pubkey::find_program_address(seeds, &crate::ID);
        require!(
            liability.key() == address && liability.is_writable && liability.data_is_empty(),
            ComfiError::InvalidWithdrawalAccount
        );
        governance::allocate(
            payer,
            liability,
            &[seeds[0], seeds[1], seeds[2], &[bump]],
            Liability::SPACE,
        )?;
        Liability {
            schema: 1,
            bump,
            pool: p.pool,
            index,
            transition: self.transition,
            amount: r.amount,
            charge: r.amount,
            request: key,
            beneficiary: r.requester,
            destination: r.recipient,
            mint: vault.mint,
            paid: false,
        }
        .try_serialize(&mut &mut liability.try_borrow_mut_data()?[..])?;
        r.liability_index = Some(index);
        r.status = WithdrawalStatus::Outstanding;
        r.exit(&crate::ID)
    }
}

impl RolloverProgress {
    pub(crate) fn freeze_budget(&mut self, p: &mut Proposal, c: &Control) -> Result<bool> {
        if p.terms.group != MergeGroup::Budget
            || p.state != ProposalState::Executable
            || p.executable_after > self.cutoff
            || p.executable_cycle > self.ending_cycle
            || (self.locked && p.terms.runtime.first_eligible.is_none())
        {
            return Ok(false);
        }
        let r = &mut p.terms.runtime;
        require!(
            c.transition > r.transition
                && (r.first_eligible.is_none() || r.disposition == Disposition::Deferred),
            ComfiError::InvalidRolloverProposal
        );
        r.first_eligible.get_or_insert(self.ending_cycle);
        r.transition = c.transition;
        r.expiry = c
            .boundary
            .checked_add(13500)
            .ok_or(ComfiError::MathOverflow)?;
        r.disposition = Disposition::Pending;
        r.reason = ExecutionReason::None;
        self.budget_expected = self
            .budget_expected
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;
        Ok(true)
    }

    #[inline(never)]
    pub(crate) fn budget_item<'info>(
        &mut self,
        pool: &mut Account<'info, Pool>,
        c: &mut Control,
        vault: &Account<'info, TokenAccount>,
        payer: &Signer<'info>,
        proposal: &mut Proposal,
        extras: &'info [AccountInfo<'info>],
    ) -> Result<()> {
        let (info, rest) = extras
            .split_first()
            .ok_or(ComfiError::IncompleteWithdrawalScan)?;
        let mut b = Budget::load(info, payer, self, c)?;
        if proposal.terms.group == MergeGroup::Budget
            && proposal.terms.runtime.transition == c.transition
        {
            let (record, targets) = rest
                .split_first()
                .ok_or(ComfiError::InvalidExecutionReceipt)?;
            let mut receipt = ExecutionReceipt::load(record, proposal, self.ending_cycle)?;
            require!(
                record.is_writable
                    && proposal.state == ProposalState::Executable
                    && proposal.terms.runtime.disposition == Disposition::Pending,
                ComfiError::InvalidExecutionReceipt
            );
            if self.phase == RolloverPhase::Budget {
                b.observe(&proposal.terms)?;
                b.unavailable |= self.locked;
                match proposal.action {
                    ProposalAction::ConfigurationModification { .. } => {
                        require!(targets.is_empty(), ComfiError::ProposalTargetMismatch);
                        let terms = &proposal.terms;
                        // Each validated field is independent. The accumulated mask
                        // excludes overlap and the staged history excludes stale writes.
                        b.invalid |= terms.config_mask == 0
                            || terms.base_cycle > self.ending_cycle
                            || !terms::EditHistory::load(&pool.to_account_info())?.current(terms)
                            || proposal.action.validate_configuration().is_err();
                    }
                    ProposalAction::SetSpenderLimit { member, .. } => {
                        b.invalid |= !governance::rollover_limit(
                            pool, proposal, member, payer, targets, true,
                        )?;
                    }
                    ProposalAction::ApproveWithdrawal { request } => {
                        b.stage_payment(self, pool, vault, payer, proposal, request, targets)?
                    }
                    _ => return err!(ComfiError::WrongProposalAction),
                }
            } else {
                self.resolve_budget(pool, &b, proposal, targets)?;
                receipt.snapshot(proposal);
                receipt.try_serialize(&mut &mut record.try_borrow_mut_data()?[..])?;
                b.resolved = b.resolved.checked_add(1).ok_or(ComfiError::MathOverflow)?;
            }
        } else {
            require!(rest.is_empty(), ComfiError::InvalidRolloverProposal);
        }
        if self.work_cursor.checked_add(1) == Some(self.unresolved_count) {
            require_keys_eq!(vault.owner, self.pool, ComfiError::InvalidVault);
            if self.phase == RolloverPhase::Budget {
                b.decide(self, c, pool, vault.amount)?;
            } else {
                require!(
                    b.resolved == b.expected,
                    ComfiError::IncompleteWithdrawalScan
                );
            }
        }
        b.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])
    }

    fn resolve_budget<'info>(
        &mut self,
        pool: &mut Account<'info, Pool>,
        b: &Budget,
        p: &mut Proposal,
        targets: &'info [AccountInfo<'info>],
    ) -> Result<()> {
        use BudgetDecision::*;
        let deferred = b.decision == Deferred;
        if let ProposalAction::ApproveWithdrawal { request } = p.action {
            if !deferred {
                pool.pending_approvals = pool
                    .pending_approvals
                    .checked_sub(1)
                    .ok_or(ComfiError::InvalidRolloverProgress)?;
            }
            if b.decision != Accepted {
                let [info] = targets else {
                    return err!(ComfiError::InvalidWithdrawalAccount);
                };
                let mut r = Account::<WithdrawalRequest>::try_from(info)?;
                require!(
                    info.key() == request
                        && info.is_writable
                        && r.pool == self.pool
                        && r.status == WithdrawalStatus::Outstanding
                        && r.liability_index
                            .is_some_and(|i| (b.first..b.end).contains(&i)),
                    ComfiError::InvalidWithdrawalAccount
                );
                r.liability_index = None;
                // Keep the original vote authoritative across deferrals. An
                // older timelock expiring next cycle must not displace it.
                r.retry_proposal = Some(p.id);
                if deferred {
                    r.status = WithdrawalStatus::Pending;
                } else {
                    r.status = WithdrawalStatus::FundingFailed;
                    r.failure = Some(if b.decision == Shortfall {
                        WithdrawalFailure::Shortfall
                    } else {
                        WithdrawalFailure::BudgetRejected
                    });
                    r.next_payment = self.next_failure.replace(p.id);
                }
                r.exit(&crate::ID)?;
            } else {
                require!(targets.is_empty(), ComfiError::InvalidWithdrawalAccount);
            }
        } else if b.decision == Accepted
            && matches!(p.action, ProposalAction::SetSpenderLimit { .. })
        {
            publish_limit(pool, p, targets)?;
        } else {
            require!(targets.is_empty(), ComfiError::ProposalTargetMismatch);
            if b.decision == Accepted {
                require!(
                    terms::stage_configuration(pool, p)?,
                    ComfiError::InvalidRolloverProgress
                );
            }
        }
        match b.decision {
            Staging => return err!(ComfiError::IncompleteWithdrawalScan),
            Accepted => {
                if !matches!(p.action, ProposalAction::ApproveWithdrawal { .. }) {
                    self.pending_operations = self.pending_operations.checked_add(1)
                        .ok_or(ComfiError::MathOverflow)?;
                }
                p.executed();
            }
            Deferred => p.unavailable(self.ending_cycle, ExecutionReason::Unavailable)?,
            decision => {
                p.failed(
                    self.ending_cycle,
                    match decision {
                        Shortfall => ExecutionReason::Shortfall,
                        Conflict => ExecutionReason::InvalidChange,
                        _ => ExecutionReason::Unavailable,
                    },
                )?;
                if matches!(p.action, ProposalAction::ApproveWithdrawal { .. }) {
                    p.state = ProposalState::FundingFailed;
                }
            }
        }
        Ok(())
    }
}

// Approval was checked during staging. Publishing an accepted limit must
// never depend on provider availability after the decision.
fn publish_limit<'info>(
    pool: &Account<'info, Pool>,
    proposal: &mut Proposal,
    targets: &'info [AccountInfo<'info>],
) -> Result<()> {
    let ProposalAction::SetSpenderLimit { member, .. } = proposal.action else {
        return err!(ComfiError::WrongProposalAction);
    };
    let next = pool
        .current_cycle
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;
    let (info, rest) = targets.split_last().ok_or(ComfiError::InvalidSpendCycle)?;
    let (address, bump) = Pubkey::find_program_address(
        &[
            b"cycle",
            pool.key().as_ref(),
            member.as_ref(),
            &next.to_le_bytes(),
        ],
        &crate::ID,
    );
    let mut cycle = Account::<SpenderCycle>::try_from(info)?;
    require!(
        info.key() == address
            && info.is_writable
            && cycle.pool == pool.key()
            && cycle.member == member
            && cycle.cycle == next
            && cycle.bump == bump
            && cycle.spent == 0
            && cycle.cap == 0,
        ComfiError::InvalidSpendCycle
    );
    if proposal.action_binding.is_none() {
        let [target] = rest else {
            return err!(ComfiError::ProposalTargetMismatch);
        };
        require!(
            target.key() == member && target.is_writable && *target.owner == crate::ID,
            ComfiError::ProposalTargetMismatch
        );
        let mut m = Member::read_at(&target.try_borrow_data()?, next)?;
        if m.role == MemberRole::Member {
            m.role = MemberRole::Spender;
            m.stage(target, next)?;
        }
    } else {
        require!(rest.is_empty(), ComfiError::ProposalTargetMismatch);
    }
    pool_handlers::apply_spender_limit(pool.key(), next, proposal, member, &mut cycle, bump)?;
    cycle.exit(&crate::ID)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(size: usize) -> &'static AccountInfo<'static> {
        Box::leak(Box::new(AccountInfo::new(
            Box::leak(Box::new(Pubkey::new_unique())),
            true,
            true,
            Box::leak(Box::new(1)),
            Box::leak(vec![0; size].into_boxed_slice()),
            &crate::ID,
            false,
        )))
    }

    fn fixture(cash: u64) -> Result<(Account<'static, Pool>, Control, RolloverProgress, Budget)> {
        let mut pool = Account::<Pool>::try_from_unchecked(account(Pool::SPACE))?;
        pool.current_cycle = 8;
        pool.funded_member_count = 3;
        pool.total_conferred_capital = cash + 20;
        pool.total_non_conferred_capital = 50;
        pool.withdrawal_reserve = 20;
        pool.pending_member_obligation_amount = 1_000;
        pool.has_pending_config = true;
        let c = Control {
            transition: 4,
            liability_tail: 2,
            outstanding: 20,
            ..Default::default()
        };
        let mut p = RolloverProgress {
            unresolved_count: 3,
            ..Default::default()
        };
        p.begin_or_resume(pool.key(), &pool, cash + 70, 100)?;
        let b = Budget {
            schema: 1,
            pool: pool.key(),
            cycle: 8,
            transition: 4,
            can_defer: true,
            expected: 3,
            first: 2,
            end: 2,
            ..Default::default()
        };
        Ok((pool, c, p, b))
    }

    fn proposal(pool: &Account<Pool>, id: u64, defer: Option<u16>) -> Result<Proposal> {
        let mut q = Proposal::try_deserialize_unchecked(&mut &vec![0; Proposal::SPACE][..])?;
        q.pool = pool.key();
        q.id = id;
        q.action = if id == 2 {
            ProposalAction::SetSpenderLimit {
                member: Pubkey::new_unique(),
                cap: u64::MAX,
            }
        } else {
            ProposalAction::ApproveWithdrawal {
                request: Pubkey::new_unique(),
            }
        };
        q.state = ProposalState::Executable;
        q.terms = ProposalTerms::bind(
            pool,
            q.action,
            ExecutionPolicy {
                defer_cycles: defer,
                ..Default::default()
            },
            0,
        )?;
        Ok(q)
    }

    #[test]
    fn exact_cash_accepts_once_after_resume_and_one_less_fails_every_edit() -> Result<()> {
        assert!(
            8 + Budget::INIT_SPACE <= Budget::SPACE
                && 8 + Liability::INIT_SPACE <= Liability::SPACE
        );
        for cash in [109, 110] {
            let (mut pool, mut c, mut p, mut b) = fixture(cash)?;
            let mut due = Vec::new();
            for i in 0..3 {
                let mut q = proposal(&pool, i, Some(1))?;
                assert!(p.freeze_budget(&mut q, &c)?);
                due.push(q);
            }
            p.due_amount = 110;
            p.due_requests = 2;
            assert_eq!(p.spendable, cash);
            for (i, q) in due.iter().enumerate() {
                b.observe(&q.terms)?;
                if i < 2 {
                    assert_eq!(b.add([60, 50][i], 3)?, 2 + i as u64);
                    // Even the complete cash list is insufficient proof until
                    // the last edit (a future cap) has also been validated.
                    assert_eq!(
                        b.decide(&mut p, &mut c, &mut pool, 1000).unwrap_err(),
                        ComfiError::IncompleteWithdrawalScan.into()
                    );
                    assert_eq!(
                        (
                            pool.withdrawal_reserve,
                            c.outstanding,
                            pool.cumulative_benefit_per_member
                        ),
                        (20, 20, 0)
                    );
                    assert_eq!(
                        p.require_member_phase().unwrap_err(),
                        ComfiError::IncompleteWithdrawalScan.into()
                    );
                    let mut data = vec![0; Budget::SPACE];
                    b.try_serialize(&mut &mut data[..])?;
                    b = Budget::try_deserialize(&mut &data[..])?;
                }
            }
            assert_eq!(
                b.observe(&due[0].terms).unwrap_err(),
                ComfiError::InvalidRolloverProposal.into()
            );
            b.decide(&mut p, &mut c, &mut pool, 1000)?;
            assert_eq!(
                b.decide(&mut p, &mut c, &mut pool, 1000).unwrap_err(),
                ComfiError::IncompleteWithdrawalScan.into()
            );
            assert_eq!(pool.total_conferred_capital, cash + 20);
            assert_eq!(c.liability_tail, 4);
            if cash == 110 {
                assert_eq!(b.decision, BudgetDecision::Accepted);
                assert_eq!(p.pending_operations, 2);
                assert_eq!(
                    (
                        p.outstanding_requests,
                        p.outstanding_amount,
                        b.reserved,
                        b.paid
                    ),
                    (2, 110, 110, 0)
                );
                assert_eq!((pool.withdrawal_reserve, c.outstanding), (130, 130));
                let index = pool_handlers::expense_benefit_index(
                    pool_handlers::expense_benefit_index(0, 60, 3)?,
                    50,
                    3,
                )?;
                assert_eq!(
                    (c.benefits, pool.cumulative_benefit_per_member),
                    (index, index)
                );
                let mut next = RolloverProgress::default();
                pool.current_cycle += 1;
                next.begin_or_resume(pool.key(), &pool, 180, 101)?;
                assert_eq!(next.spendable, 0);
            } else {
                assert_eq!(b.decision, BudgetDecision::Shortfall);
                assert_eq!(
                    (p.failed_requests, p.failed_amount, b.reserved, b.paid),
                    (2, 110, 0, 0)
                );
                assert_eq!(
                    (pool.withdrawal_reserve, c.outstanding, c.benefits),
                    (20, 20, 0)
                );
                p.resolve_budget(&mut pool, &b, &mut due[2], &[])?;
                assert_eq!(due[2].state, ProposalState::Failed);
                assert_eq!(due[2].terms.runtime.reason, ExecutionReason::Shortfall);
            }
        }
        Ok(())
    }

    #[test]
    fn group_conflict_and_temporary_unavailability_are_all_or_none() -> Result<()> {
        for (last, conflict, outcome) in [
            (Some(2), false, BudgetDecision::Deferred),
            (None, false, BudgetDecision::Unavailable),
            (Some(2), true, BudgetDecision::Conflict),
        ] {
            let (mut pool, mut c, mut p, mut b) = fixture(110)?;
            b.unavailable = true;
            let mut edits = Vec::new();
            for (i, d) in [Some(2), Some(2), last].into_iter().enumerate() {
                let mut q = proposal(&pool, i as u64, d)?;
                q.action = ProposalAction::ConfigurationModification {
                    vote_threshold: 5001,
                    cycle_duration_seconds: 90,
                    member_obligation_amount: 1000,
                    spender_limit_deadline_cycles: 1,
                    withdrawal_deadline_cycles: 1,
                    config_modification_deadline_cycles: 1,
                    spender_limit_execution_mode: ExecutionMode::OnDeadline,
                    withdrawal_execution_mode: ExecutionMode::OnDeadline,
                    config_modification_execution_mode: ExecutionMode::OnDeadline,
                    rebate_rate: 2,
                    rebate_cap: 5,
                };
                q.terms.config_mask = [4, 512, if conflict { 4 } else { 1024 }][i];
                assert!(p.freeze_budget(&mut q, &c)?);
                b.observe(&q.terms)?;
                edits.push(q);
            }
            b.decide(&mut p, &mut c, &mut pool, 180)?;
            assert_eq!(b.decision, outcome);
            for q in &mut edits {
                p.resolve_budget(&mut pool, &b, q, &[])?;
                if outcome == BudgetDecision::Deferred {
                    assert_eq!(q.terms.runtime.disposition, Disposition::Deferred);
                    assert_eq!(q.executable_cycle, 9);
                } else {
                    assert_eq!(q.state, ProposalState::Failed);
                }
            }
            assert_eq!(
                (
                    p.pending_operations,
                    pool.pending_rebate_rate,
                    pool.pending_rebate_cap
                ),
                (0, 0, 0)
            );
        }
        Ok(())
    }

    #[test]
    fn cutoff_and_original_deferral_window_cannot_be_reset() -> Result<()> {
        let (pool, mut c, mut p, mut b) = fixture(110)?;
        let mut q = proposal(&pool, 2, Some(1))?;
        q.executable_after = 101;
        assert!(!p.freeze_budget(&mut q, &c)?);
        q.executable_after = 100;
        q.state = ProposalState::Rejected;
        assert!(!p.freeze_budget(&mut q, &c)?);
        q.state = ProposalState::Executable;
        assert!(p.freeze_budget(&mut q, &c)?);
        assert_eq!(
            p.freeze_budget(&mut q, &c).unwrap_err(),
            ComfiError::InvalidRolloverProposal.into()
        );
        q.unavailable(8, ExecutionReason::Unavailable)?;
        assert!(!p.freeze_budget(&mut q, &c)?);
        c.transition += 1;
        p.ending_cycle = 9;
        p.locked = true;
        assert!(p.freeze_budget(&mut q, &c)?);
        b.transition = c.transition;
        b.cycle = 9;
        b.observe(&q.terms)?;
        assert!(!b.can_defer);
        assert_eq!(q.terms.runtime.first_eligible, Some(8));
        b.cycle = 10;
        b.observe(&q.terms)?;
        assert!(b.invalid);
        Ok(())
    }

    #[test]
    fn malformed_evidence_cannot_choose_failure_or_skip_a_limit() -> Result<()> {
        let (mut pool, mut c, mut p, mut b) = fixture(110)?;
        let mut q = proposal(&pool, 2, None)?;
        p.freeze_budget(&mut q, &c)?;
        p.phase = RolloverPhase::Budget;
        p.execution_transition = c.transition;
        let payer = Signer::try_from(account(0))?;
        assert_eq!(
            Budget::load(account(Budget::SPACE), &payer, &p, &c)
                .err()
                .unwrap(),
            ComfiError::InvalidRolloverProgress.into()
        );
        assert_eq!(
            publish_limit(&pool, &mut q, &[]).unwrap_err(),
            ComfiError::InvalidSpendCycle.into()
        );
        b.expected = 1;
        b.observe(&q.terms)?;
        p.due_requests = 1;
        assert_eq!(
            b.decide(&mut p, &mut c, &mut pool, 180).unwrap_err(),
            ComfiError::IncompleteWithdrawalScan.into()
        );
        assert_eq!(b.decision, BudgetDecision::Staging);
        Ok(())
    }
}
