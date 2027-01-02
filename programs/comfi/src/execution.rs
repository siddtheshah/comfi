//! ADR 0011. Each scan publishes an immutable window. Only settlement
//! consumes its receipt. A provider attempt never owns a progress cursor.
use crate::*;
use anchor_lang::system_program;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Disposition {
    #[default]
    Pending,
    Executed,
    Superseded,
    Deferred,
    Failed,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ExecutionReason {
    #[default]
    None,
    WindowElapsed,
    StaleAuthority,
    Unavailable,
    Shortfall,
    InvalidChange,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ExecutionRecord {
    pub first_eligible: Option<u64>,
    pub transition: u64,
    pub expiry: i64,
    pub disposition: Disposition,
    pub reason: ExecutionReason,
    pub successor_due: Option<u64>,
    pub predecessor: Option<u64>,
    pub successor: Option<u64>,
}

impl ExecutionRecord {
    pub const SPACE: usize = 4 * 9 + 16 + 2;
}

impl Proposal {
    pub(crate) fn open_window(&mut self, cycle: u64, transition: u64, boundary: i64) -> Result<()> {
        let last = self
            .terms
            .last_eligible_cycle(self.terms.runtime.first_eligible.unwrap_or(cycle))?;
        let expiry = self.terms.execution_deadline(boundary)?;
        let r = &mut self.terms.runtime;
        require!(
            self.state == ProposalState::Executable
                && transition > r.transition
                && (r.first_eligible.is_none() || r.disposition == Disposition::Deferred),
            ComfiError::InvalidRolloverProposal
        );
        r.first_eligible.get_or_insert(cycle);
        r.transition = transition;
        r.expiry = expiry;
        r.disposition = Disposition::Pending;
        r.reason = ExecutionReason::None;
        if cycle > last {
            self.failed(cycle, ExecutionReason::WindowElapsed)?;
        }
        Ok(())
    }

    pub(crate) fn unavailable(&mut self, cycle: u64, reason: ExecutionReason) -> Result<()> {
        let first = self
            .terms
            .runtime
            .first_eligible
            .ok_or(ComfiError::InvalidRolloverProposal)?;
        if cycle >= self.terms.last_eligible_cycle(first)? {
            return self.failed(cycle, reason);
        }
        self.executable_cycle = cycle.checked_add(1).ok_or(ComfiError::MathOverflow)?;
        self.terms.runtime.disposition = Disposition::Deferred;
        self.terms.runtime.reason = reason;
        Ok(())
    }

    pub(crate) fn failed(&mut self, cycle: u64, reason: ExecutionReason) -> Result<()> {
        let due = self
            .terms
            .policy
            .repropose_after
            .map(|d| {
                cycle
                    .checked_add(u64::from(d))
                    .ok_or(ComfiError::MathOverflow)
            })
            .transpose()?;
        self.state = ProposalState::Failed;
        self.terms.runtime.disposition = Disposition::Failed;
        self.terms.runtime.reason = reason;
        self.terms.runtime.successor_due = due;
        Ok(())
    }
    pub(crate) fn supersede(&mut self, reason: ExecutionReason) {
        self.state = ProposalState::Superseded;
        self.terms.runtime.disposition = Disposition::Superseded;
        self.terms.runtime.reason = reason;
        self.terms.runtime.successor_due = None;
    }
    pub(crate) fn executed(&mut self) {
        self.state = ProposalState::Executed;
        self.terms.runtime.disposition = Disposition::Executed;
        self.terms.runtime.reason = ExecutionReason::None;
        self.terms.runtime.successor_due = None;
    }
}

#[account]
#[derive(InitSpace)]
pub struct ExecutionReceipt {
    pub schema: u8,
    pub bump: u8,
    pub pool: Pubkey,
    pub transition: u64,
    pub proposal: u64,
    pub cycle: u64,
    pub expiry: i64,
    pub operations: u64,
    pub successor_due: u64,
    pub target: Pubkey,
    pub disposition: u8,
    pub reason: u8,
    pub ticket: u64,
}

impl ExecutionReceipt {
    pub const SPACE: usize = 256;

    pub(crate) fn snapshot(&mut self, p: &Proposal) {
        self.operations = u64::from(p.terms.runtime.disposition == Disposition::Executed);
        self.successor_due = p.terms.runtime.successor_due.unwrap_or(0);
        self.disposition = p.terms.runtime.disposition as u8;
        self.reason = p.terms.runtime.reason as u8;
    }

    pub(crate) fn check(&self, p: &Proposal, cycle: u64) -> Result<()> {
        let r = p.terms.runtime;
        require!(
            self.schema == 1
                && self.pool == p.pool
                && self.transition == r.transition
                && self.cycle == cycle
                && self.proposal == p.id
                && self.expiry == r.expiry
                && self.disposition == r.disposition as u8
                && self.reason == r.reason as u8,
            ComfiError::InvalidExecutionReceipt
        );
        Ok(())
    }

    pub(crate) fn load<'info>(info: &AccountInfo<'info>, p: &Proposal, cycle: u64) -> Result<Self> {
        let r = Self::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        r.check(p, cycle)?;
        let (key, bump) = Self::address(p);
        require!(
            info.owner == &crate::ID && key == info.key() && bump == r.bump,
            ComfiError::InvalidExecutionReceipt
        );
        Ok(r)
    }

    fn address(p: &Proposal) -> (Pubkey, u8) {
        Pubkey::find_program_address(
            &[
                b"receipt",
                p.pool.as_ref(),
                &p.terms.runtime.transition.to_le_bytes(),
                &p.id.to_le_bytes(),
            ],
            &crate::ID,
        )
    }

    #[inline(never)]
    pub(crate) fn allocate<'info>(
        payer: &Signer<'info>,
        info: &AccountInfo<'info>,
        p: &Proposal,
        cycle: u64,
        target: Pubkey,
        ticket: u64,
    ) -> Result<()> {
        let (key, bump) = Self::address(p);
        require!(
            key == info.key()
                && info.is_writable
                && info.owner == &system_program::ID
                && info.data_is_empty(),
            ComfiError::InvalidExecutionReceipt
        );
        let rent = Rent::get()?
            .minimum_balance(Self::SPACE)
            .saturating_sub(info.lamports());
        if rent > 0 {
            system_program::transfer(
                CpiContext::new(
                    system_program::ID,
                    system_program::Transfer {
                        from: payer.to_account_info(),
                        to: info.clone(),
                    },
                ),
                rent,
            )?;
        }
        let signer: &[&[u8]] = &[
            b"receipt",
            p.pool.as_ref(),
            &p.terms.runtime.transition.to_le_bytes(),
            &p.id.to_le_bytes(),
            &[bump],
        ];
        system_program::allocate(
            CpiContext::new_with_signer(
                system_program::ID,
                system_program::Allocate {
                    account_to_allocate: info.clone(),
                },
                &[signer],
            ),
            Self::SPACE as u64,
        )?;
        system_program::assign(
            CpiContext::new_with_signer(
                system_program::ID,
                system_program::Assign {
                    account_to_assign: info.clone(),
                },
                &[signer],
            ),
            &crate::ID,
        )?;
        let mut receipt = Self {
            schema: 1,
            bump,
            pool: p.pool,
            transition: p.terms.runtime.transition,
            proposal: p.id,
            cycle,
            expiry: p.terms.runtime.expiry,
            operations: 0,
            successor_due: 0,
            target,
            disposition: 0,
            reason: 0,
            ticket,
        };
        receipt.snapshot(p);
        receipt.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])
    }
}

