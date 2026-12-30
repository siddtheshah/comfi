//! Governance actions at the frozen, post-payment boundary. See ADR 0010.
use crate::pool::pool_handlers::{admit_candidate, apply_spender_limit, escrow_eviction};
use crate::pool::*;
use crate::{AutomationInstallation, AutomationInstallationStatus, ComfiError};
use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;
use anchor_lang::system_program;

/// Capture target identity from canonical accounts. Member PDAs are never
/// recycled. Admission expects an absent PDA and rechecks it at execution.
pub(crate) fn bind_action(
    pool: Pubkey,
    cycle: u64,
    action: ProposalAction,
    accounts: &[AccountInfo],
) -> Result<(Option<Pubkey>, u64)> {
    let first = || accounts.first().ok_or(ComfiError::ProposalTargetMismatch);
    match action {
        ProposalAction::AdmitMember {
            candidate_wallet, ..
        } => {
            let info = first()?;
            require_keys_eq!(
                info.key(),
                member_address(pool, candidate_wallet),
                ComfiError::ProposalTargetMismatch
            );
            require!(info.data_is_empty(), ComfiError::MemberAlreadyExists);
        }
        ProposalAction::ApproveWithdrawal { request } => {
            let info = first()?;
            require_keys_eq!(info.key(), request, ComfiError::ProposalTargetMismatch);
            require_keys_eq!(*info.owner, crate::ID, ComfiError::InvalidWithdrawalAccount);
            let request = WithdrawalRequest::try_deserialize(&mut &info.try_borrow_data()?[..])?;
            require!(
                request.pool == pool
                    && request.requires_proposal
                    && request.status == WithdrawalStatus::Pending,
                ComfiError::InvalidWithdrawalAccount
            );
            return Ok((None, request.id));
        }
        ProposalAction::EvictMember { member } | ProposalAction::SetSpenderLimit { member, .. } => {
            let info = first()?;
            require_keys_eq!(*info.owner, crate::ID, ComfiError::Unauthorized);
            let data = info.try_borrow_data()?;
            if matches!(action, ProposalAction::SetSpenderLimit { .. })
                && data.starts_with(AutomationInstallation::DISCRIMINATOR)
            {
                let installation = AutomationInstallation::try_deserialize(&mut &data[..])?;
                require!(
                    installation.pool == pool
                        && installation.status == AutomationInstallationStatus::Active,
                    ComfiError::InvalidAutomationInstallation
                );
                require_keys_eq!(
                    installation.usdc_spender(info.key()),
                    member,
                    ComfiError::ProposalTargetMismatch
                );
                return Ok((Some(info.key()), installation.edit_revision));
            }
            require_keys_eq!(info.key(), member, ComfiError::ProposalTargetMismatch);
            let target = Member::read_at(&data, cycle)?;
            require!(
                target.pool == pool && target.status == MemberStatus::Active,
                ComfiError::MemberNotActive
            );
            return Ok((None, target.joined_cycle));
        }
        ProposalAction::InstallAutomation { installation, .. }
        | ProposalAction::ConfigureAutomation { installation, .. }
        | ProposalAction::InvokeAutomation { installation, .. }
        | ProposalAction::UninstallAutomation { installation } => {
            let info = first()?;
            require_keys_eq!(info.key(), installation, ComfiError::ProposalTargetMismatch);
            require_keys_eq!(
                *info.owner,
                crate::ID,
                ComfiError::InvalidAutomationInstallation
            );
            let link = AutomationInstallation::try_deserialize(&mut &info.try_borrow_data()?[..])?;
            require!(link.pool == pool, ComfiError::InvalidAutomationInstallation);
            let binding = matches!(action, ProposalAction::UninstallAutomation { .. })
                .then_some(link.originating_proposal);
            return Ok((binding, link.edit_revision));
        }
        _ => {}
    }
    Ok((None, 0))
}

fn require_due(pool: &Pool, proposal: &Proposal, cutoff: i64) -> Result<()> {
    pool.ensure_not_closing()?;
    pool.ensure_not_locked()?;
    require!(
        proposal.state == ProposalState::Executable,
        ComfiError::ProposalNotExecutable
    );
    require!(
        pool.current_cycle >= proposal.executable_cycle,
        ComfiError::ExecutionCycleNotReached
    );
    require!(
        cutoff >= proposal.executable_after,
        ComfiError::TimelockActive
    );
    Ok(())
}

