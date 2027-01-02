//! Independent closure elections. The pool and canonical member PDAs are
//! the roster and voter roots already selected by publication. Keep only
//! the history needed by the single outstanding ballot.
use crate::{ComfiError, Control, Member, MemberStatus, Pool};
use anchor_lang::prelude::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct ClosureTiming {
    pub duration: i64,
    pub notice: i64,
}

/// Creation input. Pool keeps the cycle count and a seconds projection for readers.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct ClosureSettings {
    pub cycles: u64,
    pub notice: i64,
}

impl Default for ClosureSettings {
    fn default() -> Self {
        Self {
            cycles: 3,
            notice: 86_400,
        }
    }
}

impl ClosureSettings {
    fn validate_cycles(self) -> Result<()> {
        require!(
            (1..=crate::pool::MAX_DEADLINE_CYCLES).contains(&self.cycles),
            ComfiError::InvalidClosureTiming
        );
        Ok(())
    }

    pub(crate) fn resolve(self, cycle_seconds: i64) -> Result<ClosureTiming> {
        self.validate_cycles()?;
        crate::pool::validate_cycle_duration(cycle_seconds)?;
        let timing = ClosureTiming {
            duration: cycle_seconds
                .checked_mul(self.cycles as i64)
                .ok_or(ComfiError::MathOverflow)?,
            notice: self.notice,
        };
        timing.deadline(0)?;
        Ok(timing)
    }
}

impl ClosureTiming {
    pub(crate) fn deadline(self, now: i64) -> Result<i64> {
        require!(
            now >= 0 && self.duration > 0 && (0..=2_592_000).contains(&self.notice),
            ComfiError::InvalidClosureTiming
        );
        let deadline = now
            .checked_add(self.duration)
            .ok_or(ComfiError::MathOverflow)?;
        deadline
            .checked_add(self.notice.max(14_400))
            .ok_or(ComfiError::MathOverflow)?;
        Ok(deadline)
    }
}

const OBJECTION_BPS: u16 = 1_000;

/// ADR 0013 requires at least one objection, even for an empty electorate.
pub fn objections_required(total_weight: u64) -> u64 {
    total_weight
        .div_ceil(10_000 / u64::from(OBJECTION_BPS))
        .max(1)
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default)]
pub struct ClosureRoster {
    pub version: u64,
    pub funded: u32,
    pub contributors: u32,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default)]
struct Eligibility {
    funded: bool,
    contributor: bool,
}

impl Eligibility {
    fn of(member: &Member) -> Self {
        let active = member.status == MemberStatus::Active;
        Self {
            funded: active && member.is_funded,
            contributor: active && member.total_contributions > 0,
        }
    }

    fn eligible(self, fallback: bool) -> bool {
        if fallback {
            self.contributor
        } else {
            self.funded
        }
    }
}

impl ClosureRoster {
    pub(crate) fn advance(&mut self) -> Result<()> {
        self.version = self
            .version
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;
        Ok(())
    }

    fn adjust(&mut self, before: Eligibility, after: Eligibility) -> Result<()> {
        let count = |n: u32, old: bool, new: bool| {
            n.checked_sub(u32::from(old))
                .and_then(|n| n.checked_add(u32::from(new)))
                .ok_or_else(|| error!(ComfiError::MathOverflow))
        };
        self.funded = count(self.funded, before.funded, after.funded)?;
        self.contributors = count(self.contributors, before.contributor, after.contributor)?;
        Ok(())
    }

    pub(crate) fn include(&mut self, member: &Member) -> Result<()> {
        self.adjust(Eligibility::default(), Eligibility::of(member))
    }
}

/// Stored outside both member images. A vote submitted after this member's
/// rollover batch must also update the provisional counters.
#[derive(AnchorSerialize, AnchorDeserialize, Default)]
struct Standing {
    sequence: u64,
    approve: bool,
    staged_cycle: u64,
    staged: Eligibility,
}

impl Standing {
    fn load(info: &AccountInfo) -> Result<Self> {
        let data = info.try_borrow_data()?;
        require!(
            data.len() >= Member::SPACE,
            ComfiError::IncompleteMemberList
        );
        Ok(Self::deserialize(
            &mut &data[Member::IMAGES..Member::SPACE],
        )?)
    }

