use crate::pool::{
    ExecutionMode, ProposalAction, VotingElectorate, WithdrawalRequest, WithdrawalStatus,
};
use crate::{ComfiError, Pool, Proposal, ProposalState};
use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

#[derive(
    AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, PartialEq, Eq, Debug,
)]
pub enum RolloverPhase {
    #[default]
    Idle,
    Proposals,
    Shortfall,
    Members,
    Completed,
    Payments,
    Outcomes,
    Actions,
    Planning,
    Closure,
    Completion,
    Terminal,
}

#[account]
#[derive(InitSpace, Default)]
pub struct RolloverProgress {
    pub pool: Pubkey,
    pub active: bool,
    pub phase: RolloverPhase,
    pub governance_voters: u32,
    pub closure_voters: u32,
    pub locked: bool,
    /// Frozen input length and compacted output length during the scan.
    pub scan_bound: u64,
    pub retained_count: u64,
    /// Locked or past-window items requiring a later decision.
    pub blocked_count: u64,
    /// Executable proposals whose delay and timelock have elapsed.
    pub ready_count: u64,
    pub ending_cycle: u64,
    pub cutoff: i64,
    pub funded_members: u32,
    pub upper_bound: u64,
    pub spendable: u64,
    pub timelock_seconds: i64,
    pub execution_delay: u64,
    pub next_unindexed: u64,
    pub unresolved_count: u64,
    pub last_completed_cycle: Option<u64>,
    pub last_rebate_paid: u64,
    pub rebate_rate: u64,
    pub rebate_cap: u64,
    /// Committed work in the active rollover. Cleared on completion.
    pub pending_operations: u64,
    /// Paired with last_completed_cycle, preserved while the next cycle rolls.
    pub last_completed_operations: u64,
    pub scan_cursor: u64,
    pub due_requests: u64,
    pub due_amount: u128,
    pub delayed_approvals: u64,
    pub invalid_approvals: u64,
    /// Funded amount net of verified failures. Pool.withdrawal_reserve tracks the unpaid balance.
    pub withdrawal_reserve: u64,
    pub failed_requests: u64,
    pub failed_amount: u128,
    /// None until coverage is complete. This is a funding check, not a payment.
    pub withdrawals_funded: Option<bool>,
    pub next_payment: Option<u64>,
    pub next_failure: Option<u64>,
    pub planned_operations: Option<u64>,
    pub reserved_rebate: u64,
    pub work_cursor: u64,
    pub plan_next: Option<Pubkey>,
    pub plan_active: u32,
    pub plan_funded: u32,
    pub voted_close: bool,
    pub planned_close: bool,
    /// Full successor pool, including fixed extension bytes. Empty before staging and after publication.
    #[max_len(1024)]
    pub staged_pool: Vec<u8>,
    /// Checkpoint totals for committed request/proposal receipts. These
    /// effects survive even if the provisional pool is never published.
    pub paid_requests: u64,
    pub paid_amount: u64,
    pub committed_automations: u64,
}

impl RolloverProgress {
    pub const SEED: &'static [u8] = b"rollover";

    /// Gross atomic USDC before funding checks. This never authorizes a transfer.
    pub fn capped_rebate(&self, operations: u64) -> Result<u64> {
        let gross = u128::from(self.rebate_rate)
            .checked_mul(u128::from(operations))
            .ok_or(ComfiError::MathOverflow)?;
        u64::try_from(gross.min(u128::from(self.rebate_cap)))
            .map_err(|_| error!(ComfiError::MathOverflow))
    }

    /// Estimate only. Do not count a reservation as spendable rebate budget,
    /// even if the corresponding transfer has not been submitted yet.
    pub fn fundable_rebate(&self, operations: u64) -> Result<u64> {
        require!(
            matches!(
                self.phase,
                RolloverPhase::Members | RolloverPhase::Completed
            ) && self.withdrawals_funded.is_some(),
            ComfiError::IncompleteWithdrawalScan
        );
        let remaining = self
            .spendable
            .checked_sub(self.withdrawal_reserve)
            .ok_or(ComfiError::InvalidRolloverProgress)?;
        let gross = self.capped_rebate(operations)?;
        Ok(if gross <= remaining { gross } else { 0 })
    }

    /// Preview (rebate, post-expense benefit index) before the first member
    /// update. This neither reserves funds nor authorizes a transfer.
    pub fn preview_rebate_benefit(&self, pool: &Pool, operations: u64) -> Result<(u64, u128)> {
        self.require_member_phase()?;
        require!(
            pool.current_cycle == self.ending_cycle
                && pool.rollover_cursor.is_none()
                && pool.funded_member_count == self.funded_members
                && pool.withdrawal_reserve == 0
                && self.next_payment.is_none(),
            ComfiError::InvalidRolloverProgress
        );
        let rebate = self.fundable_rebate(operations)?;
        let index = crate::pool::pool_handlers::expense_benefit_index(
            pool.cumulative_benefit_per_member,
            rebate,
            self.funded_members,
        )?;
        Ok((rebate, index))
    }

    fn bind(&mut self, pool: Pubkey) -> Result<()> {
        if self.pool == Pubkey::default() {
            self.pool = pool;
        }
        require_keys_eq!(self.pool, pool, ComfiError::InvalidRolloverProgress);
        Ok(())
    }

