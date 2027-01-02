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

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default)]
struct HistoricalVote {
    version: u64,
    eligibility: Eligibility,
}

#[derive(AnchorSerialize, AnchorDeserialize, Default)]
struct VoterHistory {
    pinned: HistoricalVote,
    ending: HistoricalVote,
}

impl VoterHistory {
    fn at(&self, version: u64, current: Eligibility) -> Eligibility {
        if self.pinned.version == version {
            self.pinned.eligibility
        } else if self.ending.version == version {
            self.ending.eligibility
        } else {
            // No eligibility-changing write since the ballot opened.
            current
        }
    }

    fn load(data: &[u8]) -> Result<Self> {
        require!(
            data.len() >= Member::SPACE,
            ComfiError::IncompleteMemberList
        );
        Ok(Self::deserialize(
            &mut &data[Member::IMAGES..Member::SPACE],
        )?)
    }

    // Save the last committed version even when no ballot is open. A
    // ballot can open after this wallet's batch, before publication.
    fn save(info: &AccountInfo, current: Eligibility, pool: &Pool) -> Result<()> {
        let mut data = info.try_borrow_mut_data()?;
        let mut history = Self::load(&data)?;
        let version = pool.ballot.roster_version;
        if version != 0 {
            history.pinned = HistoricalVote {
                version,
                eligibility: history.at(version, current),
            };
        }
        history.ending = HistoricalVote {
            version: pool.electorate.version,
            eligibility: current,
        };
        Ok(history.serialize(&mut &mut data[Member::IMAGES..Member::SPACE])?)
    }
}

impl Pool {
    pub(crate) fn change_voter(
        &mut self,
        info: &AccountInfo,
        before: Option<&Member>,
        after: &Member,
    ) -> Result<()> {
        let old = before.map(Eligibility::of).unwrap_or_default();
        VoterHistory::save(info, old, self)?;
        self.electorate.adjust(old, Eligibility::of(after))?;
        self.electorate.advance()
    }

    pub(crate) fn stage_voter(
        &mut self,
        info: &AccountInfo,
        ending_cycle: u64,
        next: &Member,
    ) -> Result<()> {
        let committed = Member::read_at(&info.try_borrow_data()?, ending_cycle)?;
        VoterHistory::save(info, Eligibility::of(&committed), self)?;
        self.electorate.include(next)
    }
}

/// An unopposed ballot wins at expiry even without a finalizer. Clear the
/// prospective deadline as soon as objections irrevocably block closure.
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
    pub weight: u64,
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
    #[account(seeds = [b"member", pool.key().as_ref(), signer.key().as_ref()], bump = voter.bump,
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

    fn cast(
        &mut self,
        receipt: &mut ClosureVote,
        wallet: Pubkey,
        bump: u8,
        approve: bool,
        now: i64,
        weight: u64,
        pool: &mut Pool,
    ) -> Result<()> {
        require!(
            self.result == BallotResult::Voting && now >= self.opened_at && now < self.deadline,
            ComfiError::VotingClosed
        );
        require!(weight > 0, ComfiError::Unauthorized);
        require!(receipt.schema == 0, ComfiError::DuplicateClosureVote);
        require!(
            weight <= self.voting_cycles
                && self
                    .yes
                    .checked_add(self.no)
                    .and_then(|total| total.checked_add(weight))
                    .ok_or(ComfiError::MathOverflow)?
                    <= self.denominator,
            ComfiError::InvalidClosureBallot
        );
        let count = if approve { &mut self.yes } else { &mut self.no };
        *count = count.checked_add(weight).ok_or(ComfiError::MathOverflow)?;
        if !pool.is_closing && !self.passed() {
            pool.ballot.winning_deadline = 0;
        }
        *receipt = ClosureVote {
            schema: 1,
            bump,
            pool: self.pool,
            sequence: self.sequence,
            wallet,
            approve,
            weight,
        };
        Ok(())
    }
}