    fn save(&self, info: &AccountInfo) -> Result<()> {
        self.serialize(&mut &mut info.try_borrow_mut_data()?[Member::IMAGES..Member::SPACE])?;
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default)]
pub struct Choices {
    pub funded_yes: u32,
    pub funded_no: u32,
    pub contributor_yes: u32,
    pub contributor_no: u32,
}

impl Choices {
    fn adjust(&mut self, e: Eligibility, approve: bool, add: bool) -> Result<()> {
        let (funded, contributors) = if approve {
            (&mut self.funded_yes, &mut self.contributor_yes)
        } else {
            (&mut self.funded_no, &mut self.contributor_no)
        };
        for (count, eligible) in [(funded, e.funded), (contributors, e.contributor)] {
            if eligible {
                *count = if add {
                    count.checked_add(1)
                } else {
                    count.checked_sub(1)
                }
                .ok_or(ComfiError::MathOverflow)?;
            }
        }
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default)]
pub struct ClosureTally {
    pub live: Choices,
    pub staged: Choices,
    pub available: u64,
    pub yes: u64,
    pub no: u64,
    pub start: i64,
    pub deadline: i64,
    pub duration: i64,
}

impl ClosureTally {
    // No change to the roster or choices since start. Even 366 missed
    // cutoffs can be settled in one operation, before the triggering write.
    fn settle(&mut self, roster: ClosureRoster, now: i64) -> Result<()> {
        if self.duration == 0 || self.start == self.deadline {
            return Ok(());
        }
        require!(now >= self.start, ComfiError::InvalidClosureTiming);
        let n = (now.min(self.deadline) - self.start) / self.duration;
        let (capacity, yes, no) = if roster.funded == 0 {
            (
                roster.contributors,
                self.live.contributor_yes,
                self.live.contributor_no,
            )
        } else {
            (roster.funded, self.live.funded_yes, self.live.funded_no)
        };
        require!(
            u64::from(yes) + u64::from(no) <= u64::from(capacity),
            ComfiError::InvalidClosureBallot
        );
        for (sum, value) in [
            (&mut self.available, capacity),
            (&mut self.yes, yes),
            (&mut self.no, no),
        ] {
            *sum = u64::from(value)
                .checked_mul(n as u64)
                .and_then(|v| sum.checked_add(v))
                .ok_or(ComfiError::MathOverflow)?;
        }
        // n * duration is bounded by min(now, deadline) - start.
        self.start += n * self.duration;
        Ok(())
    }
}

impl Pool {
    // The guard predicts the result if there are no more writes. Recompute
    // after every change so expiry needs no crank or extra account.
    fn refresh_guard(&mut self) -> Result<()> {
        let mut end = self.closure_tally;
        if end.duration != 0 && !self.is_closing {
            end.settle(self.electorate, end.deadline)?;
            self.ballot.winning_deadline = if end.no < objections_required(end.available) {
                end.deadline
            } else {
                0
            };
        }
        Ok(())
    }

    pub(crate) fn change_voter(
        &mut self,
        info: &AccountInfo,
        before: Option<&Member>,
        after: &Member,
    ) -> Result<()> {
        let old = before.map(Eligibility::of).unwrap_or_default();
        let new = Eligibility::of(after);
        if self.closure_tally.duration != 0 {
            self.closure_tally
                .settle(self.electorate, Clock::get()?.unix_timestamp)?;
            let choice = Standing::load(info)?;
            if choice.sequence == self.ballot.sequence {
                self.closure_tally.live.adjust(old, choice.approve, false)?;
                self.closure_tally.live.adjust(new, choice.approve, true)?;
            }
        }
        self.electorate.adjust(old, new)?;
        self.electorate.advance()?;
        self.refresh_guard()
    }

    pub(crate) fn stage_voter(
        &mut self,
        info: &AccountInfo,
        ending_cycle: u64,
        next: &Member,
    ) -> Result<()> {
        let mut choice = Standing::load(info)?;
        choice.staged_cycle = ending_cycle
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;
        choice.staged = Eligibility::of(next);
        choice.save(info)?;
        if choice.sequence != 0 && choice.sequence == self.ballot.sequence {
            self.closure_tally
                .staged
                .adjust(choice.staged, choice.approve, true)?;
        }
        self.electorate.include(next)
    }

    pub(crate) fn publish_choices(&mut self, old: ClosureRoster, now: i64) -> Result<()> {
        self.closure_tally.settle(old, now)?;
        self.closure_tally.live = std::mem::take(&mut self.closure_tally.staged);
        self.refresh_guard()
    }
}