    pub(crate) fn begin_or_resume(
        &mut self,
        key: Pubkey,
        pool: &Pool,
        vault_balance: u64,
        cutoff: i64,
    ) -> Result<()> {
        self.bind(key)?;
        if pool.scanning_withdrawals {
            require!(
                self.active
                    && self.ending_cycle == pool.current_cycle
                    && self.upper_bound == pool.next_proposal_id
                    && pool.rollover_cursor.is_none(),
                ComfiError::InvalidRolloverProgress
            );
            return Ok(());
        }
        if pool.rollover_cursor.is_some() {
            require!(
                self.active && self.ending_cycle.checked_add(1) == Some(pool.current_cycle),
                ComfiError::InvalidRolloverProgress
            );
            return Ok(());
        }
        require!(
            !self.active
                && self
                    .last_completed_cycle
                    .is_none_or(|last| last < pool.current_cycle),
            ComfiError::InvalidRolloverProgress
        );
        require!(
            self.next_unindexed == pool.next_proposal_id,
            ComfiError::IncompleteRolloverInventory
        );
        let voters = pool.voting_electorate();
        self.governance_voters = voters.governance_voters;
        self.closure_voters = voters.closure_voters;
        self.locked = pool.is_locked;
        self.scan_bound = self.unresolved_count;
        self.retained_count = 0;
        self.blocked_count = 0;
        self.ready_count = 0;
        self.phase = if self.scan_bound == 0 {
            RolloverPhase::Members
        } else {
            RolloverPhase::Proposals
        };
        self.scan_cursor = 0;
        self.withdrawal_reserve = 0;
        self.failed_requests = 0;
        self.failed_amount = 0;
        self.due_requests = 0;
        self.paid_requests = 0;
        self.paid_amount = 0;
        self.committed_automations = 0;
        self.next_payment = None;
        self.next_failure = None;
        self.planned_operations = None;
        self.reserved_rebate = 0;
        self.work_cursor = 0;
        self.plan_next = None;
        self.plan_active = 0;
        self.plan_funded = 0;
        self.voted_close = false;
        self.planned_close = false;
        self.due_amount = 0;
        self.delayed_approvals = 0;
        self.invalid_approvals = 0;
        self.withdrawals_funded = (self.unresolved_count == 0).then_some(true);
        self.active = true;
        self.ending_cycle = pool.current_cycle;
        self.cutoff = cutoff;
        self.rebate_rate = pool.rebate_rate;
        self.rebate_cap = pool.rebate_cap;
        self.funded_members = pool.funded_member_count;
        self.upper_bound = pool.next_proposal_id;
        self.timelock_seconds = pool.timelock_seconds;
        self.execution_delay = pool.proposal_execution_delay_cycles;
        // Escrow is already part of non-conferred capital. No additional fixed
        // liabilities currently sit inside the open pool's conferred balance.
        self.spendable = if self.funded_members == 0 {
            0
        } else {
            vault_balance
                .saturating_sub(pool.total_non_conferred_capital)
                .min(pool.total_conferred_capital)
        };
        Ok(())
    }

    pub(crate) fn require_member_phase(&self) -> Result<()> {
        require!(
            self.active
                && self.phase == RolloverPhase::Members
                && self.scan_cursor == self.scan_bound
                && self.withdrawals_funded.is_some(),
            ComfiError::IncompleteWithdrawalScan
        );
        Ok(())
    }

    pub(crate) fn finish_member_batch(&mut self, pool: &Pool, members: u64) -> Result<()> {
        require!(self.active, ComfiError::InvalidRolloverProgress);
        let operations = self
            .pending_operations
            .checked_add(members)
            .ok_or(ComfiError::MathOverflow)?;
        self.pending_operations = operations;
        if pool.rollover_cursor.is_none() {
            self.members_done(pool)?;
        }
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct RolloverInventory {
    pub pool: Pubkey,
    pub page: u64,
    #[max_len(64)]
    pub ids: Vec<u64>,
}

impl RolloverInventory {
    pub const CAPACITY: u64 = 64;
}

#[derive(Accounts)]
#[instruction(page: u64)]
pub struct IndexRolloverProposals<'info> {
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub cranker: Signer<'info>,
    #[account(
        init_if_needed, payer = cranker,
        space = 8 + RolloverProgress::INIT_SPACE,
        seeds = [RolloverProgress::SEED, pool.key().as_ref()], bump
    )]
    pub progress: Box<Account<'info, RolloverProgress>>,
    #[account(mut, has_one = pool, seeds = [crate::Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, crate::Control>>,
    #[account(
        init_if_needed, payer = cranker,
        space = 8 + RolloverInventory::INIT_SPACE,
        seeds = [b"rollover-inventory", pool.key().as_ref(), &page.to_le_bytes()], bump
    )]
    pub inventory: Box<Account<'info, RolloverInventory>>,
    pub system_program: Program<'info, System>,
}

// Permissionless discovery never changes a proposal or authorizes a payment.
// Revisit the stored IDs against live proposal state before settlement.
pub(crate) fn index_batch(ctx: Context<IndexRolloverProposals>, page: u64) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    let progress = &mut ctx.accounts.progress;
    progress.bind(pool.key())?;
    pool.ensure_idle()?;
    require!(!progress.active && ctx.accounts.control.schema == 1
        && ctx.accounts.control.owner == crate::TransitionOwner::Open,
        ComfiError::InvalidRolloverProgress);
    let bound = pool.next_proposal_id;
    let inventory = &mut ctx.accounts.inventory;
    let capacity = RolloverInventory::CAPACITY;
    require!(
        !ctx.remaining_accounts.is_empty()
            && page == progress.unresolved_count / capacity
            && inventory.ids.len() as u64 >= progress.unresolved_count % capacity,
        ComfiError::InvalidRolloverProgress
    );
    if inventory.pool == Pubkey::default() {
        inventory.pool = pool.key();
        inventory.page = page;
    }
    require!(
        inventory.pool == pool.key() && inventory.page == page,
        ComfiError::InvalidRolloverProgress
    );
    // Compaction leaves unused suffixes in reusable pages.
    inventory
        .ids
        .truncate((progress.unresolved_count % capacity) as usize);
    for info in ctx.remaining_accounts {
        require_keys_eq!(*info.owner, crate::ID, ComfiError::InvalidRolloverProposal);
        let proposal = Proposal::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        require!(
            proposal.pool == pool.key()
                && proposal.id == progress.next_unindexed
                && proposal.id < bound,
            ComfiError::InvalidRolloverProposal
        );
        proposal.verify_address(info.key)?;
        if !matches!(
            proposal.state,
            ProposalState::Executed
                | ProposalState::Rejected
                | ProposalState::FundingFailed
                | ProposalState::PaymentFailed
                | ProposalState::Superseded
        ) {
            require!(
                inventory.ids.len() < capacity as usize,
                ComfiError::InvalidRolloverProgress
            );
            inventory.ids.push(proposal.id);
            progress.unresolved_count = progress
                .unresolved_count
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
        }
        progress.next_unindexed = proposal.id + 1; // id < bound
    }
    Ok(())
}