fn published_voter(
    voter: &Account<Member>,
    pool: &Pool,
    version: u64,
) -> Result<(Member, Eligibility)> {
    let info = voter.to_account_info();
    let data = info.try_borrow_data()?;
    let published = Member::read_at(&data, pool.current_cycle)?;
    require!(
        published.wallet == voter.wallet
            && published.pool == voter.pool
            && published.bump == voter.bump,
        ComfiError::Unauthorized
    );
    let eligibility = VoterHistory::load(&data)?.at(version, Eligibility::of(&published));
    Ok((published, eligibility))
}

pub(crate) fn open(ctx: Context<OpenClosureBallot>, sequence: u64) -> Result<()> {
    let a = ctx.accounts;
    let now = Clock::get()?.unix_timestamp;
    let (member, _) = published_voter(&a.voter, &a.pool, a.pool.electorate.version)?;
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
    let denominator = if fallback {
        roster.contributors
    } else {
        roster.funded
    };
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
        denominator: u64::from(denominator)
            .checked_mul(pool.close_deadline_cycles)
            .ok_or(ComfiError::MathOverflow)?,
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
    control.ballot_sequence = sequence;
    pool.ballot = BallotGuard {
        sequence,
        roster_version: roster.version,
        winning_deadline: deadline,
        notice_seconds: pool.closure_timing.notice,
    };
    Ok(ballot)
}