pub(crate) fn installation_key(a: ProposalAction) -> Option<Pubkey> {
    match a {
        ProposalAction::InstallAutomation { installation, .. } => Some(installation),
        _ => a.governed_installation(),
    }
}

/// Tickets are assigned in ascending inventory order per installation, not
/// globally. Installation A can never delay an attempt on installation B.
#[inline(never)]
pub(crate) fn scan<'info>(
    progress: &RolloverProgress,
    c: &Control,
    p: &mut Proposal,
    payer: &Signer<'info>,
    accounts: &mut std::slice::Iter<'_, AccountInfo<'info>>,
) -> Result<bool> {
    if p.state != ProposalState::Executable
        || p.terms.group != MergeGroup::Independent
        || p.executable_cycle > progress.ending_cycle
        || p.executable_after > progress.cutoff
    {
        return Ok(false);
    }
    let cycle = progress.ending_cycle;
    if progress.locked && p.terms.runtime.first_eligible.is_none() {
        return Ok(false);
    }
    p.open_window(cycle, c.transition, c.boundary)?;
    if progress.locked && p.state == ProposalState::Executable {
        p.unavailable(cycle, ExecutionReason::Unavailable)?;
    }
    let receipt = accounts.next().ok_or(ComfiError::InvalidExecutionReceipt)?;
    let mut ticket = 0;
    let target = match p.action {
        ProposalAction::AdmitMember {
            candidate_wallet, ..
        } => candidate_wallet,
        ProposalAction::EvictMember { member } => member,
        _ => installation_key(p.action).unwrap_or(p.pool),
    };
    if p.action.is_automation_action() && p.state == ProposalState::Executable && !progress.locked {
        let info = accounts
            .next()
            .ok_or(ComfiError::InvalidAutomationInstallation)?;
        require!(
            info.key() == target && info.is_writable && info.owner == &crate::ID,
            ComfiError::InvalidAutomationInstallation
        );
        let mut inst = AutomationInstallation::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        require!(
            inst.pool == p.pool,
            ComfiError::InvalidAutomationInstallation
        );
        ticket = inst.enqueue(c.transition)?;
        inst.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])?;
    }
    ExecutionReceipt::allocate(payer, receipt, p, cycle, target, ticket)?;
    Ok(true)
}