#[test]
fn rebate_caps_the_widened_product_once() {
    for (rebate_rate, rebate_cap, operations, expected) in [
        (0, 100, 8, 0),
        (5, 0, 8, 0),
        (5, 40, 0, 0),
        (5, 41, 8, 40),
        (5, 40, 8, 40),
        (5, 39, 8, 39),
        (u64::MAX, u64::MAX, u64::MAX, u64::MAX),
        (1 << 63, 123, 2, 123),
    ] {
        let progress = RolloverProgress {
            rebate_rate,
            rebate_cap,
            ..Default::default()
        };
        assert_eq!(progress.capped_rebate(operations).unwrap(), expected);
    }
}

#[derive(Accounts)]
#[instruction(page: u64)]
pub struct ScanRolloverWithdrawals<'info> {
    #[account(mut, has_one = vault)]
    pub pool: Box<Account<'info, Pool>>,
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, has_one = pool, seeds = [RolloverProgress::SEED, pool.key().as_ref()], bump)]
    pub progress: Box<Account<'info, RolloverProgress>>,
    #[account(mut, has_one = pool, seeds = [crate::Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, crate::Control>>,
    #[account(mut, has_one = pool, seeds = [b"rollover-inventory", pool.key().as_ref(), &page.to_le_bytes()], bump)]
    pub inventory: Box<Account<'info, RolloverInventory>>,
    pub cranker: Signer<'info>,
}

impl RolloverProgress {
    fn observe_request(&mut self, request: &mut WithdrawalRequest) -> Result<()> {
        if request.last_due_cycle != Some(self.ending_cycle) {
            self.due_amount = self
                .due_amount
                .checked_add(u128::from(request.amount))
                .ok_or(ComfiError::MathOverflow)?;
            self.due_requests = self
                .due_requests
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
            request.last_due_cycle = Some(self.ending_cycle);
        }
        Ok(())
    }

    fn scan_approval(&mut self, proposal: &mut Proposal, info: &AccountInfo) -> Result<()> {
        let ProposalAction::ApproveWithdrawal { request: expected } = proposal.action else {
            return err!(ComfiError::InvalidRolloverProposal);
        };
        // Proposal creation can reference an arbitrary address. A verified bad
        // reference cannot wedge the scan, but omitting or replacing it must fail.
        require_keys_eq!(expected, *info.key, ComfiError::InvalidWithdrawalAccount);
        let mut request = if info.owner == &crate::ID && info.data_len() == WithdrawalRequest::SPACE
        {
            let data = info.try_borrow_data()?;
            if data.starts_with(WithdrawalRequest::DISCRIMINATOR) {
                Some(WithdrawalRequest::try_deserialize(&mut &data[..])?)
            } else {
                None
            }
        } else {
            None
        };
        let failing = self.phase == RolloverPhase::Shortfall;
        let Some(request) = request.as_mut().filter(|r| {
            r.pool == self.pool
                && r.requires_proposal
                && (r.status == WithdrawalStatus::Pending
                    || (failing
                        && r.status == WithdrawalStatus::FundingFailed
                        && r.last_due_cycle == Some(self.ending_cycle)))
        }) else {
            if !failing {
                proposal.state = ProposalState::Superseded;
                self.invalid_approvals = self
                    .invalid_approvals
                    .checked_add(1)
                    .ok_or(ComfiError::MathOverflow)?;
            }
            return Ok(());
        };
        let key = Pubkey::create_program_address(
            &[
                b"request",
                self.pool.as_ref(),
                &request.id.to_le_bytes(),
                &[request.bump],
            ],
            &crate::ID,
        )
        .map_err(|_| error!(ComfiError::InvalidWithdrawalAccount))?;
        require_keys_eq!(key, expected, ComfiError::InvalidWithdrawalAccount);
        if request.retry_proposal.is_some_and(|id| id != proposal.id) {
            proposal.state = ProposalState::Superseded;
            return Ok(());
        }
        if self.locked { return Ok(()); }
        if proposal.executable_cycle > self.ending_cycle || proposal.executable_after > self.cutoff
        {
            if failing {
                return Ok(());
            }
            self.delayed_approvals = self
                .delayed_approvals
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
            return Ok(());
        }
        require!(info.is_writable, ComfiError::InvalidWithdrawalAccount);
        if failing {
            require!(
                request.last_due_cycle == Some(self.ending_cycle),
                ComfiError::InvalidWithdrawalAccount
            );
            // Retire every due approval but charge the failure once per request.
            if request.status == WithdrawalStatus::Pending {
                request.status = WithdrawalStatus::FundingFailed;
                request.failure = Some(WithdrawalFailure::Shortfall);
                request.next_payment = self.next_failure.replace(proposal.id);
                self.failed_requests = self
                    .failed_requests
                    .checked_add(1)
                    .ok_or(ComfiError::MathOverflow)?;
                self.failed_amount = self
                    .failed_amount
                    .checked_add(u128::from(request.amount))
                    .ok_or(ComfiError::MathOverflow)?;
            }
            proposal.state = ProposalState::FundingFailed;
        } else {
            if request.last_due_cycle == Some(self.ending_cycle) {
                proposal.state = ProposalState::Superseded;
                return Ok(());
            }
            self.observe_request(request)?;
            request.next_payment = self.next_payment.replace(proposal.id);
        }
        request.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])?;
        Ok(())
    }

    fn advance_scan(&mut self) -> Result<()> {
        self.scan_cursor = self
            .scan_cursor
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;
        if self.scan_cursor == self.scan_bound {
            self.unresolved_count = self.retained_count;
            if self.phase == RolloverPhase::Shortfall {
                require!(
                    self.failed_requests == self.due_requests
                        && self.failed_amount == self.due_amount,
                    ComfiError::IncompleteWithdrawalScan
                );
            } else if self.due_amount > u128::from(self.spendable) {
                self.withdrawals_funded = Some(false);
                // Revisit the compacted inventory in order. No member work
                // can start until all failures and duplicates are retired.
                self.next_payment = None;
                self.phase = RolloverPhase::Shortfall;
                self.scan_bound = self.unresolved_count;
                self.scan_cursor = 0;
                self.retained_count = 0;
                self.ready_count = 0;
                self.blocked_count = 0;
                return Ok(());
            } else {
                self.withdrawals_funded = Some(true);
                self.withdrawal_reserve =
                    u64::try_from(self.due_amount).map_err(|_| error!(ComfiError::MathOverflow))?;
            }
            self.phase = if self.withdrawal_reserve > 0 {
                RolloverPhase::Payments
            } else {
                RolloverPhase::Members
            };
        }
        Ok(())
    }
}