pub(crate) fn vote(ctx: Context<VoteClosure>, approve: bool) -> Result<()> {
    let a = ctx.accounts;
    a.ballot.validate(&a.pool, &a.control)?;
    let now = Clock::get()?.unix_timestamp;
    a.pool.ballot.check(now)?;
    let (member, eligibility) = published_voter(&a.voter, &a.pool, a.ballot.roster_version)?;
    require!(
        eligibility.eligible(a.ballot.fallback),
        ComfiError::Unauthorized
    );
    let weight = member.cycle_vote_weight(&a.pool, a.ballot.voting_cycles);
    a.ballot.cast(
        &mut a.receipt,
        a.signer.key(),
        ctx.bumps.receipt,
        approve,
        now,
        weight,
        &mut a.pool,
    )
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
    ballot.finalize(now)?;
    if ballot.result == BallotResult::Won {
        control.request_closure(pool, now)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::tests::{create_test_member_data, create_test_pool};

    fn eligibility(voter: &Account<Member>, pool: &Pool, version: u64) -> Result<Eligibility> {
        Ok(published_voter(voter, pool, version)?.1)
    }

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
            assert_eq!(ballot.denominator, u64::from(funded) * 3);
            assert!(pool.ballot.won(w));
            finalize_at(&mut ballot, &mut pool, &mut c, w + 999)?;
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
    fn objections_use_the_proposal_cycle_weight() -> Result<()> {
        let (mut pool, mut c, opener) = fixture(10, 10);
        pool.member_obligation_amount = 10;
        let mut voter = Member::read_at(
            &create_test_member_data(c.pool, opener, None, MemberStatus::Active, 0, true),
            0,
        )?;
        let mut ballot = open_at(&mut pool, &mut c, None, opener, 1, 2, 30)?;
        assert_eq!(ballot.denominator, 30);
        voter.funded_cycle_streak = 2;
        let weight = voter.cycle_vote_weight(&pool, ballot.voting_cycles);
        assert_eq!(weight, 2);
        voter.surplus_amount = 10;
        assert_eq!(voter.cycle_vote_weight(&pool, 3), 2);
        voter.surplus_amount = u64::MAX;
        assert_eq!(voter.cycle_vote_weight(&pool, 3), 3);
        let mut receipt = ClosureVote::default();
        ballot.cast(&mut receipt, opener, 1, false, 31, weight, &mut pool)?;
        assert_eq!((receipt.weight, ballot.no), (2, 2));
        assert!(ballot.passed());
        assert_eq!(
            ballot
                .cast(&mut receipt, opener, 1, false, 32, 3, &mut pool)
                .unwrap_err(),
            ComfiError::DuplicateClosureVote.into()
        );
        ballot.cast(
            &mut ClosureVote::default(),
            Pubkey::new_unique(),
            1,
            false,
            33,
            1,
            &mut pool,
        )?;
        assert!(!ballot.passed());
        assert_eq!(pool.ballot.winning_deadline, 0);
        let w = ballot.deadline;
        finalize_at(&mut ballot, &mut pool, &mut c, w)?;
        assert_eq!(ballot.result, BallotResult::Lost);
        assert!(!pool.is_closing && c.queued_boundary == 0);
        assert_eq!(
            [0, 1, 10, 11, 30, 31].map(objections_required),
            [1, 1, 1, 2, 3, 4]
        );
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
            (true, 6, 1000, 9)
        );
        a.cast(
            &mut ClosureVote::default(),
            Pubkey::new_unique(),
            1,
            false,
            31,
            1,
            &mut pool,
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
            1,
            &mut pool,
        )?;
        let expiry = b.deadline;
        let third = open_at(&mut pool, &mut c, Some(&mut b), opener, 3, 3, expiry)?;
        assert_eq!(third.nominator, opener);
        assert_eq!(c.notice_end, 0);
        Ok(())
    }

    #[test]
    fn threshold_crossing_after_an_automatic_seal_only_updates_the_ballot() -> Result<()> {
        let (mut pool, mut c, opener) = fixture(1, 1);
        let mut ballot = open_at(&mut pool, &mut c, None, opener, 1, 2, 0)?;
        pool.enter_closure();
        pool.ballot.winning_deadline = 0; // automatic publication
        let mut receipt = ClosureVote::default();
        let wallet = Pubkey::new_unique();
        ballot.cast(&mut receipt, wallet, 3, true, 1, 1, &mut pool)?;
        assert_eq!(
            ballot
                .cast(&mut receipt, wallet, 3, true, 2, 1, &mut pool)
                .unwrap_err(),
            ComfiError::DuplicateClosureVote.into()
        );
        ballot.finalize(ballot.deadline + 1)?;
        assert_eq!(ballot.result, BallotResult::Won);
        assert_eq!(pool.ballot.winning_deadline, 0);
        Ok(())
    }

    #[test]
    fn locked_vote_is_unique_and_protects_even_an_unfinalized_win() -> Result<()> {
        let (mut pool, mut c, opener) = fixture(3, 5);
        let mut a = open_at(&mut pool, &mut c, None, opener, 1, 1, 0)?;
        let w = a.deadline;
        let wallet = Pubkey::new_unique();
        let mut receipt = ClosureVote::default();
        assert_eq!(
            a.cast(&mut receipt, wallet, 3, true, 0, 0, &mut pool)
                .unwrap_err(),
            ComfiError::Unauthorized.into()
        );
        a.cast(&mut receipt, wallet, 3, true, 0, 1, &mut pool)?;
        assert_eq!(
            a.cast(&mut receipt, wallet, 3, false, 1, 1, &mut pool)
                .unwrap_err(),
            ComfiError::DuplicateClosureVote.into()
        );
        assert_eq!(
            (receipt.wallet, receipt.sequence, receipt.approve),
            (wallet, 1, true)
        );
        pool.vote_threshold = 10_000;
        pool.closure_timing.notice = 0;
        pool.electorate.funded = 9;
        a.cast(
            &mut ClosureVote::default(),
            Pubkey::new_unique(),
            1,
            true,
            w - 1,
            1,
            &mut pool,
        )?;
        assert_eq!(
            (a.yes, a.no, a.denominator, a.notice_seconds),
            (2, 0, 9, 86_400)
        );
        assert_eq!(
            a.cast(
                &mut ClosureVote::default(),
                Pubkey::new_unique(),
                1,
                false,
                w,
                1,
                &mut pool
            )
            .unwrap_err(),
            ComfiError::VotingClosed.into()
        );
        pool.ballot.check(w - 1)?;
        assert_eq!(
            pool.ballot.check(w).unwrap_err(),
            ComfiError::ClosurePending.into()
        );
        assert_eq!(
            open_at(&mut pool, &mut c, Some(&mut a), opener, 2, 2, w)
                .err()
                .unwrap(),
            ComfiError::ClosurePending.into()
        );
        assert_eq!(a.result, BallotResult::Voting);
        let mut idle = pool.clone();
        idle.scanning_withdrawals = false;
        idle.cycle_started_at = w - 1;
        idle.ensure_cycle_current_at(w - 1)?;
        assert_eq!(
            idle.ensure_cycle_current_at(w).unwrap_err(),
            ComfiError::ClosurePending.into()
        );
        assert_eq!(
            idle.ensure_boundary_eligible(w).unwrap_err(),
            ComfiError::ClosurePending.into()
        );
        idle.cycle_started_at = w - idle.effective_cycle_duration();
        idle.ensure_boundary_eligible(w)?;
        a.finalize(w + 999)?;
        assert_eq!(a.result, BallotResult::Won);
        assert_eq!(pool.ballot.winning_deadline, w);
        assert_eq!(pool.next_proposal_id, 9);
        Ok(())
    }

    #[test]
    fn a_ballot_opened_after_staging_survives_folding_and_later_mutations() -> Result<()> {
        let (mut pool, mut c, _) = fixture(0, 1);
        let wallet = Pubkey::new_unique();
        let key = Pubkey::new_unique();
        let mut data =
            create_test_member_data(c.pool, wallet, None, MemberStatus::Active, 10, false);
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
        let mut voter = Account::<Member>::try_from(&info)?;
        let mut successor = (*voter).clone();
        successor.status = MemberStatus::Exited;
        successor.total_contributions = 0;
        let mut staged = pool.clone();
        staged.electorate.contributors = 0;
        staged.stage_voter(&info, 0, &successor)?;
        successor.stage(&info, 1)?;
        let opener = voter.wallet;
        let ballot = open_at(&mut pool, &mut c, None, opener, 1, 1, 0)?;
        pool.current_cycle = 1;
        pool.electorate = staged.electorate;
        pool.electorate.advance()?;
        Member::select(&mut voter, 1, true)?;
        assert!(!eligibility(&voter, &pool, 2)?.eligible(true));
        assert!(eligibility(&voter, &pool, ballot.roster_version)?.eligible(ballot.fallback));
        for version in 2..6 {
            assert_eq!(pool.electorate.version, version);
            pool.stage_voter(&info, version - 1, &successor)?;
            successor.stage(&info, version)?;
            pool.current_cycle = version;
            pool.electorate.advance()?;
            assert!(eligibility(&voter, &pool, ballot.roster_version)?.eligible(true));
        }
        Ok(())
    }

    #[test]
    fn new_join_first_deposit_and_departure_cannot_rewrite_an_active_ballot() -> Result<()> {
        let (mut pool, mut c, opener) = fixture(0, 1);
        let ballot = open_at(&mut pool, &mut c, None, opener, 1, 1, 0)?;
        let key = Pubkey::new_unique();
        let mut data = create_test_member_data(
            c.pool,
            Pubkey::new_unique(),
            None,
            MemberStatus::Active,
            0,
            false,
        );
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
        let mut voter = Account::<Member>::try_from(&info)?;
        pool.change_voter(&info, None, &voter)?;
        let old = (*voter).clone();
        voter.total_contributions = 1;
        pool.change_voter(&info, Some(&old), &voter)?;
        voter.exit(&crate::ID)?;
        assert!(!eligibility(&voter, &pool, ballot.roster_version)?.eligible(true));
        assert_eq!(pool.electorate.contributors, 2);
        let old = (*voter).clone();
        voter.status = MemberStatus::Leaving;
        pool.change_voter(&info, Some(&old), &voter)?;
        voter.exit(&crate::ID)?;
        assert_eq!(pool.electorate.contributors, 1);
        assert!(!eligibility(&voter, &pool, ballot.roster_version)?.eligible(true));
        assert_eq!(
            open_at(&mut pool, &mut c, None, opener, 2, 1, 1)
                .err()
                .unwrap(),
            ComfiError::InvalidClosureBallot.into()
        );
        assert_eq!(
            VoterHistory::load(&[0; Member::IMAGES]).err().unwrap(),
            ComfiError::IncompleteMemberList.into()
        );
        Ok(())
    }
}