impl AutomationInstallation {
    fn enqueue(&mut self, transition: u64) -> Result<u64> {
        if self.queue_transition != transition {
            self.queue_transition = transition;
            self.enqueued = 0;
            self.resolved = 0;
        }
        let ticket = self.enqueued;
        self.enqueued = ticket.checked_add(1).ok_or(ComfiError::MathOverflow)?;
        Ok(ticket)
    }

    fn check_ticket(&self, transition: u64, ticket: u64) -> Result<()> {
        require!(
            self.queue_transition == transition
                && self.resolved == ticket
                && ticket < self.enqueued,
            ComfiError::EarlierProposalRequired
        );
        Ok(())
    }
}

#[derive(Accounts)]
pub struct AttemptAutomation<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut,has_one=pool,seeds=[Control::SEED,pool.key().as_ref()],bump=control.bump)]
    pub control: Box<Account<'info, Control>>,
    #[account(has_one=pool,seeds=[RolloverProgress::SEED,pool.key().as_ref()],bump)]
    pub progress: Box<Account<'info, RolloverProgress>>,
    #[account(mut,has_one=pool,seeds=[Proposal::SEED,pool.key().as_ref(),&proposal.id.to_le_bytes()],bump=proposal.bump)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(mut,has_one=pool,seeds=[b"receipt",pool.key().as_ref(),&control.transition.to_le_bytes(),&proposal.id.to_le_bytes()],bump=receipt.bump)]
    pub receipt: Box<Account<'info, ExecutionReceipt>>,
    #[account(mut,has_one=pool,seeds=[automation::AUTOMATION_INSTALLATION_SEED,pool.key().as_ref(),installation.instance.as_ref()],bump=installation.bump)]
    pub installation: Box<Account<'info, AutomationInstallation>>,
}

fn validate_attempt(
    pool: &Pool,
    c: &Control,
    progress: &RolloverProgress,
    p: &Proposal,
    r: &ExecutionReceipt,
    expected: Checkpoint,
) -> Result<()> {
    require!(
        c.schema == 1
            && expected.owner == TransitionOwner::Rollover
            && c.owner == expected.owner
            && c.transition == expected.transition
            && c.phase == expected.phase
            && c.batch == expected.batch
            && c.ending_cycle == expected.cycle
            && c.ending_cycle == pool.current_cycle
            && pool.scanning_withdrawals
            && !pool.is_locked
            && !pool.is_closing
            && progress.active
            && !progress.locked
            && progress.phase == c.phase
            && progress.ending_cycle == c.ending_cycle
            && progress.work_cursor == c.work_cursor
            && progress.scan_cursor == c.scan_cursor
            && progress.cutoff == c.cutoff
            && matches!(
                c.phase,
                RolloverPhase::Actions | RolloverPhase::Effects | RolloverPhase::Payments
            )
            && p.id < c.inventory_bound
            && p.state == ProposalState::Executable
            && p.executable_cycle <= c.ending_cycle
            && p.executable_after <= c.cutoff
            && r.transition == c.transition
            && p.terms.runtime.disposition == Disposition::Pending
            && r.expiry == p.terms.execution_deadline(c.boundary)?,
        ComfiError::InvalidRolloverProgress
    );
    r.check(p, c.ending_cycle)
}