pub(crate) fn scan_batch(
    ctx: Context<ScanRolloverWithdrawals>,
    page: u64,
    cursor: u64,
    expected: crate::Checkpoint,
    phase: RolloverPhase,
) -> Result<()> {
    let pool = &mut ctx.accounts.pool;
    let progress = &mut ctx.accounts.progress;
    let inventory = &mut ctx.accounts.inventory;
    let now = Clock::get()?.unix_timestamp;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    require!(
        pool.testing_enabled || now >= pool.next_cycle_start()?,
        ComfiError::CycleNotReady
    );
    require!(
        pool.rollover_cursor.is_none() && pool.current_cycle == expected.cycle,
        ComfiError::InvalidRolloverProgress
    );
    require!(pool.to_account_info().data_len() >= Pool::SPACE, ComfiError::ClosureClaimsMigrationRequired);
    ctx.accounts.control.enter(pool.key(), pool, progress, expected, ctx.accounts.vault.amount, now)?;
    require!(
        progress.phase == phase
            && cursor == progress.scan_cursor
            && inventory.page == page
            && cursor / RolloverInventory::CAPACITY == page,
        ComfiError::InvalidRolloverProgress
    );
    if cursor == 0 {
        pool.pending_approvals = 0;
    }
    pool.scanning_withdrawals = true;
    let mut accounts = ctx.remaining_accounts.iter();
    let target = progress.retained_count / RolloverInventory::CAPACITY;
    // The write cursor never overtakes the read cursor. Only an earlier
    // destination needs a second account. Both cursors stop at page edges.
    let mut earlier = if target < page {
        let info = accounts.next().ok_or(ComfiError::InvalidRolloverProgress)?;
        let key = Pubkey::find_program_address(
            &[
                b"rollover-inventory",
                pool.key().as_ref(),
                &target.to_le_bytes(),
            ],
            &crate::ID,
        )
        .0;
        require!(
            info.is_writable && info.owner == &crate::ID && *info.key == key,
            ComfiError::InvalidRolloverProgress
        );
        let output = RolloverInventory::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        require!(
            output.pool == pool.key() && output.page == target,
            ComfiError::InvalidRolloverProgress
        );
        Some((info, output))
    } else {
        None
    };
    require!(
        !accounts.as_slice().is_empty(),
        ComfiError::InvalidRolloverProgress
    );
    while let Some(info) = accounts.next() {
        let index = progress.scan_cursor;
        require!(
            progress.phase == phase
                && index < progress.scan_bound
                && index / RolloverInventory::CAPACITY == page
                && progress.retained_count / RolloverInventory::CAPACITY == target,
            ComfiError::InvalidRolloverProgress
        );
        let expected = *inventory
            .ids
            .get((index % RolloverInventory::CAPACITY) as usize)
            .ok_or(ComfiError::InvalidRolloverProgress)?;
        let (mut proposal, open) = if phase == RolloverPhase::Shortfall {
            let proposal = read_proposal(info, progress.pool)?;
            require!(
                proposal.id == expected && proposal.id < progress.upper_bound,
                ComfiError::InvalidRolloverProposal
            );
            (proposal, false)
        } else {
            progress.scan_vote(info, expected, &mut accounts)?
        };
        if let ProposalAction::ApproveWithdrawal { request } = proposal.action {
            if open || proposal.state == ProposalState::Executable {
                let account = accounts
                    .next()
                    .ok_or(ComfiError::InvalidWithdrawalAccount)?;
                require_keys_eq!(request, *account.key, ComfiError::InvalidWithdrawalAccount);
                if proposal.state == ProposalState::Executable {
                    progress.scan_approval(&mut proposal, account)?;
                    if matches!(
                        proposal.state,
                        ProposalState::FundingFailed | ProposalState::Superseded
                    ) {
                        proposal.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])?;
                    }
                }
            }
        }
        if !matches!(
            proposal.state,
            ProposalState::Executed
                | ProposalState::Rejected
                | ProposalState::FundingFailed
                | ProposalState::PaymentFailed
                | ProposalState::Superseded
        ) {
            let output = match &mut earlier {
                Some((_, output)) => output,
                None => &mut **inventory,
            };
            if proposal.state == ProposalState::Executable
                && matches!(proposal.action, ProposalAction::ApproveWithdrawal { .. })
            {
                pool.pending_approvals = pool.pending_approvals.checked_add(1).ok_or(ComfiError::MathOverflow)?;
            }
            if progress.retained_count == 0 {
                crate::terms::EditHistory::set_floor(&pool.to_account_info(), proposal.id)?;
            }
            progress.retain(output, &proposal)?;
        }
        progress.advance_scan()?;
    }
    if progress.withdrawals_funded.is_some() && progress.unresolved_count == 0 {
        crate::terms::EditHistory::set_floor(&pool.to_account_info(), progress.upper_bound)?;
    }
    if progress.withdrawals_funded.is_some() {
        // Every still-pending reserved request was included in the new sum.
        // Replace the previous balance rather than charging it twice.
        pool.withdrawal_reserve = progress.withdrawal_reserve;
        progress.start_actions();
    }
    if let Some((info, output)) = earlier {
        output.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])?;
    }
    ctx.accounts.control.checkpoint(pool, progress)
}