/// Mirror the deadline only when the projected final tally permits closure.
/// A revision or roster publication may restore it before expiry.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default)]
pub struct BallotGuard {
    pub sequence: u64,
    pub roster_version: u64,
    pub winning_deadline: i64,
    pub notice_seconds: i64,
}

impl BallotGuard {
    pub fn won(&self, now: i64) -> bool {
        self.winning_deadline > 0 && now >= self.winning_deadline
    }

    pub(crate) fn check(&self, now: i64) -> Result<()> {
        require!(now >= 0, ComfiError::InvalidClosureTiming);
        require!(!self.won(now), ComfiError::ClosurePending);
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum BallotResult {
    #[default]
    Voting,
    Lost,
    Won,
}

#[account]
#[derive(Default)]
pub struct ClosureBallot {
    pub schema: u8,
    pub bump: u8,
    pub pool: Pubkey,
    pub sequence: u64,
    pub roster_version: u64,
    pub denominator: u64,
    pub yes: u64,
    pub no: u64,
    pub deadline: i64,
    pub notice_seconds: i64,
    pub threshold_bps: u16,
    pub result: BallotResult,
    pub fallback: bool,
    pub opened_at: i64,
    pub nominator: Pubkey,
    pub voting_cycles: u64,
}

#[account]
#[derive(Default)]
pub struct ClosureVote {
    pub schema: u8,
    pub bump: u8,
    pub pool: Pubkey,
    pub sequence: u64,
    pub wallet: Pubkey,
    pub approve: bool,
    pub revision: u64,
}

#[derive(Accounts)]
#[instruction(sequence: u64)]
pub struct OpenClosureBallot<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(mut, seeds = [b"pool", &pool.id.to_le_bytes()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [Control::SEED, pool.key().as_ref()], bump = control.bump,
        has_one = pool, constraint = control.schema == 1 @ ComfiError::InvalidClosureBallot)]
    pub control: Box<Account<'info, Control>>,
    #[account(seeds = [b"member", pool.key().as_ref(), signer.key().as_ref()], bump = voter.bump,
        has_one = pool, constraint = voter.wallet == signer.key() @ ComfiError::Unauthorized)]
    pub voter: Box<Account<'info, Member>>,
    #[account(init, payer = signer, space = 256,
        seeds = [b"ballot", pool.key().as_ref(), &sequence.to_le_bytes()], bump)]
    pub ballot: Box<Account<'info, ClosureBallot>>,
    pub system_program: Program<'info, System>,
    #[account(mut, seeds = [b"ballot", pool.key().as_ref(), &control.ballot_sequence.to_le_bytes()],
        bump = previous.bump, has_one = pool)]
    pub previous: Option<Box<Account<'info, ClosureBallot>>>,
}

#[derive(Accounts)]
pub struct VoteClosure<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(mut, seeds = [b"pool", &pool.id.to_le_bytes()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [Control::SEED, pool.key().as_ref()], bump = control.bump,
        has_one = pool, constraint = control.schema == 1 @ ComfiError::InvalidClosureBallot)]
    pub control: Box<Account<'info, Control>>,
    #[account(mut, seeds = [b"member", pool.key().as_ref(), signer.key().as_ref()], bump = voter.bump,
        has_one = pool, constraint = voter.wallet == signer.key() @ ComfiError::Unauthorized)]
    pub voter: Box<Account<'info, Member>>,
    #[account(mut, seeds = [b"ballot", pool.key().as_ref(), &control.ballot_sequence.to_le_bytes()],
        bump = ballot.bump, has_one = pool)]
    pub ballot: Box<Account<'info, ClosureBallot>>,
    #[account(init_if_needed, payer = signer, space = 128,
        seeds = [b"vote", pool.key().as_ref(), &control.ballot_sequence.to_le_bytes(), signer.key().as_ref()], bump)]
    pub receipt: Box<Account<'info, ClosureVote>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FinalizeClosureBallot<'info> {
    pub signer: Signer<'info>,
    #[account(mut, seeds = [b"pool", &pool.id.to_le_bytes()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [Control::SEED, pool.key().as_ref()], bump = control.bump,
        has_one = pool, constraint = control.schema == 1 @ ComfiError::InvalidClosureBallot)]
    pub control: Box<Account<'info, Control>>,
    #[account(mut, seeds = [b"ballot", pool.key().as_ref(), &control.ballot_sequence.to_le_bytes()],
        bump = ballot.bump, has_one = pool)]
    pub ballot: Box<Account<'info, ClosureBallot>>,
}