pub(crate) fn attempt<'info>(
    ctx: Context<'info, AttemptAutomation<'info>>,
    expected: Checkpoint,
) -> Result<()> {
    let a = ctx.accounts;
    validate_attempt(
        &a.pool,
        &a.control,
        &a.progress,
        &a.proposal,
        &a.receipt,
        expected,
    )?;
    let now = Clock::get()?.unix_timestamp;
    a.control.check_attempt(&a.pool, now)?;
    resolve_automation(
        &a.pool,
        &mut a.proposal,
        &mut a.installation,
        &mut a.receipt,
        ctx.remaining_accounts,
        now,
    )
}

fn resolve_automation<'info>(
    pool: &Account<'info, Pool>,
    p: &mut Account<'info, Proposal>,
    inst: &mut Account<'info, AutomationInstallation>,
    receipt: &mut ExecutionReceipt,
    accounts: &'info [AccountInfo<'info>],
    now: i64,
) -> Result<()> {
    require!(
        installation_key(p.action) == Some(inst.key()) && receipt.target == inst.key(),
        ComfiError::ProposalTargetMismatch
    );
    inst.check_ticket(receipt.transition, receipt.ticket)?;
    if now >= receipt.expiry {
        // Only ComFi's own accounts. No external program, roles or CPI.
        if automation::current_binding(p, inst, accounts, now, None)? {
            p.unavailable(receipt.cycle, ExecutionReason::WindowElapsed)?;
        } else {
            p.supersede(ExecutionReason::StaleAuthority);
        }
    } else if automation::rollover_automation(pool, p, inst, now, accounts)? {
        p.executed();
    } else {
        p.supersede(ExecutionReason::StaleAuthority);
    }
    inst.resolved = inst
        .resolved
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;
    receipt.snapshot(p);
    Ok(())
}

#[derive(Accounts)]
pub struct MaterializeSuccessor<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(has_one=pool,seeds=[Control::SEED,pool.key().as_ref()],bump=control.bump)]
    pub control: Box<Account<'info, Control>>,
    #[account(mut,has_one=pool,seeds=[Proposal::SEED,pool.key().as_ref(),&predecessor.id.to_le_bytes()],bump=predecessor.bump)]
    pub predecessor: Box<Account<'info, Proposal>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init,payer=payer,space=Proposal::SPACE,seeds=[Proposal::SEED,pool.key().as_ref(),&pool.next_proposal_id.to_le_bytes()],bump)]
    pub successor: Box<Account<'info, Proposal>>,
    pub system_program: Program<'info, System>,
}

fn check_due(pool: &Pool, previous: &Proposal) -> Result<()> {
    let r = previous.terms.runtime;
    require!(
        !pool.is_closing
            && !pool.is_locked
            && !pool.scanning_withdrawals
            && pool.rollover_cursor.is_none()
            && matches!(
                previous.state,
                ProposalState::Failed | ProposalState::FundingFailed
            )
            && previous.terms.group != MergeGroup::Closure
            && r.disposition == Disposition::Failed
            && r.successor_due.is_some_and(|due| pool.current_cycle >= due)
            && r.successor.is_none(),
        ComfiError::SuccessorNotDue
    );
    Ok(())
}