fn read_proposal(info: &AccountInfo, pool: Pubkey) -> Result<Proposal> {
    require!(
        info.is_writable && info.owner == &crate::ID,
        ComfiError::InvalidRolloverProposal
    );
    let proposal = Proposal::try_deserialize(&mut &info.try_borrow_data()?[..])?;
    require_keys_eq!(proposal.pool, pool, ComfiError::InvalidRolloverProposal);
    proposal.verify_address(info.key)?;
    Ok(proposal)
}

impl RolloverProgress {
    /// Return the original voting status as it determines which companion
    /// accounts the caller had to supply before the transition.
    pub(crate) fn scan_vote<'info>(
        &mut self,
        info: &AccountInfo<'info>,
        expected: u64,
        accounts: &mut std::slice::Iter<'_, AccountInfo<'info>>,
    ) -> Result<(Proposal, bool)> {
        let mut proposal = read_proposal(info, self.pool)?;
        require!(
            proposal.id == expected && proposal.id < self.upper_bound,
            ComfiError::InvalidRolloverProposal
        );
        let open = matches!(proposal.state, ProposalState::Open | ProposalState::Queued);
        let installation = if open {
            if let Some(key) = proposal.action.governed_installation() {
                let inst = accounts
                    .next()
                    .ok_or(ComfiError::InvalidAutomationInstallation)?;
                require_keys_eq!(*inst.key, key, ComfiError::InvalidAutomationInstallation);
                Some(inst)
            } else {
                None
            }
        } else {
            None
        };
        // A lock can outlast the voting window. Once unlocked, use the
        // saved deadline electorate rather than today's membership.
        let electorate = if open && proposal.deadline_cycle < self.ending_cycle {
            let history = accounts.next().ok_or(ComfiError::InvalidCycleElectorate)?;
            crate::pool::pool_handlers::deadline_electorate(
                self.pool, &proposal, std::slice::from_ref(history),
            )?
        } else {
            Some(VotingElectorate {
                governance_voters: self.governance_voters,
                closure_voters: self.closure_voters,
            })
        };
        if open && self.resolve(&mut proposal, installation, electorate)? {
            proposal.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])?;
            self.pending_operations = self
                .pending_operations
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
        }
        Ok((proposal, open))
    }

    fn retain(&mut self, output: &mut RolloverInventory, proposal: &Proposal) -> Result<()> {
        let slot = (self.retained_count % RolloverInventory::CAPACITY) as usize;
        *output
            .ids
            .get_mut(slot)
            .ok_or(ComfiError::InvalidRolloverProgress)? = proposal.id;
        self.retained_count = self
            .retained_count
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;
        if self.locked && proposal.action != ProposalAction::ClosePool
            || (proposal.state != ProposalState::Executable
                && proposal.deadline_cycle < self.ending_cycle)
        {
            self.blocked_count = self
                .blocked_count
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
        } else if proposal.state == ProposalState::Executable
            && proposal.executable_cycle <= self.ending_cycle
            && proposal.executable_after <= self.cutoff
        {
            self.ready_count = self
                .ready_count
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
        }
        Ok(())
    }

    fn resolve(
        &self,
        proposal: &mut Proposal,
        installation: Option<&AccountInfo>,
        electorate: Option<VotingElectorate>,
    ) -> Result<bool> {
        if self.ending_cycle < proposal.voting_cycle
            || (self.locked && proposal.action != ProposalAction::ClosePool)
        {
            return Ok(false);
        }
        let passed = proposal.is_passed(electorate)?;
        if self.ending_cycle < proposal.deadline_cycle
            && !(proposal.execution_mode == ExecutionMode::ThresholdMet && passed)
        {
            return Ok(false);
        }
        let delay = if let Some(key) = proposal.action.governed_installation() {
            crate::automation::on_finalize_installation_proposal(
                self.pool,
                key,
                proposal.proposer,
                std::slice::from_ref(
                    installation.ok_or(ComfiError::InvalidAutomationInstallation)?,
                ),
            )?
        } else {
            self.timelock_seconds
        };
        if passed {
            proposal.state = ProposalState::Executable;
            proposal.executable_after = self
                .cutoff
                .checked_add(delay)
                .ok_or(ComfiError::MathOverflow)?;
            proposal.executable_cycle = self
                .ending_cycle
                .checked_add(self.execution_delay)
                .ok_or(ComfiError::MathOverflow)?;
        } else {
            proposal.state = ProposalState::Rejected;
        }
        Ok(true)
    }
}

#[test]
fn funding_waits_for_the_last_distinct_request_across_batches() {
    fn request(amount: u64) -> WithdrawalRequest {
        WithdrawalRequest {
            pool: Pubkey::new_unique(),
            id: 0,
            requester: Pubkey::new_unique(),
            recipient: Pubkey::new_unique(),
            amount,
            justification_hash: [0; 32],
            requires_proposal: true,
            status: WithdrawalStatus::Pending,
            bump: 0,
            last_due_cycle: None,
            installation: None,
            next_payment: None,
            retry_proposal: None,
            failure: None,
        }
    }

    for spendable in [100, 110, 112] {
        for (a, b) in [(60, 50), (50, 60)] {
            let mut first = request(a);
            let mut second = request(b);
            let mut progress = RolloverProgress {
                spendable,
                ending_cycle: 7,
                phase: RolloverPhase::Proposals,
                retained_count: 3,
                scan_bound: 3,
                ..Default::default()
            };
            progress.observe_request(&mut first).unwrap();
            progress.advance_scan().unwrap();
            let mut bytes = Vec::new();
            progress.try_serialize(&mut bytes).unwrap();
            let mut progress = RolloverProgress::try_deserialize(&mut &bytes[..]).unwrap();
            progress.observe_request(&mut first).unwrap();
            progress.advance_scan().unwrap();
            assert_eq!(progress.withdrawals_funded, None);
            assert_eq!(progress.due_amount, u128::from(a));
            progress.observe_request(&mut second).unwrap();
            progress.advance_scan().unwrap();
            assert_eq!(progress.due_requests, 2);
            assert_eq!(progress.due_amount, 110);
            assert_eq!(progress.withdrawals_funded, Some(spendable >= 110));
            assert_eq!(
                progress.withdrawal_reserve,
                if spendable >= 110 { 110 } else { 0 }
            );
            assert_eq!(
                progress.spendable - progress.withdrawal_reserve,
                match spendable {
                    100 => 100,
                    110 => 0,
                    _ => 2,
                }
            );
            assert_eq!(
                progress.phase,
                if spendable >= 110 {
                    RolloverPhase::Payments
                } else {
                    RolloverPhase::Shortfall
                }
            );
            assert_eq!(progress.pending_operations, 0);
            assert_eq!(first.status, WithdrawalStatus::Pending);
            assert_eq!(second.status, WithdrawalStatus::Pending);
        }
    }
    let mut progress = RolloverProgress {
        due_amount: u128::MAX,
        ..Default::default()
    };
    let mut next = request(1);
    assert_eq!(
        progress.observe_request(&mut next).unwrap_err(),
        ComfiError::MathOverflow.into()
    );
    assert_eq!(next.last_due_cycle, None);
}

