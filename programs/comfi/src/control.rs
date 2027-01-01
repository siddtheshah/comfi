//! Pool flags mirror the control lock for ordinary instructions. Both accounts
//! are updated atomically. The paying signer has no special resume rights.
use crate::{ComfiError, Pool, RolloverPhase, RolloverProgress};
use anchor_lang::prelude::*;

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Default, PartialEq, Eq)]
pub enum TransitionOwner {
    #[default]
    Open,
    Rollover,
    Closure,
}

/// Expected pre-state. Members -> Planning -> Members can revisit the same
/// roster head, so a phase and item address alone are insufficient.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct Checkpoint {
    pub owner: TransitionOwner,
    pub phase: RolloverPhase,
    pub transition: u64,
    pub cycle: u64,
    pub batch: u64,
}

#[account]
#[derive(Default, InitSpace)]
pub struct Control {
    pub schema: u8,
    pub bump: u8,
    pub pool: Pubkey,
    pub owner: TransitionOwner,
    pub phase: RolloverPhase,
    pub transition: u64,
    pub ending_cycle: u64,
    pub boundary: i64,
    pub cutoff: i64,
    pub inventory_bound: u64,
    pub scan_cursor: u64,
    pub work_cursor: u64,
    pub member_cursor: u64,
    pub closure_cursor: u64,
    pub roster_version: u64,
    pub staged_version: u64,
    pub ballot_sequence: u64,
    pub queued_boundary: u64,
    pub recovery_at: i64,
    pub operations: u64,
    pub liability_tail: u64,
    pub liability_cursor: u64,
    pub config_version: u64,
    pub staged_config_version: u64,
    pub quorum_flags: u64,
    pub funded: u64,
    pub contributors: u64,
    pub notice_end: i64,
    pub rebate_rate: u64,
    pub cash: u128,
    pub escrow: u128,
    pub surplus: u128,
    pub outstanding: u128,
    pub benefits: u128,
    pub rebate_reserve: u128,
    pub batch: u64,
    // Appended in the existing zero-filled 512-byte allocation.
    pub audited_transition: u64,
    pub request_cursor: u64,
    pub range_amount: u128,
    pub range_paid: u64,
    pub audited_outstanding: u64,
    pub audited_rebates: u64,
    pub unmatched_receipts: u64,
    pub journal_verified: bool,
}
impl Control {
    pub const SPACE: usize = 512;
    pub const SEED: &'static [u8] = b"control";
    pub(crate) fn reserves_match(&self, pool: &Pool) -> bool {
        self.outstanding.checked_add(self.rebate_reserve)
            == Some(u128::from(pool.withdrawal_reserve))
    }

    pub(crate) fn initialize(&mut self, pool: Pubkey, bump: u8) {
        self.pool = pool;
        self.schema = 1;
        self.bump = bump;
    }

    pub(crate) fn legacy_request(
        &mut self,
        pool: &mut Pool,
        proposal: &crate::Proposal,
        now: i64,
    ) -> Result<()> {
        require!(
            proposal.action == crate::ProposalAction::ClosePool
                && proposal.state == crate::ProposalState::Executable
                && proposal.pool == self.pool,
            ComfiError::InvalidClosureBallot
        );
        if !pool.ballot.won(now) {
            // Pool timelock is immutable. Credit completed cycles and time
            // elapsed since approval instead of restarting notice on retry.
            let w = proposal
                .executable_after
                .checked_sub(pool.timelock_seconds)
                .ok_or(ComfiError::MathOverflow)?;
            require!(
                w > 0
                    && w <= now
                    && pool.timelock_seconds >= 0
                    && pool.effective_cycle_duration() > 0,
                ComfiError::InvalidClosureTiming
            );
            let remaining = proposal.executable_cycle.saturating_sub(pool.current_cycle);
            let seconds = i64::try_from(remaining)
                .map_err(|_| ComfiError::MathOverflow)?
                .checked_mul(pool.effective_cycle_duration())
                .ok_or(ComfiError::MathOverflow)?;
            // Completed cycles were removed above. Credit elapsed seconds
            // only within the current cycle, never those cycles again.
            let cycle_end = w
                .max(pool.cycle_started_at)
                .checked_add(seconds)
                .ok_or(ComfiError::MathOverflow)?;
            pool.ballot.winning_deadline = w;
            pool.ballot.notice_seconds = proposal
                .executable_after
                .max(cycle_end)
                .checked_sub(w)
                .ok_or(ComfiError::MathOverflow)?;
        }
        self.request_closure(pool, now)
    }

    /// Reserve the transition at W, never the cycle that happens to be due
    /// when the winner is observed. No progress or inventory account needed.
    pub(crate) fn request_closure(&mut self, pool: &mut Pool, now: i64) -> Result<()> {
        if self.owner == TransitionOwner::Closure {
            return Ok(());
        }
        self.queue(pool, now)?;
        if self.queued_boundary == 0 {
            pool.enter_closure();
            self.owner = TransitionOwner::Closure;
        }
        Ok(())
    }