fn fresh_vote(
    pool: &Pool,
    previous: &mut Proposal,
    bump: u8,
    now: i64,
    rules: (u64, ExecutionMode, u32),
    target_is_voter: bool,
) -> Result<Proposal> {
    check_due(pool, previous)?;
    let (cycles, execution_mode, threshold) = rules;
    // Never open a partial cycle. A late claim queues for the next full cycle.
    let (first, start, state) = if now == pool.cycle_started_at {
        (pool.current_cycle, now, ProposalState::Open)
    } else {
        (
            pool.current_cycle
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?,
            pool.next_cycle_start()?,
            ProposalState::Queued,
        )
    };
    let (voting_cycle, deadline_cycle, deadline) = pool.voting_window(first, cycles, start)?;
    let mut terms = previous.terms;
    terms.tally = crate::CycleTally::new();
    terms.runtime = ExecutionRecord {
        predecessor: Some(previous.id),
        ..Default::default()
    };
    previous.terms.runtime.successor = Some(pool.next_proposal_id);
    Ok(Proposal {
        pool: previous.pool,
        id: pool.next_proposal_id,
        proposer: previous.proposer,
        action: previous.action,
        yes_votes: 0,
        no_votes: 0,
        voting_cycle,
        deadline_cycle,
        executable_cycle: 0,
        deadline,
        executable_after: 0,
        state,
        bump,
        execution_mode,
        vote_threshold: if terms.policy.blocking {
            threshold.max(6667)
        } else {
            threshold
        },
        target_is_voter,
        action_binding: previous.action_binding,
        terms,
    })
}

/// Financial successors must not resurrect revoked authority during the
/// interval between the failure receipt and the opening of a new ballot.
fn verify_spender(
    pool: &Account<Pool>,
    spender: Pubkey,
    installation: Option<Pubkey>,
    accounts: &[AccountInfo],
) -> Result<()> {
    if let Some(key) = installation {
        let [info, program, data] = accounts else {
            return err!(ComfiError::InvalidAutomationInstallation);
        };
        require!(
            info.key() == key && info.owner == &crate::ID,
            ComfiError::InvalidAutomationInstallation
        );
        let link = AutomationInstallation::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        require!(
            link.pool == pool.key()
                && governance::eligible_provider(&link, key, spender, program, data)?,
            ComfiError::StaleAutomationProposal
        );
    } else {
        let [info] = accounts else {
            return err!(ComfiError::InvalidWithdrawalAccount);
        };
        require!(
            info.key() == spender && info.owner == &crate::ID,
            ComfiError::InvalidWithdrawalAccount
        );
        let member = Member::read_at(&info.try_borrow_data()?, pool.current_cycle)?;
        require!(
            member.pool == pool.key()
                && member.status == MemberStatus::Active
                && member.can_request_spend(),
            ComfiError::MemberNotActive
        );
        require!(member.is_funded_for_pool(pool), ComfiError::MemberNotFunded);
    }
    Ok(())
}