#[test]
fn rebate_cannot_consume_reserved_withdrawals_or_pay_during_shortfall_processing() {
    let mut progress = RolloverProgress {
        phase: RolloverPhase::Shortfall,
        withdrawals_funded: Some(false),
        spendable: 100,
        rebate_rate: 1,
        rebate_cap: 2,
        ..Default::default()
    };
    assert_eq!(
        progress.fundable_rebate(2).unwrap_err(),
        ComfiError::IncompleteWithdrawalScan.into()
    );
    progress.phase = RolloverPhase::Members;
    assert_eq!(progress.fundable_rebate(2).unwrap(), 2);
    progress.withdrawals_funded = Some(true);
    progress.withdrawal_reserve = 110;
    assert_eq!(
        progress.fundable_rebate(2).unwrap_err(),
        ComfiError::InvalidRolloverProgress.into()
    );
    for (spendable, expected) in [(110, 0), (111, 0), (112, 2)] {
        progress.spendable = spendable;
        assert_eq!(progress.fundable_rebate(2).unwrap(), expected);
    }
}

#[test]
fn shortfall_cannot_finish_with_partial_or_duplicate_failures() {
    for (failed_requests, failed_amount) in [(1, 110), (2, 60), (3, 110)] {
        let mut progress = RolloverProgress {
            active: true,
            phase: RolloverPhase::Shortfall,
            scan_bound: 2,
            scan_cursor: 1,
            due_amount: 110,
            due_requests: 2,
            withdrawals_funded: Some(false),
            failed_amount,
            failed_requests,
            ..Default::default()
        };
        assert_eq!(
            progress.advance_scan().unwrap_err(),
            ComfiError::IncompleteWithdrawalScan.into()
        );
        assert_eq!(
            progress.require_member_phase().unwrap_err(),
            ComfiError::IncompleteWithdrawalScan.into()
        );
    }
}