    fn queue(&mut self, pool: &Pool, now: i64) -> Result<()> {
        let guard = pool.ballot;
        require!(
            self.schema == 1
                && self.ballot_sequence == guard.sequence
                && guard.won(now)
                && guard.notice_seconds >= 0,
            ComfiError::InvalidClosureBallot
        );
        let w = guard.winning_deadline;
        let notice = w
            .checked_add(guard.notice_seconds)
            .ok_or(ComfiError::MathOverflow)?;
        let id = match self.owner {
            TransitionOwner::Rollover => self.transition,
            TransitionOwner::Open if pool.next_cycle_start()? <= w => self
                .transition
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?,
            TransitionOwner::Open => 0,
            TransitionOwner::Closure => return err!(ComfiError::PoolIsClosing),
        };
        let recovery = if id == 0 {
            0
        } else {
            w.checked_add(14_400).ok_or(ComfiError::MathOverflow)?
        };
        if self.queued_boundary != 0 {
            require!(
                self.queued_boundary == id
                    && self.recovery_at == recovery
                    && self.notice_end == notice,
                ComfiError::InvalidRolloverProgress
            );
        } else {
            self.queued_boundary = id;
            self.recovery_at = recovery;
            self.notice_end = notice;
        }
        Ok(())
    }

    // Also used by indexing and independent provider transactions that do
    // not advance the batch checkpoint. A reverted transaction persists
    // nothing, but cannot move W, B or the derived recovery time.
    pub(crate) fn check_attempt(&mut self, pool: &Pool, now: i64) -> Result<()> {
        require!(now >= 0, ComfiError::InvalidClosureTiming);
        if pool.ballot.won(now) || self.queued_boundary != 0 {
            self.queue(pool, now)?;
            require!(self.queued_boundary != 0, ComfiError::ClosurePending);
            require!(now < self.recovery_at, ComfiError::RolloverRecoveryDue);
        }
        Ok(())
    }

    pub(crate) fn enter(
        &mut self,
        key: Pubkey,
        pool: &mut Pool,
        p: &mut RolloverProgress,
        expected: Checkpoint,
        balance: u64,
        now: i64,
    ) -> Result<()> {
        require!(
            self.schema == 1
                && self.reserves_match(pool)
                && self.pool == key
                && expected.owner == self.owner
                && expected.transition == self.transition
                && expected.phase == self.phase
                && expected.batch == self.batch
                && self.phase == p.phase,
            ComfiError::InvalidRolloverProgress
        );
        self.check_attempt(pool, now)?;
        match self.owner {
            TransitionOwner::Open => {
                pool.ensure_boundary_eligible(now)?;
                require!(!pool.is_closing, ComfiError::PoolIsClosing);
                require!(
                    !p.active
                        && expected.cycle == pool.current_cycle
                        && matches!(self.phase, RolloverPhase::Idle | RolloverPhase::Completed),
                    ComfiError::InvalidRolloverProgress
                );
                let boundary = pool.next_cycle_start()?;
                require!(
                    now >= 0 && pool.cycle_started_at >= 0 && boundary > pool.cycle_started_at,
                    ComfiError::InvalidCycleDuration
                );
                boundary
                    .checked_add(14_400)
                    .ok_or(ComfiError::MathOverflow)?;
                require!(
                    pool.testing_enabled || now >= boundary,
                    ComfiError::CycleNotReady
                );
                let transition = self
                    .transition
                    .checked_add(1)
                    .ok_or(ComfiError::MathOverflow)?;
                let cutoff = boundary.min(now); // Only testing pools permit an early boundary.
                p.begin_or_resume(key, pool, balance, cutoff)?;
                self.owner = TransitionOwner::Rollover;
                self.transition = transition;
                self.batch = 0;
                self.ending_cycle = pool.current_cycle;
                self.boundary = boundary;
                self.cutoff = cutoff;
                self.inventory_bound = pool.next_proposal_id;
                self.quorum_flags = u64::from(pool.is_locked);
                self.funded = u64::from(pool.funded_member_count);
                self.roster_version = pool.electorate.version;
                self.contributors = u64::from(pool.electorate.contributors);
                self.rebate_rate = pool.rebate_rate;
                pool.scanning_withdrawals = true;
            }
            TransitionOwner::Rollover => {
                require!(
                    p.active
                        && p.pool == key
                        && (pool.scanning_withdrawals || pool.rollover_cursor.is_some())
                        && expected.cycle == self.ending_cycle
                        && p.ending_cycle == self.ending_cycle
                        && p.cutoff == self.cutoff
                        && p.upper_bound == self.inventory_bound
                        && u64::from(p.locked) == self.quorum_flags
                        && p.scan_cursor == self.scan_cursor
                        && p.work_cursor == self.work_cursor,
                    ComfiError::InvalidRolloverProgress
                );
                if !matches!(
                    self.phase,
                    RolloverPhase::Terminal
                        | RolloverPhase::Closure
                        | RolloverPhase::Completion
                        | RolloverPhase::Outcomes
                ) {
                    require!(
                        !pool.is_closing && pool.is_locked == p.locked,
                        ComfiError::InvalidRolloverProgress
                    );
                    p.begin_or_resume(key, pool, balance, self.cutoff)?;
                }
            }
            TransitionOwner::Closure => return err!(ComfiError::PoolIsClosing),
        }
        self.batch = self.batch.checked_add(1).ok_or(ComfiError::MathOverflow)?;
        Ok(())
    }