impl ClosureBallot {
    fn validate(&self, pool: &Pool, control: &Control) -> Result<()> {
        require!(
            self.schema == 1
                && self.sequence != 0
                && self.sequence == control.ballot_sequence
                && self.sequence == pool.ballot.sequence
                && self.roster_version == pool.ballot.roster_version
                && self.pool == control.pool,
            ComfiError::InvalidClosureBallot
        );
        Ok(())
    }

    fn passed(&self) -> bool {
        self.no < objections_required(self.denominator)
    }

    fn finalize(&mut self, now: i64) -> Result<()> {
        require!(
            self.result == BallotResult::Voting,
            ComfiError::InvalidClosureBallot
        );
        require!(now >= self.deadline, ComfiError::ClosureBallotLive);
        self.result = if self.passed() {
            BallotResult::Won
        } else {
            BallotResult::Lost
        };
        Ok(())
    }

    fn sync(&mut self, pool: &mut Pool, now: i64) -> Result<()> {
        pool.closure_tally.settle(pool.electorate, now)?;
        self.denominator = pool.closure_tally.available;
        self.yes = pool.closure_tally.yes;
        self.no = pool.closure_tally.no;
        self.fallback = pool.electorate.funded == 0;
        Ok(())
    }

    fn cast(
        &mut self,
        receipt: &mut ClosureVote,
        wallet: Pubkey,
        bump: u8,
        approve: bool,
        now: i64,
        revision: u64,
        pool: &mut Pool,
        choice: &mut Standing,
        e: Eligibility,
    ) -> Result<()> {
        require!(!pool.is_closing, ComfiError::PoolIsClosing);
        require!(
            self.result == BallotResult::Voting && now >= self.opened_at && now < self.deadline,
            ComfiError::VotingClosed
        );
        require!(
            e.eligible(pool.electorate.funded == 0),
            ComfiError::Unauthorized
        );
        require!(
            revision == receipt.revision,
            ComfiError::DuplicateClosureVote
        );
        let replacing = choice.sequence == self.sequence;
        if replacing {
            require!(
                receipt.schema == 1
                    && receipt.pool == self.pool
                    && receipt.sequence == self.sequence
                    && receipt.wallet == wallet
                    && receipt.bump == bump
                    && receipt.approve == choice.approve,
                ComfiError::InvalidClosureBallot
            );
            require!(receipt.approve != approve, ComfiError::DuplicateClosureVote);
        } else {
            require!(receipt.schema == 0, ComfiError::InvalidClosureBallot);
        }
        self.sync(pool, now)?;
        let update = |counts: &mut Choices, eligibility| -> Result<()> {
            if replacing {
                counts.adjust(eligibility, choice.approve, false)?;
            }
            counts.adjust(eligibility, approve, true)
        };
        update(&mut pool.closure_tally.live, e)?;
        if choice.staged_cycle > pool.current_cycle {
            update(&mut pool.closure_tally.staged, choice.staged)?;
        }
        choice.sequence = self.sequence;
        choice.approve = approve;
        *receipt = ClosureVote {
            schema: 1,
            bump,
            pool: self.pool,
            sequence: self.sequence,
            wallet,
            approve,
            revision: revision.checked_add(1).ok_or(ComfiError::MathOverflow)?,
        };
        pool.refresh_guard()
    }
}

fn published_voter(voter: &Account<Member>, pool: &Pool) -> Result<Member> {
    let info = voter.to_account_info();
    let published = Member::read_at(&info.try_borrow_data()?, pool.current_cycle)?;
    require!(
        published.wallet == voter.wallet
            && published.pool == voter.pool
            && published.bump == voter.bump,
        ComfiError::Unauthorized
    );
    Ok(published)
}

pub(crate) fn open(ctx: Context<OpenClosureBallot>, sequence: u64) -> Result<()> {
    let a = ctx.accounts;
    let now = Clock::get()?.unix_timestamp;
    let member = published_voter(&a.voter, &a.pool)?;
    require!(
        member.can_nominate_closure(&a.pool)?,
        ComfiError::NoUnrealizedBenefit
    );
    let ballot = open_at(
        &mut a.pool,
        &mut a.control,
        a.previous.as_mut().map(|old| &mut ***old),
        a.signer.key(),
        sequence,
        ctx.bumps.ballot,
        now,
    )?;
    a.ballot.set_inner(ballot);
    Ok(())
}