impl RolloverProgress {
    /// Consume exactly the head selected by the scan. All structural checks
    /// must succeed before a genuine eligibility or destination failure can
    /// release funds. CPI and accounting errors roll back the entire attempt.
    #[inline(never)]
    pub(crate) fn pay_next<'info>(
        &mut self,
        pool: &mut Account<'info, Pool>,
        vault: &Account<'info, TokenAccount>,
        accounts: &'info [AccountInfo<'info>],
    ) -> Result<()> {
        use crate::pool::{
            pool_handlers::record_spend_benefit, transfer_from_pool_vault, Member, MemberStatus,
        };
        use anchor_spl::token::Token;

        let [approval, info, requester, destination, token, provider @ ..] = accounts else {
            return err!(ComfiError::IncompleteWithdrawalScan);
        };
        let mut proposal = read_proposal(approval, self.pool)?;
        require!(
            self.next_payment == Some(proposal.id)
                && self.withdrawals_funded == Some(true)
                && proposal.state == ProposalState::Executable
                && proposal.executable_cycle <= self.ending_cycle
                && proposal.executable_after <= self.cutoff
                && !self.locked
                && !pool.is_locked
                && self.funded_members == pool.funded_member_count,
            ComfiError::InvalidRolloverProposal
        );
        require!(
            proposal.action
                == ProposalAction::ApproveWithdrawal {
                    request: info.key()
                }
                && info.is_writable,
            ComfiError::InvalidWithdrawalAccount
        );
        let mut request = Account::<WithdrawalRequest>::try_from(info)?;
        require!(
            request.pool == self.pool
                && request.requires_proposal
                && request.status == WithdrawalStatus::Pending
                && request.last_due_cycle == Some(self.ending_cycle)
                && request.amount > 0,
            ComfiError::InvalidWithdrawalAccount
        );
        require_keys_eq!(
            destination.key(),
            request.recipient,
            ComfiError::RecipientMismatch
        );
        let token_program = Program::<Token>::try_from(token)?;
        require_keys_eq!(vault.owner, self.pool, ComfiError::InvalidVault);
        let reserve = pool.withdrawal_reserve;
        require!(
            reserve <= self.spendable
                && reserve <= pool.total_conferred_capital
                && reserve
                    <= vault
                        .amount
                        .saturating_sub(pool.total_non_conferred_capital),
            ComfiError::WithdrawalReserveProtected
        );
        let amount = request.amount;
        pool.withdrawal_reserve = reserve
            .checked_sub(amount)
            .ok_or(ComfiError::WithdrawalNotReserved)?;

        let mut member = None;
        let eligible = if let Some(key) = request.installation {
            use anchor_lang::solana_program::bpf_loader_upgradeable;
            require_keys_eq!(
                requester.key(),
                key,
                ComfiError::InvalidAutomationInstallation
            );
            let installation = Account::<crate::AutomationInstallation>::try_from(requester)?;
            require_keys_eq!(
                installation.pool,
                self.pool,
                ComfiError::InvalidAutomationInstallation
            );
            let [program, data] = provider else {
                return err!(ComfiError::InvalidAutomationProgram);
            };
            require_keys_eq!(
                program.key(),
                installation.implementation_program,
                ComfiError::InvalidAutomationProgram
            );
            let expected = Pubkey::find_program_address(
                &[program.key.as_ref()],
                &bpf_loader_upgradeable::id(),
            )
            .0;
            require_keys_eq!(data.key(), expected, ComfiError::InvalidAutomationProgram);
            // Legacy immutable programs have no ProgramData. For upgradeable
            // deployments the exact PDA above is mandatory even after revocation.
            let deployment = (program.owner == &bpf_loader_upgradeable::id()).then_some(data);
            installation.usdc_spender(key) == request.requester
                && installation.status == crate::AutomationInstallationStatus::Active
                && program.executable
                && deployment.is_none_or(|pd| {
                    pd.owner == &bpf_loader_upgradeable::id() && !pd.data_is_empty()
                })
                && crate::automation::inspect_program_deployment(program, deployment)?.0
                    == installation.approved_deployment_slot
        } else {
            require!(
                provider.is_empty() && requester.is_writable,
                ComfiError::InvalidWithdrawalAccount
            );
            require_keys_eq!(
                requester.key(),
                request.requester,
                ComfiError::InvalidWithdrawalAccount
            );
            let mut account = Account::<Member>::try_from(requester)?;
            Member::select(&mut account, self.ending_cycle, true)?;
            require_keys_eq!(
                account.pool,
                self.pool,
                ComfiError::InvalidWithdrawalAccount
            );
            let active = account.status == MemberStatus::Active
                && account.is_funded_for_pool(pool)
                && account.can_request_spend();
            member = Some(account);
            active
        };

        // An absent or malformed token account at the exact recorded address
        // is a verified bad destination. Substitution was rejected above.
        let valid_destination =
            if destination.owner == &Token::id() && destination.key() != vault.key() {
                let data = destination.try_borrow_data()?;
                TokenAccount::try_deserialize(&mut &data[..])
                    .is_ok_and(|to| to.mint == vault.mint && !to.is_frozen())
            } else {
                false
            };
        self.next_payment = request.next_payment.take();
        if eligible && valid_destination {
            require!(
                destination.is_writable,
                ComfiError::InvalidWithdrawalAccount
            );
            let to = Account::<TokenAccount>::try_from(destination)?;
            transfer_from_pool_vault(&token_program, vault, &to, pool, amount)?;
            record_spend_benefit(pool, member.as_deref_mut(), amount, true)?;
            if let Some(account) = member {
                account.exit(&crate::ID)?;
            }
            self.pending_operations = self
                .pending_operations
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
            self.paid_requests = self.paid_requests.checked_add(1).ok_or(ComfiError::MathOverflow)?;
            self.paid_amount = self.paid_amount.checked_add(amount).ok_or(ComfiError::MathOverflow)?;
            request.status = WithdrawalStatus::Spent;
            proposal.state = ProposalState::Executed;
        } else {
            self.failed_requests = self
                .failed_requests
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
            self.failed_amount = self
                .failed_amount
                .checked_add(u128::from(amount))
                .ok_or(ComfiError::MathOverflow)?;
            self.withdrawal_reserve = self
                .withdrawal_reserve
                .checked_sub(amount)
                .ok_or(ComfiError::WithdrawalNotReserved)?;
            request.status = WithdrawalStatus::PaymentFailed;
            request.failure = Some(if eligible {
                WithdrawalFailure::InvalidDestination
            } else if request.installation.is_some() {
                WithdrawalFailure::AutomationUnauthorized
            } else {
                WithdrawalFailure::MemberIneligible
            });
            request.next_payment = self.next_failure.replace(proposal.id);
            proposal.state = ProposalState::PaymentFailed;
        }
        pool.pending_approvals = pool.pending_approvals.checked_sub(1).ok_or(ComfiError::InvalidRolloverProgress)?;
        self.ready_count = self
            .ready_count
            .checked_sub(1)
            .ok_or(ComfiError::InvalidRolloverProgress)?;
        require!(
            self.next_payment.is_none() == (pool.withdrawal_reserve == 0),
            ComfiError::IncompleteWithdrawalScan
        );
        if self.next_payment.is_none() {
            self.phase = RolloverPhase::Members;
            self.start_actions();
        }
        request.exit(&crate::ID)?;
        proposal.try_serialize(&mut &mut approval.try_borrow_mut_data()?[..])?;
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, PartialEq, Eq, Debug)]
pub enum WithdrawalFailure {
    Shortfall,
    InvalidDestination,
    MemberIneligible,
    AutomationUnauthorized,
    PoolClosed,
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawalOutcome {
    pub approval: Pubkey,
    pub request: Pubkey,
    pub ending_cycle: u64,
    pub reason: WithdrawalFailure,
    pub successor: Option<Pubkey>,
}

#[derive(Accounts)]
pub struct RecordWithdrawalFailure<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool, seeds = [RolloverProgress::SEED, pool.key().as_ref()], bump)]
    pub progress: Box<Account<'info, RolloverProgress>>,
    #[account(mut, has_one = pool, seeds = [crate::Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, crate::Control>>,
    #[account(has_one = pool, seeds = [Proposal::SEED, pool.key().as_ref(), &approval.id.to_le_bytes()], bump = approval.bump)]
    pub approval: Box<Account<'info, Proposal>>,
    #[account(mut, has_one = pool, seeds = [b"request", pool.key().as_ref(), &request.id.to_le_bytes()], bump = request.bump)]
    pub request: Box<Account<'info, WithdrawalRequest>>,
    #[account(mut)]
    pub cranker: Signer<'info>,
    pub system_program: Program<'info, System>,
    #[account(init, payer = cranker, space = 8 + WithdrawalOutcome::INIT_SPACE,
        seeds = [b"withdrawal-outcome", approval.key().as_ref()], bump)]
    pub outcome: Box<Account<'info, WithdrawalOutcome>>,
    #[account(init, payer = cranker, space = Proposal::SPACE,
        seeds = [Proposal::SEED, pool.key().as_ref(), &pool.next_proposal_id.to_le_bytes()], bump)]
    pub successor: Option<Box<Account<'info, Proposal>>>,
}

