//! Staging lives on the existing canonical progress and member PDAs. The
//! published pool cycle is the selector for every member's two-slot record.
use crate::{
    pool::{CycleElectorate, Member, VotingElectorate},
    ComfiError, Control, Pool, RolloverPhase, RolloverProgress,
};
use anchor_lang::prelude::*;

impl Member {
    pub const IMAGE: usize = 8 + 309;
    const SLOT: usize = Self::IMAGE + 8;

    fn version(data: &[u8]) -> Result<u64> {
        require!(data.len() >= Self::SPACE, ComfiError::IncompleteMemberList);
        Ok(u64::from_le_bytes(
            data[Self::IMAGE..Self::SLOT].try_into().unwrap(),
        ))
    }

    /// A member need not be visited again after exit. Keep the newest
    /// published version even when its tag is older than the pool.
    pub(crate) fn read_at(data: &[u8], cycle: u64) -> Result<Self> {
        let version = Self::version(data)?;
        let bytes = if version != 0 && version <= cycle {
            &data[Self::SLOT..Self::IMAGES]
        } else {
            &data[..Self::IMAGE]
        };
        Self::try_deserialize(&mut &bytes[..])
    }

    /// Resolve the published image after Anchor has checked immutable identity.
    /// Writable ordinary paths fold that image into the base before editing it.
    pub(crate) fn select(account: &mut Account<Self>, cycle: u64, write: bool) -> Result<()> {
        let info = account.to_account_info();
        let mut data = info.try_borrow_mut_data()?;
        let version = Self::version(&data)?;
        if version != 0 && version <= cycle {
            let next = Self::read_at(&data, cycle)?;
            require!(
                next.pool == account.pool
                    && next.wallet == account.wallet
                    && next.bump == account.bump,
                ComfiError::Unauthorized
            );
            account.set_inner(next);
            if write {
                require!(info.is_writable, ComfiError::Unauthorized);
                data.copy_within(Self::SLOT..Self::IMAGES, 0);
                data[Self::IMAGE..Self::IMAGES].fill(0);
            }
        }
        Ok(())
    }

    pub(crate) fn stage(&self, info: &AccountInfo, version: u64) -> Result<()> {
        require!(
            info.is_writable && info.owner == &crate::ID,
            ComfiError::Unauthorized
        );
        let mut data = info.try_borrow_mut_data()?;
        let previous = Self::version(&data)?;
        require!(
            version != 0 && previous <= version,
            ComfiError::InvalidRolloverProgress
        );
        if previous != 0 && previous < version {
            data.copy_within(Self::SLOT..Self::IMAGES, 0);
        }
        data[Self::IMAGE..Self::SLOT].copy_from_slice(&version.to_le_bytes());
        data[Self::SLOT..Self::IMAGES].fill(0);
        self.try_serialize(&mut &mut data[Self::SLOT..Self::IMAGES])?;
        Ok(())
    }
}

/// The working pool includes fixed-offset extensions (closure state and
/// configuration history). Anchor serializes only the Borsh prefix on exit.
pub(crate) struct Published {
    root: Box<Pool>,
    extensions: Vec<u8>,
}

impl Published {
    #[inline(never)]
    pub(crate) fn begin(
        pool: &mut Account<Pool>,
        p: &mut RolloverProgress,
        c: &mut Control,
    ) -> Result<Self> {
        require!(
            pool.current_cycle == c.ending_cycle
                && pool.scanning_withdrawals
                && pool.rollover_cursor.is_none()
                && p.active
                && c.transition != 0,
            ComfiError::InvalidRolloverProgress
        );
        let info = pool.to_account_info();
        let mut data = info.try_borrow_mut_data()?;
        require!(
            data.len() >= Pool::SPACE,
            ComfiError::ClosureClaimsMigrationRequired
        );
        let tail = &mut data[Pool::BASE_SPACE..Pool::SPACE];
        let saved = Self {
            root: Box::new((**pool).clone()),
            extensions: tail.to_vec(),
        };
        if p.staged_pool.is_empty() {
            require!(
                matches!(p.phase, RolloverPhase::Actions | RolloverPhase::Members)
                    && c.staged_version == 0,
                ComfiError::InvalidRolloverProgress
            );
            c.staged_version = c.transition;
            c.staged_config_version = c.transition;
            p.staged_pool.resize(Pool::SPACE, 0);
        } else {
            require!(
                c.staged_version == c.transition
                    && c.staged_config_version == c.transition
                    && p.staged_pool.len() == Pool::SPACE,
                ComfiError::InvalidRolloverProgress
            );
            let mut staged = Pool::try_deserialize(&mut &p.staged_pool[..Pool::BASE_SPACE])?;
            require!(
                staged.id == pool.id
                    && staged.vault == pool.vault
                    && staged.global == pool.global
                    && staged.bump == pool.bump,
                ComfiError::InvalidRolloverProgress
            );
            // Ballots are committed independently while the successor is in flight.
            staged.ballot = pool.ballot;
            staged.closure_tally = pool.closure_tally;
            pool.set_inner(staged);
            tail.copy_from_slice(&p.staged_pool[Pool::BASE_SPACE..]);
        }
        Ok(saved)
    }

