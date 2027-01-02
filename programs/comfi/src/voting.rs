//! ADR 0014. The rollover lock freezes the linked roster and all receipts
//! before this scan. Only the canonical absent receipt represents silence.
use crate::{ComfiError, Member, MemberStatus, Pool, Proposal, ProposalAction, VoteReceipt};
use anchor_lang::prelude::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CycleTally {
    pub available: u64,
    pub completed: u16,
    pub next_member: Option<Pubkey>,
    pub turnout_bps: u16,
}

impl CycleTally {
    pub(crate) const SPACE: usize = 8 + 2 + 33 + 2;
    pub(crate) fn new() -> Self {
        Self {
            turnout_bps: 6000,
            ..Self::default()
        }
    }
}

impl Proposal {
    pub(crate) fn counted_through(&self, cycle: u64) -> Result<bool> {
        let end = cycle.min(self.deadline_cycle);
        if end < self.voting_cycle {
            return Ok(true);
        }
        let required = (end - self.voting_cycle)
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;
        Ok(u64::from(self.terms.tally.completed) == required
            && self.terms.tally.next_member.is_none())
    }

    pub(crate) fn vtc_passed(&self) -> Result<bool> {
        require!(
            self.counted_through(self.deadline_cycle)?,
            ComfiError::InvalidCycleElectorate
        );
        self.passes_with_future_yes(0)
    }

    // Every remaining seat voting YES maximizes both turnout and approval.
    // Use the immutable cap: funding, membership and eligibility can all change.
    pub(crate) fn can_still_pass(&self, cycle: u64, member_cap: u32) -> Result<bool> {
        require!(
            self.voting_cycle <= cycle && cycle < self.deadline_cycle
                && self.counted_through(cycle)?,
            ComfiError::InvalidCycleElectorate
        );
        let remaining = u128::from(self.deadline_cycle - cycle) * u128::from(member_cap);
        self.passes_with_future_yes(remaining)
    }

    fn passes_with_future_yes(&self, future: u128) -> Result<bool> {
        let t = self.terms.tally;
        require!(
            (1..=10000).contains(&t.turnout_bps),
            ComfiError::InvalidVoteThreshold
        );
        let yes = u128::from(self.yes_votes) + future;
        let cast = yes + u128::from(self.no_votes);
        let available = u128::from(t.available) + future;
        require!(cast <= available, ComfiError::InvalidCycleElectorate);
        // Even u64 cycles × u32 seats plus u64 capacity times 10,000 fits u128.
        Ok(available > 0
            && yes > u128::from(self.no_votes)
            && cast * 10000 >= available * u128::from(t.turnout_bps)
            && yes * 10000 >= cast * u128::from(self.approval_bps()?))
    }

    pub(crate) fn tally_batch(
        &mut self,
        key: Pubkey,
        pool: &Pool,
        accounts: &[AccountInfo],
    ) -> Result<()> {
        let t = &mut self.terms.tally;
        require!(
            self.action != ProposalAction::ClosePool
                && self.voting_cycle.checked_add(t.completed.into()) == Some(pool.current_cycle)
                && pool.current_cycle <= self.deadline_cycle,
            ComfiError::InvalidCycleElectorate
        );
        let mut next = t.next_member.or(pool.head_member);
        require!(
            accounts.len() <= 16
                && accounts.len() % 2 == 0
                && accounts.is_empty() == next.is_none(),
            ComfiError::IncompleteMemberList
        );
        for pair in accounts.chunks_exact(2) {
            let (info, receipt) = (&pair[0], &pair[1]);
            require!(
                Some(*info.key) == next && info.owner == &crate::ID,
                ComfiError::IncompleteMemberList
            );
            let m = Member::read_at(&info.try_borrow_data()?, pool.current_cycle)?;
            let member = Pubkey::find_program_address(
                &[b"member", self.pool.as_ref(), m.wallet.as_ref()],
                &crate::ID,
            );
            require!(
                m.pool == self.pool && member == (*info.key, m.bump),
                ComfiError::Unauthorized
            );
            next = m.next_member;
            let (expected, bump) = Pubkey::find_program_address(
                &[b"vote", key.as_ref(), info.key.as_ref()],
                &crate::ID,
            );
            require_keys_eq!(expected, *receipt.key, ComfiError::Unauthorized);
            let choice =
                if receipt.owner == &anchor_lang::system_program::ID && receipt.data_is_empty() {
                    None
                } else {
                    require_keys_eq!(*receipt.owner, crate::ID, ComfiError::Unauthorized);
                    let r = VoteReceipt::try_deserialize(&mut &receipt.try_borrow_data()?[..])?;
                    require!(
                        r.proposal == key && r.voter == *info.key && r.bump == bump,
                        ComfiError::Unauthorized
                    );
                    Some(r.approve)
                };
            if m.status != MemberStatus::Active
                || !m.is_funded_for_pool(pool)
                || !m.meets_voting_maturation(pool)
                || matches!(self.action, ProposalAction::EvictMember { member } if member == *info.key || member == m.wallet)
            {
                continue;
            }
            t.available = t.available.checked_add(1).ok_or(ComfiError::MathOverflow)?;
            if let Some(approve) = choice {
                let count = if approve {
                    &mut self.yes_votes
                } else {
                    &mut self.no_votes
                };
                *count = count.checked_add(1).ok_or(ComfiError::MathOverflow)?;
            }
        }
        t.next_member = next;
        if next.is_none() {
            t.completed = t.completed.checked_add(1).ok_or(ComfiError::MathOverflow)?;
        }
        Ok(())
    }
}