// Drain one committed failure at a time after the quorum decision. The same
// instruction records a terminal failure without creating a vote on closure.
pub(crate) fn record_failure(ctx: Context<RecordWithdrawalFailure>, expected: crate::Checkpoint) -> Result<()> {
    let pool = &mut ctx.accounts.pool;
    let progress = &mut ctx.accounts.progress;
    require!(expected.phase == RolloverPhase::Outcomes, ComfiError::InvalidRolloverProgress);
    ctx.accounts.control.enter(pool.key(), pool, progress, expected, 0, Clock::get()?.unix_timestamp)?;
    let published = crate::publication::Published::begin(pool, progress, &mut ctx.accounts.control)?;
    let approval = &ctx.accounts.approval;
    let request = &mut ctx.accounts.request;
    require!(
        progress.active
            && progress.phase == RolloverPhase::Outcomes
            && pool.scanning_withdrawals
            && pool.rollover_cursor.is_none()
            && progress.ending_cycle.checked_add(1) == Some(pool.current_cycle)
            && progress.next_failure == Some(approval.id)
            && ctx.accounts.successor.is_none() == pool.is_closing,
        ComfiError::InvalidRolloverProgress
    );
    require!(
        approval.action
            == ProposalAction::ApproveWithdrawal {
                request: request.key()
            }
            && request.last_due_cycle == Some(progress.ending_cycle)
            && matches!(
                (approval.state, request.status),
                (
                    ProposalState::FundingFailed,
                    WithdrawalStatus::FundingFailed
                ) | (
                    ProposalState::PaymentFailed,
                    WithdrawalStatus::PaymentFailed
                )
            ),
        ComfiError::InvalidWithdrawalAccount
    );
    ctx.accounts.outcome.set_inner(WithdrawalOutcome {
        approval: approval.key(),
        request: request.key(),
        ending_cycle: progress.ending_cycle,
        reason: request
            .failure
            .take()
            .ok_or(ComfiError::InvalidWithdrawalAccount)?,
        successor: ctx.accounts.successor.as_ref().map(|p| p.key()),
    });
    if let Some(successor) = &mut ctx.accounts.successor {
        let bump = ctx
            .bumps
            .successor
            .ok_or(ComfiError::InvalidRolloverProposal)?;
        successor.set_inner(fresh_vote(pool, approval, bump)?);
        request.retry_proposal = Some(successor.id);
        request.status = WithdrawalStatus::Pending;
        pool.next_proposal_id = pool
            .next_proposal_id
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;
    }
    // The payment link was repurposed when this request left the due list.
    progress.next_failure = request.next_payment.take();
    if progress.next_failure.is_none() {
        progress.after_outcomes(pool)?;
    }
    published.finish(pool, progress, &mut ctx.accounts.control, None)?;
    ctx.accounts.control.checkpoint(pool, progress)
}

fn fresh_vote(pool: &Pool, approval: &Proposal, bump: u8) -> Result<Proposal> {
    let action = approval.action;
    let (voting_cycle, deadline_cycle, deadline) = pool.voting_window(
        pool.current_cycle,
        pool.get_proposal_deadline_cycles(&action),
        pool.cycle_started_at,
    )?;
    Ok(Proposal {
        pool: approval.pool,
        id: pool.next_proposal_id,
        proposer: approval.proposer,
        action,
        yes_votes: 0,
        no_votes: 0,
        voting_cycle,
        deadline_cycle,
        executable_cycle: 0,
        deadline,
        executable_after: 0,
        state: ProposalState::Open,
        bump,
        execution_mode: pool.get_proposal_execution_mode(&action),
        vote_threshold: pool.vote_threshold,
        target_is_voter: false,
        action_binding: None,
        terms: approval.terms,
    })
}

#[test]
fn retry_excludes_older_delayed_approvals_and_manual_duplicates() {
    let pool = Pubkey::new_unique();
    let (key, bump) = Pubkey::find_program_address(
        &[b"request", pool.as_ref(), &0u64.to_le_bytes()],
        &crate::ID,
    );
    let request = WithdrawalRequest {
        pool,
        id: 0,
        requester: Pubkey::new_unique(),
        recipient: Pubkey::new_unique(),
        amount: 50,
        justification_hash: [7; 32],
        requires_proposal: true,
        status: WithdrawalStatus::Pending,
        bump,
        last_due_cycle: Some(7),
        installation: None,
        next_payment: None,
        retry_proposal: Some(4),
        failure: None,
    };
    let mut bytes = vec![0; WithdrawalRequest::SPACE];
    request.try_serialize(&mut &mut bytes[..]).unwrap();
    let mut lamports = 1;
    let info = AccountInfo::new(
        &key,
        false,
        true,
        &mut lamports,
        &mut bytes,
        &crate::ID,
        false,
    );
    let mut progress = RolloverProgress {
        pool,
        ending_cycle: 9,
        phase: RolloverPhase::Proposals,
        ..Default::default()
    };
    for id in [2, 5, 4] {
        let mut approval = Proposal {
            pool,
            id,
            proposer: request.requester,
            action: ProposalAction::ApproveWithdrawal { request: key },
            yes_votes: 1,
            no_votes: 0,
            voting_cycle: 8,
            deadline_cycle: 8,
            executable_cycle: 9,
            deadline: 0,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 0,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };
        progress.scan_approval(&mut approval, &info).unwrap();
        if id != 4 {
            assert_eq!(approval.state, ProposalState::Superseded);
            assert_eq!(progress.due_requests, 0);
        }
    }
    assert_eq!(progress.next_payment, Some(4));
    assert_eq!(progress.due_amount, 50);
}