    pub(crate) fn checkpoint(&mut self, pool: &Pool, p: &RolloverProgress) -> Result<()> {
        require!(
            p.active == (pool.scanning_withdrawals || pool.rollover_cursor.is_some()),
            ComfiError::InvalidRolloverProgress
        );
        self.phase = p.phase;
        self.scan_cursor = p.scan_cursor;
        self.work_cursor = p.work_cursor;
        self.operations = p.pending_operations;
        if !p.active {
            require!(
                p.phase == RolloverPhase::Completed
                    && p.last_completed_cycle == Some(self.ending_cycle),
                ComfiError::InvalidRolloverProgress
            );
            self.owner = if pool.is_closing {
                TransitionOwner::Closure
            } else {
                TransitionOwner::Open
            };
        }
        Ok(())
    }
}

#[derive(Accounts)]
pub struct RecoverClosure<'info> {
    #[account(mut, seeds = [b"pool".as_ref(), &pool.id.to_le_bytes()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool, seeds = [Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, Control>>,
    /// CHECK: May be unallocated before acquisition. Account::try_from
    /// verifies ownership and discriminator for allocated progress.
    #[account(mut, seeds = [RolloverProgress::SEED, pool.key().as_ref()], bump)]
    pub progress: UncheckedAccount<'info>,
    pub cranker: Signer<'info>,
}

pub(crate) fn recover<'info>(ctx: Context<'info, RecoverClosure<'info>>, expected: Checkpoint) -> Result<()> {
    let a = ctx.accounts;
    let mut progress = if a.progress.data_is_empty() {
        None
    } else {
        Some(Account::<RolloverProgress>::try_from(&a.progress)?)
    };
    a.control.recover(
        &mut a.pool,
        progress.as_deref_mut(),
        expected,
        Clock::get()?.unix_timestamp,
    )?;
    if let Some(p) = progress {
        p.exit(&crate::ID)?;
    }
    Ok(())
}

impl Control {
    pub(crate) fn recover(
        &mut self,
        pool: &mut Pool,
        progress: Option<&mut RolloverProgress>,
        expected: Checkpoint,
        now: i64,
    ) -> Result<()> {
        require!(
            !pool.is_closing
                && self.owner != TransitionOwner::Closure
                && self.owner == expected.owner
                && self.transition == expected.transition
                && self.phase == expected.phase
                && self.batch == expected.batch
                && pool.current_cycle == expected.cycle,
            ComfiError::InvalidRolloverProgress
        );
        let active = self.owner == TransitionOwner::Rollover;
        require!(
            pool.scanning_withdrawals == active
                && pool.rollover_cursor.is_none()
                && (!active || self.ending_cycle == pool.current_cycle)
                && progress.as_ref().map_or(!active, |p| {
                    p.pool == self.pool
                        && p.active == active
                        && p.phase == self.phase
                        && (!active || p.ending_cycle == self.ending_cycle)
                }),
            ComfiError::InvalidRolloverProgress
        );
        // Derive R from the winning mirror even before finalization.
        self.queue(pool, now)?;
        require!(
            self.queued_boundary != 0 && now >= self.recovery_at,
            ComfiError::ClosureRecoveryNotDue
        );

        // Closing invalidates the attempt, but the transition number still
        // identifies accepted liabilities. Keeping N selects committed members.
        if let Some(p) = progress {
            p.active = false;
            p.phase = RolloverPhase::Closure;
            p.staged_pool.clear();
            p.reserved_rebate = 0;
            p.planned_operations = None;
            p.pending_operations = 0;
            p.plan_next = None;
        }
        self.owner = TransitionOwner::Closure;
        self.phase = RolloverPhase::Closure;
        self.staged_version = 0;
        self.staged_config_version = 0;
        self.operations = 0;
        pool.scanning_withdrawals = false;
        pool.enter_closure();
        Ok(())
    }
}