fn writable(info: &AccountInfo, expected: Pubkey) -> Result<()> {
    require_keys_eq!(info.key(), expected, ComfiError::ProposalTargetMismatch);
    require!(info.is_writable, ComfiError::Unauthorized);
    Ok(())
}

fn member_address(pool: Pubkey, wallet: Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"member", pool.as_ref(), wallet.as_ref()], &crate::ID).0
}

/// Only on-chain evidence at the exact approved address can invalidate an
/// action. A missing, substituted, or read-only account always aborts the batch.
pub(crate) fn rollover_governance<'info>(
    pool: &mut Account<'info, Pool>,
    proposal: &mut Account<'info, Proposal>,
    payer: &Signer<'info>,
    _system_program: &Program<'info, System>,
    cutoff: i64,
    accounts: &'info [AccountInfo<'info>],
) -> Result<bool> {
    require_keys_eq!(
        proposal.pool,
        pool.key(),
        ComfiError::InvalidRolloverProposal
    );
    require_due(pool, proposal, cutoff)?;
    match proposal.action {
        ProposalAction::SetSpenderLimit { member, .. } => {
            return rollover_limit(pool, proposal, member, payer, accounts, false);
        }
        ProposalAction::ConfigurationModification { .. } => {
            require!(accounts.is_empty(), ComfiError::ProposalTargetMismatch);
            return crate::terms::stage_configuration(pool, proposal);
        }
        ProposalAction::AdmitMember {
            candidate_wallet,
            vouched_by,
        } => {
            let [inviter_info, candidate] = accounts else {
                return err!(ComfiError::ProposalTargetMismatch);
            };
            writable(inviter_info, member_address(pool.key(), vouched_by))?;
            writable(candidate, member_address(pool.key(), candidate_wallet))?;
            require_keys_eq!(
                proposal.proposer,
                inviter_info.key(),
                ComfiError::Unauthorized
            );
            let mut inviter = Account::<Member>::try_from(inviter_info)?;
            let next = pool.current_cycle.checked_add(1).ok_or(ComfiError::MathOverflow)?;
            Member::select(&mut inviter, next, false)?;
            if inviter.status != MemberStatus::Active || !candidate.data_is_empty() {
                return Ok(false);
            }
            if pool.member_count >= pool.member_cap {
                proposal.unavailable(pool.current_cycle, crate::ExecutionReason::Unavailable)?;
                return Ok(false);
            }
            let wallet = validate_inviter(pool, proposal, &inviter)?;
            admit_candidate(
                pool,
                proposal,
                &mut inviter,
                payer.to_account_info(),
                candidate.clone(),
                wallet,
            )?;
            inviter.stage(inviter_info, next)?;
        }
        ProposalAction::EvictMember { member } => {
            let [target] = accounts else {
                return err!(ComfiError::ProposalTargetMismatch);
            };
            writable(target, member)?;
            let mut target = Account::<Member>::try_from(target)?;
            let next = pool.current_cycle.checked_add(1).ok_or(ComfiError::MathOverflow)?;
            Member::select(&mut target, next, false)?;
            require_keys_eq!(target.pool, pool.key(), ComfiError::Unauthorized);
            if target.status != MemberStatus::Active
                || target.closure_claimed
                || target.joined_cycle != proposal.terms.target_version
            {
                return Ok(false);
            }
            stage_eviction(pool, &mut target, member)?;
            target.stage(&target.to_account_info(), next)?;
            proposal.state = ProposalState::Executed;
        }
        _ => return err!(ComfiError::WrongProposalAction),
    }
    Ok(true)
}

/// Keep the member linked and their ending funding intact until the member
/// pass charges the reserved rebate. No claimant or token account is needed.
fn stage_eviction(pool: &mut Pool, target: &mut Member, key: Pubkey) -> Result<()> {
    target.restore_legacy_creator_surplus(pool, key);
    let amount = target.non_conferred_amount();
    escrow_eviction(pool, target, amount)?;
    target.status = MemberStatus::Evicted;
    emit!(MemberEvictedEvent {
        pool: target.pool,
        member: key,
        wallet: target.wallet,
        refunded_surplus: amount,
        escrowed: amount > 0,
    });
    Ok(())
}