    #[inline(never)]
    pub(crate) fn finish(
        mut self,
        pool: &mut Account<Pool>,
        p: &mut RolloverProgress,
        c: &mut Control,
        snapshot: Option<&mut CycleElectorate>,
    ) -> Result<()> {
        require!(
            p.staged_pool.len() == Pool::SPACE
                && c.staged_version == c.transition
                && c.transition != 0,
            ComfiError::InvalidRolloverProgress
        );
        if p.active {
            // A committed successor occupies an inventory ID immediately.
            // Acceptance commits the entire range and ending index at N.
            // Provisional configuration, roster and rebate stay in the working image.
            if c.phase == RolloverPhase::Budget && p.phase == RolloverPhase::BudgetResults {
                self.root.withdrawal_reserve = pool.withdrawal_reserve;
                self.root.cumulative_benefit_per_member = pool.cumulative_benefit_per_member;
            }
            self.root.ballot = pool.ballot;
            self.root.closure_tally = pool.closure_tally;
            self.root.next_proposal_id = pool.next_proposal_id;
            self.root.pending_approvals = pool.pending_approvals;
            let info = pool.to_account_info();
            let mut data = info.try_borrow_mut_data()?;
            let tail = &mut data[Pool::BASE_SPACE..Pool::SPACE];
            p.staged_pool.fill(0);
            pool.try_serialize(&mut &mut p.staged_pool[..Pool::BASE_SPACE])?;
            p.staged_pool[Pool::BASE_SPACE..].copy_from_slice(tail);
            tail.copy_from_slice(&self.extensions);
            pool.set_inner(*self.root);
            return Ok(());
        }
        self.verify(pool, p, c)?;
        if pool.closure_tally.duration != 0 {
            pool.publish_choices(self.root.electorate, Clock::get()?.unix_timestamp)?;
        }
        // Automatic closure already tallied the staged roster. Count it
        // only on publication so recovery cannot inherit a partial cursor.
        if pool.is_closing {
            c.closure_cursor = u64::from(pool.member_count);
        }
        // The win can arrive even during Completion. Verify the unchanged
        // plan first, then seal N+1 in this same transaction. Closure owns
        // reconciliation and never charges it to the published rebate.
        if c.queued_boundary != 0 {
            require!(c.queued_boundary == c.transition
                && c.owner == crate::TransitionOwner::Rollover
                && c.ending_cycle.checked_add(1) == Some(pool.current_cycle),
                ComfiError::InvalidRolloverProgress);
            pool.enter_closure();
        } else if pool.is_closing {
            // Automatic closure published before any winning deadline.
            // Clear only the prospective notice in the pool mirror. Preserve
            // ballot identity so late finalization can record the tally.
            require!(c.notice_end == 0, ComfiError::InvalidRolloverProgress);
            pool.ballot.winning_deadline = 0;
            pool.ballot.notice_seconds = 0;
        }
        let snapshot = snapshot.ok_or(ComfiError::InvalidRolloverProgress)?;
        require!(
            snapshot.electorate.is_none(),
            ComfiError::InvalidRolloverProgress
        );
        snapshot.electorate = Some(VotingElectorate {
            governance_voters: p.governance_voters,
            closure_voters: p.closure_voters,
        });
        p.reserved_rebate = 0;
        p.staged_pool.clear();
        pool.electorate.advance()?;
        c.roster_version = pool.electorate.version;
        c.funded = u64::from(pool.electorate.funded);
        c.contributors = u64::from(pool.electorate.contributors);
        c.config_version = c.staged_config_version;
        c.staged_version = 0;
        c.staged_config_version = 0;
        Ok(())
    }

    fn verify(&self, next: &Pool, p: &RolloverProgress, c: &Control) -> Result<()> {
        let capital = |pool: &Pool| {
            u128::from(pool.total_conferred_capital) + u128::from(pool.total_non_conferred_capital)
        };
        let n = self.root.current_cycle;
        require!(
            p.phase == RolloverPhase::Completed
                && p.last_completed_cycle == Some(n)
                && c.ending_cycle == n
                && c.staged_config_version == c.transition
                && p.is_successor(next)
                && next.rollover_cursor.is_none()
                && !next.scanning_withdrawals
                && next.is_closing == p.planned_close
                && next.member_count == p.plan_active
                && next.funded_member_count == p.plan_funded
                && next.electorate.funded == p.plan_funded
                && next.electorate.contributors <= p.plan_active
                && next.electorate.version == self.root.electorate.version
                && next.ballot.sequence == c.ballot_sequence
                && next.voting_member_count <= next.funded_member_count
                && next.head_member.is_none() == (next.member_count == 0)
                && self.root.withdrawal_reserve.checked_add(p.reserved_rebate) == Some(next.withdrawal_reserve)
                && c.reserves_match(next)
                && c.outstanding >= u128::from(p.outstanding_amount)
                && next.total_conferred_capital >= next.withdrawal_reserve
                && next.total_escrowed_surplus <= next.total_non_conferred_capital
                && capital(&self.root) == capital(next)
                && p.planned_operations == Some(p.last_completed_operations)
                && p.paid_amount.checked_add(p.outstanding_amount) == Some(p.withdrawal_reserve)
                && p.failed_amount.checked_add(u128::from(p.withdrawal_reserve)) == Some(p.due_amount)
                && p.paid_requests.checked_add(p.outstanding_requests).and_then(|n| n.checked_add(p.failed_requests)) == Some(p.due_requests)
                && p.next_payment.is_none()
                && p.next_failure.is_none()
                && p.ready_count == 0
                && p.scan_cursor == p.scan_bound
                && p.plan_next.is_none()
                && p.work_cursor == 0,
            ComfiError::InvalidRolloverProgress
        );
        Ok(())
    }
}