fn open_at(
    pool: &mut Pool,
    control: &mut Control,
    previous: Option<&mut ClosureBallot>,
    opener: Pubkey,
    sequence: u64,
    bump: u8,
    now: i64,
) -> Result<ClosureBallot> {
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ballot.check(now)?;
    require!(
        control
            .ballot_sequence
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?
            == sequence
            && control.ballot_sequence == pool.ballot.sequence,
        ComfiError::InvalidClosureBallot
    );
    if let Some(previous) = previous {
        previous.validate(pool, control)?;
        if previous.result == BallotResult::Voting {
            previous.sync(pool, now)?;
            previous.finalize(now)?;
        }
        require!(
            previous.result == BallotResult::Lost,
            ComfiError::ClosurePending
        );
        require!(
            previous.nominator != opener,
            ComfiError::RepeatClosureNominator
        );
    } else {
        require!(
            control.ballot_sequence == 0,
            ComfiError::InvalidClosureBallot
        );
    }
    let roster = pool.electorate;
    let fallback = roster.funded == 0;
    require!(roster.version > 0, ComfiError::InvalidClosureBallot);
    let deadline = ClosureSettings {
        cycles: pool.close_deadline_cycles,
        notice: pool.closure_timing.notice,
    }
    .resolve(pool.cycle_duration_seconds)?
    .deadline(now)?;
    let ballot = ClosureBallot {
        schema: 1,
        bump,
        pool: control.pool,
        sequence,
        roster_version: roster.version,
        denominator: 0,
        yes: 0,
        no: 0,
        deadline,
        notice_seconds: pool.closure_timing.notice,
        threshold_bps: OBJECTION_BPS,
        result: BallotResult::Voting,
        fallback,
        opened_at: now,
        nominator: opener,
        voting_cycles: pool.close_deadline_cycles,
    };
    pool.closure_tally = ClosureTally {
        start: now,
        duration: pool.cycle_duration_seconds,
        deadline,
        ..Default::default()
    };
    control.ballot_sequence = sequence;
    pool.ballot = BallotGuard {
        sequence,
        roster_version: roster.version,
        winning_deadline: deadline,
        notice_seconds: pool.closure_timing.notice,
    };
    Ok(ballot)
}

pub(crate) fn vote(ctx: Context<VoteClosure>, approve: bool, revision: u64) -> Result<()> {
    let a = ctx.accounts;
    a.ballot.validate(&a.pool, &a.control)?;
    let now = Clock::get()?.unix_timestamp;
    a.pool.ballot.check(now)?;
    let member = published_voter(&a.voter, &a.pool)?;
    let info = a.voter.to_account_info();
    let mut choice = Standing::load(&info)?;
    a.ballot.cast(
        &mut a.receipt,
        a.signer.key(),
        ctx.bumps.receipt,
        approve,
        now,
        revision,
        &mut a.pool,
        &mut choice,
        Eligibility::of(&member),
    )?;
    choice.save(&info)
}

pub(crate) fn finalize(ctx: Context<FinalizeClosureBallot>) -> Result<()> {
    let a = ctx.accounts;
    finalize_at(
        &mut a.ballot,
        &mut a.pool,
        &mut a.control,
        Clock::get()?.unix_timestamp,
    )
}