pub(crate) fn eligible_provider(
    installation: &AutomationInstallation,
    installation_key: Pubkey,
    spender: Pubkey,
    program: &AccountInfo,
    data: &AccountInfo,
) -> Result<bool> {
    require_keys_eq!(
        program.key(),
        installation.implementation_program,
        ComfiError::InvalidAutomationProgram
    );
    let loader = bpf_loader_upgradeable::id();
    let expected = Pubkey::find_program_address(&[program.key.as_ref()], &loader).0;
    require_keys_eq!(data.key(), expected, ComfiError::InvalidAutomationProgram);
    let deployment = (*program.owner == loader).then_some(data);
    Ok(installation.usdc_spender(installation_key) == spender
        && installation.status == AutomationInstallationStatus::Active
        && program.executable
        && deployment.is_none_or(|pd| *pd.owner == loader && !pd.data_is_empty())
        && crate::automation::inspect_program_deployment(program, deployment)?
            == (installation.approved_deployment_slot, installation.program_upgrade_authority))
}

#[inline(never)]
pub(crate) fn rollover_limit<'info>(
    pool: &Account<'info, Pool>,
    proposal: &mut Proposal,
    spender: Pubkey,
    payer: &Signer<'info>,
    accounts: &'info [AccountInfo<'info>],
    staging: bool,
) -> Result<bool> {
    let next = pool
        .current_cycle
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;
    let pool_key = pool.key();
    let seeds = [
        b"cycle".as_slice(),
        pool_key.as_ref(),
        spender.as_ref(),
        &next.to_le_bytes(),
    ];
    let (address, bump) = Pubkey::find_program_address(&seeds, &crate::ID);
    let Some((cycle_info, target)) = accounts.split_last() else {
        return err!(ComfiError::InvalidSpendCycle);
    };
    writable(cycle_info, address)?;
    if let Some(key) = proposal.action_binding {
        let [info, program, data] = target else {
            return err!(ComfiError::InvalidAutomationInstallation);
        };
        require_keys_eq!(key, info.key(), ComfiError::InvalidAutomationInstallation);
        let installation = Account::<AutomationInstallation>::try_from(info)?;
        require_keys_eq!(
            installation.pool,
            pool.key(),
            ComfiError::InvalidAutomationInstallation
        );
        if !eligible_provider(&installation, key, spender, program, data)?
            || installation.edit_revision != proposal.terms.target_version
        {
            return Ok(false);
        }
    } else {
        let [info] = target else {
            return err!(ComfiError::ProposalTargetMismatch);
        };
        require_keys_eq!(info.key(), spender, ComfiError::ProposalTargetMismatch);
        // A member limit proposal may name an unregistered or foreign address.
        if *info.owner != crate::ID || !info.try_borrow_data()?.starts_with(Member::DISCRIMINATOR) {
            return Ok(false);
        }
        require!(info.is_writable, ComfiError::Unauthorized);
        let mut member = Account::<Member>::try_from(info)?;
        Member::select(&mut member, next, false)?;
        if member.pool != pool_key
            || member.status != MemberStatus::Active
            || member.joined_cycle != proposal.terms.target_version
        {
            return Ok(false);
        }
        if !staging && member.role == MemberRole::Member {
            member.role = MemberRole::Spender;
            member.stage(info, next)?;
        }
    }
    let mut cycle = if cycle_info.data_is_empty() {
        allocate(payer, cycle_info, &[seeds[0], seeds[1], seeds[2], seeds[3], &[bump]], SpenderCycle::SPACE)?;
        SpenderCycle {
            pool: pool_key,
            member: spender,
            cycle: next,
            cap: 0,
            spent: 0,
            bump,
        }
    } else {
        require_keys_eq!(*cycle_info.owner, crate::ID, ComfiError::InvalidSpendCycle);
        let cycle = SpenderCycle::try_deserialize(&mut &cycle_info.try_borrow_data()?[..])?;
        require!(
            cycle.pool == pool_key
                && cycle.member == spender
                && cycle.cycle == next
                && cycle.bump == bump,
            ComfiError::InvalidSpendCycle
        );
        // Only the ordered budget pass can create an N+1 cycle. A second
        // proposal for this target conflicts even if the first cap is zero.
        if staging { return Ok(false); }
        cycle
    };
    if !staging {
        apply_spender_limit(pool_key, next, proposal, spender, &mut cycle, bump)?;
    }
    cycle.try_serialize(&mut &mut cycle_info.try_borrow_mut_data()?[..])?;
    Ok(true)
}