pub(crate) fn materialize(ctx: Context<MaterializeSuccessor>) -> Result<()> {
    let a = ctx.accounts;
    let pool = &mut a.pool;
    let p = &mut a.predecessor;
    let now = Clock::get()?.unix_timestamp;
    check_due(pool, p)?;
    require!(
        a.control.schema == 1
            && a.control.owner == TransitionOwner::Open
            && now >= pool.cycle_started_at,
        ComfiError::SuccessorNotDue
    );
    pool.ensure_cycle_current_at(now)?;
    let action = p.action;
    let mut rules = (
        pool.get_proposal_deadline_cycles(&action),
        pool.get_proposal_execution_mode(&action),
        pool.vote_threshold,
    );
    let mut voter = false;
    let accounts = ctx.remaining_accounts;
    let history = terms::EditHistory::load(&pool.to_account_info())?;
    require!(history.current(&p.terms), ComfiError::StaleProposalTarget);
    if let ProposalAction::ApproveWithdrawal { request } = action {
        let [info, authority @ ..] = accounts else {
            return err!(ComfiError::InvalidWithdrawalAccount);
        };
        require!(
            info.key() == request && info.owner == &crate::ID && info.is_writable,
            ComfiError::InvalidWithdrawalAccount
        );
        let mut req = WithdrawalRequest::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        require!(
            req.pool == p.pool
                && req.id == p.terms.target_version
                && req.requires_proposal
                && req.retry_proposal == Some(p.id)
                && req.status == WithdrawalStatus::FundingFailed,
            ComfiError::InvalidWithdrawalAccount
        );
        verify_spender(pool, req.requester, req.installation, authority)?;
        req.retry_proposal = Some(pool.next_proposal_id);
        req.status = WithdrawalStatus::Pending;
        req.failure = None;
        req.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])?;
    } else {
        let (binding, version) =
            governance::bind_action(pool.key(), pool.current_cycle, action, accounts)?;
        require!(
            binding == p.action_binding && version == p.terms.target_version,
            ComfiError::StaleProposalTarget
        );
        if let ProposalAction::SetSpenderLimit { member, .. } = action {
            if binding.is_some() {
                verify_spender(pool, member, binding, accounts)?;
            }
        } else if action.is_automation_action() {
            let (info, rest) = accounts
                .split_first()
                .ok_or(ComfiError::InvalidAutomationInstallation)?;
            let mut inst =
                AutomationInstallation::try_deserialize(&mut &info.try_borrow_data()?[..])?;
            let (spec, deployment) = if matches!(action, ProposalAction::UninstallAutomation { .. })
            {
                (rest, None)
            } else {
                let [_, program, data] = rest else {
                    return err!(ComfiError::InvalidAutomationProgram);
                };
                (&rest[..1], Some((program, data)))
            };
            require!(
                automation::current_binding(p, &inst, spec, now, deployment)?,
                ComfiError::StaleAutomationProposal
            );
            if action.governed_installation().is_some() {
                let g = &mut inst.governance;
                rules = (g.deadline_cycles, g.execution_mode, g.vote_threshold);
                if p.proposer == info.key() {
                    require!(
                        info.is_writable && g.pending_proposals < g.max_pending_proposals,
                        ComfiError::AutomationProposalLimitReached
                    );
                    g.pending_proposals = g
                        .pending_proposals
                        .checked_add(1)
                        .ok_or(ComfiError::MathOverflow)?;
                    inst.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])?;
                }
            }
        } else if matches!(action, ProposalAction::EvictMember { .. }) {
            let member = Member::read_at(&accounts[0].try_borrow_data()?, pool.current_cycle)?;
            voter = member.is_funded_for_pool(pool) && member.meets_voting_maturation(pool);
        } else if let ProposalAction::AdmitMember { vouched_by, .. } = action {
            let [_, inviter] = accounts else {
                return err!(ComfiError::ProposalTargetMismatch);
            };
            require!(
                inviter.key() == p.proposer && inviter.owner == &crate::ID,
                ComfiError::Unauthorized
            );
            let member = Member::read_at(&inviter.try_borrow_data()?, pool.current_cycle)?;
            require!(
                member.wallet == vouched_by && member.status == MemberStatus::Active,
                ComfiError::MemberNotActive
            );
            member.ensure_governance_eligibility(pool, action)?;
        }
    }
    a.successor
        .set_inner(fresh_vote(pool, p, ctx.bumps.successor, now, rules, voter)?);
    pool.next_proposal_id = pool
        .next_proposal_id
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::AccountDeserialize;

    fn account<T: AccountDeserialize + AccountSerialize + Clone + Owner>(
        size: usize,
    ) -> Result<Account<'static, T>> {
        let info = Box::leak(Box::new(AccountInfo::new(
            Box::leak(Box::new(Pubkey::new_unique())),
            false,
            true,
            Box::leak(Box::new(1)),
            Box::leak(vec![0; size].into_boxed_slice()),
            &crate::ID,
            false,
        )));
        Account::try_from_unchecked(info)
    }

    fn vote(target: Pubkey) -> Result<Account<'static, Proposal>> {
        let mut p = account::<Proposal>(Proposal::SPACE)?;
        p.action = ProposalAction::InvokeAutomation {
            installation: target,
            spec_hash: [2; 32],
        };
        p.state = ProposalState::Executable;
        p.id = 12;
        p.yes_votes = 15;
        p.no_votes = 1;
        p.terms.policy.defer_cycles = Some(1);
        p.terms.policy.repropose_after = Some(3);
        p.open_window(8, 21, 100)?;
        Ok(p)
    }

    fn receipt(p: &Proposal, target: Pubkey) -> ExecutionReceipt {
        ExecutionReceipt {
            schema: 1,
            bump: 0,
            pool: p.pool,
            transition: 21,
            proposal: p.id,
            cycle: 8,
            expiry: 4600,
            operations: 0,
            successor_due: 0,
            target,
            disposition: 0,
            reason: 0,
            ticket: 0,
        }
    }

    #[test]
    fn repeated_expiry_uses_original_window_and_one_new_vote_per_failure() -> Result<()> {
        let mut p = vote(Pubkey::new_unique())?;
        let mut pool = account::<Pool>(Pool::SPACE)?;
        pool.current_cycle = 8;
        let key = Pubkey::new_unique();
        assert_eq!(
            verify_spender(&pool, key, Some(key), &[]).unwrap_err(),
            ComfiError::InvalidAutomationInstallation.into()
        );
        assert_eq!(
            verify_spender(&pool, key, None, &[]).unwrap_err(),
            ComfiError::InvalidWithdrawalAccount.into()
        );
        assert_eq!(
            verify_spender(&pool, key, None, &[pool.to_account_info()]).unwrap_err(),
            ComfiError::InvalidWithdrawalAccount.into()
        );
        pool.cycle_duration_seconds = 90;
        pool.next_proposal_id = 22;
        assert_eq!(
            p.open_window(8, 21, 999).unwrap_err(),
            ComfiError::InvalidRolloverProposal.into()
        );
        assert_eq!(p.terms.runtime.expiry, 4600);
        p.unavailable(8, ExecutionReason::WindowElapsed)?;
        assert_eq!(p.terms.runtime.disposition, Disposition::Deferred);
        assert_eq!(p.yes_votes, 15);
        assert_eq!(p.executable_cycle, 9);
        assert_eq!(
            check_due(&pool, &p).unwrap_err(),
            ComfiError::SuccessorNotDue.into()
        );
        p.open_window(9, 22, 200)?;
        p.unavailable(9, ExecutionReason::WindowElapsed)?;
        assert_eq!(p.state, ProposalState::Failed);
        assert_eq!(p.terms.runtime.successor_due, Some(12));
        pool.current_cycle = 11;
        assert_eq!(
            check_due(&pool, &p).unwrap_err(),
            ComfiError::SuccessorNotDue.into()
        );
        pool.current_cycle = 12;
        pool.is_closing = true;
        assert_eq!(
            check_due(&pool, &p).unwrap_err(),
            ComfiError::SuccessorNotDue.into()
        );
        pool.is_closing = false;
        let rules = (2, ExecutionMode::OnDeadline, 7500);
        let mut next = fresh_vote(&pool, &mut p, 1, 0, rules, false)?;
        assert_eq!(next.terms.runtime.predecessor, Some(12));
        assert_eq!(next.terms.runtime.first_eligible, None);
        assert_eq!(p.terms.runtime.successor, Some(22));
        assert_eq!(next.terms.policy, p.terms.policy);
        assert!(next.action == p.action);
        assert_eq!(
            (next.yes_votes, next.no_votes, next.vote_threshold),
            (0, 0, 7500)
        );
        assert_eq!(
            (
                next.voting_cycle,
                next.deadline_cycle,
                next.executable_after
            ),
            (12, 13, 0)
        );
        assert_eq!(
            check_due(&pool, &p).unwrap_err(),
            ComfiError::SuccessorNotDue.into()
        );
        next.state = ProposalState::Executable;
        next.open_window(14, 27, 1000)?;
        next.unavailable(14, ExecutionReason::WindowElapsed)?;
        next.open_window(15, 28, 2000)?;
        next.unavailable(15, ExecutionReason::WindowElapsed)?;
        assert_eq!(next.terms.runtime.successor_due, Some(18));
        pool.current_cycle = 19;
        pool.next_proposal_id += 1;
        let later = fresh_vote(&pool, &mut next, 1, 1, rules, false)?;
        assert_eq!(
            (later.voting_cycle, later.deadline_cycle, later.deadline),
            (20, 21, 270)
        );
        Ok(())
    }

    #[test]
    fn unresolved_provider_does_not_prevent_another_installation_or_advance_a_cursor() -> Result<()>
    {
        let mut pool = account::<Pool>(Pool::SPACE)?;
        pool.current_cycle = 8;
        pool.scanning_withdrawals = true;
        let mut a = account::<AutomationInstallation>(AutomationInstallation::SPACE)?;
        let mut b = account::<AutomationInstallation>(AutomationInstallation::SPACE)?;
        assert_eq!(a.enqueue(21)?, 0);
        assert_eq!(a.enqueue(21)?, 1);
        assert_eq!(b.enqueue(21)?, 0);
        let mut p = vote(a.key())?;
        let mut r = receipt(&p, a.key());
        let progress = RolloverProgress {
            phase: RolloverPhase::Actions,
            active: true,
            ending_cycle: 8,
            work_cursor: 4,
            ..Default::default()
        };
        let mut c = Control {
            schema: 1,
            phase: progress.phase,
            owner: TransitionOwner::Rollover,
            transition: 21,
            ending_cycle: 8,
            boundary: 100,
            inventory_bound: 16,
            work_cursor: 4,
            ..Default::default()
        };
        let mut expected = Checkpoint {
            phase: c.phase,
            owner: c.owner,
            transition: 21,
            cycle: 8,
            batch: 0,
        };
        validate_attempt(&pool, &c, &progress, &p, &r, expected)?;
        expected.batch = 1;
        assert_eq!(
            validate_attempt(&pool, &c, &progress, &p, &r, expected).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into()
        );
        assert_eq!(
            a.check_ticket(21, 1).unwrap_err(),
            ComfiError::EarlierProposalRequired.into()
        );
        pool.ballot.winning_deadline = 300;
        for now in [200, 4599, 4600] {
            c.check_attempt(&pool, now)?;
            assert_eq!(
                resolve_automation(&pool, &mut p, &mut a, &mut r, &[], now).unwrap_err(),
                ComfiError::InvalidAutomationSpec.into()
            );
            assert_eq!(r.disposition, Disposition::Pending as u8);
            assert_eq!(a.resolved, 0);
            assert_eq!(p.state, ProposalState::Executable);
            assert_eq!(p.terms.runtime.successor_due, None);
        }
        assert_eq!((c.queued_boundary, c.recovery_at, c.work_cursor), (21, 14700, 4));
        assert_eq!(c.check_attempt(&pool, 14700).unwrap_err(), ComfiError::RolloverRecoveryDue.into());
        let mut q = vote(b.key())?;
        q.action = ProposalAction::UninstallAutomation {
            installation: b.key(),
        };
        b.status = AutomationInstallationStatus::Active;
        q.action_binding = Some(b.originating_proposal);
        let mut other = receipt(&q, b.key());
        resolve_automation(&pool, &mut q, &mut b, &mut other, &[], 4599)?;
        assert_eq!(q.state, ProposalState::Executed);
        assert_eq!(other.operations, 1);
        assert_eq!(b.resolved, 1);
        assert_eq!(progress.work_cursor, 4);
        assert_eq!(
            resolve_automation(&pool, &mut q, &mut b, &mut other, &[], 4599).unwrap_err(),
            ComfiError::EarlierProposalRequired.into()
        );
        p.action = ProposalAction::UninstallAutomation {
            installation: a.key(),
        };
        a.status = AutomationInstallationStatus::Active;
        p.action_binding = Some(a.originating_proposal);
        resolve_automation(&pool, &mut p, &mut a, &mut r, &[], 4600)?;
        assert_eq!(r.disposition, Disposition::Deferred as u8);
        assert_eq!(r.reason, ExecutionReason::WindowElapsed as u8);
        assert_eq!(r.operations, 0);
        assert_eq!(a.status, AutomationInstallationStatus::Active);
        let mut stale = vote(a.key())?;
        stale.action = p.action;
        stale.action_binding = Some(Pubkey::new_unique());
        let mut old = receipt(&stale, a.key());
        old.ticket = 1;
        resolve_automation(&pool, &mut stale, &mut a, &mut old, &[], 4601)?;
        assert_eq!(stale.state, ProposalState::Superseded);
        assert_eq!(stale.terms.runtime.successor_due, None);
        assert_eq!(old.operations, 0);
        p.open_window(9, 22, 5000)?;
        assert_eq!(
            r.check(&p, 9).unwrap_err(),
            ComfiError::InvalidExecutionReceipt.into()
        );
        Ok(())
    }
}