fn finalize_at(
    ballot: &mut ClosureBallot,
    pool: &mut Pool,
    control: &mut Control,
    now: i64,
) -> Result<()> {
    ballot.validate(pool, control)?;
    ballot.sync(pool, now)?;
    ballot.finalize(now)?;
    if ballot.result == BallotResult::Won && !pool.is_closing {
        control.request_closure(pool, now)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::tests::{create_test_member_data, create_test_pool};

    fn fixture(funded: u32, contributors: u32) -> (Pool, Control, Pubkey) {
        let mut pool = create_test_pool();
        pool.is_locked = true;
        pool.scanning_withdrawals = true;
        pool.next_proposal_id = 9;
        pool.electorate = ClosureRoster {
            version: 1,
            funded,
            contributors,
        };
        let mut c = Control::default();
        c.initialize(Pubkey::new_unique(), 3);
        c.owner = crate::TransitionOwner::Rollover;
        (pool, c, Pubkey::new_unique())
    }

    #[test]
    fn nomination_uses_only_outstanding_benefit_in_the_published_record() -> Result<()> {
        let (mut pool, c, wallet) = fixture(0, 0);
        let mut member = Member::read_at(
            &create_test_member_data(c.pool, wallet, None, MemberStatus::Exited, 50, false),
            0,
        )?;
        assert!(!Eligibility::of(&member).eligible(true));
        assert!(member.clone().can_nominate_closure(&pool)?);
        member.surplus_amount = 0;
        member.cumulative_benefit_received = 49;
        assert!(member.clone().can_nominate_closure(&pool)?);
        member.is_funded = true;
        pool.cumulative_benefit_per_member = crate::pool::BENEFIT_SCALE;
        assert!(!member.clone().can_nominate_closure(&pool)?);
        member.claimable_surplus_escrow = 1;
        assert!(member.clone().can_nominate_closure(&pool)?);
        member.claimable_surplus_escrow = 0;
        member.closure_claimed = true;
        member.cumulative_benefit_received = 0;
        assert!(!member.clone().can_nominate_closure(&pool)?);
        member.surplus_amount = 51;
        assert_eq!(
            member.can_nominate_closure(&pool).unwrap_err(),
            ComfiError::InvalidAmount.into()
        );
        Ok(())
    }

    #[test]
    fn silence_queues_the_stalled_boundary_once_even_without_voters() -> Result<()> {
        for funded in [0, 1, 10] {
            let (mut pool, mut c, opener) = fixture(funded, funded);
            c.transition = 7;
            let mut ballot = open_at(&mut pool, &mut c, None, opener, 1, 2, 30)?;
            let w = ballot.deadline;
            assert_eq!(ballot.denominator, 0);
            assert!(pool.ballot.won(w));
            finalize_at(&mut ballot, &mut pool, &mut c, w + 999)?;
            assert_eq!(ballot.denominator, u64::from(funded) * 3);
            assert_eq!(ballot.result, BallotResult::Won);
            assert_eq!((c.queued_boundary, c.recovery_at), (7, w + 14_400));
            assert_eq!(
                finalize_at(&mut ballot, &mut pool, &mut c, w + 1000).unwrap_err(),
                ComfiError::InvalidClosureBallot.into()
            );
        }
        Ok(())
    }

    #[test]
    fn objections_settle_once_and_revisions_only_change_open_intervals() -> Result<()> {
        for (first, revise, expected) in [(1, false, (0, 2)), (2, false, (0, 1)), (0, true, (2, 1))]
        {
            let (mut pool, mut c, wallet) = fixture(5, 5);
            let mut a = open_at(&mut pool, &mut c, None, wallet, 1, 1, 0)?;
            let d = pool.cycle_duration_seconds;
            let mut choice = Standing::default();
            let mut r = ClosureVote::default();
            let e = Eligibility {
                funded: true,
                contributor: true,
            };
            for (i, count) in [5, 4, 6].into_iter().enumerate() {
                let now = i as i64 * d;
                a.sync(&mut pool, now)?;
                pool.electorate.funded = count;
                pool.refresh_guard()?;
                if i == first {
                    assert_eq!(
                        a.cast(
                            &mut r,
                            wallet,
                            1,
                            false,
                            now,
                            0,
                            &mut pool,
                            &mut choice,
                            Eligibility::default()
                        )
                        .unwrap_err(),
                        ComfiError::Unauthorized.into()
                    );
                    a.cast(&mut r, wallet, 1, false, now, 0, &mut pool, &mut choice, e)?;
                    assert_eq!(
                        a.cast(&mut r, wallet, 1, true, now, 0, &mut pool, &mut choice, e)
                            .unwrap_err(),
                        ComfiError::DuplicateClosureVote.into()
                    );
                }
                if revise && i == 1 {
                    a.cast(&mut r, wallet, 1, true, now, 1, &mut pool, &mut choice, e)?;
                }
            }
            let w = a.deadline;
            assert_eq!(
                a.cast(&mut r, wallet, 1, true, w, 1, &mut pool, &mut choice, e)
                    .unwrap_err(),
                ComfiError::VotingClosed.into()
            );
            assert_eq!(pool.ballot.won(w), expected.1 < 2);
            finalize_at(&mut a, &mut pool, &mut c, w + 99)?;
            assert_eq!((a.yes, a.no), expected);
            assert_eq!(a.denominator, 15);
            assert_eq!(a.passed(), expected.1 < 2);
        }
        assert_eq!(
            [0, 1, 10, 11, 30, 31].map(objections_required),
            [1, 1, 1, 2, 3, 4]
        );
        Ok(())
    }

    #[test]
    fn changing_fallback_at_a_cutoff_preserves_the_ending_interval() -> Result<()> {
        let (mut pool, mut c, wallet) = fixture(0, 2);
        let mut a = open_at(&mut pool, &mut c, None, wallet, 1, 1, 0)?;
        let d = pool.cycle_duration_seconds;
        let w = a.deadline;
        let mut r = ClosureVote::default();
        let mut choice = Standing::default();
        let e = Eligibility {
            funded: false,
            contributor: true,
        };
        a.cast(&mut r, wallet, 1, false, 1, 0, &mut pool, &mut choice, e)?;
        assert!(!pool.ballot.won(w));
        a.sync(&mut pool, d)?;
        pool.electorate.funded = 10;
        pool.refresh_guard()?;
        assert!(pool.ballot.won(w));
        assert_eq!(
            pool.ballot.check(w).unwrap_err(),
            ComfiError::ClosurePending.into()
        );
        assert_eq!(
            a.cast(&mut r, wallet, 1, true, d, 1, &mut pool, &mut choice, e)
                .unwrap_err(),
            ComfiError::Unauthorized.into()
        );
        finalize_at(&mut a, &mut pool, &mut c, w)?;
        assert_eq!((a.denominator, a.no, a.result), (22, 1, BallotResult::Won));
        Ok(())
    }

    #[test]
    fn closure_deadline_uses_committed_cycle_length_once() -> Result<()> {
        let (mut pool, mut c, opener) = fixture(1, 1);
        pool.cycle_duration_seconds = 60;
        let ballot = open_at(&mut pool, &mut c, None, opener, 1, 2, 30)?;
        pool.has_pending_config = true;
        pool.pending_cycle_duration_seconds = 120;
        pool.apply_pending_config();
        assert_eq!(pool.closure_timing.duration, 360);
        assert_eq!(ballot.deadline, 210);
        Ok(())
    }

    #[test]
    fn timing_bounds_and_both_derived_clocks_are_checked() -> Result<()> {
        assert_eq!(
            ClosureSettings::default().resolve(86_400)?.deadline(10)?,
            259_210
        );
        for (cycles, notice) in [(1, 0), (366, 2592000)] {
            let timing = ClosureSettings { cycles, notice }.resolve(366 * 86_400)?;
            let start = i64::MAX - timing.duration - notice.max(14400);
            assert_eq!(timing.deadline(start)?, start + timing.duration);
            assert_eq!(
                timing.deadline(start + 1).unwrap_err(),
                ComfiError::MathOverflow.into()
            );
        }
        for (cycles, notice) in [(0, 0), (367, 0), (1, -1), (1, 2592001)] {
            assert_eq!(
                ClosureSettings { cycles, notice }.resolve(1).err().unwrap(),
                ComfiError::InvalidClosureTiming.into()
            );
        }
        assert_eq!(
            ClosureSettings::default()
                .resolve(1)?
                .deadline(-1)
                .unwrap_err(),
            ComfiError::InvalidClosureTiming.into()
        );
        Ok(())
    }

    #[test]
    fn only_the_latest_expired_loss_can_be_replaced() -> Result<()> {
        let (mut pool, mut c, opener) = fixture(0, 2);
        let mut a = open_at(&mut pool, &mut c, None, opener, 1, 2, 30)?;
        assert_eq!(
            (
                a.fallback,
                a.denominator,
                a.threshold_bps,
                pool.next_proposal_id
            ),
            (true, 0, 1000, 9)
        );
        a.cast(
            &mut ClosureVote::default(),
            Pubkey::new_unique(),
            1,
            false,
            31,
            0,
            &mut pool,
            &mut Standing::default(),
            Eligibility {
                funded: false,
                contributor: true,
            },
        )?;
        let w = a.deadline;
        assert_eq!(
            a.finalize(w - 1).unwrap_err(),
            ComfiError::ClosureBallotLive.into()
        );
        assert_eq!(
            open_at(&mut pool, &mut c, Some(&mut a), opener, 2, 2, w - 1)
                .err()
                .unwrap(),
            ComfiError::ClosureBallotLive.into()
        );
        assert_eq!(
            open_at(&mut pool, &mut c, None, opener, 2, 2, w)
                .err()
                .unwrap(),
            ComfiError::InvalidClosureBallot.into()
        );
        assert_eq!(
            open_at(&mut pool, &mut c, Some(&mut a), opener, 3, 2, w)
                .err()
                .unwrap(),
            ComfiError::InvalidClosureBallot.into()
        );
        a.sync(&mut pool, w)?;
        assert!(!a.passed());
        pool.current_cycle += 1;
        assert_eq!(
            open_at(&mut pool, &mut c, Some(&mut a), opener, 2, 3, w)
                .err()
                .unwrap(),
            ComfiError::RepeatClosureNominator.into()
        );
        let mut b = open_at(
            &mut pool,
            &mut c,
            Some(&mut a),
            Pubkey::new_unique(),
            2,
            3,
            w,
        )?;
        assert_eq!(a.result, BallotResult::Lost);
        assert_eq!(
            a.finalize(w).unwrap_err(),
            ComfiError::InvalidClosureBallot.into()
        );
        assert_eq!(
            a.validate(&pool, &c).unwrap_err(),
            ComfiError::InvalidClosureBallot.into()
        );
        b.validate(&pool, &c)?;
        assert_eq!((b.sequence, b.threshold_bps, b.opened_at), (2, 1000, w));
        b.cast(
            &mut ClosureVote::default(),
            opener,
            1,
            false,
            w,
            0,
            &mut pool,
            &mut Standing::default(),
            Eligibility {
                funded: false,
                contributor: true,
            },
        )?;
        let expiry = b.deadline;
        let third = open_at(&mut pool, &mut c, Some(&mut b), opener, 3, 3, expiry)?;
        assert_eq!(third.nominator, opener);
        assert_eq!(c.notice_end, 0);
        Ok(())
    }

    #[test]
    fn automatic_seal_does_not_restart_notice() -> Result<()> {
        let (mut pool, mut c, wallet) = fixture(1, 1);
        let mut a = open_at(&mut pool, &mut c, None, wallet, 1, 1, 0)?;
        pool.enter_closure();
        pool.ballot.winning_deadline = 0;
        assert_eq!(
            a.cast(
                &mut ClosureVote::default(),
                wallet,
                1,
                false,
                1,
                0,
                &mut pool,
                &mut Standing::default(),
                Eligibility {
                    funded: true,
                    contributor: true
                }
            )
            .unwrap_err(),
            ComfiError::PoolIsClosing.into()
        );
        let w = a.deadline;
        finalize_at(&mut a, &mut pool, &mut c, w)?;
        assert_eq!(
            (
                c.notice_end,
                c.queued_boundary,
                pool.ballot.winning_deadline
            ),
            (0, 0, 0)
        );
        Ok(())
    }

    #[test]
    fn staged_member_choice_pauses_and_resumes_on_publication() -> Result<()> {
        let (mut pool, mut c, wallet) = fixture(2, 2);
        let key = Pubkey::new_unique();
        let mut data =
            create_test_member_data(c.pool, wallet, None, MemberStatus::Active, 10, true);
        let mut lamports = 1;
        let info = AccountInfo::new(
            &key,
            false,
            true,
            &mut lamports,
            &mut data,
            &crate::ID,
            false,
        );
        let mut next = Member::read_at(&info.try_borrow_data()?, 0)?;
        next.is_funded = false;
        pool.current_cycle = 0;
        let old = pool.electorate;
        let mut staged = pool.clone();
        staged.stage_voter(&info, 0, &next)?;
        let mut a = open_at(&mut pool, &mut c, None, wallet, 1, 1, 0)?;
        let mut choice = Standing::load(&info)?;
        a.cast(
            &mut ClosureVote::default(),
            wallet,
            1,
            false,
            1,
            0,
            &mut pool,
            &mut choice,
            Eligibility {
                funded: true,
                contributor: true,
            },
        )?;
        choice.save(&info)?;
        let d = pool.cycle_duration_seconds;
        pool.electorate.funded = 1;
        pool.publish_choices(old, d)?;
        let old = pool.electorate;
        next.is_funded = true;
        pool.stage_voter(&info, 1, &next)?;
        pool.publish_choices(old, 2 * d)?;
        a.sync(&mut pool, 3 * d)?;
        assert_eq!((a.denominator, a.no), (5, 2));
        assert!(!pool.ballot.won(3 * d));
        Ok(())
    }
}
