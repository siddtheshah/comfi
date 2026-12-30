//! Work after withdrawal settlement. Each pass follows a program-owned cursor.
//! No caller-supplied count, price, target or timestamp authorizes a payout.
use crate::{
    pool::{
        pool_handlers::tally_batch, Member, MemberStatus, ProposalAction,
        WithdrawalRequest, WithdrawalStatus,
    },
    ComfiError, Pool, Proposal, ProposalState, RollCycle, RolloverInventory, RolloverPhase,
    RolloverProgress, WithdrawalFailure,
};
use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

impl RolloverProgress {
    pub(crate) fn start_actions(&mut self) {
        if self.phase == RolloverPhase::Members && (self.ready_count != 0 || self.budget_expected != 0) {
            self.phase = RolloverPhase::Actions;
        }
    }

    fn count(&mut self, units: u64) -> Result<()> {
        self.pending_operations = self
            .pending_operations
            .checked_add(units)
            .ok_or(ComfiError::MathOverflow)?;
        Ok(())
    }

    /// Actions and terminal approvals both revisit the compacted, ascending
    /// inventory. The cranker cannot choose which approval takes precedence.
    #[inline(never)]
    pub(crate) fn action<'info>(
        &mut self,
        pool: &mut Account<'info, Pool>,
        payer: &Signer<'info>,
        system: &Program<'info, System>,
        control: &mut crate::Control,
        vault: &Account<'info, TokenAccount>,
        accounts: &'info [AccountInfo<'info>],
    ) -> Result<()> {
        let [page, item, extras @ ..] = accounts else {
            return err!(ComfiError::InvalidRolloverProposal);
        };
        let number = self.work_cursor / RolloverInventory::CAPACITY;
        let expected = Pubkey::find_program_address(
            &[
                b"rollover-inventory",
                self.pool.as_ref(),
                &number.to_le_bytes(),
            ],
            &crate::ID,
        )
        .0;
        require_keys_eq!(expected, *page.key, ComfiError::InvalidRolloverProgress);
        let inventory = Account::<RolloverInventory>::try_from(page)?;
        let mut proposal = Box::new(Account::<Proposal>::try_from(item)?);
        proposal.verify_address(item.key)?;
        require!(
            inventory.pool == self.pool
                && inventory.page == number
                && self.work_cursor < self.unresolved_count
                && inventory
                    .ids
                    .get((self.work_cursor % RolloverInventory::CAPACITY) as usize)
                    == Some(&proposal.id)
                && item.is_writable
                && proposal.pool == self.pool
                && proposal.id < self.upper_bound,
            ComfiError::InvalidRolloverProposal
        );
        let terminal = self.phase == RolloverPhase::Terminal;
        let withdrawal = matches!(proposal.action, ProposalAction::ApproveWithdrawal { .. });
        let provider = proposal.action.is_automation_action();
        if matches!(self.phase, RolloverPhase::Budget | RolloverPhase::BudgetResults) {
            self.budget_item(pool, control, vault, payer, &mut proposal, extras)?;
        } else if self.phase == RolloverPhase::Effects {
            if provider && proposal.terms.runtime.transition == self.execution_transition {
                let [info] = extras else { return err!(ComfiError::InvalidExecutionReceipt); };
                let receipt = crate::ExecutionReceipt::load(info, &proposal, self.ending_cycle)?;
                require!(proposal.terms.runtime.disposition != crate::Disposition::Pending,
                    ComfiError::UnresolvedEffect);
                self.count(receipt.operations)?;
                self.committed_automations = self.committed_automations
                    .checked_add(receipt.operations).ok_or(ComfiError::MathOverflow)?;
                self.ready_count = self.ready_count.checked_sub(1).ok_or(ComfiError::InvalidRolloverProgress)?;
            } else {
                require!(extras.is_empty(), ComfiError::InvalidRolloverProposal);
            }
        } else if terminal && withdrawal && proposal.state == ProposalState::Executable {
            self.retire_approval(pool, &mut proposal, extras)?;
        } else if !terminal && !withdrawal && !provider && proposal.terms.group != crate::MergeGroup::Budget && self.due(&proposal) {
            if proposal.action == ProposalAction::ClosePool {
                require!(extras.is_empty(), ComfiError::InvalidRolloverProposal);
                // Compatibility with legacy actions already counted before
                // migration. New scans normalize these before retention.
                let now = Clock::get()?.unix_timestamp;
                control.legacy_request(pool, &proposal, now)?;
                control.check_attempt(pool, now)?;
                self.count(1)?;
                proposal.state = ProposalState::Executed;
            } else if proposal.terms.group == crate::MergeGroup::Independent {
                let (info, targets) = extras.split_first().ok_or(ComfiError::InvalidExecutionReceipt)?;
                let mut receipt = crate::ExecutionReceipt::load(info, &proposal, self.ending_cycle)?;
                require!(info.is_writable && receipt.transition == self.execution_transition
                    && proposal.terms.runtime.disposition == crate::Disposition::Pending,
                    ComfiError::InvalidExecutionReceipt);
                if Clock::get()?.unix_timestamp >= receipt.expiry {
                    require!(targets.is_empty(), ComfiError::ProposalTargetMismatch);
                    proposal.unavailable(self.ending_cycle, crate::ExecutionReason::WindowElapsed)?;
                } else if crate::governance::rollover_governance(pool, &mut proposal, payer, system, self.cutoff, targets)? {
                    proposal.executed();
                    self.count(1)?;
                } else if proposal.terms.runtime.disposition == crate::Disposition::Pending {
                    proposal.supersede(crate::ExecutionReason::StaleAuthority);
                }
                receipt.snapshot(&proposal);
                receipt.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])?;
            } else {
                return err!(ComfiError::InvalidRolloverProposal);
            }
            self.ready_count = self.ready_count.checked_sub(1).ok_or(ComfiError::InvalidRolloverProgress)?;
        } else {
            require!(extras.is_empty(), ComfiError::InvalidRolloverProposal);
        }
        proposal.exit(&crate::ID)?;
        self.work_cursor += 1;
        if self.work_cursor == self.unresolved_count {
            self.work_cursor = 0;
            if terminal {
                require!(
                    pool.pending_approvals == 0,
                    ComfiError::IncompleteWithdrawalScan
                );
                self.begin_outcomes(pool)?;
            } else if self.phase == RolloverPhase::Actions && self.ready_count != 0 {
                // All local work has passed. Reconcile independently committed
                // provider receipts without forwarding any provider accounts.
                self.phase = RolloverPhase::Effects;
            } else {
                require!(self.ready_count == 0, ComfiError::IncompleteWithdrawalScan);
                self.phase = match self.phase {
                    RolloverPhase::Actions | RolloverPhase::Effects if self.budget_expected > 0 => RolloverPhase::Budget,
                    RolloverPhase::Budget => RolloverPhase::BudgetResults,
                    _ => RolloverPhase::Members,
                };
            }
        }
        Ok(())
    }

    fn due(&self, proposal: &Proposal) -> bool {
        proposal.state == ProposalState::Executable
            && (!self.locked || proposal.action == ProposalAction::ClosePool)
            && proposal.executable_cycle <= self.ending_cycle
            && proposal.executable_after <= self.cutoff
    }

    fn retire_approval<'info>(
        &mut self,
        pool: &mut Pool,
        proposal: &mut Proposal,
        extras: &'info [AccountInfo<'info>],
    ) -> Result<()> {
        let [info] = extras else {
            return err!(ComfiError::InvalidWithdrawalAccount);
        };
        require!(
            info.is_writable
                && proposal.action == ProposalAction::ApproveWithdrawal { request: *info.key },
            ComfiError::InvalidWithdrawalAccount
        );
        let mut request = Account::<WithdrawalRequest>::try_from(info)?;
        require_keys_eq!(
            request.pool,
            self.pool,
            ComfiError::InvalidWithdrawalAccount
        );
        // An older delayed approval may point at an already settled request.
        if request.status == WithdrawalStatus::Pending && request.requires_proposal {
            request.status = WithdrawalStatus::PaymentFailed;
            request.failure = Some(WithdrawalFailure::PoolClosed);
            request.last_due_cycle = Some(self.ending_cycle);
            request.next_payment = self.next_failure.replace(proposal.id);
            proposal.state = ProposalState::PaymentFailed;
            request.exit(&crate::ID)?;
        } else {
            proposal.state = ProposalState::Superseded;
        }
        pool.pending_approvals = pool
            .pending_approvals
            .checked_sub(1)
            .ok_or(ComfiError::InvalidRolloverProgress)?;
        Ok(())
    }

    /// Predict the exact quorum using the same effective configuration and
    /// linked roster as member processing, without publishing any claims.
    pub(crate) fn plan_batch(&mut self, pool: &mut Pool, accounts: &[AccountInfo]) -> Result<()> {
        if self.phase == RolloverPhase::Members {
            self.require_member_phase()?;
            require!(
                self.planned_operations.is_none(),
                ComfiError::InvalidRolloverProgress
            );
            self.phase = RolloverPhase::Planning;
            self.plan_next = pool.head_member;
            pool.scanning_withdrawals = true;
        }
        let obligation = if pool.has_pending_config {
            pool.pending_member_obligation_amount
        } else {
            pool.member_obligation_amount
        };
        require!(
            self.plan_next.is_none() || !accounts.is_empty(),
            ComfiError::IncompleteMemberList
        );
        for info in accounts {
            require!(
                Some(*info.key) == self.plan_next && info.owner == &crate::ID,
                ComfiError::IncompleteMemberList
            );
            let next = self.ending_cycle.checked_add(1).ok_or(ComfiError::MathOverflow)?;
            let mut member = Member::read_at(&info.try_borrow_data()?, next)?;
            require_keys_eq!(member.pool, self.pool, ComfiError::Unauthorized);
            self.plan_next = member.next_member;
            self.work_cursor = self
                .work_cursor
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
            if !matches!(member.status, MemberStatus::Leaving | MemberStatus::Evicted) {
                member.restore_legacy_creator_surplus(pool, *info.key);
                self.plan_active = self
                    .plan_active
                    .checked_add(1)
                    .ok_or(ComfiError::MathOverflow)?;
                if !member.is_paused && obligation > 0 && member.surplus_amount >= obligation {
                    self.plan_funded = self
                        .plan_funded
                        .checked_add(1)
                        .ok_or(ComfiError::MathOverflow)?;
                }
            }
        }
        if self.plan_next.is_some() {
            return Ok(());
        }
        require!(
            self.work_cursor == u64::from(pool.member_count),
            ComfiError::IncompleteMemberList
        );
        let mut predicted = pool.clone();
        predicted.apply_pending_config();
        predicted.member_count = self.plan_active;
        predicted.funded_member_count = self.plan_funded;
        self.planned_close = self.voted_close
            || self.plan_active == 0
            || (!predicted.is_quorum_satisfied()
                && predicted.auto_close_cycles_threshold > 0
                && predicted.locked_consecutive_cycles.saturating_add(1)
                    >= predicted.auto_close_cycles_threshold);
        let tallies = if self.planned_close {
            self.plan_active
        } else {
            0
        };
        let operations = self
            .pending_operations
            .checked_add(self.work_cursor)
            .and_then(|n| n.checked_add(1 + u64::from(tallies)))
            .ok_or(ComfiError::MathOverflow)?;
        self.phase = RolloverPhase::Members;
        self.work_cursor = 0;
        let (rebate, index) = self.preview_rebate_benefit(pool, operations)?;
        self.planned_operations = Some(operations);
        self.reserved_rebate = rebate;
        pool.cumulative_benefit_per_member = index;
        pool.total_conferred_capital = pool
            .total_conferred_capital
            .checked_sub(rebate)
            .ok_or(ComfiError::MathOverflow)?;
        Ok(())
    }

    pub(crate) fn members_done(&mut self, pool: &Pool) -> Result<()> {
        if self.planned_operations.is_some() {
            require!(
                pool.is_closing == self.planned_close
                    && pool.member_count == self.plan_active
                    && pool.funded_member_count == self.plan_funded,
                ComfiError::InvalidRolloverProgress
            );
        }
        if pool.is_closing && pool.pending_approvals != 0 {
            self.phase = RolloverPhase::Terminal;
            return Ok(());
        }
        self.begin_outcomes(pool)
    }

    fn begin_outcomes(&mut self, pool: &Pool) -> Result<()> {
        if self.next_failure.is_some() {
            self.phase = RolloverPhase::Outcomes;
            return Ok(());
        }
        self.after_outcomes_phase(pool)
    }

    pub(crate) fn after_outcomes(&mut self, pool: &mut Pool) -> Result<()> {
        self.after_outcomes_phase(pool)?;
        pool.scanning_withdrawals = self.active;
        Ok(())
    }

    fn after_outcomes_phase(&mut self, pool: &Pool) -> Result<()> {
        if pool.is_closing {
            self.phase = RolloverPhase::Closure;
            self.plan_next = pool.head_member;
            return Ok(());
        }
        self.finish_work(pool)
    }

    fn finish_work(&mut self, pool: &Pool) -> Result<()> {
        self.count(1)?;
        require!(
            self.plan_next.is_none()
                && self.next_payment.is_none()
                && self.next_failure.is_none()
                && self.work_cursor == 0
                && self.ready_count == 0
                && self.scan_cursor == self.scan_bound
                && pool.rollover_cursor.is_none()
                && self
                    .planned_operations
                    .is_none_or(|n| n == self.pending_operations),
            ComfiError::InvalidRolloverProgress
        );
        if self.reserved_rebate == 0 && self.staged_pool.is_empty() {
            self.publish();
        } else {
            self.phase = RolloverPhase::Completion;
        }
        Ok(())
    }

    pub(crate) fn is_successor(&self, pool: &Pool) -> bool {
        self.ending_cycle.checked_add(1) == Some(pool.current_cycle)
            || (pool.testing_enabled && pool.current_cycle > self.ending_cycle)
    }

    pub(crate) fn finish_without_rebate(&mut self, pool: &mut Pool) -> Result<()> {
        require!(
            self.active && self.phase == RolloverPhase::Completion
                && self.reserved_rebate == 0 && self.is_successor(pool)
                && pool.scanning_withdrawals && pool.rollover_cursor.is_none(),
            ComfiError::InvalidRolloverProgress
        );
        self.publish();
        pool.scanning_withdrawals = false;
        Ok(())
    }

    fn publish(&mut self) {
        self.last_completed_operations = self.pending_operations;
        self.last_completed_cycle = Some(self.ending_cycle);
        // Payment is independent. Keep the plan through Published::verify.
        self.last_rebate_paid = 0;
        self.pending_operations = 0;
        self.active = false;
        self.phase = RolloverPhase::Completed;
    }

    #[inline(never)]
    pub(crate) fn finish_batch<'info>(ctx: &mut Context<'info, RollCycle<'info>>) -> Result<()> {
        let progress = &mut ctx.accounts.progress;
        let pool = &mut ctx.accounts.pool;
        let vault = &ctx.accounts.vault;
        require!(
            progress.active
                && pool.scanning_withdrawals
                && pool.rollover_cursor.is_none()
                && progress.pool == pool.key()
                && progress.is_successor(pool),
            ComfiError::InvalidRolloverProgress
        );
        let rebate = progress.reserved_rebate;
        let net = vault
            .amount
            .checked_sub(rebate)
            .filter(|n| *n >= pool.withdrawal_reserve)
            .ok_or(ComfiError::WithdrawalReserveProtected)?;
        match progress.phase {
            RolloverPhase::Terminal => {
                return progress.action(
                    pool,
                    &ctx.accounts.cranker,
                    &ctx.accounts.system_program,
                    &mut ctx.accounts.control,
                    vault,
                    ctx.remaining_accounts,
                )
            }
            RolloverPhase::Closure => {
                require!(
                    pool.is_closing && pool.pending_approvals == 0,
                    ComfiError::PoolNotClosing
                );
                let info = pool.to_account_info();
                progress.plan_next = tally_batch(pool, &info, net, ctx.remaining_accounts)?;
                progress.count(ctx.remaining_accounts.len() as u64)?;
                if progress.plan_next.is_none() {
                    progress.finish_work(pool)?;
                }
            }
            RolloverPhase::Completion if rebate == 0 => {
                require!(ctx.remaining_accounts.is_empty(), ComfiError::InvalidRolloverProgress);
                progress.finish_without_rebate(pool)?;
            }
            RolloverPhase::Completion => {
                let [info] = ctx.remaining_accounts else {
                    return err!(ComfiError::InvalidWithdrawalAccount);
                };
                require_keys_eq!(vault.owner, pool.key(), ComfiError::InvalidVault);
                let payer = &ctx.accounts.cranker;
                let receipt = progress.earn(pool, &mut ctx.accounts.control, payer.key(), vault.mint, vault.amount)?;
                receipt.create(payer, info)?;
            }
            _ => return err!(ComfiError::InvalidRolloverProgress),
        }
        pool.scanning_withdrawals = progress.active;
        Ok(())
    }

    /// Convert the working deduction into a protected liability. Closure
    /// weights already used net capital. Restoring gross and reserving the
    /// same amount keeps that basis stable until the actual token transfer.
    pub(crate) fn earn(
        &mut self, pool: &mut Pool, c: &mut crate::Control, cranker: Pubkey, mint: Pubkey, balance: u64,
    ) -> Result<crate::Rebate> {
        let amount = self.reserved_rebate;
        require!(
            self.active && self.phase == RolloverPhase::Completion && amount > 0
                && self.is_successor(pool) && pool.scanning_withdrawals && pool.rollover_cursor.is_none()
                && c.transition != 0 && c.pool == self.pool && c.phase == self.phase
                && c.operations == self.pending_operations
                && self.planned_operations == Some(self.pending_operations)
                && self.fundable_at_completion()? == amount,
            ComfiError::InvalidRolloverProgress
        );
        let reserve = pool.withdrawal_reserve.checked_add(amount).ok_or(ComfiError::MathOverflow)?;
        require!(
            c.reserves_match(pool)
                && balance.checked_sub(pool.total_non_conferred_capital).is_some_and(|cash| cash >= reserve)
                && pool.total_conferred_capital >= pool.withdrawal_reserve,
            ComfiError::WithdrawalReserveProtected
        );
        pool.total_conferred_capital = pool.total_conferred_capital.checked_add(amount)
            .ok_or(ComfiError::MathOverflow)?;
        pool.withdrawal_reserve = reserve;
        c.rebate_reserve += u128::from(amount); // bounded by checked combined reserve
        self.publish();
        pool.scanning_withdrawals = false;
        Ok(crate::Rebate {
            pool: self.pool, transition: c.transition, cycle: self.ending_cycle,
            cranker, mint, amount, paid: false,
        })
    }

    fn fundable_at_completion(&self) -> Result<u64> {
        let gross = self.capped_rebate(self.pending_operations)?;
        require!(
            self.withdrawal_reserve
                .checked_add(gross)
                .is_some_and(|v| v <= self.spendable),
            ComfiError::WithdrawalReserveProtected
        );
        Ok(gross)
    }
}