/// Accept a prefunded PDA without charging the cranker for rent twice.
pub(crate) fn allocate<'info>(
    payer: &Signer<'info>,
    info: &AccountInfo<'info>,
    signer: &[&[u8]],
    space: usize,
) -> Result<()> {
    require_keys_eq!(
        *info.owner,
        system_program::ID,
        ComfiError::InvalidSpendCycle
    );
    let rent = Rent::get()?
        .minimum_balance(space)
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
    system_program::allocate(
        CpiContext::new_with_signer(
            system_program::ID,
            system_program::Allocate {
                account_to_allocate: info.clone(),
            },
            &[signer],
        ),
        space as u64,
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
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(key: Pubkey, owner: Pubkey, size: usize, executable: bool) -> AccountInfo<'static> {
        AccountInfo::new(
            Box::leak(Box::new(key)),
            false,
            !executable,
            Box::leak(Box::new(1)),
            Box::leak(vec![0; size].into_boxed_slice()),
            Box::leak(Box::new(owner)),
            executable,
        )
    }

    fn serialize<T: AccountSerialize>(account: &AccountInfo, value: &T) -> Result<()> {
        value.try_serialize(&mut &mut account.try_borrow_mut_data()?[..])
    }

    struct Fixture {
        pool: Account<'static, Pool>,
        proposal: Account<'static, Proposal>,
        payer: Signer<'static>,
        system: Program<'static, System>,
    }

    impl Fixture {
        fn new() -> Result<Self> {
            let pool = info(Pubkey::new_unique(), crate::ID, Pool::SPACE, false);
            let mut pool = Account::<Pool>::try_from_unchecked(Box::leak(Box::new(pool)))?;
            pool.member_cap = 10;
            pool.current_cycle = 7;
            pool.scanning_withdrawals = true;
            let proposal = info(Pubkey::new_unique(), crate::ID, Proposal::SPACE, false);
            let mut proposal =
                Account::<Proposal>::try_from_unchecked(Box::leak(Box::new(proposal)))?;
            proposal.pool = pool.key();
            proposal.executable_cycle = 7;
            proposal.executable_after = 100;
            proposal.state = ProposalState::Executable;
            let mut payer = info(Pubkey::new_unique(), system_program::ID, 0, false);
            payer.is_signer = true;
            let system = info(System::id(), system_program::ID, 0, true);
            Ok(Self {
                pool,
                proposal,
                payer: Signer::try_from(Box::leak(Box::new(payer)))?,
                system: Program::try_from(&*Box::leak(Box::new(system)))?,
            })
        }

        fn execute(&mut self, accounts: Vec<AccountInfo<'static>>) -> Result<bool> {
            rollover_governance(
                &mut self.pool,
                &mut self.proposal,
                &self.payer,
                &self.system,
                100,
                Box::leak(accounts.into_boxed_slice()),
            )
        }

        fn member(&self) -> Result<AccountInfo<'static>> {
            let wallet = Pubkey::new_unique();
            let member = info(
                member_address(self.pool.key(), wallet),
                crate::ID,
                Member::SPACE,
                false,
            );
            let mut stored =
                Member::try_deserialize_unchecked(&mut &member.try_borrow_data()?[..])?;
            stored.pool = self.pool.key();
            stored.wallet = wallet;
            stored.role = MemberRole::Member;
            serialize(&member, &stored)?;
            Ok(member)
        }

        fn cycle(&self, spender: Pubkey, cycle: u64) -> Result<AccountInfo<'static>> {
            let (key, bump) = Pubkey::find_program_address(
                &[
                    b"cycle",
                    self.pool.key().as_ref(),
                    spender.as_ref(),
                    &cycle.to_le_bytes(),
                ],
                &crate::ID,
            );
            let account = info(key, crate::ID, SpenderCycle::SPACE, false);
            serialize(
                &account,
                &SpenderCycle {
                    pool: self.pool.key(),
                    member: spender,
                    cycle,
                    spent: 17,
                    cap: 20,
                    bump,
                },
            )?;
            Ok(account)
        }
    }

    #[test]
    fn member_limit_uses_next_cycle_preserves_spent_and_cannot_replay() -> Result<()> {
        let mut f = Fixture::new()?;
        let member = f.member()?;
        f.proposal.action = ProposalAction::SetSpenderLimit {
            member: member.key(),
            cap: 25,
        };
        let current = f.cycle(member.key(), 7)?;
        let next = f.cycle(member.key(), 8)?;
        assert_eq!(
            f.execute(vec![member.clone(), current]).unwrap_err(),
            ComfiError::ProposalTargetMismatch.into()
        );
        assert_eq!(
            f.execute(vec![f.member()?, next.clone()]).unwrap_err(),
            ComfiError::ProposalTargetMismatch.into()
        );
        assert_eq!(
            f.execute(vec![]).unwrap_err(),
            ComfiError::InvalidSpendCycle.into()
        );
        assert!(f.execute(vec![member.clone(), next.clone()])?);
        let cycle = SpenderCycle::try_deserialize(&mut &next.try_borrow_data()?[..])?;
        assert_eq!((cycle.cycle, cycle.cap, cycle.spent), (8, 25, 17));
        assert_eq!(
            Member::read_at(&member.try_borrow_data()?, 7)?.role,
            MemberRole::Member
        );
        assert_eq!(
            Member::read_at(&member.try_borrow_data()?, 8)?.role,
            MemberRole::Spender
        );
        assert_eq!(
            f.execute(vec![member, next]).unwrap_err(),
            ComfiError::ProposalNotExecutable.into()
        );
        Ok(())
    }

    #[test]
    fn confirmed_deployment_required_for_generation_bound_limit() -> Result<()> {
        let mut f = Fixture::new()?;
        let installation = info(
            Pubkey::new_unique(),
            crate::ID,
            AutomationInstallation::SPACE,
            false,
        );
        let program = info(
            Pubkey::new_unique(),
            solana_sdk_ids::bpf_loader::id(),
            0,
            true,
        );
        let address =
            Pubkey::find_program_address(&[program.key.as_ref()], &bpf_loader_upgradeable::id()).0;
        let data = info(address, system_program::ID, 0, false);
        let mut inst = AutomationInstallation::try_deserialize_unchecked(
            &mut &installation.try_borrow_data()?[..],
        )?;
        inst.pool = f.pool.key();
        inst.status = AutomationInstallationStatus::Active;
        inst.implementation_program = program.key();
        serialize(&installation, &inst)?;
        let spender = inst.usdc_spender(installation.key());
        let next = f.cycle(spender, 8)?;
        f.proposal.action = ProposalAction::SetSpenderLimit {
            member: spender,
            cap: 30,
        };
        let (binding, version) = bind_action(
            f.pool.key(),
            f.pool.current_cycle,
            f.proposal.action,
            std::slice::from_ref(&installation),
        )?;
        f.proposal.action_binding = binding;
        f.proposal.terms.target_version = version;
        assert_eq!(f.proposal.action_binding, Some(installation.key()));
        assert_eq!(
            bind_action(
                Pubkey::new_unique(),
                f.pool.current_cycle,
                f.proposal.action,
                std::slice::from_ref(&installation)
            )
            .unwrap_err(),
            ComfiError::InvalidAutomationInstallation.into()
        );
        assert_eq!(
            f.execute(vec![installation.clone(), next.clone()])
                .unwrap_err(),
            ComfiError::InvalidAutomationInstallation.into()
        );
        assert_eq!(
            f.execute(vec![
                installation.clone(),
                program.clone(),
                program.clone(),
                next.clone()
            ])
            .unwrap_err(),
            ComfiError::InvalidAutomationProgram.into()
        );
        let accounts = vec![installation.clone(), program, data, next.clone()];
        inst.generation += 1;
        serialize(&installation, &inst)?;
        assert!(!f.execute(accounts.clone())?);
        assert_eq!(
            SpenderCycle::try_deserialize(&mut &next.try_borrow_data()?[..])?.cap,
            20
        );
        inst.generation -= 1;
        serialize(&installation, &inst)?;
        assert!(f.execute(accounts)?);
        assert_eq!(
            SpenderCycle::try_deserialize(&mut &next.try_borrow_data()?[..])?.cap,
            30
        );
        Ok(())
    }

    #[test]
    fn configuration_requires_both_delays_and_only_changes_pending_rules() -> Result<()> {
        let mut f = Fixture::new()?;
        f.proposal.action = ProposalAction::ConfigurationModification {
            vote_threshold: 6667,
            cycle_duration_seconds: 90,
            member_obligation_amount: 100,
            spender_limit_deadline_cycles: 1,
            withdrawal_deadline_cycles: 2,
            config_modification_deadline_cycles: 3,
            spender_limit_execution_mode: ExecutionMode::ThresholdMet,
            withdrawal_execution_mode: ExecutionMode::OnDeadline,
            config_modification_execution_mode: ExecutionMode::OnDeadline,
            rebate_rate: 4,
            rebate_cap: 18,
        };
        assert_eq!(
            f.pool.ensure_cycle_current().unwrap_err(),
            ComfiError::CycleRollRequired.into()
        );
        f.proposal.terms =
            crate::ProposalTerms::bind(&f.pool, f.proposal.action, Default::default(), 0)?;
        f.pool.is_locked = true;
        assert_eq!(
            f.execute(vec![]).unwrap_err(),
            ComfiError::PoolLocked.into()
        );
        f.pool.is_locked = false;
        f.proposal.executable_cycle = 8;
        assert_eq!(
            f.execute(vec![]).unwrap_err(),
            ComfiError::ExecutionCycleNotReached.into()
        );
        f.proposal.executable_cycle = 7;
        f.proposal.executable_after = 101;
        assert_eq!(
            f.execute(vec![]).unwrap_err(),
            ComfiError::TimelockActive.into()
        );
        f.proposal.executable_after = 100;
        assert!(f.execute(vec![])?);
        assert!(f.pool.has_pending_config);
        assert_eq!(
            (
                f.pool.rebate_rate,
                f.pool.rebate_cap,
                f.pool.member_obligation_amount
            ),
            (0, 0, 0)
        );
        f.pool.apply_pending_config();
        assert_eq!(
            (
                f.pool.rebate_rate,
                f.pool.rebate_cap,
                f.pool.member_obligation_amount
            ),
            (4, 18, 100)
        );
        assert_eq!(f.pool.vote_threshold, 6667);
        Ok(())
    }

    #[test]
    fn admission_rejects_substitution_and_retires_a_duplicate_or_stale_invitation() -> Result<()> {
        let mut f = Fixture::new()?;
        let inviter = f.member()?;
        let mut member = Member::try_deserialize(&mut &inviter.try_borrow_data()?[..])?;
        let candidate = f.member()?;
        let candidate_wallet =
            Member::try_deserialize(&mut &candidate.try_borrow_data()?[..])?.wallet;
        f.proposal.action = ProposalAction::AdmitMember {
            candidate_wallet,
            vouched_by: member.wallet,
        };
        f.proposal.proposer = inviter.key();
        assert_eq!(
            f.execute(vec![inviter.clone(), f.member()?]).unwrap_err(),
            ComfiError::ProposalTargetMismatch.into()
        );
        assert!(!f.execute(vec![inviter.clone(), candidate.clone()])?);
        member.status = MemberStatus::Leaving;
        serialize(&inviter, &member)?;
        let empty = info(candidate.key(), system_program::ID, 0, false);
        assert!(!f.execute(vec![inviter, empty])?);
        assert_eq!(f.pool.member_count, 0);
        Ok(())
    }

    #[test]
    fn staged_eviction_preserves_funding_and_escrows_surplus_once() -> Result<()> {
        let mut f = Fixture::new()?;
        let target = f.member()?;
        let mut member = Member::try_deserialize(&mut &target.try_borrow_data()?[..])?;
        member.is_funded = true;
        member.funded_cycle = 7;
        member.surplus_cycle = 7;
        member.surplus_amount = 8;
        member.total_contributions = 18;
        serialize(&target, &member)?;
        f.pool.head_member = Some(target.key());
        f.pool.member_count = 1;
        f.pool.funded_member_count = 1;
        f.pool.total_non_conferred_capital = 8;
        f.proposal.action = ProposalAction::EvictMember {
            member: target.key(),
        };
        assert_eq!(
            f.execute(vec![f.member()?]).unwrap_err(),
            ComfiError::ProposalTargetMismatch.into()
        );
        assert!(f.execute(vec![target.clone()])?);
        assert_eq!(Member::read_at(&target.try_borrow_data()?, 7)?.status, MemberStatus::Active);
        let member = Member::read_at(&target.try_borrow_data()?, 8)?;
        assert_eq!(member.status, MemberStatus::Evicted);
        assert!(member.is_funded);
        assert_eq!(member.claimable_surplus_escrow, 8);
        assert_eq!(f.pool.funded_member_count, 1);
        assert_eq!(f.pool.head_member, Some(target.key()));
        f.proposal.state = ProposalState::Executable;
        assert!(!f.execute(vec![target])?);
        assert_eq!(
            (
                f.pool.total_escrowed_surplus,
                f.pool.total_non_conferred_capital
            ),
            (8, 8)
        );
        Ok(())
    }
}
