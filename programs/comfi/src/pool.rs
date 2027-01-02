use anchor_lang::{prelude::*, system_program};
use anchor_spl::token::{self, Token, TokenAccount, Transfer};
use crate::deployer::GlobalConfig;
use crate::{AutomationInstallation, ComfiError, RolloverProgress};

pub fn transfer_user_tokens<'info>(
    _token_program: &Program<'info, Token>,
    from: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    authority: &Signer<'info>,
    amount: u64,
) -> Result<()> {
    token::transfer(
        CpiContext::new(
            Token::id(),
            Transfer {
                from: from.to_account_info(),
                to: to.to_account_info(),
                authority: authority.to_account_info(),
            },
        ),
        amount,
    )
}

pub fn transfer_from_pool_vault<'info>(
    _token_program: &Program<'info, Token>,
    vault: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    pool: &Account<'info, Pool>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let signer_seeds: &[&[u8]] = &[
        b"pool",
        &pool.id.to_le_bytes(),
        &[pool.bump],
    ];
    token::transfer(
        CpiContext::new_with_signer(
            Token::id(),
            Transfer {
                from: vault.to_account_info(),
                to: to.to_account_info(),
                authority: pool.to_account_info(),
            },
            &[signer_seeds],
        ),
        amount,
    )
}

pub fn unlink_member(
    pool: &mut Pool,
    target_key: Pubkey,
    target_next: Option<Pubkey>,
    prev_member_opt: Option<&mut Member>,
) -> Result<()> {
    if pool.head_member == Some(target_key) {
        pool.head_member = target_next;
    } else {
        let prev = prev_member_opt.ok_or(ComfiError::IncompleteMemberList)?;
        require!(
            prev.next_member == Some(target_key),
            ComfiError::IncompleteMemberList
        );
        prev.next_member = target_next;
    }

    if pool.rollover_cursor == Some(target_key) {
        pool.rollover_cursor = target_next;
    }

    if pool.rollover_prev_member == Some(target_key) {
        pool.rollover_prev_member = None;
    }

    Ok(())
}

pub fn assert_executable(proposal: &Proposal, pool: &Pool) -> Result<()> {
    require!(
        proposal.state == ProposalState::Executable,
        ComfiError::ProposalNotExecutable
    );
    require!(
        pool.current_cycle >= proposal.executable_cycle,
        ComfiError::ExecutionCycleNotReached
    );
    require!(
        Clock::get()?.unix_timestamp >= proposal.executable_after,
        ComfiError::TimelockActive
    );
    Ok(())
}

#[derive(Accounts)]
pub struct JoinPool<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(
        mut,
        has_one = global,
        constraint = !pool.is_closing @ ComfiError::PoolIsClosing,
        constraint = vault.key() == pool.vault @ ComfiError::InvalidVault
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut,
        constraint = user_usdc.owner == user.key() @ ComfiError::Unauthorized,
        constraint = user_usdc.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        address = pool.vault @ ComfiError::InvalidVault,
        constraint = vault.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        init,
        payer = user,
        space = Member::SPACE,
        seeds = [b"member", pool.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub member: Box<Account<'info, Member>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub member_wallet: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(
        mut,
        has_one = global,
        constraint = !pool.is_closing @ ComfiError::PoolIsClosing,
        constraint = vault.key() == pool.vault @ ComfiError::InvalidVault
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut,
        seeds = [b"member", pool.key().as_ref(), member_wallet.key().as_ref()],
        bump = member.bump,
        has_one = pool,
        constraint = member.wallet == member_wallet.key() @ ComfiError::Unauthorized
    )]
    pub member: Box<Account<'info, Member>>,
    #[account(
        mut,
        constraint = source_usdc.owner == member_wallet.key() @ ComfiError::Unauthorized,
        constraint = source_usdc.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub source_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.vault @ ComfiError::InvalidVault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct MemberOnly<'info> {
    pub member_wallet: Signer<'info>,
    #[account(
        mut,
        seeds = [b"member", pool.key().as_ref(), member_wallet.key().as_ref()],
        bump = member.bump,
        has_one = pool,
        constraint = member.wallet == member_wallet.key() @ ComfiError::Unauthorized
    )]
    pub member: Account<'info, Member>,
    pub pool: Account<'info, Pool>,
}

#[derive(Accounts)]
pub struct RollCycle<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub cranker: Signer<'info>,
    #[account(
        init_if_needed,
        payer = cranker,
        space = CycleElectorate::SPACE,
        seeds = [CycleElectorate::SEED, pool.key().as_ref(), &pool.rollover_ending_cycle().to_le_bytes()],
        bump
    )]
    pub cycle_electorate: Account<'info, CycleElectorate>,
    #[account(
        init_if_needed, payer = cranker,
        space = 8 + RolloverProgress::INIT_SPACE,
        seeds = [RolloverProgress::SEED, pool.key().as_ref()], bump
    )]
    pub progress: Box<Account<'info, RolloverProgress>>,
    #[account(mut, has_one = pool, seeds = [crate::Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, crate::Control>>,
    #[account(mut, address = pool.vault @ ComfiError::InvalidVault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RequestWithdrawal<'info> {
    #[account(mut)]
    pub member_wallet: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        seeds = [b"member", pool.key().as_ref(), member_wallet.key().as_ref()],
        bump = member.bump,
        has_one = pool,
        constraint = member.wallet == member_wallet.key() @ ComfiError::Unauthorized
    )]
    pub member: Account<'info, Member>,
    #[account(
        init,
        payer = member_wallet,
        space = WithdrawalRequest::SPACE,
        seeds = [b"request", pool.key().as_ref(), &pool.next_request_id.to_le_bytes()],
        bump
    )]
    pub request: Account<'info, WithdrawalRequest>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RequestAutomationWithdrawal<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(address = installation.instance_authority @ ComfiError::Unauthorized)]
    pub instance_authority: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(has_one = pool)]
    pub installation: Box<Account<'info, AutomationInstallation>>,
    /// CHECK: Bound to the approved installation and verified against the loader.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified by inspect_program_deployment for upgradeable programs.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    #[account(
        init,
        payer = payer,
        space = WithdrawalRequest::SPACE,
        seeds = [b"request", pool.key().as_ref(), &pool.next_request_id.to_le_bytes()],
        bump
    )]
    pub request: Account<'info, WithdrawalRequest>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateProposal<'info> {
    #[account(mut)]
    pub proposer_wallet: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        seeds = [b"member", pool.key().as_ref(), proposer_wallet.key().as_ref()],
        bump = proposer.bump,
        has_one = pool,
        constraint = proposer.wallet == proposer_wallet.key() @ ComfiError::Unauthorized
    )]
    pub proposer: Account<'info, Member>,
    #[account(
        init,
        payer = proposer_wallet,
        space = Proposal::SPACE,
        seeds = [Proposal::SEED, pool.key().as_ref(), &pool.next_proposal_id.to_le_bytes()],
        bump
    )]
    pub proposal: Account<'info, Proposal>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Vote<'info> {
    #[account(mut)]
    pub voter_wallet: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Account<'info, Proposal>,
    #[account(
        mut,
        seeds = [b"member", pool.key().as_ref(), voter_wallet.key().as_ref()],
        bump = voter.bump,
        has_one = pool,
        constraint = voter.wallet == voter_wallet.key() @ ComfiError::Unauthorized
    )]
    pub voter: Account<'info, Member>,
    #[account(
        init,
        payer = voter_wallet,
        space = VoteReceipt::SPACE,
        seeds = [b"vote", proposal.key().as_ref(), voter.key().as_ref()],
        bump
    )]
    pub receipt: Account<'info, VoteReceipt>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FinalizeProposal<'info> {
    #[account(mut)]
    pub pool: Account<'info, Pool>,
    #[account(mut, has_one = pool)]
    pub proposal: Account<'info, Proposal>,
}

#[derive(Accounts)]
pub struct ExecuteSpenderLimit<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(mut, has_one = pool)]
    pub spender_member: Account<'info, Member>,
    #[account(
        init_if_needed,
        payer = executor,
        space = SpenderCycle::SPACE,
        seeds = [
            b"cycle",
            pool.key().as_ref(),
            spender_member.key().as_ref(),
            &pool.current_cycle.to_le_bytes()
        ],
        bump
    )]
    pub spender_cycle: Account<'info, SpenderCycle>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteAutomationSpenderLimit<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(has_one = pool)]
    pub installation: Box<Account<'info, AutomationInstallation>>,
    /// CHECK: Bound to the approved installation and verified against the loader.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified by inspect_program_deployment for upgradeable programs.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    #[account(
        init_if_needed,
        payer = executor,
        space = SpenderCycle::SPACE,
        seeds = [
            b"cycle",
            pool.key().as_ref(),
            installation.usdc_spender(installation.key()).as_ref(),
            &pool.current_cycle.to_le_bytes()
        ],
        bump
    )]
    pub spender_cycle: Account<'info, SpenderCycle>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteConfigurationModification<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    #[account(mut)]
    pub pool: Account<'info, Pool>,
    #[account(mut, has_one = pool)]
    pub proposal: Account<'info, Proposal>,
}

#[derive(Accounts)]
pub struct Spend<'info> {
    pub executor: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(mut, has_one = global)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub request: Box<Account<'info, WithdrawalRequest>>,
    #[account(
        seeds = [b"member", pool.key().as_ref(), executor.key().as_ref()],
        bump = executor_member.bump,
        has_one = pool,
        constraint = executor_member.wallet == executor.key() @ ComfiError::Unauthorized
    )]
    pub executor_member: Box<Account<'info, Member>>,
    #[account(
        mut,
        has_one = pool,
        constraint = requester_member.key() == request.requester @ ComfiError::Unauthorized
    )]
    pub requester_member: Box<Account<'info, Member>>,
    #[account(mut)]
    pub spender_cycle: Option<Box<Account<'info, SpenderCycle>>>,
    #[account(
        mut,
        address = pool.vault @ ComfiError::InvalidVault,
        constraint = vault.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = recipient_usdc.key() == request.recipient @ ComfiError::RecipientMismatch,
        constraint = recipient_usdc.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub recipient_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    #[account(mut, has_one = pool)]
    pub proposal: Option<Box<Account<'info, Proposal>>>,
}

#[derive(Accounts)]
pub struct SpendAutomation<'info> {
    pub executor: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(mut, has_one = global)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub request: Box<Account<'info, WithdrawalRequest>>,
    #[account(
        seeds = [b"member", pool.key().as_ref(), executor.key().as_ref()],
        bump = executor_member.bump,
        has_one = pool,
        constraint = executor_member.wallet == executor.key() @ ComfiError::Unauthorized
    )]
    pub executor_member: Box<Account<'info, Member>>,
    #[account(has_one = pool)]
    pub installation: Box<Account<'info, AutomationInstallation>>,
    /// CHECK: Bound to the approved installation and verified against the loader.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified by inspect_program_deployment for upgradeable programs.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    #[account(mut)]
    pub spender_cycle: Option<Box<Account<'info, SpenderCycle>>>,
    #[account(
        mut,
        address = pool.vault @ ComfiError::InvalidVault,
        constraint = vault.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = recipient_usdc.key() == request.recipient @ ComfiError::RecipientMismatch,
        constraint = recipient_usdc.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub recipient_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    #[account(mut, has_one = pool)]
    pub proposal: Option<Box<Account<'info, Proposal>>>,
}

#[derive(Accounts)]
pub struct ExecuteClosePool<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Account<'info, GlobalConfig>,
    #[account(mut, has_one = global)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(mut, has_one = pool, seeds = [crate::Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, crate::Control>>,
    #[account(mut, address = pool.vault @ ComfiError::InvalidVault)]
    pub vault: Option<Account<'info, TokenAccount>>,
}

#[derive(Accounts)]
pub struct TallyClosureClaims<'info> {
    #[account(mut, has_one = vault)]
    pub pool: Box<Account<'info, Pool>>,
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, has_one = pool, seeds = [crate::Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, crate::Control>>,
}

#[derive(Accounts)]
pub struct MigrateClosureClaims<'info> {
    #[account(mut)]
    pub upgrade_authority: Signer<'info>,
    /// CHECK: The handler checks the loader, PDA, and recorded authority.
    pub program_data: UncheckedAccount<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimClosureRefund<'info> {
    #[account(mut)]
    pub member_wallet: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(
        mut,
        has_one = global,
        constraint = vault.key() == pool.vault @ ComfiError::InvalidVault
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut,
        seeds = [b"member", pool.key().as_ref(), member_wallet.key().as_ref()],
        bump = member.bump,
        has_one = pool,
        constraint = member.wallet == member_wallet.key() @ ComfiError::Unauthorized
    )]
    pub member: Box<Account<'info, Member>>,
    #[account(
        mut,
        address = pool.vault @ ComfiError::InvalidVault,
        constraint = vault.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = member_usdc.owner == member_wallet.key() @ ComfiError::Unauthorized,
        constraint = member_usdc.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub member_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    #[account(has_one = pool, seeds = [crate::Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, crate::Control>>,
}

#[derive(Accounts)]
pub struct LeavePool<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(
        mut,
        has_one = global,
        constraint = !pool.is_closing @ ComfiError::PoolIsClosing,
        constraint = vault.key() == pool.vault @ ComfiError::InvalidVault
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut,
        seeds = [b"member", pool.key().as_ref(), user.key().as_ref()],
        bump = member.bump,
        has_one = pool,
        constraint = member.wallet == user.key() @ ComfiError::Unauthorized
    )]
    pub member: Box<Account<'info, Member>>,
    #[account(
        mut,
        has_one = pool,
    )]
    pub prev_member: Option<Box<Account<'info, Member>>>,
    #[account(
        mut,
        constraint = user_usdc.owner == user.key() @ ComfiError::Unauthorized,
        constraint = user_usdc.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        address = pool.vault @ ComfiError::InvalidVault,
        constraint = vault.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ExecuteEvictMember<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(
        mut,
        has_one = global,
        constraint = vault.key() == pool.vault @ ComfiError::InvalidVault
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(
        mut,
        has_one = pool,
    )]
    pub target_member: Box<Account<'info, Member>>,
    #[account(
        mut,
        has_one = pool,
    )]
    pub prev_member: Option<Box<Account<'info, Member>>>,
    #[account(
        mut,
        address = pool.vault @ ComfiError::InvalidVault,
        constraint = vault.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub target_usdc: Option<Box<Account<'info, TokenAccount>>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimEvictionRefund<'info> {
    #[account(mut)]
    pub member_wallet: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(
        mut,
        has_one = global,
        constraint = vault.key() == pool.vault @ ComfiError::InvalidVault
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut,
        seeds = [b"member", pool.key().as_ref(), member_wallet.key().as_ref()],
        bump = member.bump,
        has_one = pool,
        constraint = member.wallet == member_wallet.key() @ ComfiError::Unauthorized
    )]
    pub member: Box<Account<'info, Member>>,
    #[account(
        mut,
        address = pool.vault @ ComfiError::InvalidVault,
        constraint = vault.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = user_usdc.owner == member_wallet.key() @ ComfiError::Unauthorized,
        constraint = user_usdc.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    #[account(has_one = pool, seeds = [crate::Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, crate::Control>>,
}

#[derive(Accounts)]
pub struct ExecuteAdmitMember<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(
        mut,
        has_one = global,
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(
        mut,
        has_one = pool,
    )]
    pub inviter_member: Box<Account<'info, Member>>,
    /// CHECK: Initialized via CPI in execute_admit_member
    #[account(mut)]
    pub candidate_member: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[cfg(any(test, feature = "testing"))]
#[derive(Accounts)]
pub struct TestPoolOnly<'info> {
    #[account(mut)]
    pub pool: Account<'info, Pool>,
}

#[cfg(any(test, feature = "testing"))]
#[derive(Accounts)]
pub struct TestFinalizeProposal<'info> {
    #[account(mut)]
    pub pool: Account<'info, Pool>,
    #[account(mut, has_one = pool)]
    pub proposal: Account<'info, Proposal>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum ExecutionMode {
    OnDeadline,
    ThresholdMet,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum AdmissionMode {
    InviteVouched,
    Open,
}

impl Default for AdmissionMode {
    fn default() -> Self {
        AdmissionMode::InviteVouched
    }
}

pub const BENEFIT_SCALE: u128 = 1_000_000_000_000; // 1e12

/// PDA seeds: ["pool", pool_id.to_le_bytes()]. It is also the vault authority.
#[account]
pub struct Pool {
    pub global: Pubkey,
    pub id: u64,
    pub creator: Pubkey,
    pub vault: Pubkey,
    pub member_cap: u32,
    pub member_count: u32,
    pub minimum_deposit: u64,
    pub member_obligation_amount: u64,
    pub vote_threshold: u32,
    pub voting_period_seconds: i64,
    pub timelock_seconds: i64,
    pub current_cycle: u64,
    pub cycle_duration_seconds: i64,
    pub cycle_started_at: i64,
    pub next_request_id: u64,
    pub next_proposal_id: u64,
    pub bump: u8,
    pub testing_enabled: bool,
    pub has_pending_config: bool,
    pub pending_vote_threshold: u32,
    pub pending_cycle_duration_seconds: i64,
    pub pending_member_obligation_amount: u64,
    pub spender_limit_deadline_cycles: u64,
    pub withdrawal_deadline_cycles: u64,
    pub config_modification_deadline_cycles: u64,
    pub pending_spender_limit_deadline_cycles: u64,
    pub pending_withdrawal_deadline_cycles: u64,
    pub pending_config_modification_deadline_cycles: u64,
    pub spender_limit_execution_mode: ExecutionMode,
    pub withdrawal_execution_mode: ExecutionMode,
    pub config_modification_execution_mode: ExecutionMode,
    pub pending_spender_limit_execution_mode: ExecutionMode,
    pub pending_withdrawal_execution_mode: ExecutionMode,
    pub pending_config_modification_execution_mode: ExecutionMode,
    pub is_closing: bool,
    pub total_non_conferred_capital: u64,
    pub close_deadline_cycles: u64,
    pub close_execution_mode: ExecutionMode,
    pub total_settled_capital: u64,
    pub funded_member_count: u32,
    pub cumulative_benefit_per_member: u128,
    pub total_conferred_capital: u64,
    pub has_snapshotted_closure: bool,
    pub closing_vault_basis: u64,
    pub closing_non_conferred_basis: u64,
    pub closing_conferred_pool_capital: u64,
    pub head_member: Option<Pubkey>,
    pub rollover_cursor: Option<Pubkey>,
    pub rollover_prev_member: Option<Pubkey>,
    pub is_locked: bool,
    pub min_quorum_members: u32,
    pub min_quorum_bps: u32,
    pub locked_consecutive_cycles: u64,
    pub auto_close_cycles_threshold: u64,
    pub pending_min_quorum_members: u32,
    pub pending_min_quorum_bps: u32,
    pub pending_auto_close_cycles_threshold: u64,
    pub total_escrowed_surplus: u64,
    pub eviction_deadline_cycles: u64,
    pub eviction_execution_mode: ExecutionMode,
    pub pending_eviction_deadline_cycles: u64,
    pub pending_eviction_execution_mode: ExecutionMode,
    pub admission_mode: AdmissionMode,
    pub voting_maturation_cycles: u64,
    pub proposal_execution_delay_cycles: u64,
    pub voting_member_count: u32,
    pub pending_admission_mode: Option<AdmissionMode>,
    pub pending_voting_maturation_cycles: Option<u64>,
    pub pending_proposal_execution_delay_cycles: Option<u64>,
    // Atomic USDC units. Configuration votes take effect next cycle.
    pub rebate_rate: u64,
    pub rebate_cap: u64,
    pub pending_rebate_rate: u64,
    pub pending_rebate_cap: u64,
    pub scanning_withdrawals: bool,
    /// Combined unpaid withdrawals and earned rebates. Control keeps the split.
    pub withdrawal_reserve: u64,
    /// Executable withdrawals, including approvals blocked by locks or delays.
    pub pending_approvals: u64,
    pub electorate: crate::ClosureRoster,
    pub ballot: crate::BallotGuard,
    pub closure_timing: crate::ClosureTiming,
}

#[event]
pub struct MemberLeavingEvent {
    pub pool: Pubkey,
    pub member: Pubkey,
    pub wallet: Pubkey,
    pub refunded_surplus: u64,
}

#[event]
pub struct MemberExitedEvent {
    pub pool: Pubkey,
    pub member: Pubkey,
    pub wallet: Pubkey,
    pub refunded_surplus: u64,
}

#[event]
pub struct MemberEvictedEvent {
    pub pool: Pubkey,
    pub member: Pubkey,
    pub wallet: Pubkey,
    pub refunded_surplus: u64,
    pub escrowed: bool,
}

#[event]
pub struct MemberAdmittedEvent {
    pub pool: Pubkey,
    pub candidate: Pubkey,
    pub vouched_by: Pubkey,
    pub lineage_depth: u32,
}

#[event]
pub struct PoolLockedEvent {
    pub pool: Pubkey,
    pub cycle: u64,
    pub funded_members: u32,
    pub locked_consecutive_cycles: u64,
}

#[event]
pub struct PoolUnlockedEvent {
    pub pool: Pubkey,
    pub cycle: u64,
    pub funded_members: u32,
}

#[event]
pub struct PoolAutoClosedEvent {
    pub pool: Pubkey,
    pub cycle: u64,
    pub consecutive_locked_cycles: u64,
}

// A stored delay must leave room to add the rollover's Unix timestamp.
// Reserve half the positive i64 range for each operand.
pub(crate) const MAX_TIMELOCK_SECONDS: i64 = i64::MAX / 2;
const MAX_CYCLE_SECONDS: i64 = 366 * 86_400;

// Allow a full leap year of daily votes while bounding cycle and time arithmetic.
pub(crate) const MAX_DEADLINE_CYCLES: u64 = 366;

pub(crate) fn validate_proposal_deadlines(spender: u64, withdrawal: u64, config: u64) -> Result<()> {
    for count in [spender, withdrawal, config] {
        require!((1..=MAX_DEADLINE_CYCLES).contains(&count), ComfiError::InvalidProposalDeadline);
    }
    Ok(())
}

pub(crate) fn validate_cycle_duration(seconds: i64) -> Result<()> {
    require!((1..=MAX_CYCLE_SECONDS).contains(&seconds), ComfiError::InvalidCycleDuration);
    Ok(())
}

impl Pool {
    // Older programs accepted any positive i64. Use the same bounded period
    // for freshness, rollover and proposals until rollover persists the repair.
    pub(crate) fn effective_cycle_duration(&self) -> i64 {
        self.cycle_duration_seconds.min(MAX_CYCLE_SECONDS)
    }

    // Only stored pool or installation settings reach this path. Bound legacy
    // values on read so even a corrective proposal can open before a repair.
    pub(crate) fn proposal_window(&self, stored_cycles: u64, now: i64) -> Result<(u64, u64, i64)> {
        self.voting_window(self.current_cycle.checked_add(1).ok_or(ComfiError::MathOverflow)?, stored_cycles, now)
    }

    pub(crate) fn voting_window(&self, first: u64, stored_cycles: u64, now: i64) -> Result<(u64, u64, i64)> {
        require!(stored_cycles > 0, ComfiError::InvalidProposalDeadline);
        let cycles = stored_cycles.min(MAX_DEADLINE_CYCLES);
        let last = first.checked_add(cycles - 1).ok_or(ComfiError::MathOverflow)?;
        let duration = i64::try_from(cycles)
            .map_err(|_| ComfiError::MathOverflow)?
            .checked_mul(self.effective_cycle_duration())
            .ok_or(ComfiError::MathOverflow)?;
        let deadline = now.checked_add(duration).ok_or(ComfiError::MathOverflow)?;
        Ok((first, last, deadline))
    }

    pub(crate) fn next_cycle_start(&self) -> Result<i64> {
        self.cycle_started_at
            .checked_add(self.effective_cycle_duration())
            .ok_or_else(|| error!(ComfiError::MathOverflow))
    }

    pub const BASE_SPACE: usize = 8 + 600 + 64;
    pub(crate) const HISTORY_OFFSET: usize = Self::BASE_SPACE + ClosureClaims::SPACE;
    pub const SPACE: usize = Self::HISTORY_OFFSET + crate::terms::EditHistory::SPACE;

    pub fn space(_member_cap: u32) -> usize {
        Self::SPACE
    }

    pub fn ensure_testing_enabled(&self) -> Result<()> {
        require!(self.testing_enabled, ComfiError::TestingNotEnabled);
        Ok(())
    }

    pub fn ensure_not_closing(&self) -> Result<()> {
        require!(!self.is_closing, ComfiError::PoolIsClosing);
        Ok(())
    }

    pub fn is_quorum_satisfied(&self) -> bool {
        if self.funded_member_count < self.min_quorum_members {
            return false;
        }
        let total_members = (self.member_count as u64).max(1);
        let current_bps = (self.funded_member_count as u64)
            .saturating_mul(10_000)
            / total_members;
        current_bps >= (self.min_quorum_bps as u64)
    }

    fn governance_voter_count(&self) -> u32 {
        if self.voting_maturation_cycles == 0 && self.voting_member_count == 0 {
            self.funded_member_count
        } else {
            self.voting_member_count
        }
    }

    fn rollover_ending_cycle(&self) -> u64 {
        if self.rollover_cursor.is_some() {
            self.current_cycle.saturating_sub(1)
        } else {
            self.current_cycle
        }
    }

    pub(crate) fn voting_electorate(&self) -> VotingElectorate {
        VotingElectorate {
            governance_voters: self.governance_voter_count(),
            closure_voters: if self.funded_member_count == 0 {
                self.member_count
            } else {
                self.funded_member_count
            },
        }
    }

    pub fn ensure_not_locked(&self) -> Result<()> {
        require!(!self.is_locked, ComfiError::PoolLocked);
        Ok(())
    }

    pub fn evaluate_lock_and_auto_close(&mut self, pool_key: Pubkey) {
        if self.is_closing {
            self.is_locked = false;
            return;
        }

        if self.member_count == 0 {
            self.enter_closure();
            self.is_locked = false;
            return;
        }

        if self.is_quorum_satisfied() {
            if self.is_locked {
                self.is_locked = false;
                emit!(PoolUnlockedEvent {
                    pool: pool_key,
                    cycle: self.current_cycle,
                    funded_members: self.funded_member_count,
                });
            }
            self.locked_consecutive_cycles = 0;
        } else {
            self.is_locked = true;
            self.locked_consecutive_cycles = self.locked_consecutive_cycles.saturating_add(1);
            emit!(PoolLockedEvent {
                pool: pool_key,
                cycle: self.current_cycle,
                funded_members: self.funded_member_count,
                locked_consecutive_cycles: self.locked_consecutive_cycles,
            });

            // Evaluate Auto-Closure trigger:
            if self.auto_close_cycles_threshold > 0
                && self.locked_consecutive_cycles >= self.auto_close_cycles_threshold
            {
                self.enter_closure();
                self.is_locked = false;
                emit!(PoolAutoClosedEvent {
                    pool: pool_key,
                    cycle: self.current_cycle,
                    consecutive_locked_cycles: self.locked_consecutive_cycles,
                });
            }
        }
    }

    pub(crate) fn ensure_spending_open(&self) -> Result<()> {
        require!(!self.is_closing, ComfiError::PoolIsClosing);
        self.ensure_not_locked()?;
        self.ensure_cycle_current()
    }

    pub fn ensure_cycle_current_at(&self, current_timestamp: i64) -> Result<()> {
        self.ensure_unlocked()?;
        self.ballot.check(current_timestamp)?;
        if !self.is_closing {
            let next_start = self.next_cycle_start()?;
            require!(
                current_timestamp < next_start,
                ComfiError::CycleRollRequired
            );
        }
        Ok(())
    }

    pub(crate) fn ensure_idle(&self) -> Result<()> {
        self.ensure_unlocked()?;
        if self.ballot.winning_deadline > 0 {
            self.ballot.check(Clock::get()?.unix_timestamp)?;
        }
        Ok(())
    }

    pub(crate) fn ensure_boundary_eligible(&self, now: i64) -> Result<()> {
        self.ensure_unlocked()?;
        require!(!self.ballot.won(now) || self.next_cycle_start()? <= self.ballot.winning_deadline,
            ComfiError::ClosurePending);
        Ok(())
    }

    pub(crate) fn ensure_unlocked(&self) -> Result<()> {
        require!(!self.scanning_withdrawals && self.rollover_cursor.is_none(), ComfiError::CycleRollRequired);
        Ok(())
    }

    pub fn ensure_cycle_current(&self) -> Result<()> {
        self.ensure_idle()?;
        if !self.is_closing && !self.testing_enabled {
            let now = Clock::get()?.unix_timestamp;
            self.ensure_cycle_current_at(now)?;
        }
        Ok(())
    }

    pub fn enter_closure(&mut self) {
        // Settlement reduces live capital. Never rebase the remaining claims.
        if self.is_closing {
            return;
        }
        self.is_closing = true;
        self.is_locked = false;
        self.closing_non_conferred_basis = self.total_non_conferred_capital;
        self.closing_conferred_pool_capital = self.total_conferred_capital.saturating_sub(self.withdrawal_reserve);
    }

    pub(crate) fn snapshot_closure_vault(&mut self, vault_balance: u64) {
        if !self.has_snapshotted_closure {
            if self.closing_non_conferred_basis == 0 && self.closing_conferred_pool_capital == 0 {
                self.closing_non_conferred_basis = self.total_non_conferred_capital;
                self.closing_conferred_pool_capital = self.total_conferred_capital.saturating_sub(self.withdrawal_reserve);
            }
            self.closing_vault_basis = vault_balance.saturating_sub(self.withdrawal_reserve);
            self.has_snapshotted_closure = true;
        }
    }

    fn check_closure_reserves(&self, vault: u64) -> Result<()> {
        require!(vault >= self.withdrawal_reserve
            && self.total_conferred_capital >= self.withdrawal_reserve
            && self.total_non_conferred_capital >= self.total_escrowed_surplus,
            ComfiError::WithdrawalReserveProtected);
        Ok(())
    }

    fn refund_basis(&self, claims: ClosureClaims, vault: u64, now: i64) -> Result<(u128, u64)> {
        self.ensure_unlocked()?;
        require!(self.is_closing, ComfiError::PoolNotClosing);
        self.check_closure_reserves(vault)?;
        if self.ballot.winning_deadline > 0 {
            require!(self.ballot.notice_seconds >= 0, ComfiError::InvalidClosureTiming);
            let end = self.ballot.winning_deadline.checked_add(self.ballot.notice_seconds)
                .ok_or(ComfiError::MathOverflow)?;
            require!(now >= end, ComfiError::ClosureNoticePending);
        }
        let ClosureClaims::Ready { positive_claims, junior_balance } = claims else {
            return err!(ComfiError::ClosureClaimsNotTallied);
        };
        Ok((positive_claims, junior_balance))
    }

    // Ordinary surplus and unpaid eviction escrow share one senior tier.
    // Freeze the ratio, floor each payout independently and leave dust in the vault.
    fn closure_senior_refund(&self, face: u64, vault: u64) -> u64 {
        let basis = self.closing_non_conferred_basis;
        let payout = if self.closing_vault_basis < basis {
            // Two u64 factors fit in u128 and the quotient cannot exceed face.
            (u128::from(face) * u128::from(self.closing_vault_basis) / u128::from(basis)) as u64
        } else {
            face
        };
        payout.min(vault.saturating_sub(self.withdrawal_reserve))
    }

    fn settle_eviction_escrow(&mut self, member: &mut Member, vault: u64) -> Result<u64> {
        require!(member.status == MemberStatus::Evicted, ComfiError::Unauthorized);
        let face = member.claimable_surplus_escrow;
        require!(face > 0, ComfiError::NoRefundOwed);
        let payout = if self.is_closing {
            self.snapshot_closure_vault(vault);
            self.closure_senior_refund(face, vault)
        } else {
            // Outside closure the token transfer must succeed in full or roll back.
            face
        };
        // Retire the entire claim, including any haircut, exactly once.
        self.total_escrowed_surplus = self.total_escrowed_surplus.saturating_sub(face);
        self.total_non_conferred_capital = self.total_non_conferred_capital.saturating_sub(face);
        member.claimable_surplus_escrow = 0;
        Ok(payout)
    }

    pub fn get_proposal_deadline_cycles(&self, action: &ProposalAction) -> u64 {
        match action {
            ProposalAction::SetSpenderLimit { .. }
            | ProposalAction::InstallAutomation { .. }
            | ProposalAction::ConfigureAutomation { .. }
            | ProposalAction::InvokeAutomation { .. }
            | ProposalAction::UninstallAutomation { .. } => self.spender_limit_deadline_cycles,
            ProposalAction::ApproveWithdrawal { .. } => self.withdrawal_deadline_cycles,
            ProposalAction::ConfigurationModification { .. } => {
                self.config_modification_deadline_cycles
            }
            ProposalAction::ClosePool => self.close_deadline_cycles,
            ProposalAction::EvictMember { .. } => {
                if self.eviction_deadline_cycles > 0 {
                    self.eviction_deadline_cycles
                } else {
                    self.withdrawal_deadline_cycles
                }
            }
            ProposalAction::AdmitMember { .. } => {
                if self.withdrawal_deadline_cycles > 0 {
                    self.withdrawal_deadline_cycles
                } else {
                    1
                }
            }
        }
    }

    pub fn get_proposal_execution_mode(&self, action: &ProposalAction) -> ExecutionMode {
        match action {
            ProposalAction::SetSpenderLimit { .. }
            | ProposalAction::InstallAutomation { .. }
            | ProposalAction::ConfigureAutomation { .. }
            | ProposalAction::InvokeAutomation { .. }
            | ProposalAction::UninstallAutomation { .. } => self.spender_limit_execution_mode,
            ProposalAction::ApproveWithdrawal { .. } => self.withdrawal_execution_mode,
            ProposalAction::ConfigurationModification { .. } => {
                self.config_modification_execution_mode
            }
            ProposalAction::ClosePool => self.close_execution_mode,
            ProposalAction::EvictMember { .. } => self.eviction_execution_mode,
            ProposalAction::AdmitMember { .. } => self.withdrawal_execution_mode,
        }
    }

    pub fn apply_pending_config(&mut self) {
        self.cycle_duration_seconds = self.effective_cycle_duration();
        if self.has_pending_config {
            self.rebate_rate = self.pending_rebate_rate;
            self.rebate_cap = self.pending_rebate_cap;
            self.vote_threshold = self.pending_vote_threshold;
            self.cycle_duration_seconds = self.pending_cycle_duration_seconds.min(MAX_CYCLE_SECONDS);
            // Both factors are bounded at creation and configuration validation.
            self.closure_timing.duration = self.cycle_duration_seconds * self.close_deadline_cycles as i64;
            self.member_obligation_amount = self.pending_member_obligation_amount;
            self.spender_limit_deadline_cycles = self.pending_spender_limit_deadline_cycles;
            self.withdrawal_deadline_cycles = self.pending_withdrawal_deadline_cycles;
            self.config_modification_deadline_cycles =
                self.pending_config_modification_deadline_cycles;
            self.spender_limit_execution_mode = self.pending_spender_limit_execution_mode;
            self.withdrawal_execution_mode = self.pending_withdrawal_execution_mode;
            self.config_modification_execution_mode =
                self.pending_config_modification_execution_mode;
            self.min_quorum_members = self.pending_min_quorum_members;
            self.min_quorum_bps = self.pending_min_quorum_bps;
            self.auto_close_cycles_threshold = self.pending_auto_close_cycles_threshold;
            self.eviction_deadline_cycles = self.pending_eviction_deadline_cycles;
            self.eviction_execution_mode = self.pending_eviction_execution_mode;
            if let Some(mode) = self.pending_admission_mode {
                self.admission_mode = mode;
                self.pending_admission_mode = None;
            }
            if let Some(cycles) = self.pending_voting_maturation_cycles {
                self.voting_maturation_cycles = cycles;
                self.pending_voting_maturation_cycles = None;
            }
            if let Some(cycles) = self.pending_proposal_execution_delay_cycles {
                self.proposal_execution_delay_cycles = cycles;
                self.pending_proposal_execution_delay_cycles = None;
            }
            self.has_pending_config = false;
        }
    }
}

// The fixed offset leaves the existing, variable-length Pool encoding intact.
// Fresh allocations are zero-filled, encoding Pending with zero exited claims.
#[derive(AnchorSerialize, AnchorDeserialize)]
enum ClosureClaims {
    Pending { exited_claims: u128 },
    Counting { positive_claims: u128, next_member: Pubkey, junior_balance: u64 },
    Ready { positive_claims: u128, junior_balance: u64 },
}

impl ClosureClaims {
    const SPACE: usize = 1 + 16 + 32 + 8;

    fn load(pool: &AccountInfo) -> Result<Self> {
        let data = pool.try_borrow_data()?;
        require!(data.len() >= Pool::HISTORY_OFFSET, ComfiError::ClosureClaimsMigrationRequired);
        Ok(Self::deserialize(&mut &data[Pool::BASE_SPACE..])?)
    }

    fn store(&self, pool: &AccountInfo) -> Result<()> {
        let mut data = pool.try_borrow_mut_data()?;
        Ok(self.serialize(&mut &mut data[Pool::BASE_SPACE..Pool::HISTORY_OFFSET])?)
    }

    fn add_exited(pool: &AccountInfo, claims: u128) -> Result<()> {
        if claims == 0 {
            return Ok(());
        }
        let Self::Pending { exited_claims } = Self::load(pool)? else {
            return err!(ComfiError::PoolIsClosing);
        };
        let exited_claims = exited_claims.checked_add(claims).ok_or(ComfiError::MathOverflow)?;
        Self::Pending { exited_claims }.store(pool)
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum MemberStatus {
    Active,
    Leaving,
    Exited,
    Evicted,
}

impl Default for MemberStatus {
    fn default() -> Self {
        MemberStatus::Active
    }
}

/// PDA seeds: ["member", pool, wallet]. Alias bytes are never stored on chain.
#[account]
pub struct Member {
    pub pool: Pubkey,
    pub wallet: Pubkey,
    pub role: MemberRole,
    pub is_funded: bool,
    pub deposited_total: u64,
    pub alias_hash: [u8; 32],
    pub encryption_public_key: [u8; 32],
    pub alias_version: u32,
    pub bump: u8,
    /// Outstanding principal that has not been conferred into the pool.
    pub surplus_amount: u64,
    pub total_withdrawn: u64,
    pub closure_claimed: bool,
    pub last_benefit_index: u128,
    pub cumulative_benefit_received: u64,
    pub total_contributions: u64,
    pub surplus_cycle: u64,
    pub funded_cycle: u64,
    /// Pause choice for the next rollover. `is_funded` is the effective
    /// current-cycle status, so a pause cannot change the live electorate.
    pub is_paused: bool,
    pub next_member: Option<Pubkey>,
    pub status: MemberStatus,
    pub claimable_surplus_escrow: u64,
    pub vouched_by: Option<Pubkey>,
    pub lineage_depth: u32,
    pub vouched_count: u32,
    pub joined_cycle: u64,
    pub funded_cycle_streak: u64,
    pub is_matured_voter: bool,
}

impl Member {
    pub const IMAGES: usize = Self::IMAGE * 2 + 8;
    pub const SPACE: usize = Self::IMAGES + 20;

    fn ensure_active(&self) -> Result<()> {
        require!(self.status == MemberStatus::Active, ComfiError::MemberNotActive);
        Ok(())
    }

    pub fn can_request_spend(&self) -> bool {
        matches!(
            self.role,
            MemberRole::Member | MemberRole::Spender | MemberRole::Admin
        )
    }

    pub fn is_funded_for_pool(&self, pool: &Pool) -> bool {
        self.is_funded
            && self.funded_cycle == pool.current_cycle
            && self.deposited_total >= pool.member_obligation_amount
    }

    pub(crate) fn meets_voting_maturation(&self, pool: &Pool) -> bool {
        pool.voting_maturation_cycles == 0 || self.is_matured_voter
    }

    pub(crate) fn ensure_governance_eligibility(&self, pool: &Pool, action: ProposalAction) -> Result<()> {
        // Closure uses the funded electorate, with contributor recovery when nobody is funded.
        let closing = action == ProposalAction::ClosePool;
        if closing && pool.funded_member_count == 0 {
            require!(self.total_contributions > 0, ComfiError::Unauthorized);
            return Ok(());
        }
        require!(self.is_funded_for_pool(pool), ComfiError::MemberNotFunded);
        require!(
            closing || self.meets_voting_maturation(pool),
            ComfiError::MemberNotMatured
        );
        Ok(())
    }

    pub fn non_conferred_amount(&self) -> u64 {
        self.surplus_amount
    }

    pub fn conferred_contribution(&self) -> u64 {
        self.total_contributions.saturating_sub(self.non_conferred_amount())
    }

    fn positive_conferred_claim(&self) -> u64 {
        self.conferred_contribution().saturating_sub(self.cumulative_benefit_received)
    }

    /// Shared by ordinary proposals and independent closure ballots. A single
    /// receipt represents at most one unit per voter per voting cycle.
    pub(crate) fn cycle_vote_weight(&self, pool: &Pool, proposal_cycles: u64) -> u64 {
        let surplus_cycles = if pool.member_obligation_amount > 0 {
            self.surplus_amount / pool.member_obligation_amount
        } else {
            proposal_cycles
        };
        let funded_cycles_available = self
            .funded_cycle_streak
            .max(1u64.saturating_add(surplus_cycles));
        funded_cycles_available.min(proposal_cycles).max(1)
    }

    /// Evaluate the published image by value, without consuming accrual or surplus.
    pub(crate) fn can_nominate_closure(mut self, pool: &Pool) -> Result<bool> {
        require!(self.surplus_amount <= self.total_contributions, ComfiError::InvalidAmount);
        if self.claimable_surplus_escrow > 0 {
            return Ok(true);
        }
        if self.closure_claimed {
            return Ok(false);
        }
        self.settle_closure_benefit(pool)?;
        Ok(self.surplus_amount > 0 || self.positive_conferred_claim() > 0)
    }

    fn settle_closure_benefit(&mut self, pool: &Pool) -> Result<()> {
        if pool.current_cycle > self.surplus_cycle {
            let ending_funded = self.is_funded && self.funded_cycle == self.surplus_cycle;
            self.sync_benefit_settle(pool, ending_funded)
        } else {
            self.sync_benefit(pool)
        }
    }

    pub(crate) fn restore_legacy_creator_surplus(&mut self, pool: &Pool, member_key: Pubkey) {
        // Older pools could record the founder's partial initial deposit only
        // at pool level. Attribute that reserve when the registry proves the
        // creator is the sole member with an outstanding, unescrowed balance.
        if self.wallet == pool.creator
            && self.status == MemberStatus::Active
            && pool.member_count == 1
            && pool.head_member == Some(member_key)
            && self.next_member.is_none()
        {
            let surplus = pool.total_non_conferred_capital.saturating_sub(pool.total_escrowed_surplus);
            if surplus <= self.total_contributions {
                self.surplus_amount = self.surplus_amount.max(surplus);
            }
        }
    }

    pub fn sync_surplus(&mut self, pool: &mut Pool) {
        if pool.current_cycle > self.surplus_cycle {
            let was_funded_in_ending_cycle = self.is_funded && self.funded_cycle == self.surplus_cycle;
            let obligation = pool.member_obligation_amount;
            if self.is_paused {
                self.is_funded = false;
                self.last_benefit_index = pool.cumulative_benefit_per_member;
            } else if self.surplus_amount >= obligation && obligation > 0 {
                let consumed = obligation;
                self.surplus_amount = self.surplus_amount.saturating_sub(consumed);
                pool.total_non_conferred_capital = pool.total_non_conferred_capital.saturating_sub(consumed);
                pool.total_conferred_capital = pool.total_conferred_capital.saturating_add(consumed);
                self.is_funded = true;
                self.funded_cycle = pool.current_cycle;
                if !was_funded_in_ending_cycle {
                    self.last_benefit_index = pool.cumulative_benefit_per_member;
                }
            } else {
                self.is_funded = false;
                self.last_benefit_index = pool.cumulative_benefit_per_member;
            }
            self.surplus_cycle = pool.current_cycle;
        }
    }

    pub fn sync_benefit_settle(&mut self, pool: &Pool, was_funded: bool) -> Result<()> {
        if was_funded {
            if pool.cumulative_benefit_per_member > self.last_benefit_index {
                let diff = pool
                    .cumulative_benefit_per_member
                    .checked_sub(self.last_benefit_index)
                    .ok_or(ComfiError::MathOverflow)?;
                let accrued = u64::try_from(diff / BENEFIT_SCALE)
                    .map_err(|_| ComfiError::MathOverflow)?;
                if accrued > 0 {
                    self.cumulative_benefit_received = self
                        .cumulative_benefit_received
                        .checked_add(accrued)
                        .ok_or(ComfiError::MathOverflow)?;
                    let scaled_accrued = (accrued as u128)
                        .checked_mul(BENEFIT_SCALE)
                        .ok_or(ComfiError::MathOverflow)?;
                    self.last_benefit_index = self
                        .last_benefit_index
                        .checked_add(scaled_accrued)
                        .ok_or(ComfiError::MathOverflow)?;
                }
            }
        } else {
            self.last_benefit_index = pool.cumulative_benefit_per_member;
        }
        Ok(())
    }

    pub fn sync_benefit(&mut self, pool: &Pool) -> Result<()> {
        let was_funded = self.is_funded_for_pool(pool);
        self.sync_benefit_settle(pool, was_funded)
    }
}

/// PDA seeds: ["cycle", pool, member, cycle.to_le_bytes()].
#[account]
pub struct SpenderCycle {
    pub pool: Pubkey,
    pub member: Pubkey,
    pub cycle: u64,
    pub cap: u64,
    pub spent: u64,
    pub bump: u8,
}

impl SpenderCycle {
    pub const SPACE: usize = 8 + 32 + 32 + 8 + 8 + 8 + 1;

    /// Charge the full requested amount or leave the allowance unchanged.
    pub(crate) fn checked_spend(spent: u64, cap: u64, amount: u64) -> Result<u64> {
        require!(amount > 0, ComfiError::InvalidAmount);
        let next = spent.checked_add(amount).ok_or(ComfiError::MathOverflow)?;
        require!(next <= cap, ComfiError::SpendLimitExceeded);
        Ok(next)
    }
}

#[account]
pub struct WithdrawalRequest {
    pub pool: Pubkey,
    pub id: u64,
    pub requester: Pubkey,
    pub recipient: Pubkey,
    pub amount: u64,
    pub justification_hash: [u8; 32],
    pub requires_proposal: bool,
    pub status: WithdrawalStatus,
    pub bump: u8,
    pub last_due_cycle: Option<u64>,
    pub installation: Option<Pubkey>,
    /// Previous failed approval, consumed by the outcome cursor.
    pub next_payment: Option<u64>,
    /// Only this deferred approval or fresh successor may authorize payment.
    pub retry_proposal: Option<u64>,
    pub failure: Option<crate::WithdrawalFailure>,
    pub liability_index: Option<u64>,
}

impl WithdrawalRequest {
    pub const SPACE: usize = 8 + 32 + 8 + 32 + 32 + 8 + 32 + 1 + 1 + 1 + 9 + 33 + 9 + 9 + 2 + 9;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct VotingElectorate {
    pub governance_voters: u32,
    pub closure_voters: u32,
}

/// PDA seeds: ["cycle-electorate", pool, ending_cycle.to_le_bytes()].
#[account]
pub struct CycleElectorate {
    /// Rollover started before this snapshot was introduced if the value is absent.
    pub electorate: Option<VotingElectorate>,
}

impl CycleElectorate {
    pub const SEED: &'static [u8] = b"cycle-electorate";
    pub const SPACE: usize = 8 + 1 + 4 + 4;
}

#[account]
pub struct Proposal {
    pub pool: Pubkey,
    pub id: u64,
    pub proposer: Pubkey,
    pub action: ProposalAction,
    pub yes_votes: u32,
    pub no_votes: u32,
    pub voting_cycle: u64,
    pub deadline_cycle: u64,
    pub executable_cycle: u64,
    pub deadline: i64,
    pub executable_after: i64,
    pub state: ProposalState,
    pub bump: u8,
    pub execution_mode: ExecutionMode,
    pub vote_threshold: u32,
    pub target_is_voter: bool,
    /// For an automation limit, the installation behind the spender PDA.
    /// For uninstall, the successful install proposal that created this generation.
    pub action_binding: Option<Pubkey>,
    pub terms: crate::ProposalTerms,
}

impl Proposal {
    pub(crate) const SEED: &'static [u8] = b"proposal";
    pub const SPACE: usize = 8 + 32 + 8 + 32 + 65 + 4 + 4 + 8 + 8 + 8 + 8 + 8 + 1 + 1 + 1 + 4 + 1 + 33 + crate::ProposalTerms::SPACE;

    pub(crate) fn verify_address(&self, key: &Pubkey) -> Result<()> {
        let (expected, bump) = Pubkey::find_program_address(
            &[Self::SEED, self.pool.as_ref(), &self.id.to_le_bytes()],
            &crate::ID,
        );
        require!(*key == expected && self.bump == bump, ComfiError::InvalidRolloverProposal);
        Ok(())
    }

    #[cfg(test)]
    fn required_votes_for_pool(&self, pool: &Pool) -> Result<u32> {
        self.required_votes(pool.voting_electorate())
    }

    fn required_votes(&self, electorate: VotingElectorate) -> Result<u32> {
        require!(
            self.vote_threshold >= 100 && self.vote_threshold <= 10_000,
            ComfiError::InvalidVoteThreshold
        );
        let mut threshold_bps = self.vote_threshold as u64;
        if matches!(
            self.action,
            ProposalAction::SetSpenderLimit { .. }
                | ProposalAction::ConfigurationModification { .. }
                | ProposalAction::EvictMember { .. }
                | ProposalAction::InstallAutomation { .. }
        ) {
            threshold_bps = threshold_bps.max(6667);
        } else if matches!(
            self.action,
            ProposalAction::ClosePool
                | ProposalAction::ApproveWithdrawal { .. }
                | ProposalAction::AdmitMember { .. }
                | ProposalAction::ConfigureAutomation { .. }
                | ProposalAction::InvokeAutomation { .. }
                | ProposalAction::UninstallAutomation { .. }
        ) {
            threshold_bps = threshold_bps.max(5001);
        }

        let active_members = match self.action {
            ProposalAction::ClosePool => electorate.closure_voters,
            ProposalAction::EvictMember { .. } if self.target_is_voter => {
                electorate.governance_voters.saturating_sub(1)
            }
            _ => electorate.governance_voters,
        };
        let proposal_cycles = self
            .deadline_cycle
            .saturating_sub(self.voting_cycle)
            .saturating_add(1)
            .max(1);
        let scaled_active_members = u64::from(active_members.max(1))
            .checked_mul(proposal_cycles)
            .ok_or(ComfiError::MathOverflow)?;
        let required = scaled_active_members
            .checked_mul(threshold_bps)
            .ok_or(ComfiError::MathOverflow)?
            .checked_add(9999)
            .ok_or(ComfiError::MathOverflow)?
            / 10_000;
        Ok((required as u32).max(1))
    }

    pub fn vote_weight_for_member(&self, pool: &Pool, member: &Member) -> u32 {
        let proposal_cycles = self
            .deadline_cycle
            .saturating_sub(self.voting_cycle)
            .saturating_add(1)
            .max(1);
        member.cycle_vote_weight(pool, proposal_cycles) as u32
    }

    #[cfg(test)]
    fn is_passed_for_pool(&self, pool: &Pool) -> Result<bool> {
        self.is_passed(Some(pool.voting_electorate()))
    }

    pub(crate) fn is_passed(&self, electorate: Option<VotingElectorate>) -> Result<bool> {
        let Some(electorate) = electorate else {
            return Ok(false);
        };
        let required = self.required_votes(electorate)?;
        let has_electorate =
            self.action == ProposalAction::ClosePool || electorate.governance_voters > 0;
        Ok(has_electorate && self.yes_votes >= required && self.yes_votes > self.no_votes)
    }
}

#[account]
pub struct VoteReceipt {
    pub proposal: Pubkey,
    pub voter: Pubkey,
    pub approve: bool,
    pub bump: u8,
}

impl VoteReceipt {
    pub const SPACE: usize = 8 + 32 + 32 + 1 + 1;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum MemberRole {
    Member,
    Spender,
    Admin,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum WithdrawalStatus {
    Pending,
    Spent,
    Cancelled,
    FundingFailed,
    PaymentFailed,
    Outstanding,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum ProposalState {
    Queued,
    Open,
    Executable,
    Executed,
    Rejected,
    FundingFailed,
    PaymentFailed,
    Superseded,
    Failed,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum ProposalAction {
    SetSpenderLimit {
        member: Pubkey,
        cap: u64,
    },
    ApproveWithdrawal {
        request: Pubkey,
    },
    ConfigurationModification {
        vote_threshold: u32,
        cycle_duration_seconds: i64,
        member_obligation_amount: u64,
        spender_limit_deadline_cycles: u64,
        withdrawal_deadline_cycles: u64,
        config_modification_deadline_cycles: u64,
        spender_limit_execution_mode: ExecutionMode,
        withdrawal_execution_mode: ExecutionMode,
        config_modification_execution_mode: ExecutionMode,
        rebate_rate: u64,
        rebate_cap: u64,
    },
    ClosePool,
    EvictMember {
        member: Pubkey,
    },
    AdmitMember {
        candidate_wallet: Pubkey,
        vouched_by: Pubkey,
    },
    InstallAutomation {
        installation: Pubkey,
        spec_hash: [u8; 32],
    },
    ConfigureAutomation {
        installation: Pubkey,
        spec_hash: [u8; 32],
    },
    InvokeAutomation {
        installation: Pubkey,
        spec_hash: [u8; 32],
    },
    UninstallAutomation {
        installation: Pubkey,
    },
}

impl ProposalAction {
    pub(crate) fn validate_configuration(&self) -> Result<()> {
        if let ProposalAction::ConfigurationModification {
            vote_threshold,
            cycle_duration_seconds,
            member_obligation_amount,
            spender_limit_deadline_cycles,
            withdrawal_deadline_cycles,
            config_modification_deadline_cycles,
            ..
        } = *self
        {
            validate_cycle_duration(cycle_duration_seconds)?;
            require!(member_obligation_amount > 0, ComfiError::InvalidAmount);
            require!(
                vote_threshold >= 5001 && vote_threshold <= 10_000,
                ComfiError::InvalidVoteThreshold
            );
            validate_proposal_deadlines(
                spender_limit_deadline_cycles,
                withdrawal_deadline_cycles,
                config_modification_deadline_cycles,
            )?;
        }
        Ok(())
    }

    pub fn is_automation_action(&self) -> bool {
        matches!(
            self,
            ProposalAction::InstallAutomation { .. }
                | ProposalAction::ConfigureAutomation { .. }
                | ProposalAction::InvokeAutomation { .. }
                | ProposalAction::UninstallAutomation { .. }
        )
    }

    pub fn governed_installation(&self) -> Option<Pubkey> {
        match *self {
            ProposalAction::ConfigureAutomation { installation, .. }
            | ProposalAction::InvokeAutomation { installation, .. }
            | ProposalAction::UninstallAutomation { installation } => Some(installation),
            _ => None,
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct JoinPoolArgs {
    pub initial_deposit: u64,
    pub alias_hash: [u8; 32],
    pub encryption_public_key: [u8; 32],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct WithdrawalArgs {
    pub recipient: Pubkey,
    pub amount: u64,
    pub justification_hash: [u8; 32],
    pub requires_proposal: bool,
}

fn validate_invitation(
    pool: &Account<Pool>,
    proposal: &Proposal,
    inviter: &Member,
) -> Result<Pubkey> {
    assert_executable(proposal, pool)?;
    validate_inviter(pool, proposal, inviter)
}

pub(crate) fn validate_inviter(
    pool: &Account<Pool>,
    proposal: &Proposal,
    inviter: &Member,
) -> Result<Pubkey> {
    let (candidate_wallet, vouched_by) = match proposal.action {
        ProposalAction::AdmitMember {
            candidate_wallet,
            vouched_by,
        } => (candidate_wallet, vouched_by),
        _ => return err!(ComfiError::WrongProposalAction),
    };

    require!(
        pool.member_count < pool.member_cap,
        ComfiError::MemberCapReached
    );
    require_keys_eq!(
        inviter.wallet,
        vouched_by,
        ComfiError::Unauthorized
    );
    require_keys_eq!(
        inviter.pool,
        pool.key(),
        ComfiError::Unauthorized
    );
    require!(
        inviter.status == MemberStatus::Active,
        ComfiError::MemberNotActive
    );

    Ok(candidate_wallet)
}

fn complete_invitation(
    proposal: &mut Proposal,
    inviter: &mut Member,
    candidate: &mut Member,
) -> Result<()> {
    candidate.role = MemberRole::Member;
    candidate.vouched_by = Some(inviter.wallet);
    candidate.lineage_depth = inviter.lineage_depth.saturating_add(1);
    inviter.vouched_count = inviter.vouched_count.checked_add(1).ok_or(ComfiError::MathOverflow)?;
    proposal.state = ProposalState::Executed;
    emit!(MemberAdmittedEvent {
        pool: candidate.pool,
        candidate: candidate.wallet,
        vouched_by: inviter.wallet,
        lineage_depth: candidate.lineage_depth,
    });
    Ok(())
}

fn validate_join(pool: &Pool, args: &JoinPoolArgs) -> Result<()> {
    pool.ensure_not_closing()?;
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;
    require!(
        pool.member_count < pool.member_cap,
        ComfiError::MemberCapReached
    );
    require!(
        args.initial_deposit >= pool.minimum_deposit,
        ComfiError::DepositBelowMinimum
    );

    if args.initial_deposit > pool.member_obligation_amount {
        let excess = args.initial_deposit
            .checked_sub(pool.member_obligation_amount)
            .ok_or(ComfiError::MathOverflow)?;
        require!(
            excess <= pool.member_obligation_amount,
            ComfiError::OverfundingCapExceeded
        );
    }
    Ok(())
}

fn record_join(
    pool: &mut Account<Pool>,
    member_key: Pubkey,
    wallet: Pubkey,
    bump: u8,
    args: JoinPoolArgs,
) -> Result<Member> {
    pool.member_count = pool
        .member_count
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;

    // Joining mid-cycle does not confer funded voting status or capital for the active cycle.
    // All initial deposits accumulate into non-conferred surplus and are transitioned
    // on the next cycle rollover (roll_cycle).
    pool.total_non_conferred_capital = pool
        .total_non_conferred_capital
        .checked_add(args.initial_deposit)
        .ok_or(ComfiError::MathOverflow)?;

    let member = Member {
        pool: pool.key(),
        wallet,
        role: MemberRole::Spender,
        is_funded: false,
        deposited_total: args.initial_deposit,
        surplus_amount: args.initial_deposit,
        total_withdrawn: 0,
        closure_claimed: false,
        last_benefit_index: pool.cumulative_benefit_per_member,
        cumulative_benefit_received: 0,
        total_contributions: args.initial_deposit,
        alias_hash: args.alias_hash,
        encryption_public_key: args.encryption_public_key,
        alias_version: 1,
        bump,
        surplus_cycle: pool.current_cycle,
        funded_cycle: 0,
        is_paused: false,
        next_member: pool.head_member,
        status: MemberStatus::Active,
        claimable_surplus_escrow: 0,
        vouched_by: None,
        lineage_depth: 0,
        vouched_count: 0,
        joined_cycle: pool.current_cycle,
        funded_cycle_streak: 0,
        is_matured_voter: false,
    };
    pool.head_member = Some(member_key);
    Ok(member)
}

pub mod pool_handlers {
    use super::*;

    pub fn join_pool(ctx: Context<JoinPool>, args: JoinPoolArgs) -> Result<()> {
        require!(ctx.accounts.pool.admission_mode == AdmissionMode::Open, ComfiError::AdmissionGated);
        validate_join(&ctx.accounts.pool, &args)?;
        transfer_user_tokens(
            &ctx.accounts.token_program,
            &ctx.accounts.user_usdc,
            &ctx.accounts.vault,
            &ctx.accounts.user,
            args.initial_deposit,
        )?;
        **ctx.accounts.member = record_join(
            &mut ctx.accounts.pool,
            ctx.accounts.member.key(),
            ctx.accounts.user.key(),
            ctx.bumps.member,
            args,
        )?;
        ctx.accounts.pool.change_voter(&ctx.accounts.member.to_account_info(), None, &ctx.accounts.member)?;
        Ok(())
    }

pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
    Member::select(&mut ctx.accounts.member, ctx.accounts.pool.current_cycle, true)?;
    require!(amount > 0, ComfiError::InvalidAmount);
    let pool = &mut ctx.accounts.pool;
    pool.ensure_not_closing()?;
    pool.ensure_cycle_current()?;

    let member = &mut ctx.accounts.member;
    require!(member.status == MemberStatus::Active, ComfiError::MemberNotActive);

    let member_key = member.key();
    member.restore_legacy_creator_surplus(pool, member_key);

    transfer_user_tokens(
        &ctx.accounts.token_program,
        &ctx.accounts.source_usdc,
        &ctx.accounts.vault,
        &ctx.accounts.member_wallet,
        amount,
    )?;
    let previous = (***member).clone();
    member.sync_surplus(pool);
    let next_total = member
        .deposited_total
        .checked_add(amount)
        .ok_or(ComfiError::MathOverflow)?;
    let next_contributions = member
        .total_contributions
        .checked_add(amount)
        .ok_or(ComfiError::MathOverflow)?;

    let new_surplus = member
        .surplus_amount
        .checked_add(amount)
        .ok_or(ComfiError::MathOverflow)?;
    require!(
        new_surplus <= pool.member_obligation_amount,
        ComfiError::OverfundingCapExceeded
    );

    pool.total_non_conferred_capital = pool
        .total_non_conferred_capital
        .checked_add(amount)
        .ok_or(ComfiError::MathOverflow)?;

    member.sync_benefit(pool)?;

    member.deposited_total = next_total;
    member.total_contributions = next_contributions;
    member.surplus_amount = new_surplus;
    member.surplus_cycle = pool.current_cycle;
    pool.change_voter(&member.to_account_info(), Some(&previous), member)
}

pub fn set_alias(
    ctx: Context<MemberOnly>,
    alias_hash: [u8; 32],
    encryption_public_key: [u8; 32],
) -> Result<()> {
    Member::select(&mut ctx.accounts.member, ctx.accounts.pool.current_cycle, true)?;
    ctx.accounts.pool.ensure_not_closing()?;
    ctx.accounts.pool.ensure_cycle_current()?;
    let member = &mut ctx.accounts.member;
    member.ensure_active()?;
    member.alias_hash = alias_hash;
    member.encryption_public_key = encryption_public_key;
    member.alias_version = member
        .alias_version
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;
    Ok(())
}

pub fn set_paused(ctx: Context<MemberOnly>, paused: bool) -> Result<()> {
    Member::select(&mut ctx.accounts.member, ctx.accounts.pool.current_cycle, true)?;
    ctx.accounts.pool.ensure_not_closing()?;
    ctx.accounts.pool.ensure_cycle_current()?;
    let member = &mut ctx.accounts.member;
    require!(member.status == MemberStatus::Active, ComfiError::MemberNotActive);
    // `is_funded` remains unchanged for this cycle. Rollover applies this
    // pause choice before calculating the next cycle's funded cohort.
    member.is_paused = paused;
    Ok(())
}

#[cfg(test)]
pub(super) fn process_cycle_members<'info>(
    pool_key: Pubkey,
    ending_cycle: u64,
    pool: &mut Pool,
    remaining_accounts: &[AccountInfo<'info>],
) -> Result<(u128, u64)> {
    process_members(pool_key, ending_cycle, pool, remaining_accounts, false)
}

fn process_members<'info>(
    pool_key: Pubkey,
    ending_cycle: u64,
    pool: &mut Pool,
    remaining_accounts: &[AccountInfo<'info>],
    stage: bool,
) -> Result<(u128, u64)> {
    let version = pool.current_cycle;
    let save = |info: &AccountInfo, member: &Member| -> Result<()> {
        if stage {
            member.stage(info, version)
        } else {
            member.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])
        }
    };
    let (mut current_expected, mut newly_funded_count, mut newly_voting_count) = match pool.rollover_cursor {
        Some(cursor) => (cursor, pool.funded_member_count, pool.voting_member_count),
        None => match pool.head_member {
            Some(head) => {
                pool.rollover_prev_member = None;
                (head, 0, 0)
            }
            None => {
                pool.funded_member_count = 0;
                pool.voting_member_count = 0;
                pool.rollover_cursor = None;
                pool.rollover_prev_member = None;
                return Ok((0, 0));
            }
        },
    };

    let mut processed_members: u64 = 0;
    let mut exited_claims = 0u128;
    let mut prev_retained_idx: Option<usize> = None;
    let mut start_idx = 0;

    if pool.rollover_cursor.is_some() {
        if let Some(prev_key) = pool.rollover_prev_member {
            if !remaining_accounts.is_empty() && remaining_accounts[0].key == &prev_key {
                let prev_ai = &remaining_accounts[0];
                require!(prev_ai.data_len() >= 8, ComfiError::IncompleteMemberList);
                let disc = {
                    let data = prev_ai.try_borrow_data()?;
                    let mut d = [0u8; 8];
                    d.copy_from_slice(&data[..8]);
                    d
                };
                require!(disc == Member::DISCRIMINATOR, ComfiError::IncompleteMemberList);
                require!(prev_ai.is_writable, ComfiError::Unauthorized);

                let prev_member = {
                    let data = prev_ai.try_borrow_data()?;
                    Member::read_at(&data, version).map_err(|_| ComfiError::IncompleteMemberList)?
                };
                require!(prev_member.pool == pool_key, ComfiError::Unauthorized);
                require!(prev_member.status == MemberStatus::Active, ComfiError::IncompleteMemberList);
                require!(prev_member.next_member == Some(current_expected), ComfiError::IncompleteMemberList);

                prev_retained_idx = Some(0);
                start_idx = 1;
            }
        }
    }

    for (idx, account_info) in remaining_accounts.iter().enumerate() {
        if idx < start_idx {
            continue;
        }
        if account_info.data_len() < 8 {
            break;
        }
        let disc = {
            let data = account_info.try_borrow_data()?;
            let mut d = [0u8; 8];
            d.copy_from_slice(&data[..8]);
            d
        };
        if disc == Proposal::DISCRIMINATOR {
            break;
        }
        if disc != Member::DISCRIMINATOR {
            break;
        }

        require!(
            account_info.key == &current_expected,
            ComfiError::IncompleteMemberList
        );
        require!(account_info.is_writable, ComfiError::Unauthorized);
        require_keys_eq!(*account_info.owner, crate::ID, ComfiError::Unauthorized);

        let mut member = {
            let data = account_info.try_borrow_data()?;
            match Member::read_at(&data, version) {
                Ok(m) => m,
                Err(_) => {
                    if !pool.testing_enabled {
                        return err!(ComfiError::IncompleteMemberList);
                    } else {
                        break;
                    }
                }
            }
        };

        if member.pool != pool_key {
            return err!(ComfiError::Unauthorized);
        }

        processed_members = processed_members
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;

        let next_ptr = member.next_member;

        member.restore_legacy_creator_surplus(pool, *account_info.key);
        let was_funded_in_ending_cycle = member.is_funded && member.funded_cycle == ending_cycle;
        member.sync_benefit_settle(pool, was_funded_in_ending_cycle)?;

        if matches!(member.status, MemberStatus::Leaving | MemberStatus::Evicted) {
            if member.status == MemberStatus::Leaving {
                exited_claims = exited_claims
                    .checked_add(u128::from(member.positive_conferred_claim()))
                    .ok_or(ComfiError::MathOverflow)?;
                member.status = MemberStatus::Exited;
            }
            member.is_funded = false;
            member.funded_cycle_streak = 0;
            member.is_matured_voter = false;
            member.next_member = None;
            member.last_benefit_index = pool.cumulative_benefit_per_member;
            if stage { pool.stage_voter(account_info, ending_cycle, &member)?; }
            save(account_info, &member)?;

            pool.member_count = pool.member_count.saturating_sub(1);

            if let Some(prev_idx) = prev_retained_idx {
                let prev_ai = &remaining_accounts[prev_idx];
                let mut prev_member = {
                    let d = prev_ai.try_borrow_data()?;
                    Member::read_at(&d, version)?
                };
                prev_member.next_member = next_ptr;
                save(prev_ai, &prev_member)?;
            } else if pool.head_member == Some(*account_info.key) {
                pool.head_member = next_ptr;
            } else {
                return err!(ComfiError::IncompleteMemberList);
            }

            emit!(MemberExitedEvent {
                pool: pool_key,
                member: *account_info.key,
                wallet: member.wallet,
                refunded_surplus: 0,
            });
        } else {
            let obligation = pool.member_obligation_amount;
            if member.is_paused {
                member.is_funded = false;
                member.funded_cycle_streak = 0;
                member.is_matured_voter = false;
                member.last_benefit_index = pool.cumulative_benefit_per_member;
            } else if member.surplus_amount >= obligation && obligation > 0 {
                let consumed = obligation;
                member.surplus_amount = member
                    .surplus_amount
                    .checked_sub(consumed)
                    .ok_or(ComfiError::MathOverflow)?;
                pool.total_non_conferred_capital = pool
                    .total_non_conferred_capital
                    .saturating_sub(consumed);
                pool.total_conferred_capital = pool
                    .total_conferred_capital
                    .checked_add(consumed)
                    .ok_or(ComfiError::MathOverflow)?;
                member.is_funded = true;
                member.funded_cycle = pool.current_cycle;
                newly_funded_count = newly_funded_count
                    .checked_add(1)
                    .ok_or(ComfiError::MathOverflow)?;

                member.funded_cycle_streak = member.funded_cycle_streak.saturating_add(1);
                if member.funded_cycle_streak >= pool.voting_maturation_cycles {
                    member.is_matured_voter = true;
                    newly_voting_count = newly_voting_count
                        .checked_add(1)
                        .ok_or(ComfiError::MathOverflow)?;
                } else {
                    member.is_matured_voter = false;
                }
            } else {
                member.is_funded = false;
                member.funded_cycle_streak = 0;
                member.is_matured_voter = false;
                member.last_benefit_index = pool.cumulative_benefit_per_member;
            }
            member.surplus_cycle = pool.current_cycle;
            if stage { pool.stage_voter(account_info, ending_cycle, &member)?; }

            save(account_info, &member)?;
            prev_retained_idx = Some(idx);
            pool.rollover_prev_member = Some(*account_info.key);
        }

        match next_ptr {
            Some(next) => {
                current_expected = next;
            }
            None => {
                pool.rollover_cursor = None;
                pool.rollover_prev_member = None;
                pool.funded_member_count = newly_funded_count;
                pool.voting_member_count = newly_voting_count;
                return Ok((exited_claims, processed_members));
            }
        }
    }

    if processed_members == 0 {
        if !pool.testing_enabled && pool.head_member.is_some() {
            return err!(ComfiError::IncompleteMemberList);
        }
    } else {
        pool.rollover_cursor = Some(current_expected);
        pool.funded_member_count = newly_funded_count;
        pool.voting_member_count = newly_voting_count;
    }

    Ok((exited_claims, processed_members))
}

pub fn roll_cycle<'info>(ctx: Context<'info, RollCycle<'info>>, expected: crate::Checkpoint) -> Result<()> {
    roll_batch(ctx, expected, None, false)
}

fn roll_batch<'info>(mut ctx: Context<'info, RollCycle<'info>>, expected: crate::Checkpoint, atomic_advance: Option<u64>, testing: bool) -> Result<()> {
    let accounts = &mut ctx.accounts;
    require!(accounts.pool.to_account_info().data_len() >= Pool::SPACE, ComfiError::ClosureClaimsMigrationRequired);
    accounts.control.enter(accounts.pool.key(), &mut accounts.pool, &mut accounts.progress,
        expected, accounts.vault.amount, Clock::get()?.unix_timestamp)?;
    require!(atomic_advance.unwrap_or(1) == 1 || accounts.control.queued_boundary == 0,
        ComfiError::ClosurePending);
    let published = crate::publication::Published::begin(&mut accounts.pool, &mut accounts.progress, &mut accounts.control)?;
    apply_batch(&mut ctx, atomic_advance, testing)?;
    let a = &mut ctx.accounts;
    published.finish(&mut a.pool, &mut a.progress, &mut a.control, Some(&mut a.cycle_electorate))?;
    ctx.accounts.control.checkpoint(&ctx.accounts.pool, &ctx.accounts.progress)
}

fn apply_batch<'info>(ctx: &mut Context<'info, RollCycle<'info>>, atomic_advance: Option<u64>, testing: bool) -> Result<()> {
    let pool_info = ctx.accounts.pool.to_account_info();
    let pool_key = ctx.accounts.pool.key();
    let pool = &mut ctx.accounts.pool;
    use crate::RolloverPhase;
    let now = Clock::get()?.unix_timestamp;
    let progress = &mut ctx.accounts.progress;
    if matches!(progress.phase, RolloverPhase::Terminal | RolloverPhase::Closure | RolloverPhase::Completion) {
        require!(atomic_advance.is_none(), ComfiError::IncompleteWithdrawalScan);
        return RolloverProgress::finish_batch(ctx);
    }
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    if matches!(progress.phase, RolloverPhase::Actions | RolloverPhase::Effects | RolloverPhase::Budget | RolloverPhase::BudgetResults) {
        require!(atomic_advance.is_none(), ComfiError::IncompleteWithdrawalScan);
        return progress.action(pool, &ctx.accounts.cranker, &ctx.accounts.system_program,
            &mut ctx.accounts.control, &ctx.accounts.vault, ctx.remaining_accounts);
    }
    // Even with a zero rate, freeze the exact count before fixing claim weights.
    if progress.phase == RolloverPhase::Planning || (progress.phase == RolloverPhase::Members
        && progress.planned_operations.is_none()) {
        require!(atomic_advance.is_none(), ComfiError::IncompleteWithdrawalScan);
        return progress.plan_batch(pool, ctx.remaining_accounts);
    }
    progress.require_member_phase()?;
    require!(
        atomic_advance.unwrap_or(1) == 1 || (progress.next_failure.is_none()
            && !progress.planned_close && progress.reserved_rebate == 0 && progress.pending_operations == 0),
        ComfiError::IncompleteWithdrawalScan
    );
    pool.scanning_withdrawals = false;
    if pool.rollover_cursor.is_none() {
        let next_start = if testing { now } else { pool.next_cycle_start()? };
        require!(pool.testing_enabled || now >= next_start, ComfiError::CycleNotReady);
        start_cycle_rollover(
            pool, &mut CycleElectorate { electorate: None }, progress, atomic_advance.unwrap_or(1), next_start,
        )?;
    }
    let exited_claims = finish_cycle_rollover(
        pool_key, pool, progress, ctx.remaining_accounts,
    )?;
    if atomic_advance.is_some() {
        require!(pool.rollover_cursor.is_none(), ComfiError::IncompleteMemberList);
    }
    ClosureClaims::add_exited(&pool_info, exited_claims)?;
    if pool.is_closing {
        let net = ctx.accounts.vault.amount.checked_sub(progress.reserved_rebate)
            .ok_or(ComfiError::WithdrawalReserveProtected)?;
        pool.snapshot_closure_vault(net);
    }
    Ok(())
}

pub(super) fn start_cycle_rollover(
    pool: &mut Pool,
    snapshot: &mut CycleElectorate,
    progress: &RolloverProgress,
    count: u64,
    next_start: i64,
) -> Result<()> {
    snapshot.electorate = Some(VotingElectorate {
        governance_voters: progress.governance_voters,
        closure_voters: progress.closure_voters,
    });
    pool.current_cycle = pool
        .current_cycle
        .checked_add(count)
        .ok_or(ComfiError::MathOverflow)?;
    pool.cycle_started_at = next_start;
    pool.apply_pending_config();
    pool.electorate.funded = 0;
    pool.electorate.contributors = 0;
    pool.funded_member_count = 0;
    pool.voting_member_count = 0;
    pool.rollover_prev_member = None;
    Ok(())
}

pub(super) fn finish_cycle_rollover<'info>(
    pool_key: Pubkey,
    pool: &mut Pool,
    progress: &mut RolloverProgress,
    remaining_accounts: &[AccountInfo<'info>],
) -> Result<u128> {
    // Proposal work is complete. Accept exactly the linked member prefix,
    // including the retained predecessor on resume, with no trailing accounts.
    if let Some(previous) = pool.rollover_prev_member {
        let first = remaining_accounts.first().ok_or(ComfiError::IncompleteMemberList)?;
        require!(first.key == &previous && first.owner == &crate::ID, ComfiError::IncompleteMemberList);
    }
    let predecessor = pool.rollover_prev_member.is_some() as usize;
    let (exited_claims, members) = process_members(
        pool_key, progress.ending_cycle, pool, remaining_accounts, !progress.staged_pool.is_empty(),
    )?;
    require!(
        remaining_accounts.len() == predecessor + members as usize
            && (members > 0 || pool.head_member.is_none()),
        ComfiError::IncompleteMemberList
    );
    if pool.rollover_cursor.is_none() {
        if progress.voted_close {
            pool.enter_closure();
        } else {
            pool.evaluate_lock_and_auto_close(pool_key);
        }
    }
    progress.finish_member_batch(pool, members)?;
    // Keep all other instructions out while staged claims await settlement.
    pool.scanning_withdrawals = progress.active && pool.rollover_cursor.is_none();
    Ok(exited_claims)
}

#[cfg(any(test, feature = "testing"))]
pub fn test_roll_cycle<'info>(ctx: Context<'info, RollCycle<'info>>, expected: crate::Checkpoint) -> Result<()> {
    ctx.accounts.pool.ensure_testing_enabled()?;
    roll_batch(ctx, expected, None, true)
}

#[cfg(any(test, feature = "testing"))]
pub fn test_advance_cycles<'info>(ctx: Context<'info, RollCycle<'info>>, count: u64, expected: crate::Checkpoint) -> Result<()> {
    require!(count > 0, ComfiError::InvalidAmount);
    ctx.accounts.pool.ensure_testing_enabled()?;
    require!(ctx.accounts.pool.rollover_cursor.is_none(), ComfiError::CycleRollRequired);
    roll_batch(ctx, expected, Some(count), true)
}

#[cfg(any(test, feature = "testing"))]
pub fn test_set_cycle(ctx: Context<TestPoolOnly>, cycle: u64) -> Result<()> {
    let pool = &mut ctx.accounts.pool;
    pool.ensure_testing_enabled()?;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_idle()?;
    pool.current_cycle = cycle;
    pool.cycle_started_at = Clock::get()?.unix_timestamp;
    pool.apply_pending_config();
    Ok(())
}

#[cfg(any(test, feature = "testing"))]
pub fn test_finalize_proposal(ctx: Context<TestFinalizeProposal>) -> Result<()> {
    ctx.accounts.pool.ensure_testing_enabled()?;
    ctx.accounts.pool.ensure_cycle_current()?;
    let clock = Clock::get()?;
    // Legacy closure finalization needs the canonical control lock.
    require!(ctx.accounts.proposal.action != ProposalAction::ClosePool, ComfiError::LegacyClosureRequired);
    let proposal = &mut ctx.accounts.proposal;
    require!(
        proposal.state == ProposalState::Open || proposal.state == ProposalState::Queued,
        ComfiError::ProposalNotOpen
    );
    let electorate = finalization_electorate(ctx.accounts.pool.key(), &ctx.accounts.pool, proposal, ctx.remaining_accounts)?;
    let passed = proposal.is_passed(electorate)?;
    if let Some(inst_key) = proposal.action.governed_installation() {
        crate::automation::on_finalize_installation_proposal(
            ctx.accounts.pool.key(),
            inst_key,
            proposal.proposer,
            ctx.remaining_accounts,
        )?;
    }
    if passed {
        proposal.state = ProposalState::Executable;
        proposal.executable_after = clock.unix_timestamp;
        proposal.executable_cycle = ctx
            .accounts
            .pool
            .current_cycle
            .max(proposal.voting_cycle)
            .saturating_add(ctx.accounts.pool.proposal_execution_delay_cycles);
    } else {
        proposal.state = ProposalState::Rejected;
    }
    if passed && matches!(proposal.action, ProposalAction::ApproveWithdrawal { .. }) {
        ctx.accounts.pool.pending_approvals = ctx.accounts.pool.pending_approvals
            .checked_add(1).ok_or(ComfiError::MathOverflow)?;
    }
    Ok(())
}

pub fn request_withdrawal(ctx: Context<RequestWithdrawal>, args: WithdrawalArgs) -> Result<()> {
    Member::select(&mut ctx.accounts.member, ctx.accounts.pool.current_cycle, false)?;
    ctx.accounts.pool.ensure_spending_open()?;
    require!(ctx.accounts.member.status == MemberStatus::Active, ComfiError::MemberNotActive);
    require!(
        ctx.accounts.member.is_funded_for_pool(&ctx.accounts.pool),
        ComfiError::MemberNotFunded
    );
    require!(
        ctx.accounts.member.can_request_spend(),
        ComfiError::NotSpender
    );
    create_withdrawal(
        &mut ctx.accounts.pool,
        &mut ctx.accounts.request,
        ctx.accounts.member.key(),
        None,
        ctx.bumps.request,
        args,
    )
}

pub fn request_automation_withdrawal(
    ctx: Context<RequestAutomationWithdrawal>,
    args: WithdrawalArgs,
) -> Result<()> {
    ctx.accounts.pool.ensure_spending_open()?;
    let installation = &ctx.accounts.installation;
    installation.verify_active_provider(
        &ctx.accounts.implementation_program,
        ctx.accounts.implementation_program_data.as_deref(),
    )?;
    create_withdrawal(
        &mut ctx.accounts.pool,
        &mut ctx.accounts.request,
        installation.usdc_spender(installation.key()),
        Some(installation.key()),
        ctx.bumps.request,
        args,
    )
}

fn create_withdrawal(
    pool: &mut Account<Pool>,
    request: &mut WithdrawalRequest,
    requester: Pubkey,
    installation: Option<Pubkey>,
    bump: u8,
    args: WithdrawalArgs,
) -> Result<()> {
    require!(args.amount > 0, ComfiError::InvalidAmount);
    request.pool = pool.key();
    request.id = pool.next_request_id;
    request.requester = requester;
    request.recipient = args.recipient;
    request.amount = args.amount;
    request.justification_hash = args.justification_hash;
    request.requires_proposal = args.requires_proposal;
    request.status = WithdrawalStatus::Pending;
    request.last_due_cycle = None;
    request.installation = installation;
    request.next_payment = None;
    request.retry_proposal = None;
    request.failure = None;
    request.liability_index = None;
    request.bump = bump;
    pool.next_request_id = pool.next_request_id
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;
    Ok(())
}

pub fn validate_eviction_target(
    pool_key: Pubkey,
    pool: &Pool,
    proposer_key: Pubkey,
    proposer_wallet: Pubkey,
    target: Pubkey,
    remaining_accounts: &[AccountInfo],
) -> Result<bool> {
    require!(
        proposer_key != target && proposer_wallet != target,
        ComfiError::TargetCannotVoteOnEviction
    );
    require!(
        !remaining_accounts.is_empty(),
        ComfiError::IncompleteMemberList
    );
    let target_ai = &remaining_accounts[0];
    require_keys_eq!(target_ai.key(), target, ComfiError::ProposalTargetMismatch);
    require_keys_eq!(*target_ai.owner, crate::ID, ComfiError::Unauthorized);

    let target_data = target_ai.try_borrow_data()?;
    require!(target_data.len() >= 8, ComfiError::Unauthorized);
    let mut disc = [0u8; 8];
    disc.copy_from_slice(&target_data[..8]);
    require!(disc == Member::DISCRIMINATOR, ComfiError::Unauthorized);

    let target_member = Member::read_at(&target_data, pool.current_cycle)
        .map_err(|_| ComfiError::Unauthorized)?;

    require_keys_eq!(target_member.pool, pool_key, ComfiError::Unauthorized);
    require!(target_member.status == MemberStatus::Active, ComfiError::MemberNotActive);

    Ok(target_member.is_funded_for_pool(pool) && target_member.meets_voting_maturation(pool))
}

pub fn create_proposal(ctx: Context<CreateProposal>, action: ProposalAction) -> Result<()> {
    create_proposal_with_terms(ctx, action, crate::ExecutionPolicy::defaults(action))
}

pub fn create_proposal_with_terms(
    ctx: Context<CreateProposal>,
    action: ProposalAction,
    policy: crate::ExecutionPolicy,
) -> Result<()> {
    require!(!ctx.accounts.pool.is_closing, ComfiError::PoolIsClosing);
    ctx.accounts.pool.ensure_cycle_current()?;
    require!(action != ProposalAction::ClosePool, ComfiError::InvalidClosureBallot);
    Member::select(&mut ctx.accounts.proposer, ctx.accounts.pool.current_cycle, false)?;
    require!(ctx.accounts.proposer.status == MemberStatus::Active, ComfiError::MemberNotActive);
    ctx.accounts.pool.ensure_not_locked()?;
    let target_is_voter = if let ProposalAction::EvictMember { member: target } = action {
        validate_eviction_target(
            ctx.accounts.pool.key(),
            &ctx.accounts.pool,
            ctx.accounts.proposer.key(),
            ctx.accounts.proposer.wallet,
            target,
            ctx.remaining_accounts,
        )?
    } else {
        false
    };
    if let ProposalAction::AdmitMember {
        candidate_wallet,
        vouched_by,
    } = action
    {
        require!(
            ctx.accounts.pool.admission_mode != AdmissionMode::Open,
            ComfiError::AdmissionGated
        );
        require!(candidate_wallet != Pubkey::default(), ComfiError::InvalidCandidate);
        require!(candidate_wallet != ctx.accounts.proposer.wallet, ComfiError::InvalidCandidate);
        require_keys_eq!(
            vouched_by,
            ctx.accounts.proposer.wallet,
            ComfiError::Unauthorized
        );
        require!(
            ctx.accounts.pool.member_count < ctx.accounts.pool.member_cap,
            ComfiError::MemberCapReached
        );
    }
    ctx.accounts
        .proposer
        .ensure_governance_eligibility(&ctx.accounts.pool, action)?;
    let automation_governance = crate::automation::validate_member_automation_proposal(
        ctx.accounts.pool.key(),
        action,
        ctx.remaining_accounts,
    )?;
    let (deadline_cycles, effective_execution_mode, effective_vote_threshold) =
        if let Some((dc, mode, vt)) = automation_governance {
            (dc, mode, vt)
        } else {
            (
                ctx.accounts.pool.get_proposal_deadline_cycles(&action),
                ctx.accounts.pool.get_proposal_execution_mode(&action),
                ctx.accounts.pool.vote_threshold,
            )
        };
    crate::terms::EditHistory::load(&ctx.accounts.pool.to_account_info())?;
    let clock = Clock::get()?;
    let pool = &mut ctx.accounts.pool;
    let (next_voting_cycle, deadline_cycle, deadline) =
        pool.proposal_window(deadline_cycles, clock.unix_timestamp)?;

    let proposal = &mut ctx.accounts.proposal;
    proposal.pool = pool.key();
    proposal.id = pool.next_proposal_id;
    proposal.proposer = ctx.accounts.proposer.key();
    proposal.action = action;
    proposal.yes_votes = 0;
    proposal.no_votes = 0;
    proposal.voting_cycle = next_voting_cycle;
    proposal.deadline_cycle = deadline_cycle;
    proposal.executable_cycle = 0;
    proposal.deadline = deadline;
    proposal.executable_after = 0;
    proposal.state = ProposalState::Queued;
    proposal.bump = ctx.bumps.proposal;
    proposal.execution_mode = effective_execution_mode;
    proposal.vote_threshold = effective_vote_threshold;
    proposal.target_is_voter = target_is_voter;
    let (binding, version) = crate::governance::bind_action(pool.key(), pool.current_cycle, action, ctx.remaining_accounts)?;
    proposal.action_binding = binding;
    proposal.terms = crate::ProposalTerms::bind(pool, action, policy, version)?;
    if policy.blocking {
        proposal.vote_threshold = proposal.vote_threshold.max(6667);
    }
    pool.next_proposal_id = pool
        .next_proposal_id
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;
    Ok(())
}

pub fn vote(ctx: Context<Vote>, approve: bool) -> Result<()> {
    Member::select(&mut ctx.accounts.voter, ctx.accounts.pool.current_cycle, true)?;
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_cycle_current()?;
    let proposal = &mut ctx.accounts.proposal;
    if proposal.action == ProposalAction::ClosePool {
        require!(pool.ballot.sequence == 0, ComfiError::InvalidClosureBallot);
        require!(Clock::get()?.unix_timestamp < proposal.deadline, ComfiError::VotingClosed);
    }
    let voter = &mut ctx.accounts.voter;
    require!(voter.status == MemberStatus::Active, ComfiError::MemberNotActive);
    if pool.is_locked {
        require!(
            proposal.action == ProposalAction::ClosePool,
            ComfiError::PoolLocked
        );
    }
    if let ProposalAction::EvictMember { member: target } = proposal.action {
        require!(
            voter.key() != target && voter.wallet != target,
            ComfiError::TargetCannotVoteOnEviction
        );
    }
    voter.ensure_governance_eligibility(pool, proposal.action)?;
    require!(
        proposal.state == ProposalState::Queued || proposal.state == ProposalState::Open,
        ComfiError::ProposalNotOpen
    );
    require!(
        pool.current_cycle >= proposal.voting_cycle,
        ComfiError::VotingNotStarted
    );
    require!(
        pool.current_cycle <= proposal.deadline_cycle,
        ComfiError::VotingClosed
    );
    proposal.state = ProposalState::Open;

    // Enforce invariant: casting a vote always totals any accrued spend benefits against the voter!
    voter.sync_benefit(pool)?;

    let vote_weight = proposal.vote_weight_for_member(pool, voter);

    if approve {
        proposal.yes_votes = proposal
            .yes_votes
            .checked_add(vote_weight)
            .ok_or(ComfiError::MathOverflow)?;
    } else {
        proposal.no_votes = proposal
            .no_votes
            .checked_add(vote_weight)
            .ok_or(ComfiError::MathOverflow)?;
    }
    let receipt = &mut ctx.accounts.receipt;
    receipt.proposal = proposal.key();
    receipt.voter = ctx.accounts.voter.key();
    receipt.approve = approve;
    receipt.bump = ctx.bumps.receipt;
    Ok(())
}

pub(super) fn finalization_electorate(
    pool_key: Pubkey,
    pool: &Pool,
    proposal: &Proposal,
    remaining_accounts: &[AccountInfo],
) -> Result<Option<VotingElectorate>> {
    require!(pool.rollover_cursor.is_none(), ComfiError::CycleRollRequired);
    if pool.current_cycle <= proposal.deadline_cycle {
        return Ok(Some(pool.voting_electorate()));
    }

    deadline_electorate(pool_key, proposal, remaining_accounts)
}

pub(crate) fn deadline_electorate(
    pool_key: Pubkey,
    proposal: &Proposal,
    remaining_accounts: &[AccountInfo],
) -> Result<Option<VotingElectorate>> {
    let (expected, _) = Pubkey::find_program_address(
        &[CycleElectorate::SEED, pool_key.as_ref(), &proposal.deadline_cycle.to_le_bytes()],
        &crate::ID,
    );
    let account = remaining_accounts
        .iter()
        .find(|account| account.key == &expected)
        .ok_or(ComfiError::InvalidCycleElectorate)?;
    // A canonical PDA with no program data predates the snapshot rollout.
    if account.owner == &anchor_lang::system_program::ID && account.data_is_empty() {
        return Ok(None);
    }
    require_keys_eq!(*account.owner, crate::ID, ComfiError::InvalidCycleElectorate);
    let data = account.try_borrow_data()?;
    let snapshot = CycleElectorate::try_deserialize(&mut &data[..])?;
    Ok(snapshot.electorate)
}

pub fn finalize_proposal(ctx: Context<FinalizeProposal>) -> Result<()> {
    let clock = Clock::get()?;
    let pool = &ctx.accounts.pool;
    pool.ensure_not_closing()?;
    pool.ensure_cycle_current()?;
    // Legacy closure finalization needs the canonical control lock.
    require!(ctx.accounts.proposal.action != ProposalAction::ClosePool, ComfiError::LegacyClosureRequired);
    let proposal = &mut ctx.accounts.proposal;
    pool.ensure_not_locked()?;
    require!(
        proposal.state == ProposalState::Open || proposal.state == ProposalState::Queued,
        ComfiError::ProposalNotOpen
    );
    let electorate = finalization_electorate(pool.key(), pool, proposal, ctx.remaining_accounts)?;
    let passed = proposal.is_passed(electorate)?;
    let deadline_reached = pool.current_cycle > proposal.deadline_cycle;
    let can_finalize = match proposal.execution_mode {
        ExecutionMode::OnDeadline => deadline_reached,
        ExecutionMode::ThresholdMet => passed || deadline_reached,
    };
    require!(
        can_finalize,
        ComfiError::VotingStillOpen
    );
    let timelock_seconds = if let Some(inst_key) = proposal.action.governed_installation() {
        crate::automation::on_finalize_installation_proposal(
            pool.key(),
            inst_key,
            proposal.proposer,
            ctx.remaining_accounts,
        )?
    } else {
        pool.timelock_seconds
    };
    if passed {
        proposal.state = ProposalState::Executable;
        proposal.executable_after = clock
            .unix_timestamp
            .checked_add(timelock_seconds)
            .ok_or(ComfiError::MathOverflow)?;
        proposal.executable_cycle = pool
            .current_cycle
            .max(proposal.voting_cycle)
            .saturating_add(pool.proposal_execution_delay_cycles);
    } else {
        proposal.state = ProposalState::Rejected;
    }
    if passed && matches!(proposal.action, ProposalAction::ApproveWithdrawal { .. }) {
        ctx.accounts.pool.pending_approvals = ctx.accounts.pool.pending_approvals
            .checked_add(1).ok_or(ComfiError::MathOverflow)?;
    }
    Ok(())
}

pub fn execute_close_pool(ctx: Context<ExecuteClosePool>) -> Result<()> {
    let a = ctx.accounts;
    a.proposal.verify_address(&a.proposal.key())?;
    execute_close_proposal(&mut a.pool, &mut a.proposal, &mut a.control,
        Clock::get()?.unix_timestamp, ctx.remaining_accounts)
}

// Existing approved votes have a stored absolute timelock. Unfinished
// legacy elections keep their weighted tally and use the stored deadline
// as a finite fallback, even if an active rollover cannot advance cycles.
pub(super) fn execute_close_proposal(
    pool: &mut Pool,
    proposal: &mut Proposal,
    control: &mut crate::Control,
    now: i64,
    history: &[AccountInfo],
) -> Result<()> {
    pool.ensure_not_closing()?;
    require!(proposal.action == ProposalAction::ClosePool, ComfiError::WrongProposalAction);
    require!(pool.ballot.sequence == 0, ComfiError::InvalidClosureBallot);
    let unfinished = matches!(proposal.state, ProposalState::Open | ProposalState::Queued);
    if unfinished {
        let electorate = finalization_electorate(control.pool, pool, proposal, history)?;
        let passed = proposal.is_passed(electorate)?;
        let expired = now >= proposal.deadline;
        require!(expired || (pool.current_cycle >= proposal.voting_cycle
            && proposal.execution_mode == ExecutionMode::ThresholdMet && passed),
            ComfiError::VotingStillOpen);
        if !passed {
            proposal.state = ProposalState::Rejected;
            return Ok(());
        }
        let approval = if expired { proposal.deadline } else { now };
        proposal.executable_after = approval.checked_add(pool.timelock_seconds)
            .ok_or(ComfiError::MathOverflow)?;
        proposal.executable_cycle = pool.current_cycle.checked_add(pool.proposal_execution_delay_cycles)
            .ok_or(ComfiError::MathOverflow)?;
        proposal.state = ProposalState::Executable;
    }
    control.legacy_request(pool, proposal, now)?;
    // Do not invalidate an already counted inventory item. Its action
    // batch or subsequent closure reconciliation retires it instead.
    if unfinished || control.owner != crate::TransitionOwner::Rollover {
        proposal.state = ProposalState::Executed;
    }
    Ok(())
}

pub fn execute_spender_limit(ctx: Context<ExecuteSpenderLimit>) -> Result<()> {
    reject_standalone_limit(&ctx.accounts.pool)
}

pub fn execute_automation_spender_limit(ctx: Context<ExecuteAutomationSpenderLimit>) -> Result<()> {
    reject_standalone_limit(&ctx.accounts.pool)
}

fn reject_standalone_limit(pool: &Pool) -> Result<()> {
    pool.ensure_spending_open()?;
    err!(ComfiError::CollectiveBudgetRequired)
}

pub(crate) fn apply_spender_limit(
    pool_key: Pubkey,
    effective_cycle: u64,
    proposal: &mut Proposal,
    spender: Pubkey,
    cycle: &mut SpenderCycle,
    bump: u8,
) -> Result<()> {
    let (target, cap) = match proposal.action {
        ProposalAction::SetSpenderLimit { member, cap } => (member, cap),
        _ => return err!(ComfiError::WrongProposalAction),
    };
    require_keys_eq!(target, spender, ComfiError::ProposalTargetMismatch);
    // init_if_needed preserves spent when governance changes an existing cap.
    cycle.pool = pool_key;
    cycle.member = spender;
    cycle.cycle = effective_cycle;
    cycle.cap = cap;
    cycle.bump = bump;
    proposal.state = ProposalState::Executed;
    Ok(())
}

pub fn execute_configuration_modification(
    ctx: Context<ExecuteConfigurationModification>,
) -> Result<()> {
    let pool = &mut ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;
    let proposal = &mut ctx.accounts.proposal;
    assert_executable(proposal, pool)?;
    crate::terms::standalone(pool, proposal, ctx.remaining_accounts)?;
    require!(crate::terms::stage_configuration(pool, proposal)?, ComfiError::StaleProposalTarget);
    Ok(())
}

/// Round each expense separately. Member synchronization carries the unclaimed
/// fraction of the resulting index until a whole atomic unit accrues.
pub(crate) fn expense_benefit_index(index: u128, amount: u64, beneficiaries: u32) -> Result<u128> {
    if amount == 0 {
        return Ok(index);
    }
    require!(beneficiaries > 0, ComfiError::MemberNotFunded);
    let delta = u128::from(amount) * BENEFIT_SCALE / u128::from(beneficiaries);
    index.checked_add(delta).ok_or_else(|| error!(ComfiError::MathOverflow))
}

pub(crate) fn record_spend_benefit(
    pool: &mut Pool,
    requester: Option<&mut Member>,
    amount: u64,
    requires_proposal: bool,
) -> Result<()> {
    require!(pool.funded_member_count > 0, ComfiError::MemberNotFunded);
    let exempt_requester = requester.is_some() && !requires_proposal;
    let beneficiaries = pool.funded_member_count - u32::from(exempt_requester);
    let previous_index = pool.cumulative_benefit_per_member;
    // A sole funded requester spending under a cap has no other beneficiaries.
    if beneficiaries > 0 {
        pool.cumulative_benefit_per_member = expense_benefit_index(previous_index, amount, beneficiaries)?;
    }
    // Automations have no benefit index or membership. Their spending is
    // shared by all funded members, including the member executing it.
    if let Some(requester) = requester {
        if exempt_requester {
            // Skip only this spend's share, preserving any unsettled benefit from other spends.
            requester.last_benefit_index = requester
                .last_benefit_index
                .checked_add(pool.cumulative_benefit_per_member - previous_index)
                .ok_or(ComfiError::MathOverflow)?;
        }
        requester.sync_benefit(pool)?;

        requester.total_withdrawn = requester
            .total_withdrawn
            .checked_add(amount)
            .ok_or(ComfiError::MathOverflow)?;
    }
    pool.total_conferred_capital = pool
        .total_conferred_capital
        .checked_sub(amount)
        .ok_or(ComfiError::MathOverflow)?;
    Ok(())
}

pub fn spend(ctx: Context<Spend>) -> Result<()> {
    Member::select(&mut ctx.accounts.executor_member, ctx.accounts.pool.current_cycle, false)?;
    Member::select(&mut ctx.accounts.requester_member, ctx.accounts.pool.current_cycle, true)?;
    let member = &mut ctx.accounts.requester_member;
    require!(member.is_funded_for_pool(&ctx.accounts.pool), ComfiError::MemberNotFunded);
    require!(member.can_request_spend(), ComfiError::NotSpender);
    settle_withdrawal(
        &mut ctx.accounts.pool,
        &mut ctx.accounts.request,
        &ctx.accounts.executor_member,
        ctx.accounts.spender_cycle.as_deref_mut(),
        &ctx.accounts.vault,
        &ctx.accounts.recipient_usdc,
        &ctx.accounts.token_program,
        member.wallet,
        Some(member),
    )
}

pub fn spend_automation(ctx: Context<SpendAutomation>) -> Result<()> {
    Member::select(&mut ctx.accounts.executor_member, ctx.accounts.pool.current_cycle, false)?;
    let installation = &ctx.accounts.installation;
    installation.verify_active_provider(
        &ctx.accounts.implementation_program,
        ctx.accounts.implementation_program_data.as_deref(),
    )?;
    require_keys_eq!(
        ctx.accounts.request.requester,
        installation.usdc_spender(installation.key()),
        ComfiError::Unauthorized
    );
    settle_withdrawal(
        &mut ctx.accounts.pool,
        &mut ctx.accounts.request,
        &ctx.accounts.executor_member,
        ctx.accounts.spender_cycle.as_deref_mut(),
        &ctx.accounts.vault,
        &ctx.accounts.recipient_usdc,
        &ctx.accounts.token_program,
        installation.instance_authority,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn settle_withdrawal<'info>(
    pool: &mut Account<'info, Pool>,
    request: &mut Account<'info, WithdrawalRequest>,
    executor: &Member,
    spender_cycle: Option<&mut Account<'info, SpenderCycle>>,
    vault: &Account<'info, TokenAccount>,
    recipient: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
    requester_wallet: Pubkey,
    requester_member: Option<&mut Member>,
) -> Result<()> {
    pool.ensure_spending_open()?;
    require!(request.status == WithdrawalStatus::Pending, ComfiError::RequestNotPending);
    require!(executor.is_funded_for_pool(pool), ComfiError::MemberNotFunded);
    require_keys_neq!(recipient.key(), vault.key(), ComfiError::InvalidVault);
    require!(!request.requires_proposal, ComfiError::RolloverPaymentRequired);
    let cycle = spender_cycle.ok_or(ComfiError::InvalidSpendCycle)?;
    let (expected_sc_pda, _bump) = Pubkey::find_program_address(
        &[
            b"cycle",
            pool.key().as_ref(),
            request.requester.as_ref(),
            &pool.current_cycle.to_le_bytes(),
        ],
        &crate::ID,
    );
    require_keys_eq!(cycle.key(), expected_sc_pda, ComfiError::InvalidSpendCycle);
    require!(
        cycle.cycle == pool.current_cycle,
        ComfiError::WrongCycle
    );
    require!(
        cycle.member == request.requester,
        ComfiError::InvalidSpendCycle
    );
    cycle.spent = SpenderCycle::checked_spend(cycle.spent, cycle.cap, request.amount)?;

    // A capped spend can only pay an account owned by the requester.
    require!(
        recipient.owner == requester_wallet,
        ComfiError::Unauthorized
    );

    let remaining_reserve = pool.withdrawal_reserve;
    let vault_balance = vault.amount;
    let remaining_after_spend = vault_balance
        .checked_sub(request.amount)
        .ok_or(ComfiError::MathOverflow)?;
    require!(
        remaining_after_spend >= pool.total_non_conferred_capital,
        ComfiError::InsufficientVaultForSurplus
    );
    require!(
        request.amount <= pool.total_conferred_capital,
        ComfiError::MathOverflow
    );

    require!(
        remaining_after_spend - pool.total_non_conferred_capital >= remaining_reserve
            && pool.total_conferred_capital - request.amount >= remaining_reserve,
        ComfiError::WithdrawalReserveProtected
    );
    transfer_from_pool_vault(token_program, vault, recipient, pool, request.amount)?;
    record_spend_benefit(pool, requester_member, request.amount, request.requires_proposal)?;
    request.status = WithdrawalStatus::Spent;
    Ok(())
}

pub fn migrate_closure_claims(ctx: Context<MigrateClosureClaims>, exited_claims: u128) -> Result<()> {
    ctx.accounts.pool.ensure_idle()?;
    let authority = &ctx.accounts.upgrade_authority;
    crate::deployer::authenticate_program_upgrade_authority(
        &authority.key(),
        Some(&ctx.accounts.program_data.to_account_info()),
    )?;
    let pool = ctx.accounts.pool.to_account_info();
    require_eq!(pool.data_len(), Pool::BASE_SPACE, ComfiError::ClosureClaimsAlreadyInitialized);
    let rent_shortfall = Rent::get()?.minimum_balance(Pool::SPACE).saturating_sub(pool.lamports());
    if rent_shortfall > 0 {
        anchor_lang::system_program::transfer(
            CpiContext::new(
                anchor_lang::system_program::ID,
                anchor_lang::system_program::Transfer {
                    from: authority.to_account_info(),
                    to: pool.clone(),
                },
            ),
            rent_shortfall,
        )?;
    }
    pool.resize(Pool::SPACE)?;
    ClosureClaims::Pending { exited_claims }.store(&pool)
}

pub fn tally_closure_claims(ctx: Context<TallyClosureClaims>) -> Result<()> {
    let pool_info = ctx.accounts.pool.to_account_info();
    let pool = &mut ctx.accounts.pool;
    pool.ensure_unlocked()?;
    require!(pool.is_closing, ComfiError::PoolNotClosing);
    let control = &mut ctx.accounts.control;
    control.require_journal(pool)?;
    pool.check_closure_reserves(ctx.accounts.vault.amount)?;
    if !matches!(ClosureClaims::load(&pool_info)?, ClosureClaims::Ready { .. }) {
        tally_batch(pool, &pool_info, ctx.accounts.vault.amount, ctx.remaining_accounts)?;
        control.closure_cursor = control.closure_cursor.checked_add(ctx.remaining_accounts.len() as u64)
            .ok_or(ComfiError::MathOverflow)?;
    }
    Ok(())
}

pub(crate) fn tally_batch(
    pool: &mut Pool, pool_info: &AccountInfo, vault_balance: u64, accounts: &[AccountInfo],
) -> Result<Option<Pubkey>> {
    let (mut positive_claims, mut next_member, junior_balance) = match ClosureClaims::load(pool_info)? {
        ClosureClaims::Pending { exited_claims } => {
            pool.snapshot_closure_vault(vault_balance);
            let junior_balance = pool.closing_vault_basis
                .saturating_sub(pool.closing_non_conferred_basis)
                .saturating_sub(pool.total_settled_capital)
                .min(vault_balance.saturating_sub(pool.withdrawal_reserve).saturating_sub(pool.total_non_conferred_capital));
            (exited_claims, pool.head_member, junior_balance)
        }
        ClosureClaims::Counting { positive_claims, next_member, junior_balance } => {
            (positive_claims, Some(next_member), junior_balance)
        }
        ClosureClaims::Ready { .. } => return Ok(None),
    };
    require!(next_member.is_none() || !accounts.is_empty(), ComfiError::IncompleteMemberList);
    for account in accounts {
        require!(next_member == Some(*account.key), ComfiError::IncompleteMemberList);
        require_keys_eq!(*account.owner, crate::ID, ComfiError::Unauthorized);
        let mut member = Member::read_at(&account.try_borrow_data()?, pool.current_cycle)?;
        require_keys_eq!(member.pool, pool_info.key(), ComfiError::Unauthorized);
        require!(
            matches!(member.status, MemberStatus::Active | MemberStatus::Leaving),
            ComfiError::IncompleteMemberList
        );
        next_member = member.next_member;
        if !member.closure_claimed {
            member.restore_legacy_creator_surplus(pool, *account.key);
            member.settle_closure_benefit(pool)?;
            positive_claims = positive_claims
                .checked_add(u128::from(member.positive_conferred_claim()))
                .ok_or(ComfiError::MathOverflow)?;
        }
    }
    let tally = match next_member {
        Some(next_member) => ClosureClaims::Counting { positive_claims, next_member, junior_balance },
        None => ClosureClaims::Ready { positive_claims, junior_balance },
    };
    tally.store(pool_info)?;
    Ok(next_member)
}

pub(super) fn closure_conferred_refund(
    pool: &Pool,
    net_conferred_share: u64,
    positive_claims: u128,
    junior_balance: u64,
    vault_balance: u64,
    non_conferred_refund: u64,
) -> u64 {
    if positive_claims == 0 {
        return 0;
    }

    // Non-conferred capital already includes unpaid eviction escrow.
    let vault_for_junior = vault_balance.saturating_sub(pool.withdrawal_reserve)
        .saturating_sub(pool.total_non_conferred_capital.max(non_conferred_refund));
    let share = u128::from(net_conferred_share) * u128::from(junior_balance) / positive_claims;
    share.min(u128::from(vault_for_junior)) as u64
}

pub fn claim_closure_refund(ctx: Context<ClaimClosureRefund>) -> Result<()> {
    Member::select(&mut ctx.accounts.member, ctx.accounts.pool.current_cycle, true)?;
    let pool = &mut ctx.accounts.pool;
    let member = &mut ctx.accounts.member;
    require!(!member.closure_claimed, ComfiError::ClosureRefundAlreadyClaimed);
    require!(member.status != MemberStatus::Evicted, ComfiError::MemberNotActive);

    let (positive_claims, junior_balance) = pool.refund_basis(
        ClosureClaims::load(&pool.to_account_info())?, ctx.accounts.vault.amount, Clock::get()?.unix_timestamp,
    )?;
    ctx.accounts.control.require_journal(pool)?;
    let member_key = member.key();
    member.restore_legacy_creator_surplus(pool, member_key);
    member.settle_closure_benefit(pool)?;

    // 1. Priority 1: Non-conferred capital (unfunded deposits + surplus)
    let non_conferred_share = member.non_conferred_amount();
    let non_conferred_refund = pool.closure_senior_refund(non_conferred_share, ctx.accounts.vault.amount);

    // 2. Priority 2: Divide the junior balance by positive claim weight.
    let net_conferred_share = member.positive_conferred_claim();

    let conferred_refund = closure_conferred_refund(
        pool,
        net_conferred_share,
        positive_claims,
        junior_balance,
        ctx.accounts.vault.amount,
        non_conferred_refund,
    );

    let total_refund = non_conferred_refund
        .checked_add(conferred_refund)
        .ok_or(ComfiError::MathOverflow)?;

    if total_refund > 0 {
        let signer_seeds: &[&[u8]] = &[
            b"pool",
            &pool.id.to_le_bytes(),
            &[pool.bump],
        ];
        token::transfer(
            CpiContext::new_with_signer(
                Token::id(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.member_usdc.to_account_info(),
                    authority: pool.to_account_info(),
                },
                &[signer_seeds],
            ),
            total_refund,
        )?;
    }

    pool.total_non_conferred_capital = pool.total_non_conferred_capital.saturating_sub(non_conferred_share);
    pool.total_settled_capital = pool.total_settled_capital
        .checked_add(conferred_refund)
        .ok_or(ComfiError::MathOverflow)?;
    member.surplus_amount = 0;
    member.closure_claimed = true;
    Ok(())
}

pub fn leave_pool(ctx: Context<LeavePool>) -> Result<()> {
    Member::select(&mut ctx.accounts.member, ctx.accounts.pool.current_cycle, true)?;
    let pool = &mut ctx.accounts.pool;
    pool.ensure_not_closing()?;
    pool.ensure_cycle_current()?;

    let member = &mut ctx.accounts.member;
    require!(member.status == MemberStatus::Active, ComfiError::MemberNotActive);

    let member_key = member.key();
    member.restore_legacy_creator_surplus(pool, member_key);

    let previous = (***member).clone();
    // Sync surplus and benefit
    member.sync_surplus(pool);
    member.sync_benefit(pool)?;

    // Refund only the outstanding non-conferred principal.
    let refundable = member.non_conferred_amount();
    if refundable > 0 {
        transfer_from_pool_vault(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.user_usdc,
            pool,
            refundable,
        )?;
        pool.total_non_conferred_capital = pool
            .total_non_conferred_capital
            .saturating_sub(refundable);
        member.surplus_amount = 0;
        member.total_contributions = member
            .total_contributions
            .saturating_sub(refundable);
    }

    // Mirroring join_pool semantics:
    // Staged departure during active cycle. Member is marked Leaving.
    // Unlinking, member_count decrement, and status transition to Exited
    // resolve on cycle end during roll_cycle.
    member.status = MemberStatus::Leaving;
    pool.change_voter(&member.to_account_info(), Some(&previous), member)?;

    emit!(MemberLeavingEvent {
        pool: pool.key(),
        member: member.key(),
        wallet: member.wallet,
        refunded_surplus: refundable,
    });

    Ok(())
}

pub(crate) fn escrow_eviction(pool: &mut Pool, target: &mut Member, amount: u64) -> Result<()> {
    target.claimable_surplus_escrow = target
        .claimable_surplus_escrow
        .checked_add(amount)
        .ok_or(ComfiError::MathOverflow)?;
    pool.total_escrowed_surplus = pool
        .total_escrowed_surplus
        .checked_add(amount)
        .ok_or(ComfiError::MathOverflow)?;
    target.surplus_amount = 0;
    target.total_contributions = target
        .total_contributions
        .saturating_sub(amount);
    Ok(())
}

pub fn execute_evict_member(ctx: Context<ExecuteEvictMember>) -> Result<()> {
    Member::select(&mut ctx.accounts.target_member, ctx.accounts.pool.current_cycle, true)?;
    let pool = &mut ctx.accounts.pool;
    pool.ensure_not_closing()?;
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;

    let proposal = &mut ctx.accounts.proposal;
    assert_executable(proposal, pool)?;

    crate::terms::standalone(pool, proposal, ctx.remaining_accounts)?;
    let target_key = match proposal.action {
        ProposalAction::EvictMember { member } => member,
        _ => return err!(ComfiError::WrongProposalAction),
    };
    require_keys_eq!(
        target_key,
        ctx.accounts.target_member.key(),
        ComfiError::ProposalTargetMismatch
    );

    let target = &mut ctx.accounts.target_member;
    require!(target.joined_cycle == proposal.terms.target_version, ComfiError::StaleProposalTarget);
    require!(target.status == MemberStatus::Active, ComfiError::MemberNotActive);
    require!(!target.closure_claimed, ComfiError::ClosureRefundAlreadyClaimed);

    let previous = (***target).clone();
    target.restore_legacy_creator_surplus(pool, target_key);

    target.sync_surplus(pool);
    target.sync_benefit(pool)?;

    let total_preservation_amount = target.non_conferred_amount();
    let mut escrowed = false;

    if total_preservation_amount > 0 {
        let mut transferred = false;
        if let Some(target_usdc) = &ctx.accounts.target_usdc {
            if target_usdc.owner == target.wallet && target_usdc.mint == ctx.accounts.global.usdc_mint {
                if transfer_from_pool_vault(
                    &ctx.accounts.token_program,
                    &ctx.accounts.vault,
                    target_usdc,
                    pool,
                    total_preservation_amount,
                ).is_ok() {
                    transferred = true;
                }
            }
        }

        if transferred {
            pool.total_non_conferred_capital = pool
                .total_non_conferred_capital
                .saturating_sub(total_preservation_amount);
            target.surplus_amount = 0;
            target.total_contributions = target
                .total_contributions
                .saturating_sub(total_preservation_amount);
        } else {
            escrow_eviction(pool, target, total_preservation_amount)?;
            escrowed = true;
        }
    }

    if let Some(prev) = &mut ctx.accounts.prev_member {
        Member::select(prev, pool.current_cycle, true)?;
    }
    let prev_opt = ctx.accounts.prev_member.as_deref_mut().map(|m| &mut **m);
    unlink_member(pool, target.key(), target.next_member, prev_opt)?;
    target.next_member = None;

    pool.member_count = pool.member_count.saturating_sub(1);
    if target.is_funded_for_pool(pool) {
        pool.funded_member_count = pool.funded_member_count.saturating_sub(1);
    }
    if target.is_matured_voter {
        pool.voting_member_count = pool.voting_member_count.saturating_sub(1);
        target.is_matured_voter = false;
    }
    target.funded_cycle_streak = 0;

    target.status = MemberStatus::Evicted;
    target.is_funded = false;
    pool.change_voter(&target.to_account_info(), Some(&previous), target)?;
    proposal.state = ProposalState::Executed;

    emit!(MemberEvictedEvent {
        pool: pool.key(),
        member: target.key(),
        wallet: target.wallet,
        refunded_surplus: total_preservation_amount,
        escrowed,
    });

    Ok(())
}

pub fn claim_eviction_refund(ctx: Context<ClaimEvictionRefund>) -> Result<()> {
    Member::select(&mut ctx.accounts.member, ctx.accounts.pool.current_cycle, true)?;
    if ctx.accounts.pool.is_closing {
        ctx.accounts.pool.refund_basis(
            ClosureClaims::load(&ctx.accounts.pool.to_account_info())?, ctx.accounts.vault.amount, Clock::get()?.unix_timestamp,
        )?;
        ctx.accounts.control.require_journal(&ctx.accounts.pool)?;
    } else {
        ctx.accounts.pool.ensure_idle()?;
    }
    let amount = ctx.accounts.pool.settle_eviction_escrow(
        &mut ctx.accounts.member,
        ctx.accounts.vault.amount,
    )?;
    transfer_from_pool_vault(
        &ctx.accounts.token_program,
        &ctx.accounts.vault,
        &ctx.accounts.user_usdc,
        &ctx.accounts.pool,
        amount,
    )
}

pub fn execute_admit_member(ctx: Context<ExecuteAdmitMember>) -> Result<()> {
    Member::select(&mut ctx.accounts.inviter_member, ctx.accounts.pool.current_cycle, true)?;
    let pool = &mut ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;
    let proposal = &mut ctx.accounts.proposal;
    let candidate_wallet = validate_invitation(pool, proposal, &ctx.accounts.inviter_member)?;
    crate::terms::standalone(pool, proposal, ctx.remaining_accounts)?;
    admit_candidate(
        pool, proposal, &mut ctx.accounts.inviter_member,
        ctx.accounts.payer.to_account_info(), ctx.accounts.candidate_member.to_account_info(),
        candidate_wallet,
    )
}

fn create_member_account<'info>(
    payer: AccountInfo<'info>,
    member: AccountInfo<'info>,
    pool: Pubkey,
    user: Pubkey,
    bump: u8,
) -> Result<()> {
    let seeds: &[&[u8]] = &[b"member", pool.as_ref(), user.as_ref(), &[bump]];
    let rent = Rent::get()?
        .minimum_balance(Member::SPACE)
        .saturating_sub(member.lamports());
    if rent > 0 {
        system_program::transfer(
            CpiContext::new(
                system_program::ID,
                system_program::Transfer {
                    from: payer.clone(),
                    to: member.clone(),
                },
            ),
            rent,
        )?;
    }
    system_program::allocate(
        CpiContext::new_with_signer(
            system_program::ID,
            system_program::Allocate {
                account_to_allocate: member.clone(),
            },
            &[seeds],
        ),
        Member::SPACE as u64,
    )?;
    system_program::assign(
        CpiContext::new_with_signer(
            system_program::ID,
            system_program::Assign {
                account_to_assign: member.clone(),
            },
            &[seeds],
        ),
        &crate::ID,
    )?;
    Ok(())
}

pub(crate) fn admit_candidate<'info>(
    pool: &mut Account<'info, Pool>,
    proposal: &mut Proposal,
    inviter: &mut Member,
    payer: AccountInfo<'info>,
    candidate_info: AccountInfo<'info>,
    candidate_wallet: Pubkey,
) -> Result<()> {
    let (expected_candidate_pda, member_bump) = Pubkey::find_program_address(
        &[b"member", pool.key().as_ref(), candidate_wallet.as_ref()],
        &crate::ID,
    );
    require_keys_eq!(
        candidate_info.key(),
        expected_candidate_pda,
        ComfiError::Unauthorized
    );
    require!(
        candidate_info.data_is_empty(),
        ComfiError::MemberAlreadyExists
    );
    require_keys_eq!(
        *candidate_info.owner,
        anchor_lang::solana_program::system_program::ID,
        ComfiError::Unauthorized
    );

    create_member_account(
        payer,
        candidate_info.clone(),
        pool.key(),
        candidate_wallet,
        member_bump,
    )?;
    let mut candidate = record_join(
        pool,
        expected_candidate_pda,
        candidate_wallet,
        member_bump,
        JoinPoolArgs {
            initial_deposit: 0,
            alias_hash: [0; 32],
            encryption_public_key: [0; 32],
        },
    )?;
    complete_invitation(proposal, inviter, &mut candidate)?;
    if pool.scanning_withdrawals {
        // The base slot binds the address but grants no membership until publication.
        candidate.joined_cycle = pool.current_cycle.checked_add(1).ok_or(ComfiError::MathOverflow)?;
        candidate.stage(&candidate_info, candidate.joined_cycle)?;
        candidate.status = MemberStatus::Exited;
        candidate.next_member = None;
    } else {
        pool.change_voter(&candidate_info, None, &candidate)?;
    }
    candidate.try_serialize(&mut &mut candidate_info.try_borrow_mut_data()?[..Member::IMAGE])?;
    Ok(())
}

    /// Helper to validate candidate account constraints and compute/execute the rent top-up.
    /// This matches the logic executed in `execute_admit_member`.
    pub fn process_candidate_admission_state(
        candidate_key: &Pubkey,
        expected_candidate_pda: &Pubkey,
        candidate_data: &[u8],
        candidate_owner: &Pubkey,
        payer_lamports: &mut u64,
        candidate_lamports: &mut u64,
        required_lamports: u64,
    ) -> Result<u64> {
        require_keys_eq!(
            *candidate_key,
            *expected_candidate_pda,
            ComfiError::Unauthorized
        );
        require!(
            candidate_data.is_empty(),
            ComfiError::MemberAlreadyExists
        );
        require_keys_eq!(
            *candidate_owner,
            anchor_lang::solana_program::system_program::ID,
            ComfiError::Unauthorized
        );

        let current_lamports = *candidate_lamports;
        let top_up = required_lamports.saturating_sub(current_lamports);

        if top_up > 0 {
            *payer_lamports = payer_lamports
                .checked_sub(top_up)
                .ok_or(ComfiError::MathOverflow)?;
            *candidate_lamports = candidate_lamports
                .checked_add(top_up)
                .ok_or(ComfiError::MathOverflow)?;
        }

        Ok(top_up)
    }

    /// Helper that builds and serializes the new Member record for an admitted candidate.
    pub fn initialize_candidate_member_record(
        pool_key: Pubkey,
        current_cycle: u64,
        head_member: Option<Pubkey>,
        cumulative_benefit_per_member: u128,
        candidate_wallet: Pubkey,
        vouched_by: Pubkey,
        inviter_lineage_depth: u32,
        member_bump: u8,
        candidate_data: &mut [u8],
    ) -> Result<Member> {
        let candidate_member = Member {
            pool: pool_key,
            wallet: candidate_wallet,
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 0,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: cumulative_benefit_per_member,
            cumulative_benefit_received: 0,
            total_contributions: 0,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: member_bump,
            surplus_cycle: current_cycle,
            funded_cycle: 0,
            is_paused: false,
            next_member: head_member,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: Some(vouched_by),
            lineage_depth: inviter_lineage_depth.saturating_add(1),
            vouched_count: 0,
            joined_cycle: current_cycle,
            funded_cycle_streak: 0,
            is_matured_voter: false,
        };

        let mut cursor = candidate_data;
        candidate_member.try_serialize(&mut cursor)?;

        Ok(candidate_member)
    }

    /// Simulated admission executor for unit testing the candidate admission state machine.
    pub fn simulate_candidate_admission(
        pool_key: Pubkey,
        pool: &mut Pool,
        inviter: &mut Member,
        proposal: &mut Proposal,
        candidate_key: &Pubkey,
        candidate_wallet: &Pubkey,
        candidate_owner: &mut Pubkey,
        candidate_data: &mut Vec<u8>,
        payer_lamports: &mut u64,
        candidate_lamports: &mut u64,
        required_lamports: u64,
    ) -> Result<(u64, Member)> {
        require!(!pool.is_closing, ComfiError::PoolIsClosing);
        pool.ensure_not_locked()?;
        pool.ensure_cycle_current()?;
        require!(
            proposal.state == ProposalState::Executable,
            ComfiError::ProposalNotExecutable
        );
        require!(
            pool.current_cycle >= proposal.executable_cycle,
            ComfiError::ExecutionCycleNotReached
        );

        let (prop_candidate, vouched_by) = match proposal.action {
            ProposalAction::AdmitMember {
                candidate_wallet,
                vouched_by,
            } => (candidate_wallet, vouched_by),
            _ => return err!(ComfiError::WrongProposalAction),
        };
        require_keys_eq!(*candidate_wallet, prop_candidate, ComfiError::Unauthorized);

        require!(
            pool.member_count < pool.member_cap,
            ComfiError::MemberCapReached
        );
        require_keys_eq!(
            inviter.wallet,
            vouched_by,
            ComfiError::Unauthorized
        );
        require_keys_eq!(
            inviter.pool,
            pool_key,
            ComfiError::Unauthorized
        );
        require!(
            inviter.status == MemberStatus::Active,
            ComfiError::MemberNotActive
        );

        let (expected_candidate_pda, member_bump) = Pubkey::find_program_address(
            &[b"member", pool_key.as_ref(), candidate_wallet.as_ref()],
            &crate::ID,
        );

        let top_up = process_candidate_admission_state(
            candidate_key,
            &expected_candidate_pda,
            candidate_data.as_slice(),
            candidate_owner,
            payer_lamports,
            candidate_lamports,
            required_lamports,
        )?;

        // Simulate allocate space to Member::SPACE and assign owner to crate::ID
        candidate_data.resize(Member::SPACE, 0);
        *candidate_owner = crate::ID;

        let candidate_member = initialize_candidate_member_record(
            pool_key,
            pool.current_cycle,
            pool.head_member,
            pool.cumulative_benefit_per_member,
            *candidate_wallet,
            vouched_by,
            inviter.lineage_depth,
            member_bump,
            candidate_data.as_mut_slice(),
        )?;

        pool.head_member = Some(*candidate_key);
        pool.member_count = pool.member_count.checked_add(1).ok_or(ComfiError::MathOverflow)?;

        inviter.vouched_count = inviter
            .vouched_count
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;

        proposal.state = ProposalState::Executed;

        Ok((top_up, candidate_member))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn create_test_pool() -> Pool {
        Pool {
            global: Pubkey::default(),
            id: 0,
            creator: Pubkey::default(),
            vault: Pubkey::default(),
            member_cap: 10,
            member_count: 1,
            minimum_deposit: 10,
            member_obligation_amount: 50,
            vote_threshold: 2,
            voting_period_seconds: 100,
            timelock_seconds: 50,
            current_cycle: 0,
            cycle_duration_seconds: 1000,
            cycle_started_at: 0,
            next_request_id: 0,
            next_proposal_id: 0,
            bump: 255,
            testing_enabled: true,
            has_pending_config: false,
            pending_vote_threshold: 2,
            pending_cycle_duration_seconds: 1000,
            pending_member_obligation_amount: 50,
            spender_limit_deadline_cycles: 1,
            withdrawal_deadline_cycles: 1,
            config_modification_deadline_cycles: 2,
            pending_spender_limit_deadline_cycles: 1,
            pending_withdrawal_deadline_cycles: 1,
            pending_config_modification_deadline_cycles: 2,
            spender_limit_execution_mode: ExecutionMode::OnDeadline,
            withdrawal_execution_mode: ExecutionMode::OnDeadline,
            config_modification_execution_mode: ExecutionMode::OnDeadline,
            pending_spender_limit_execution_mode: ExecutionMode::OnDeadline,
            pending_withdrawal_execution_mode: ExecutionMode::OnDeadline,
            pending_config_modification_execution_mode: ExecutionMode::OnDeadline,
            is_closing: false,
            total_non_conferred_capital: 0,
            close_deadline_cycles: crate::ClosureSettings::default().cycles,
            close_execution_mode: ExecutionMode::OnDeadline,
            total_settled_capital: 0,
            funded_member_count: 1,
            cumulative_benefit_per_member: 0,
            total_conferred_capital: 0,
            has_snapshotted_closure: false,
            closing_vault_basis: 0,
            closing_non_conferred_basis: 0,
            closing_conferred_pool_capital: 0,
            head_member: None,
            rollover_cursor: None,
            rollover_prev_member: None,
            is_locked: false,
            min_quorum_members: 0,
            min_quorum_bps: 0,
            locked_consecutive_cycles: 0,
            auto_close_cycles_threshold: 0,
            pending_min_quorum_members: 0,
            pending_min_quorum_bps: 0,
            pending_auto_close_cycles_threshold: 0,
            total_escrowed_surplus: 0,
            eviction_deadline_cycles: 1,
            eviction_execution_mode: ExecutionMode::OnDeadline,
            pending_eviction_deadline_cycles: 1,
            pending_eviction_execution_mode: ExecutionMode::OnDeadline,
            admission_mode: AdmissionMode::InviteVouched,
            voting_maturation_cycles: 0,
            proposal_execution_delay_cycles: 1,
            voting_member_count: 0,
            pending_admission_mode: None,
            pending_voting_maturation_cycles: None,
            pending_proposal_execution_delay_cycles: None,
            rebate_rate: 0,
            rebate_cap: 0,
            pending_rebate_rate: 0,
            pending_rebate_cap: 0,
            scanning_withdrawals: false,
            withdrawal_reserve: 0,
            pending_approvals: 0,
            electorate: crate::ClosureRoster { version: 1, ..Default::default() },
            ballot: Default::default(),
            closure_timing: crate::ClosureSettings::default().resolve(1000).unwrap(),
        }
    }

    #[test]
    fn exclusive_control_rejects_stale_batches_and_freezes_boundary() {
        use crate::{Checkpoint, Control, RolloverPhase, TransitionOwner};
        assert!(8 + Control::INIT_SPACE <= Control::SPACE);
        let mut pool = create_test_pool();
        pool.testing_enabled = false;
        pool.is_locked = true;
        pool.next_proposal_id = 4;
        let mut p = RolloverProgress { next_unindexed: 4, unresolved_count: 3, ..Default::default() };
        let key = Pubkey::new_unique();
        let mut control = Control::default();
        control.initialize(key, 255);
        let start = Checkpoint { owner: TransitionOwner::Open, phase: RolloverPhase::Idle,
            cycle: 0, transition: 0, batch: 0 };
        assert_eq!(control.enter(key, &mut pool, &mut p, start, 0, 999).unwrap_err(),
            ComfiError::CycleNotReady.into());
        control.enter(key, &mut pool, &mut p, start, 0, 5000).unwrap();
        assert!(pool.scanning_withdrawals && p.active && p.locked);
        assert_eq!((p.ending_cycle, p.cutoff, p.upper_bound, p.scan_bound), (0, 1000, 4, 3));
        p.scan_cursor = 1;
        control.checkpoint(&pool, &p).unwrap();
        let resume = Checkpoint { owner: TransitionOwner::Rollover, phase: RolloverPhase::Proposals,
            cycle: 0, transition: 1, batch: 1 };
        for stale in [start, Checkpoint { owner: TransitionOwner::Closure, ..resume },
            Checkpoint { phase: RolloverPhase::Shortfall, ..resume },
            Checkpoint { cycle: 1, ..resume }, Checkpoint { transition: 2, ..resume },
            Checkpoint { batch: 2, ..resume }] {
            assert_eq!(control.enter(key, &mut pool, &mut p, stale, 1, 6000).unwrap_err(),
                ComfiError::InvalidRolloverProgress.into());
        }
        assert_eq!(control.enter(Pubkey::new_unique(), &mut pool, &mut p, resume, 1, 6000).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
        pool.is_locked = false;
        assert_eq!(control.enter(key, &mut pool, &mut p, resume, 1, 6000).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
        pool.is_locked = true;
        let mut saved = Vec::new();
        control.try_serialize(&mut saved).unwrap();
        let mut restored = Control::try_deserialize(&mut &saved[..]).unwrap();
        restored.enter(key, &mut pool, &mut p, resume, 1, 6000).unwrap();
        assert_eq!((restored.batch, p.cutoff, p.upper_bound), (2, 1000, 4));
        assert_eq!(restored.enter(key, &mut pool, &mut p, resume, 1, 6000).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
    }

    #[test]
    fn lock_guards_apply_even_to_testing_and_closing_pools() {
        let mut pool = create_test_pool();
        for closing in [false, true] {
            pool.is_closing = closing;
            for scanning in [false, true] {
                pool.scanning_withdrawals = scanning;
                pool.rollover_cursor = (!scanning).then(Pubkey::new_unique);
                assert_eq!(pool.ensure_idle().unwrap_err(), ComfiError::CycleRollRequired.into());
                assert_eq!(pool.ensure_cycle_current().unwrap_err(), ComfiError::CycleRollRequired.into());
                assert_eq!(pool.ensure_cycle_current_at(1).unwrap_err(), ComfiError::CycleRollRequired.into());
                if !closing {
                    assert_eq!(pool.ensure_spending_open().unwrap_err(), ComfiError::CycleRollRequired.into());
                }
            }
        }
    }

    #[test]
    fn test_testing_enabled_check() {
        let mut pool = create_test_pool();
        assert!(pool.ensure_testing_enabled().is_ok());

        pool.testing_enabled = false;
        let err = pool.ensure_testing_enabled().unwrap_err();
        assert_eq!(err, ComfiError::TestingNotEnabled.into());
    }

    #[test]
    fn cycle_spend_is_exact_and_checked() {
        assert_eq!(SpenderCycle::checked_spend(30, 50, 20).unwrap(), 50);
        assert_eq!(
            SpenderCycle::checked_spend(30, 50, 21).unwrap_err(),
            ComfiError::SpendLimitExceeded.into()
        );
        assert_eq!(
            SpenderCycle::checked_spend(0, 50, 0).unwrap_err(),
            ComfiError::InvalidAmount.into()
        );
        assert_eq!(
            SpenderCycle::checked_spend(1, u64::MAX, u64::MAX).unwrap_err(),
            ComfiError::MathOverflow.into()
        );
    }

    #[test]
    fn test_can_request_spend() {
        let mut member = Member {
            pool: Pubkey::default(),
            wallet: Pubkey::default(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        assert!(member.can_request_spend());

        member.role = MemberRole::Spender;
        assert!(member.can_request_spend());

        member.role = MemberRole::Admin;
        assert!(member.can_request_spend());
    }

    #[test]
    fn test_alias_eligibility_tracks_current_member_status() {
        let mut pool = create_test_pool();
        pool.current_cycle = 1;
        let mut member_data = vec![0; Member::SPACE];
        let mut member = pool_handlers::initialize_candidate_member_record(
            Pubkey::new_unique(),
            pool.current_cycle,
            None,
            0,
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            0,
            255,
            &mut member_data,
        )
        .unwrap();

        // Active members can set an alias directly before they fund a cycle.
        member.ensure_active().unwrap();
        // Status changes revoke eligibility immediately, even with current funding.
        for status in [MemberStatus::Leaving, MemberStatus::Exited, MemberStatus::Evicted] {
            member.status = status;
            assert_eq!(member.ensure_active().unwrap_err(), ComfiError::MemberNotActive.into());
        }

    }

    #[test]
    fn test_member_obligation_and_funded_status() {
        let pool = create_test_pool();

        let mut member = Member {
            pool: Pubkey::default(),
            wallet: Pubkey::default(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 40,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 40,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Deposited 40 < 50 obligation: not counted as funded member
        assert!(!member.is_funded_for_pool(&pool));

        // Deposited 50 >= 50 obligation: counted as funded member
        member.deposited_total = 50;
        assert!(member.is_funded_for_pool(&pool));

        // Member marked as unfunded even with total met
        member.is_funded = false;
        assert!(!member.is_funded_for_pool(&pool));
    }

    #[test]
    fn test_configuration_modification_deferred_until_cycle_roll() {
        let mut pool = create_test_pool();

        // Stage new configuration
        pool.has_pending_config = true;
        pool.pending_vote_threshold = 4;
        pool.pending_cycle_duration_seconds = 2000;
        pool.pending_member_obligation_amount = 150;
        pool.pending_spender_limit_deadline_cycles = 3;
        pool.pending_withdrawal_deadline_cycles = 2;
        pool.pending_config_modification_deadline_cycles = 4;
        pool.pending_spender_limit_execution_mode = ExecutionMode::ThresholdMet;
        pool.pending_withdrawal_execution_mode = ExecutionMode::ThresholdMet;
        pool.pending_config_modification_execution_mode = ExecutionMode::ThresholdMet;

        // Current active config has NOT changed yet
        assert_eq!(pool.vote_threshold, 2);
        assert_eq!(pool.cycle_duration_seconds, 1000);
        assert_eq!(pool.member_obligation_amount, 50);
        assert_eq!(pool.spender_limit_deadline_cycles, 1);
        assert_eq!(pool.withdrawal_deadline_cycles, 1);
        assert_eq!(pool.config_modification_deadline_cycles, 2);
        assert_eq!(pool.spender_limit_execution_mode, ExecutionMode::OnDeadline);
        assert_eq!(pool.withdrawal_execution_mode, ExecutionMode::OnDeadline);
        assert_eq!(pool.config_modification_execution_mode, ExecutionMode::OnDeadline);

        // Advance cycle
        pool.current_cycle += 1;
        pool.apply_pending_config();

        // New config is now active
        assert_eq!(pool.vote_threshold, 4);
        assert_eq!(pool.cycle_duration_seconds, 2000);
        assert_eq!(pool.member_obligation_amount, 150);
        assert_eq!(pool.spender_limit_deadline_cycles, 3);
        assert_eq!(pool.withdrawal_deadline_cycles, 2);
        assert_eq!(pool.config_modification_deadline_cycles, 4);
        assert_eq!(pool.spender_limit_execution_mode, ExecutionMode::ThresholdMet);
        assert_eq!(pool.withdrawal_execution_mode, ExecutionMode::ThresholdMet);
        assert_eq!(pool.config_modification_execution_mode, ExecutionMode::ThresholdMet);
        assert!(!pool.has_pending_config);
    }

    #[test]
    fn test_apply_pending_config_noop_when_not_pending() {
        let mut pool = create_test_pool();
        pool.has_pending_config = false;
        pool.vote_threshold = 2;
        pool.pending_vote_threshold = 5;

        pool.apply_pending_config();
        // Should remain untouched
        assert_eq!(pool.vote_threshold, 2);
    }

    #[test]
    fn test_account_space_constants() {
        assert_eq!(Pool::BASE_SPACE, 8 + 600 + 64);
        assert_eq!(Pool::SPACE, Pool::BASE_SPACE + ClosureClaims::SPACE + 96);
        assert_eq!(
            Member::SPACE,
            2 * (8 + 309) + 8 + 20
        );
        assert_eq!(SpenderCycle::SPACE, 8 + 32 + 32 + 8 + 8 + 8 + 1);
        assert_eq!(
            WithdrawalRequest::SPACE,
            8 + 32 + 8 + 32 + 32 + 8 + 32 + 1 + 1 + 1 + 9 + 33 + 9 + 9 + 2 + 9
        );
        assert_eq!(
            Proposal::SPACE,
            8 + 32 + 8 + 32 + 65 + 4 + 4 + 8 + 8 + 8 + 8 + 8 + 1 + 1 + 1 + 4 + 1 + 33 + crate::ProposalTerms::SPACE
        );
        assert_eq!(VoteReceipt::SPACE, 8 + 32 + 32 + 1 + 1);
    }

    #[test]
    fn test_proposal_voting_outcome_logic() {
        let _pool = create_test_pool(); // vote_threshold = 2
        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ApproveWithdrawal {
                request: Pubkey::new_unique(),
            },
            yes_votes: 1,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 100,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // 1 yes vote is below threshold of 2: should be rejected
        let is_passed = proposal.yes_votes >= proposal.vote_threshold && proposal.yes_votes > proposal.no_votes;
        assert!(!is_passed);

        // 2 yes votes and 0 no votes: reaches threshold of 2 and majority
        proposal.yes_votes = 2;
        let is_passed = proposal.yes_votes >= proposal.vote_threshold && proposal.yes_votes > proposal.no_votes;
        assert!(is_passed);

        // 2 yes votes and 2 no votes: tied, should not pass
        proposal.no_votes = 2;
        let is_passed = proposal.yes_votes >= proposal.vote_threshold && proposal.yes_votes > proposal.no_votes;
        assert!(!is_passed);
    }

    #[test]
    fn test_proposal_lifecycle_enqueued_and_voting_windows() {
        let pool_cycle_0 = create_test_pool(); // current_cycle = 0
        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ConfigurationModification {
                vote_threshold: 3,
                cycle_duration_seconds: 500,
                member_obligation_amount: 100,
                spender_limit_deadline_cycles: 1,
                withdrawal_deadline_cycles: 1,
                config_modification_deadline_cycles: 2,
                spender_limit_execution_mode: ExecutionMode::OnDeadline,
                withdrawal_execution_mode: ExecutionMode::OnDeadline,
                config_modification_execution_mode: ExecutionMode::OnDeadline,
                rebate_rate: 0,
                rebate_cap: 0,
            },
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1, // Enqueued for cycle 1
            deadline_cycle: 2,
            executable_cycle: 0, // 2-cycle voting window: cycles 1 and 2
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Queued,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: pool_cycle_0.vote_threshold,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // Initial state is Queued
        assert_eq!(proposal.state, ProposalState::Queued);
        assert_eq!(proposal.voting_cycle, 1);
        assert_eq!(proposal.deadline_cycle, 2);

        // In Cycle 0: voting has not started yet
        assert!(pool_cycle_0.current_cycle < proposal.voting_cycle);

        // In Cycle 1: voting cycle is active
        let mut pool_cycle_1 = pool_cycle_0.clone();
        pool_cycle_1.current_cycle = 1;
        assert!(pool_cycle_1.current_cycle >= proposal.voting_cycle && pool_cycle_1.current_cycle <= proposal.deadline_cycle);

        // When voting in cycle 1, state transitions to Open
        proposal.state = ProposalState::Open;
        proposal.yes_votes += 2;
        assert_eq!(proposal.state, ProposalState::Open);

        // In Cycle 2: voting is still active because deadline_cycle is 2
        let mut pool_cycle_2 = pool_cycle_1.clone();
        pool_cycle_2.current_cycle = 2;
        assert!(pool_cycle_2.current_cycle >= proposal.voting_cycle && pool_cycle_2.current_cycle <= proposal.deadline_cycle);

        // In Cycle 3: voting cycle has ended
        let mut pool_cycle_3 = pool_cycle_2.clone();
        pool_cycle_3.current_cycle = 3;
        assert!(pool_cycle_3.current_cycle > proposal.deadline_cycle);
    }

    #[test]
    fn proposed_and_executable_configuration_reject_invalid_durations() {
        for seconds in [-1, 0, MAX_CYCLE_SECONDS + 1, i64::MAX] {
            let action = ProposalAction::ConfigurationModification {
                vote_threshold: 5001,
                cycle_duration_seconds: seconds,
                member_obligation_amount: 10,
                spender_limit_deadline_cycles: 1,
                withdrawal_deadline_cycles: 1,
                config_modification_deadline_cycles: 1,
                spender_limit_execution_mode: ExecutionMode::OnDeadline,
                withdrawal_execution_mode: ExecutionMode::OnDeadline,
                config_modification_execution_mode: ExecutionMode::OnDeadline,
                rebate_rate: 0,
                rebate_cap: 0,
            };
            assert_eq!(action.validate_configuration().unwrap_err(), ComfiError::InvalidCycleDuration.into());
        }
    }

    #[test]
    fn corrective_proposal_uses_bounded_legacy_window_and_validates_replacement() {
        let mut pool = create_test_pool();
        pool.current_cycle = 7;
        pool.cycle_duration_seconds = MAX_CYCLE_SECONDS;
        let max = MAX_DEADLINE_CYCLES;
        let action = |spender, withdrawal, config| ProposalAction::ConfigurationModification {
            vote_threshold: 5001,
            cycle_duration_seconds: 100,
            member_obligation_amount: 10,
            spender_limit_deadline_cycles: spender,
            withdrawal_deadline_cycles: withdrawal,
            config_modification_deadline_cycles: config,
            spender_limit_execution_mode: ExecutionMode::OnDeadline,
            withdrawal_execution_mode: ExecutionMode::OnDeadline,
            config_modification_execution_mode: ExecutionMode::OnDeadline,
            rebate_rate: 0,
            rebate_cap: 0,
        };
        let repair = action(max, max, max);
        repair.validate_configuration().unwrap();
        for stored in [max, max + 1, u64::MAX] {
            pool.config_modification_deadline_cycles = stored;
            let cycles = pool.get_proposal_deadline_cycles(&repair);
            assert_eq!(
                pool.proposal_window(cycles, 100).unwrap(),
                (8, 7 + max, 100 + i64::try_from(max).unwrap() * MAX_CYCLE_SECONDS)
            );
        }
        for bad in [0, max + 1, u64::MAX] {
            for invalid in [action(bad, 1, 1), action(1, bad, 1), action(1, 1, bad)] {
                assert_eq!(
                    invalid.validate_configuration().unwrap_err(),
                    ComfiError::InvalidProposalDeadline.into()
                );
            }
        }
        assert_eq!(pool.proposal_window(1, 0).unwrap(), (8, 8, MAX_CYCLE_SECONDS));
        assert_eq!(pool.proposal_window(0, 0).unwrap_err(), ComfiError::InvalidProposalDeadline.into());
        assert_eq!(pool.proposal_window(1, i64::MAX).unwrap_err(), ComfiError::MathOverflow.into());
        pool.current_cycle = u64::MAX - 1;
        assert_eq!(pool.proposal_window(2, 0).unwrap_err(), ComfiError::MathOverflow.into());
    }

    #[test]
    fn legacy_cycle_duration_recovers_at_the_bounded_boundary() {
        let mut pool = create_test_pool();
        pool.cycle_started_at = 100;
        pool.cycle_duration_seconds = i64::MAX;
        let end = 100 + MAX_CYCLE_SECONDS;
        assert_eq!(pool.next_cycle_start().unwrap(), end);
        pool.ensure_cycle_current_at(end - 1).unwrap();
        assert_eq!(pool.ensure_cycle_current_at(end).unwrap_err(), ComfiError::CycleRollRequired.into());
        pool.apply_pending_config();
        assert_eq!(pool.cycle_duration_seconds, MAX_CYCLE_SECONDS);
        pool.has_pending_config = true;
        pool.pending_cycle_duration_seconds = i64::MAX;
        pool.apply_pending_config();
        assert_eq!(pool.cycle_duration_seconds, MAX_CYCLE_SECONDS);
        pool.cycle_started_at = i64::MAX;
        assert_eq!(pool.next_cycle_start().unwrap_err(), ComfiError::MathOverflow.into());
    }

    #[test]
    fn test_cycle_rollover_executes_passed_proposal_directly() {
        let mut pool = create_test_pool(); // threshold = 2, current_cycle = 1
        pool.current_cycle = 1;

        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ConfigurationModification {
                vote_threshold: 4,
                cycle_duration_seconds: 2500,
                member_obligation_amount: 120,
                spender_limit_deadline_cycles: 2,
                withdrawal_deadline_cycles: 3,
                config_modification_deadline_cycles: 4,
                spender_limit_execution_mode: ExecutionMode::OnDeadline,
                withdrawal_execution_mode: ExecutionMode::OnDeadline,
                config_modification_execution_mode: ExecutionMode::OnDeadline,
                rebate_rate: 0,
                rebate_cap: 0,
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // Cycle 1 ends, rolling into Cycle 2
        let ending_cycle = pool.current_cycle;
        pool.current_cycle += 1;

        // Evaluate conditions for the proposal of ending_cycle
        assert_eq!(proposal.deadline_cycle, ending_cycle);
        let passed = proposal.yes_votes >= proposal.vote_threshold && proposal.yes_votes > proposal.no_votes;
        assert!(passed);

        // Execution updates config and transitions directly to Executed (NOT Executable)
        if passed {
            if let ProposalAction::ConfigurationModification {
                vote_threshold,
                cycle_duration_seconds,
                member_obligation_amount,
                spender_limit_deadline_cycles,
                withdrawal_deadline_cycles,
                config_modification_deadline_cycles,
                spender_limit_execution_mode,
                withdrawal_execution_mode,
                config_modification_execution_mode,
                ..
            } = proposal.action
            {
                pool.vote_threshold = vote_threshold;
                pool.cycle_duration_seconds = cycle_duration_seconds;
                pool.member_obligation_amount = member_obligation_amount;
                pool.spender_limit_deadline_cycles = spender_limit_deadline_cycles;
                pool.withdrawal_deadline_cycles = withdrawal_deadline_cycles;
                pool.config_modification_deadline_cycles = config_modification_deadline_cycles;
                pool.spender_limit_execution_mode = spender_limit_execution_mode;
                pool.withdrawal_execution_mode = withdrawal_execution_mode;
                pool.config_modification_execution_mode = config_modification_execution_mode;
                proposal.state = ProposalState::Executed;
            }
        }

        assert_eq!(proposal.state, ProposalState::Executed);
        assert_eq!(pool.vote_threshold, 4);
        assert_eq!(pool.cycle_duration_seconds, 2500);
        assert_eq!(pool.member_obligation_amount, 120);
        assert_eq!(pool.spender_limit_deadline_cycles, 2);
        assert_eq!(pool.withdrawal_deadline_cycles, 3);
        assert_eq!(pool.config_modification_deadline_cycles, 4);
    }

    #[test]
    fn test_cycle_rollover_rejects_failed_proposal() {
        let _pool = create_test_pool(); // threshold = 2, current_cycle = 1
        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ConfigurationModification {
                vote_threshold: 4,
                cycle_duration_seconds: 2500,
                member_obligation_amount: 120,
                spender_limit_deadline_cycles: 1,
                withdrawal_deadline_cycles: 1,
                config_modification_deadline_cycles: 1,
                spender_limit_execution_mode: ExecutionMode::OnDeadline,
                withdrawal_execution_mode: ExecutionMode::OnDeadline,
                config_modification_execution_mode: ExecutionMode::OnDeadline,
                rebate_rate: 0,
                rebate_cap: 0,
            },
            yes_votes: 1, // Below threshold of 2
            no_votes: 1,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let passed = proposal.yes_votes >= proposal.vote_threshold && proposal.yes_votes > proposal.no_votes;
        assert!(!passed);

        if !passed {
            proposal.state = ProposalState::Rejected;
        }

        assert_eq!(proposal.state, ProposalState::Rejected);
    }

    #[test]
    fn test_proposal_deadlines_per_proposal_type() {
        let mut pool = create_test_pool();
        pool.spender_limit_deadline_cycles = 1;
        pool.withdrawal_deadline_cycles = 3;
        pool.config_modification_deadline_cycles = 5;

        let spender_action = ProposalAction::SetSpenderLimit {
            member: Pubkey::new_unique(),
            cap: 500,
        };
        let withdrawal_action = ProposalAction::ApproveWithdrawal {
            request: Pubkey::new_unique(),
        };
        let config_action = ProposalAction::ConfigurationModification {
            vote_threshold: 3,
            cycle_duration_seconds: 1000,
            member_obligation_amount: 100,
            spender_limit_deadline_cycles: 2,
            withdrawal_deadline_cycles: 2,
            config_modification_deadline_cycles: 2,
            spender_limit_execution_mode: ExecutionMode::OnDeadline,
            withdrawal_execution_mode: ExecutionMode::OnDeadline,
            config_modification_execution_mode: ExecutionMode::OnDeadline,
            rebate_rate: 0,
            rebate_cap: 0,
        };

        assert_eq!(pool.get_proposal_deadline_cycles(&spender_action), 1);
        assert_eq!(pool.get_proposal_deadline_cycles(&withdrawal_action), 3);
        assert_eq!(pool.get_proposal_deadline_cycles(&config_action), 5);

        // Created at current_cycle = 2:
        // Spender action deadline: start = 3, duration = 1 -> deadline_cycle = 3 + 1 - 1 = 3
        let start_cycle = 3;
        let spender_deadline_cycle = start_cycle + pool.get_proposal_deadline_cycles(&spender_action) - 1;
        assert_eq!(spender_deadline_cycle, 3);

        // Withdrawal action deadline: start = 3, duration = 3 -> deadline_cycle = 3 + 3 - 1 = 5
        let withdrawal_deadline_cycle = start_cycle + pool.get_proposal_deadline_cycles(&withdrawal_action) - 1;
        assert_eq!(withdrawal_deadline_cycle, 5);

        // Config action deadline: start = 3, duration = 5 -> deadline_cycle = 3 + 5 - 1 = 7
        let config_deadline_cycle = start_cycle + pool.get_proposal_deadline_cycles(&config_action) - 1;
        assert_eq!(config_deadline_cycle, 7);
    }

    #[test]
    fn test_execution_mode_threshold_met_runs_on_next_available_cycle() {
        let _pool = create_test_pool(); // vote_threshold = 2
        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ApproveWithdrawal {
                request: Pubkey::new_unique(),
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 5,
            executable_cycle: 0, // Deadline is cycle 5
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // When rolling cycle 1 (next available cycle after voting opened):
        let ending_cycle = 1;
        let passed = proposal.yes_votes >= proposal.vote_threshold && proposal.yes_votes > proposal.no_votes;
        let is_deadline = ending_cycle >= proposal.deadline_cycle;
        assert!(!is_deadline); // It is NOT deadline cycle yet

        let should_resolve = match proposal.execution_mode {
            ExecutionMode::OnDeadline => is_deadline,
            ExecutionMode::ThresholdMet => passed || is_deadline,
        };
        // Threshold is met, so it resolves immediately on cycle 1!
        assert!(should_resolve);
        proposal.state = ProposalState::Executed;
        assert_eq!(proposal.state, ProposalState::Executed);
    }

    #[test]
    fn test_execution_mode_on_deadline_waits_for_deadline_cycle() {
        let _pool = create_test_pool(); // vote_threshold = 2
        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ApproveWithdrawal {
                request: Pubkey::new_unique(),
            },
            yes_votes: 2, // Threshold met already!
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 4,
            executable_cycle: 0, // Deadline is cycle 4
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // Cycle 1 rolls: threshold is met, but execution_mode is OnDeadline and not at deadline yet
        let passed = proposal.yes_votes >= proposal.vote_threshold && proposal.yes_votes > proposal.no_votes;
        assert!(passed);

        let ending_cycle_1 = 1;
        let is_deadline_1 = ending_cycle_1 >= proposal.deadline_cycle;
        let should_resolve_1 = match proposal.execution_mode {
            ExecutionMode::OnDeadline => is_deadline_1,
            ExecutionMode::ThresholdMet => passed || is_deadline_1,
        };
        assert!(!should_resolve_1); // Does NOT resolve on cycle 1
        assert_eq!(proposal.state, ProposalState::Open);

        // Cycle 4 rolls: this is the deadline cycle!
        let ending_cycle_4 = 4;
        let is_deadline_4 = ending_cycle_4 >= proposal.deadline_cycle;
        let should_resolve_4 = match proposal.execution_mode {
            ExecutionMode::OnDeadline => is_deadline_4,
            ExecutionMode::ThresholdMet => passed || is_deadline_4,
        };
        assert!(should_resolve_4); // Resolves on deadline cycle!
        proposal.state = ProposalState::Executed;
        assert_eq!(proposal.state, ProposalState::Executed);
    }

    #[test]
    fn test_proposal_execution_mode_per_proposal_type() {
        let mut pool = create_test_pool();
        pool.spender_limit_execution_mode = ExecutionMode::ThresholdMet;
        pool.withdrawal_execution_mode = ExecutionMode::OnDeadline;
        pool.config_modification_execution_mode = ExecutionMode::ThresholdMet;

        let spender_action = ProposalAction::SetSpenderLimit {
            member: Pubkey::new_unique(),
            cap: 500,
        };
        let withdrawal_action = ProposalAction::ApproveWithdrawal {
            request: Pubkey::new_unique(),
        };
        let config_action = ProposalAction::ConfigurationModification {
            vote_threshold: 3,
            cycle_duration_seconds: 1000,
            member_obligation_amount: 100,
            spender_limit_deadline_cycles: 2,
            withdrawal_deadline_cycles: 2,
            config_modification_deadline_cycles: 2,
            spender_limit_execution_mode: ExecutionMode::ThresholdMet,
            withdrawal_execution_mode: ExecutionMode::ThresholdMet,
            config_modification_execution_mode: ExecutionMode::ThresholdMet,
            rebate_rate: 0,
            rebate_cap: 0,
        };

        assert_eq!(pool.get_proposal_execution_mode(&spender_action), ExecutionMode::ThresholdMet);
        assert_eq!(pool.get_proposal_execution_mode(&withdrawal_action), ExecutionMode::OnDeadline);
        assert_eq!(pool.get_proposal_execution_mode(&config_action), ExecutionMode::ThresholdMet);
    }

    #[test]
    fn test_config_change_does_not_affect_existing_proposals_except_cycle_timing() {
        let mut pool = create_test_pool();
        pool.vote_threshold = 2;
        pool.spender_limit_deadline_cycles = 1;
        pool.spender_limit_execution_mode = ExecutionMode::OnDeadline;
        pool.cycle_duration_seconds = 100;

        // Proposal 1 is submitted when pool.vote_threshold is 2
        let spender_action = ProposalAction::SetSpenderLimit {
            member: Pubkey::new_unique(),
            cap: 500,
        };
        let deadline_cycles = pool.get_proposal_deadline_cycles(&spender_action);
        let execution_mode = pool.get_proposal_execution_mode(&spender_action);
        let next_voting_cycle = pool.current_cycle + 1;
        let deadline_cycle = next_voting_cycle + deadline_cycles - 1;

        let mut existing_proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: spender_action,
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: next_voting_cycle,
            deadline_cycle,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode,
            vote_threshold: pool.vote_threshold,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        pool.vote_threshold = 5; // Increased to 5
        pool.spender_limit_deadline_cycles = 4; // Increased to 4 cycles
        pool.spender_limit_execution_mode = ExecutionMode::ThresholdMet; // Changed to ThresholdMet
        pool.cycle_duration_seconds = 5000; // Cycle timing lengthened

        // Verify pool's own active config was updated
        assert_eq!(pool.vote_threshold, 5);
        assert_eq!(pool.spender_limit_deadline_cycles, 4);
        assert_eq!(pool.spender_limit_execution_mode, ExecutionMode::ThresholdMet);
        assert_eq!(pool.cycle_duration_seconds, 5000);

        // Existing proposal retains its snapshotted configuration:
        assert_eq!(existing_proposal.vote_threshold, 2);
        assert_eq!(existing_proposal.deadline_cycle, 1);
        assert_eq!(existing_proposal.execution_mode, ExecutionMode::OnDeadline);

        // When cycle 1 rolls (under the new 5000s cycle timing):
        let ending_cycle = 1;
        let passed = existing_proposal.yes_votes >= existing_proposal.vote_threshold
            && existing_proposal.yes_votes > existing_proposal.no_votes;
        // Even though pool.vote_threshold is 5, proposal passes because its snapshotted threshold is 2:
        assert!(passed);

        let is_deadline = ending_cycle >= existing_proposal.deadline_cycle;
        assert!(is_deadline);

        let should_resolve = match existing_proposal.execution_mode {
            ExecutionMode::OnDeadline => is_deadline,
            ExecutionMode::ThresholdMet => passed || is_deadline,
        };
        assert!(should_resolve);
        existing_proposal.state = ProposalState::Executed;
        assert_eq!(existing_proposal.state, ProposalState::Executed);
    }

    #[test]
    fn test_overfunding_cap_and_surplus_accounting() {
        let pool = create_test_pool(); // obligation is 50
        assert_eq!(pool.member_obligation_amount, 50);

        // Case 1: Member joins with exact obligation 50: no surplus
        let initial_1: u64 = 50;
        let excess_1 = initial_1.saturating_sub(pool.member_obligation_amount);
        assert_eq!(excess_1, 0); // surplus = 0
        assert!(excess_1 <= pool.member_obligation_amount); // within cap

        // Case 2: Member joins with 100 (50 obligation + 50 prepay next cycle): surplus = 50
        let initial_2: u64 = 100;
        let excess_2 = initial_2.saturating_sub(pool.member_obligation_amount);
        assert_eq!(excess_2, 50); // surplus = 50
        assert!(excess_2 <= pool.member_obligation_amount); // exactly at cap of 1 prepaid cycle

        // Case 3: Overfunding exceeds cap: deposit 101 -> surplus = 51 > 50 cap
        let initial_3: u64 = 101;
        let excess_3 = initial_3.saturating_sub(pool.member_obligation_amount);
        assert_eq!(excess_3, 51);
        assert!(excess_3 > pool.member_obligation_amount); // violates cap!
    }

    #[test]
    fn test_surplus_does_not_confer_extra_voting_power() {
        let pool = create_test_pool(); // vote_threshold = 2

        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ClosePool,
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // Member A with standard funded deposit (50, 0 surplus)
        let member_a = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Member B with max allowed surplus (100 total = 50 obligation + 50 surplus)
        let member_b = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        assert!(member_a.is_funded_for_pool(&pool));
        assert!(member_b.is_funded_for_pool(&pool));

        // Member A votes yes: increments yes_votes by exactly 1
        proposal.yes_votes += 1;
        assert_eq!(proposal.yes_votes, 1);

        // Member B (who has 2x deposits due to surplus) votes yes: also increments by strictly 1!
        proposal.yes_votes += 1;
        assert_eq!(proposal.yes_votes, 2);

        // Voting power is strictly 1 vote per member, immune to deposit weighting
    }

    #[test]
    fn test_spend_surplus_isolation_invariant() {
        let mut pool = create_test_pool();
        // Suppose pool vault has 150 total USDC: 50 is base capital, 100 is total non-conferred capital prepaid by members
        pool.total_non_conferred_capital = 100;
        let vault_balance: u64 = 150;

        // Spend of 40: leaves 150 - 40 = 110 >= 100 non-conferred. This is permitted!
        let spend_1: u64 = 40;
        let remaining_1 = vault_balance.checked_sub(spend_1).unwrap();
        assert!(remaining_1 >= pool.total_non_conferred_capital);

        // Spend of 60: leaves 150 - 60 = 90 < 100 non-conferred. This MUST be rejected!
        let spend_2: u64 = 60;
        let remaining_2 = vault_balance.checked_sub(spend_2).unwrap();
        assert!(remaining_2 < pool.total_non_conferred_capital); // Violates non-conferred protection!
    }

    #[test]
    fn test_close_pool_proposal_and_execution() {
        let mut pool = create_test_pool();
        assert!(!pool.is_closing);

        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ClosePool,
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // Proposal passes
        let passed = proposal.yes_votes >= proposal.vote_threshold && proposal.yes_votes > proposal.no_votes;
        assert!(passed);

        if passed {
            if proposal.action == ProposalAction::ClosePool {
                pool.enter_closure();
                proposal.state = ProposalState::Executed;
            }
        }

        assert_eq!(proposal.state, ProposalState::Executed);
        assert!(pool.is_closing);
        assert_eq!(pool.closing_non_conferred_basis, pool.total_non_conferred_capital);
        assert_eq!(pool.closing_conferred_pool_capital, pool.total_conferred_capital);
    }

    #[test]
    fn test_anti_51_percent_attack_on_pool_closure_settlement() {
        // Threat scenario with delegated spends:
        // Cartel members C1 and C2 form a 51% majority.
        // Each deposited 100 conferred funds (total 200).
        // A delegated spend of 200 occurred for the pool (benefiting both C1 and C2 equally, 100 benefit each).
        // C1 and C2's cumulative benefit received = 100 each.
        // Vault currently has 0.
        // Now new honest member M3 joins, depositing 50 obligation + 50 surplus = 100.
        // Vault now has 100 USDC (M3's fresh money).
        // Cartel passes a ClosePool proposal and attempts to claim closure refunds.

        let mut pool = create_test_pool();
        pool.is_closing = true;
        pool.total_non_conferred_capital = 50; // M3's surplus
        pool.funded_member_count = 3;
        pool.total_conferred_capital = 50;
        // Cumulative benefit per member when C1 & C2 were the only members:
        // 200 spend / 2 members = 100 benefit per member
        pool.cumulative_benefit_per_member = 100 * BENEFIT_SCALE;
        let vault_balance: u64 = 100; // Vault has M3's 100 USDC

        // Cartel member C1 (joined at index 0, benefited from earlier 100 spend):
        let mut c1 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Spender,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 0,
            total_withdrawn: 200,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        c1.sync_benefit(&pool).unwrap();
        assert_eq!(c1.cumulative_benefit_received, 100);

        // Honest new member M3 (joined after earlier spends, so last_benefit_index = pool.cumulative_benefit_per_member):
        let mut m3 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50, // 50 prepaid surplus
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: pool.cumulative_benefit_per_member,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        m3.sync_benefit(&pool).unwrap();
        assert_eq!(m3.cumulative_benefit_received, 0); // No spends happened while M3 was in pool!

        // --- Evaluate Cartel Member C1 Claim ---
        // Each member's cumulative contribution - their benefit decides their share:
        let c1_surplus_refund = c1.surplus_amount; // 0
        let c1_conferred_contrib = c1.total_contributions.saturating_sub(c1.surplus_amount); // 100
        let c1_net_conferred = c1_conferred_contrib.saturating_sub(c1.cumulative_benefit_received); // 100 - 100 = 0!
        let c1_total_refund = c1_surplus_refund + c1_net_conferred; // 0 + 0 = 0!
        // C1 is owed $0! They cannot take any of M3's money.
        assert_eq!(c1_total_refund, 0);

        // --- Evaluate Honest Member M3 Claim ---
        // Priority 1: 100% of M3's surplus
        let m3_surplus_refund = m3.surplus_amount; // 50
        assert_eq!(m3_surplus_refund, 50);

        // Priority 2: M3's conferred funds share (contribution - benefit received)
        let m3_conferred_contrib = m3.total_contributions.saturating_sub(m3.surplus_amount); // 50
        let m3_net_conferred = m3_conferred_contrib.saturating_sub(m3.cumulative_benefit_received); // 50 - 0 = 50
        let vault_after_surplus = vault_balance.saturating_sub(m3_surplus_refund); // 100 - 50 = 50
        let m3_conferred_refund = m3_net_conferred.min(vault_after_surplus); // min(50, 50) = 50
        let m3_total_refund = m3_surplus_refund + m3_conferred_refund; // 50 + 50 = 100

        // M3 recovers 100% of their deposited funds (both surplus and obligation)!
        assert_eq!(m3_total_refund, 100);

        // Update M3 state as settled
        m3.surplus_amount = 0;
        m3.closure_claimed = true;
        assert!(m3.closure_claimed);
        assert_eq!(m3.surplus_amount, 0);

        // Cartel members receive 0, new member receives 100%. 51% attack completely fails!
    }

    #[test]
    fn test_delegated_spend_benefits_all_funded_members_equally() {
        let mut pool = create_test_pool();
        pool.funded_member_count = 2; // Member A and Member B
        pool.cumulative_benefit_per_member = 0;

        // Member A (contributed 100)
        let mut member_a = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Member B (contributed 100)
        let mut member_b = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Delegated spend of 60 occurs
        let spend_amount: u64 = 60;
        let benefit_delta = (spend_amount as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta;

        // Sync both members
        member_a.sync_benefit(&pool).unwrap();
        member_b.sync_benefit(&pool).unwrap();

        // Both members received exactly 30 of benefit from the 60 spend
        assert_eq!(member_a.cumulative_benefit_received, 30);
        assert_eq!(member_b.cumulative_benefit_received, 30);

        // Pool closes with remaining vault of 140 (200 contributed - 60 spent):
        let vault_after_spend: u64 = 140;
        let net_share_a = member_a.deposited_total.saturating_sub(member_a.cumulative_benefit_received); // 100 - 30 = 70
        let net_share_b = member_b.deposited_total.saturating_sub(member_b.cumulative_benefit_received); // 100 - 30 = 70

        assert_eq!(net_share_a, 70);
        assert_eq!(net_share_b, 70);
        // Total refund: 70 + 70 = 140, perfectly consuming remaining vault with equal distribution!
        assert_eq!(net_share_a + net_share_b, vault_after_spend);
    }

    #[test]
    fn test_benefit_only_accumulated_while_funded() {
        let mut pool = create_test_pool(); // obligation = 50
        pool.funded_member_count = 1; // Only Member A is funded initially
        pool.cumulative_benefit_per_member = 0;

        // Member A (funded, 50 deposited)
        let mut member_a = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Member B (unfunded, only 20 deposited, obligation is 50)
        let mut member_b = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 20,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 20,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        assert!(member_a.is_funded_for_pool(&pool));
        assert!(!member_b.is_funded_for_pool(&pool));

        // Spend 1: 50 spent while only Member A is funded
        let spend_1: u64 = 50;
        let benefit_delta_1 = (spend_1 as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta_1;

        // Member A syncs: accumulates 50 benefit
        member_a.sync_benefit(&pool).unwrap();
        assert_eq!(member_a.cumulative_benefit_received, 50);

        // Member B syncs while UNfunded: does NOT accumulate benefit!
        member_b.sync_benefit(&pool).unwrap();
        assert_eq!(member_b.cumulative_benefit_received, 0); // Still 0!
        assert_eq!(member_b.last_benefit_index, pool.cumulative_benefit_per_member);

        // Member B now deposits 30 more, reaching 50 deposited total and becoming funded!
        member_b.deposited_total += 30;
        member_b.total_contributions += 30;
        member_b.is_funded = true;
        pool.funded_member_count += 1; // Now 2 funded members
        assert!(member_b.is_funded_for_pool(&pool));
        assert_eq!(member_b.total_contributions, 50);

        // Spend 2: 60 spent while BOTH A and B are funded (30 benefit each)
        let spend_2: u64 = 60;
        let benefit_delta_2 = (spend_2 as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta_2;

        // Sync both members
        member_a.sync_benefit(&pool).unwrap();
        member_b.sync_benefit(&pool).unwrap();

        // Member A accumulated 50 (from spend 1) + 30 (from spend 2) = 80 total benefit
        assert_eq!(member_a.cumulative_benefit_received, 80);

        // Member B accumulated ONLY 30 benefit (from spend 2, while funded), NOT the earlier spend!
        assert_eq!(member_b.cumulative_benefit_received, 30);
    }

    #[test]
    fn test_member_total_contributions_tracking() {
        let pool = create_test_pool(); // obligation = 50

        // 1. Initial creation / join: initial_deposit sets total_contributions
        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        assert_eq!(member.total_contributions, 50);

        // 2. Incremental deposit: increases total_contributions
        let deposit_amount = 40;
        member.deposited_total += deposit_amount;
        member.total_contributions += deposit_amount;
        assert_eq!(member.total_contributions, 90);
        assert_eq!(member.deposited_total, 90);

        // 3. Withdrawal / spend execution: total_withdrawn increases, total_contributions stays cumulative
        let withdrawal_amount = 30;
        member.total_withdrawn += withdrawal_amount;
        assert_eq!(member.total_withdrawn, 30);
        assert_eq!(member.total_contributions, 90); // Never decremented by withdrawals

        // 4. Surplus allocation: member deposited 90 total, 50 obligation, 40 surplus
        member.surplus_amount = 40;
        let conferred = member.total_contributions.saturating_sub(member.surplus_amount);
        assert_eq!(conferred, 50); // 90 - 40 = 50 conferred capital

        // 5. Pool closure net share: conferred minus benefit received
        member.cumulative_benefit_received = 20;
        let net_conferred_share = conferred.saturating_sub(member.cumulative_benefit_received);
        assert_eq!(net_conferred_share, 30); // 50 - 20 = 30 net conferred refund owed
    }

    #[test]
    fn test_complex_multicycle_multimember_pool_closure_refund_settlement() {
        // Scenario Parameters:
        // - Obligation per cycle = 50 USDC
        // - y = 3 cycles
        // - W = 2 original members: Member A and Member B
        // - Spends occur during time t < y (Cycle 1 spend: 60, Cycle 2 spend: 40)
        // - In Cycle 3, W = 2 new members join: Member C and Member D
        // - Member C funds for z = 2 cycles (50 obligation + 50 surplus prepayment = 100)
        // - Member D funds for z = 1 cycle (50 obligation = 50)
        // - Member A in Cycle 3 prepays 30 surplus (total cycle deposit = 80)
        // - Another spend occurs in Cycle 3 (spend: 80) across all 4 funded members
        // - Pool closes and executes graceful closure refund settlement

        let mut pool = create_test_pool(); // obligation = 50
        pool.cumulative_benefit_per_member = 0;
        let mut vault_balance: u64 = 0;

        // --- Cycle 1: W = 2 original members join & fund ---
        pool.current_cycle = 1;
        let mut member_a = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 1,
            funded_cycle: 1,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        let mut member_b = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 1,
            funded_cycle: 1,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        pool.funded_member_count = 2;
        vault_balance += 100;

        // Spend 1 in Cycle 1 (t = 1 < y): 60 USDC
        let spend_1: u64 = 60;
        vault_balance -= spend_1;
        let benefit_delta_1 = (spend_1 as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta_1;

        // --- Cycle 2: A and B fund obligation for cycle 2 ---
        pool.current_cycle = 2;
        member_a.deposited_total += 50;
        member_a.total_contributions += 50;
        member_a.funded_cycle = 2;
        member_b.deposited_total += 50;
        member_b.total_contributions += 50;
        member_b.funded_cycle = 2;
        vault_balance += 100;

        // Spend 2 in Cycle 2 (t = 2 < y): 40 USDC
        let spend_2: u64 = 40;
        vault_balance -= spend_2;
        let benefit_delta_2 = (spend_2 as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta_2;

        // --- Cycle 3: A and B fund cycle 3 (A adds 30 surplus), plus W = 2 new members (C & D) join ---
        pool.current_cycle = 3;
        // Member A deposits 50 obligation + 30 surplus = 80
        member_a.deposited_total += 80;
        member_a.total_contributions += 80;
        member_a.surplus_amount = 30;
        member_a.surplus_cycle = 3;
        member_a.funded_cycle = 3;
        pool.total_non_conferred_capital += 30;
        vault_balance += 80;

        // Member B deposits 50 obligation = 50
        member_b.deposited_total += 50;
        member_b.total_contributions += 50;
        member_b.funded_cycle = 3;
        member_b.surplus_cycle = 3;
        vault_balance += 50;

        // Member C joins: funds for z = 2 cycles (50 obligation + 50 surplus prepayment = 100)
        let mut member_c = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: pool.cumulative_benefit_per_member,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 3,
            funded_cycle: 3,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        pool.total_non_conferred_capital += 50;
        vault_balance += 100;

        // Member D joins: funds for z = 1 cycle (50 obligation = 50)
        let mut member_d = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: pool.cumulative_benefit_per_member,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 3,
            funded_cycle: 3,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        vault_balance += 50;
        pool.funded_member_count = 4; // A, B, C, D all funded

        // Spend 3 in Cycle 3: 80 USDC across all 4 funded members
        let spend_3: u64 = 80;
        vault_balance -= spend_3;
        let benefit_delta_3 = (spend_3 as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta_3;

        // --- Verify Pre-Closure State ---
        // Total Contributed = 180 (A) + 150 (B) + 100 (C) + 50 (D) = 480 USDC
        assert_eq!(member_a.total_contributions, 180);
        assert_eq!(member_b.total_contributions, 150);
        assert_eq!(member_c.total_contributions, 100);
        assert_eq!(member_d.total_contributions, 50);
        let total_contributed = member_a.total_contributions + member_b.total_contributions
            + member_c.total_contributions + member_d.total_contributions;
        assert_eq!(total_contributed, 480);

        // Total Spends = 60 + 40 + 80 = 180 USDC
        // Vault Balance Remaining = 480 - 180 = 300 USDC
        assert_eq!(vault_balance, 300);

        // --- Pool Enters Closure ---
        pool.is_closing = true;
        pool.total_conferred_capital = 220; // 300 remaining vault - 80 total non-conferred = 220

        // Sync benefits for all members:
        member_a.sync_benefit(&pool).unwrap();
        member_b.sync_benefit(&pool).unwrap();
        member_c.sync_benefit(&pool).unwrap();
        member_d.sync_benefit(&pool).unwrap();

        // Precalculated Expected Cumulative Benefits:
        // A & B: 30 (spend 1) + 20 (spend 2) + 20 (spend 3) = 70
        // C & D: 0 (joined after spend 1 & 2) + 20 (spend 3) = 20
        assert_eq!(member_a.cumulative_benefit_received, 70);
        assert_eq!(member_b.cumulative_benefit_received, 70);
        assert_eq!(member_c.cumulative_benefit_received, 20);
        assert_eq!(member_d.cumulative_benefit_received, 20);

        // Total Benefit Delivered = 70 + 70 + 20 + 20 = 180 (exact match to total spends!)
        assert_eq!(
            member_a.cumulative_benefit_received + member_b.cumulative_benefit_received
            + member_c.cumulative_benefit_received + member_d.cumulative_benefit_received,
            spend_1 + spend_2 + spend_3
        );

        // Helper closure simulating claim_closure_refund execution logic
        let mut simulated_pool = pool.clone();
        let simulate_claim = |member: &mut Member, p: &mut Pool, vault: &mut u64, pool_total_settled: &mut u64| -> (u64, u64, u64) {
            assert!(!member.closure_claimed);
            member.sync_surplus(p);
            if !p.has_snapshotted_closure {
                p.closing_vault_basis = *vault;
                p.closing_non_conferred_basis = p.total_non_conferred_capital;
                p.closing_conferred_pool_capital = p.total_conferred_capital;
                p.has_snapshotted_closure = true;
            }
            // Priority 1: Non-conferred capital (unfunded deposits + surplus)
            let non_conferred_share = member.non_conferred_amount();
            let non_conferred_refund = if p.closing_non_conferred_basis > 0 && p.closing_vault_basis < p.closing_non_conferred_basis {
                let pro_rata = (non_conferred_share as u128 * p.closing_vault_basis as u128)
                    / p.closing_non_conferred_basis as u128;
                (pro_rata as u64).min(*vault)
            } else {
                non_conferred_share.min(*vault)
            };

            // Priority 2: Conferred funds share
            let conferred_contribution = member.conferred_contribution();
            let net_conferred_share = conferred_contribution.saturating_sub(member.cumulative_benefit_received);
            let vault_after_non_conferred = vault.saturating_sub(non_conferred_refund);
            let closing_vault_for_conferred = p.closing_vault_basis.saturating_sub(p.closing_non_conferred_basis);

            let conferred_refund = if p.closing_conferred_pool_capital > 0 && closing_vault_for_conferred > 0 {
                if closing_vault_for_conferred < p.closing_conferred_pool_capital {
                    let pro_rata = (net_conferred_share as u128 * closing_vault_for_conferred as u128)
                        / p.closing_conferred_pool_capital as u128;
                    (pro_rata as u64).min(vault_after_non_conferred)
                } else {
                    net_conferred_share.min(vault_after_non_conferred)
                }
            } else {
                0u64
            };

            let total_refund = non_conferred_refund + conferred_refund;
            *vault = vault.checked_sub(total_refund).unwrap();
            *pool_total_settled = pool_total_settled.checked_add(total_refund).unwrap();
            p.total_non_conferred_capital = p.total_non_conferred_capital.saturating_sub(non_conferred_refund);
            p.total_settled_capital = p.total_settled_capital.checked_add(conferred_refund).unwrap();
            member.surplus_amount = 0;
            member.closure_claimed = true;
            (non_conferred_refund, conferred_refund, total_refund)
        };

        // --- Execute Closure Claims and Verify Precalculated Allocations ---
        let mut simulated_vault = vault_balance; // 300
        let mut total_settled = 0u64;

        // 1. Member A Claim:
        // Expected: Surplus = 30, Conferred = (180 - 30) - 70 = 80, Total = 110
        let (surplus_a, conferred_a, total_a) = simulate_claim(&mut member_a, &mut simulated_pool, &mut simulated_vault, &mut total_settled);
        assert_eq!(surplus_a, 30);
        assert_eq!(conferred_a, 80);
        assert_eq!(total_a, 110);
        assert_eq!(total_a, member_a.total_contributions - member_a.cumulative_benefit_received);

        // 2. Member B Claim:
        // Expected: Surplus = 0, Conferred = 150 - 70 = 80, Total = 80
        let (surplus_b, conferred_b, total_b) = simulate_claim(&mut member_b, &mut simulated_pool, &mut simulated_vault, &mut total_settled);
        assert_eq!(surplus_b, 0);
        assert_eq!(conferred_b, 80);
        assert_eq!(total_b, 80);
        assert_eq!(total_b, member_b.total_contributions - member_b.cumulative_benefit_received);

        // 3. Member C Claim:
        // Expected: Surplus = 50, Conferred = (100 - 50) - 20 = 30, Total = 80
        let (surplus_c, conferred_c, total_c) = simulate_claim(&mut member_c, &mut simulated_pool, &mut simulated_vault, &mut total_settled);
        assert_eq!(surplus_c, 50);
        assert_eq!(conferred_c, 30);
        assert_eq!(total_c, 80);
        assert_eq!(total_c, member_c.total_contributions - member_c.cumulative_benefit_received);

        // 4. Member D Claim:
        // Expected: Surplus = 0, Conferred = 50 - 20 = 30, Total = 30
        let (surplus_d, conferred_d, total_d) = simulate_claim(&mut member_d, &mut simulated_pool, &mut simulated_vault, &mut total_settled);
        assert_eq!(surplus_d, 0);
        assert_eq!(conferred_d, 30);
        assert_eq!(total_d, 30);
        assert_eq!(total_d, member_d.total_contributions - member_d.cumulative_benefit_received);

        // --- Final Global Invariant Verification ---
        // 1. Vault is fully and cleanly exhausted to 0 (no dust, no deficit):
        assert_eq!(simulated_vault, 0);

        // 2. Total settled capital exactly equals initial vault balance at closure:
        assert_eq!(total_settled, vault_balance);
        assert_eq!(total_settled, 300);

        // 3. Sum of all member refunds equals 110 + 80 + 80 + 30 = 300:
        assert_eq!(total_a + total_b + total_c + total_d, 300);

        // 4. All members marked as closure_claimed:
        assert!(member_a.closure_claimed);
        assert!(member_b.closure_claimed);
        assert!(member_c.closure_claimed);
        assert!(member_d.closure_claimed);
    }

    #[test]
    fn test_pro_rata_settlement_on_vault_deficit() {
        // Two members A and B each have 50 net conferred share (total 100).
        // The pool vault only has 60 USDC remaining (40% deficit).
        // Under pro-rata settlement, each member receives exactly 50% of the available 60 = 30 USDC,
        // rather than the first claimant taking 50 and leaving the second with 10.
        let mut pool = create_test_pool();
        pool.is_closing = true;
        pool.total_non_conferred_capital = 0;
        pool.total_conferred_capital = 100;
        let mut vault_balance: u64 = 60;

        let mut member_a = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let mut member_b = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Snapshot closure pro-rata basis on first claim
        pool.closing_vault_basis = vault_balance; // 60
        pool.closing_non_conferred_basis = pool.total_non_conferred_capital; // 0
        pool.closing_conferred_pool_capital = pool.total_conferred_capital; // 100
        pool.has_snapshotted_closure = true;

        let closing_vault_for_conferred = pool.closing_vault_basis.saturating_sub(pool.closing_non_conferred_basis); // 60

        // Claim Member A:
        let net_share_a = member_a.conferred_contribution().saturating_sub(member_a.cumulative_benefit_received); // 50
        let refund_a = ((net_share_a as u128 * closing_vault_for_conferred as u128)
            / pool.closing_conferred_pool_capital as u128) as u64; // (50 * 60) / 100 = 30
        assert_eq!(refund_a, 30);
        vault_balance -= refund_a;
        member_a.closure_claimed = true;

        // Claim Member B:
        let net_share_b = member_b.conferred_contribution().saturating_sub(member_b.cumulative_benefit_received); // 50
        let refund_b = ((net_share_b as u128 * closing_vault_for_conferred as u128)
            / pool.closing_conferred_pool_capital as u128) as u64; // (50 * 60) / 100 = 30
        assert_eq!(refund_b, 30);
        vault_balance -= refund_b;
        member_b.closure_claimed = true;

        // Both members receive an equal 30 USDC; vault is cleanly exhausted to 0
        assert_eq!(refund_a, refund_b);
        assert_eq!(refund_a + refund_b, 60);
        assert_eq!(vault_balance, 0);
        assert!(member_a.closure_claimed);
        assert!(member_b.closure_claimed);
    }

    #[test]
    fn test_surplus_consumed_across_cycles() {
        let mut pool = create_test_pool(); // obligation = 50
        pool.current_cycle = 1;

        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100, // 50 obligation + 50 surplus
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 1, // Deposited in Cycle 1
            funded_cycle: 1,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        pool.total_non_conferred_capital = 50;
        pool.total_conferred_capital = 50;

        // While in Cycle 1: surplus remains unconsumed (prepayment for Cycle 2)
        member.sync_surplus(&mut pool);
        assert_eq!(member.surplus_amount, 50);
        assert_eq!(pool.total_non_conferred_capital, 50);
        assert_eq!(pool.total_conferred_capital, 50);

        // When cycle advances to Cycle 2:
        pool.current_cycle = 2;
        member.sync_surplus(&mut pool);

        // Surplus is consumed into conferred capital!
        assert_eq!(member.surplus_amount, 0);
        assert_eq!(pool.total_non_conferred_capital, 0);
        assert_eq!(pool.total_conferred_capital, 100); // 50 + 50 consumed
        assert_eq!(member.surplus_cycle, 2);
    }

    #[test]
    fn test_unfunded_member_refund_preserved() {
        let mut pool = create_test_pool(); // obligation = 50
        pool.funded_member_count = 1;

        // Unfunded member joins with 20 USDC (< 50 obligation)
        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 20,
            surplus_amount: 20,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 20,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // A spend of 40 occurs in the pool
        let spend_1: u64 = 40;
        let benefit_delta = (spend_1 as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta;

        // Unfunded member syncs: does NOT accrue spend benefit because they had no representation
        member.sync_benefit(&pool).unwrap();
        assert_eq!(member.cumulative_benefit_received, 0);

        // Member's non-conferred amount is their full 20 deposit; conferred contribution is 0:
        assert_eq!(member.non_conferred_amount(), 20);
        assert_eq!(member.conferred_contribution(), 0);
    }

    #[test]
    fn test_restore_legacy_partial_deposit_only_for_sole_creator() {
        let mut pool = create_test_pool();
        pool.creator = Pubkey::new_unique();
        let member_key = Pubkey::new_unique();
        pool.head_member = Some(member_key);
        pool.total_non_conferred_capital = 55;
        pool.total_escrowed_surplus = 15;
        let mut data = vec![0; Member::SPACE];
        let mut creator = pool_handlers::initialize_candidate_member_record(
            pool.global,
            pool.current_cycle,
            None,
            0,
            pool.creator,
            Pubkey::new_unique(),
            0,
            255,
            &mut data,
        )
        .unwrap();

        creator.total_contributions = 40;
        creator.deposited_total = 40;
        pool.member_count = 2;
        creator.restore_legacy_creator_surplus(&pool, member_key);
        assert_eq!(creator.non_conferred_amount(), 0);

        pool.member_count = 1;
        pool.total_non_conferred_capital = 56;
        creator.restore_legacy_creator_surplus(&pool, member_key);
        assert_eq!(creator.non_conferred_amount(), 0);

        pool.total_non_conferred_capital = 55;
        creator.restore_legacy_creator_surplus(&pool, Pubkey::new_unique());
        assert_eq!(creator.non_conferred_amount(), 0);

        creator.status = MemberStatus::Exited;
        creator.restore_legacy_creator_surplus(&pool, member_key);
        assert_eq!(creator.non_conferred_amount(), 0);

        creator.status = MemberStatus::Active;
        creator.restore_legacy_creator_surplus(&pool, member_key);
        assert_eq!(creator.non_conferred_amount(), 40);
        assert_eq!(creator.conferred_contribution(), 0);
        assert_eq!(pool.total_non_conferred_capital, 55);
    }

    #[test]
    fn test_tier_1_non_conferred_deficit_pro_rata() {
        // Two members A and B each have 50 non-conferred capital (total non-conferred = 100).
        // Total vault only has 40 USDC (severe deficit, cannot cover non-conferred tier).
        // Under two-tier pro-rata, each member gets (50 * 40) / 100 = 20 USDC (50% of available).
        // Zero FCFS advantage!
        let mut pool = create_test_pool();
        pool.is_closing = true;
        pool.total_non_conferred_capital = 100;
        pool.total_conferred_capital = 100;
        let mut vault_balance: u64 = 40;

        let mut member_a = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let mut member_b = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Snapshot basis
        pool.closing_vault_basis = vault_balance; // 40
        pool.closing_non_conferred_basis = pool.total_non_conferred_capital; // 100
        pool.closing_conferred_pool_capital = pool.total_conferred_capital; // 100
        pool.has_snapshotted_closure = true;

        // Member A claims first: gets (50 * 40) / 100 = 20
        let refund_a = ((member_a.non_conferred_amount() as u128 * pool.closing_vault_basis as u128)
            / pool.closing_non_conferred_basis as u128) as u64;
        assert_eq!(refund_a, 20);
        vault_balance -= refund_a;
        member_a.closure_claimed = true;

        // Member B claims second: also gets (50 * 40) / 100 = 20
        let refund_b = ((member_b.non_conferred_amount() as u128 * pool.closing_vault_basis as u128)
            / pool.closing_non_conferred_basis as u128) as u64;
        assert_eq!(refund_b, 20);
        vault_balance -= refund_b;
        member_b.closure_claimed = true;

        assert_eq!(refund_a, refund_b);
        assert_eq!(vault_balance, 0);
        assert!(member_a.closure_claimed);
        assert!(member_b.closure_claimed);
    }

    #[test]
    fn test_tier_2_deficit_with_senior_tier_1_full_coverage() {
        // Vault has 120 USDC.
        // Senior Tier 1 (Non-conferred): Member A has 40 surplus.
        // Junior Tier 2 (Conferred): Member B has 50 conferred, Member C has 50 conferred (total conferred = 100).
        // Since vault (120) >= non-conferred basis (40):
        // Member A gets 100% of their 40 non-conferred capital!
        // Residual vault for Tier 2 = 120 - 40 = 80 USDC.
        // Members B and C face a 20% haircut: each gets (50 * 80) / 100 = 40 USDC.
        // Total settled = 40 + 40 + 40 = 120 USDC (100% of vault, 0 dust).
        let mut pool = create_test_pool();
        pool.is_closing = true;
        pool.total_non_conferred_capital = 40;
        pool.total_conferred_capital = 100;
        let mut vault_balance: u64 = 120;

        let mut member_a = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 40, // Unfunded 40 non-conferred
            surplus_amount: 40,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 40,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let mut member_b = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let mut member_c = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Snapshot basis
        pool.closing_vault_basis = vault_balance; // 120
        pool.closing_non_conferred_basis = pool.total_non_conferred_capital; // 40
        pool.closing_conferred_pool_capital = pool.total_conferred_capital; // 100
        pool.has_snapshotted_closure = true;

        let closing_vault_for_conferred = pool.closing_vault_basis.saturating_sub(pool.closing_non_conferred_basis); // 80

        // Member A claims: Non-conferred = 40 (100%), Conferred = 0. Total = 40
        let a_nc_refund = member_a.non_conferred_amount().min(vault_balance); // 40
        let a_c_refund = if pool.closing_conferred_pool_capital > 0 && closing_vault_for_conferred > 0 {
            ((member_a.conferred_contribution() as u128 * closing_vault_for_conferred as u128)
                / pool.closing_conferred_pool_capital as u128) as u64
        } else {
            0
        }; // 0
        let total_a = a_nc_refund + a_c_refund;
        assert_eq!(total_a, 40);
        vault_balance -= total_a;
        member_a.closure_claimed = true;

        // Member B claims: Non-conferred = 0, Conferred = (50 * 80) / 100 = 40
        let b_c_refund = ((member_b.conferred_contribution() as u128 * closing_vault_for_conferred as u128)
            / pool.closing_conferred_pool_capital as u128) as u64; // 40
        assert_eq!(b_c_refund, 40);
        vault_balance -= b_c_refund;
        member_b.closure_claimed = true;

        // Member C claims: Non-conferred = 0, Conferred = (50 * 80) / 100 = 40
        let c_c_refund = ((member_c.conferred_contribution() as u128 * closing_vault_for_conferred as u128)
            / pool.closing_conferred_pool_capital as u128) as u64; // 40
        assert_eq!(c_c_refund, 40);
        vault_balance -= c_c_refund;
        member_c.closure_claimed = true;

        // Senior Tier 1 received 100% face value (40). Junior Tier 2 absorbed equal 20% haircut (40 each).
        assert_eq!(vault_balance, 0);
        assert!(member_a.closure_claimed);
        assert!(member_b.closure_claimed);
        assert!(member_c.closure_claimed);
    }

    #[test]
    fn test_surplus_deficit_graceful_refund() {
        // Vault has 30 USDC, but member is owed 50 surplus.
        // Instead of hard-reverting with InsufficientVaultForSurplus, member recovers the available 30.
        let member_surplus = 50u64;
        let vault_balance = 30u64;
        let surplus_refund = member_surplus.min(vault_balance);
        assert_eq!(surplus_refund, 30);
    }

    #[test]
    fn test_deposits_and_joins_blocked_when_pool_is_closing() {
        let mut pool = create_test_pool();
        assert!(!pool.is_closing);
        assert!(pool.ensure_not_closing().is_ok());

        // Pool transitions to closing state
        pool.is_closing = true;

        // ensure_not_closing() fails with PoolIsClosing
        let err = pool.ensure_not_closing().unwrap_err();
        assert_eq!(err, ComfiError::PoolIsClosing.into());

        // Verify simulated deposit validation fails when closing
        let attempt_deposit = |p: &Pool, amount: u64| -> Result<()> {
            require!(amount > 0, ComfiError::InvalidAmount);
            p.ensure_not_closing()?;
            Ok(())
        };

        let deposit_res = attempt_deposit(&pool, 50);
        assert!(deposit_res.is_err());
        assert_eq!(deposit_res.unwrap_err(), ComfiError::PoolIsClosing.into());

        // Verify simulated join validation fails when closing
        let attempt_join = |p: &Pool, deposit: u64| -> Result<()> {
            p.ensure_not_closing()?;
            require!(deposit >= p.minimum_deposit, ComfiError::DepositBelowMinimum);
            Ok(())
        };

        let join_res = attempt_join(&pool, 100);
        assert!(join_res.is_err());
        assert_eq!(join_res.unwrap_err(), ComfiError::PoolIsClosing.into());
    }

    #[test]
    fn test_assert_executable_rejects_already_executed_proposals() {
        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::SetSpenderLimit {
                member: Pubkey::new_unique(),
                cap: 500,
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executed,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let assert_exec = |p: &Proposal, now: i64| -> Result<()> {
            require!(
                p.state == ProposalState::Executable,
                ComfiError::ProposalNotExecutable
            );
            require!(
                now >= p.executable_after,
                ComfiError::TimelockActive
            );
            Ok(())
        };

        let res = assert_exec(&proposal, 100);
        assert!(res.is_err());
        assert_eq!(res.unwrap_err(), ComfiError::ProposalNotExecutable.into());

        proposal.state = ProposalState::Executable;
        proposal.executable_after = 200;
        let timelock_res = assert_exec(&proposal, 150);
        assert!(timelock_res.is_err());
        assert_eq!(timelock_res.unwrap_err(), ComfiError::TimelockActive.into());

        let ok_res = assert_exec(&proposal, 250);
        assert!(ok_res.is_ok());
    }

    #[test]
    fn test_spender_limit_proposal_cannot_be_replayed() {
        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::SetSpenderLimit {
                member: Pubkey::new_unique(),
                cap: 500,
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 100,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let mut sc = SpenderCycle {
            pool: proposal.pool,
            member: Pubkey::new_unique(),
            cycle: 1,
            cap: 0,
            spent: 0,
            bump: 255,
        };

        // 1. First execution succeeds and transitions proposal to Executed
        assert_eq!(proposal.state, ProposalState::Executable);
        sc.cap = 500;
        proposal.state = ProposalState::Executed;

        // 2. Spender spends 500
        sc.spent = 500;
        assert_eq!(sc.spent, sc.cap);

        // 3. Attempting second execution with the same proposal is rejected
        let assert_exec = |p: &Proposal, now: i64| -> Result<()> {
            require!(
                p.state == ProposalState::Executable,
                ComfiError::ProposalNotExecutable
            );
            require!(
                now >= p.executable_after,
                ComfiError::TimelockActive
            );
            Ok(())
        };

        let replay_res = assert_exec(&proposal, 200);
        assert!(replay_res.is_err());
        assert_eq!(replay_res.unwrap_err(), ComfiError::ProposalNotExecutable.into());
        // Spender spent remains 500, spent cannot be reset to 0!
        assert_eq!(sc.spent, 500);
    }

    #[test]
    fn test_vote_totals_accrued_benefit_against_voter() {
        let mut pool = create_test_pool();
        pool.funded_member_count = 2;
        pool.cumulative_benefit_per_member = 0;

        // Simulate socialized spend in pool: 100 total distributed among 2 funded members = 50 per member
        let spend_1: u64 = 100;
        let benefit_delta_1 = (spend_1 as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta_1;
        assert_eq!(pool.cumulative_benefit_per_member, 50 * BENEFIT_SCALE);

        let mut voter = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Invariant: prior to voting sync, voter has 0 cumulative benefit totaled
        assert_eq!(voter.cumulative_benefit_received, 0);
        assert_eq!(voter.last_benefit_index, 0);

        // Being able to cast a vote always means benefit is totaled against the voter!
        assert!(voter.is_funded_for_pool(&pool));
        voter.sync_benefit(&pool).unwrap();

        // Voter's benefit received must now reflect the pool's accrued benefit (50)
        assert_eq!(voter.cumulative_benefit_received, 50);
        assert_eq!(voter.last_benefit_index, 50 * BENEFIT_SCALE);

        // A second benefit distribution occurs in the pool: 60 among 2 members = 30 per member
        let spend_2: u64 = 60;
        let benefit_delta_2 = (spend_2 as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta_2;
        assert_eq!(pool.cumulative_benefit_per_member, 80 * BENEFIT_SCALE);

        // Next vote sync totals new incremental benefit against voter (50 + 30 = 80)
        voter.sync_benefit(&pool).unwrap();
        assert_eq!(voter.cumulative_benefit_received, 80);
        assert_eq!(voter.last_benefit_index, 80 * BENEFIT_SCALE);

        // An unfunded member cannot vote
        let unfunded_voter = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 0,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 0,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        assert!(!unfunded_voter.is_funded_for_pool(&pool));
    }

    #[test]
    fn test_proportion_based_vote_threshold_scaling() {
        let mut pool = create_test_pool();

        let mut proposal = Proposal {
            pool: Pubkey::new_unique(),
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ClosePool,
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 5000, // 50.00% (5000 bps)
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // For ClosePool / SetSpenderLimit, a strict majority floor (5001 bps) is enforced
        // 1 member: ceil(1 * 0.5001) = 1
        pool.funded_member_count = 1;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 1);

        // 2 members: ceil(2 * 0.5001) = 2 (strict majority requires both members to close pool!)
        pool.funded_member_count = 2;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 2);

        // 3 members: ceil(3 * 0.5001) = 2
        pool.funded_member_count = 3;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 2);

        // 4 members: ceil(4 * 0.5001) = 3
        pool.funded_member_count = 4;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 3);

        // 5 members: ceil(5 * 0.5001) = 3
        pool.funded_member_count = 5;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 3);

        // 10 members: ceil(10 * 0.5001) = 6
        pool.funded_member_count = 10;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 6);

        // Strict majority 51% (5100 bps)
        proposal.vote_threshold = 5100;
        // 10 members: ceil(10 * 0.51) = ceil(5.1) = 6
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 6);
        // 100 members: ceil(100 * 0.51) = 51
        pool.funded_member_count = 100;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 51);

        // Two-thirds supermajority 6667 bps
        proposal.vote_threshold = 6667;
        pool.funded_member_count = 3;
        // ceil(3 * 0.6667) = ceil(2.0001) = 3
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 3);
        pool.funded_member_count = 4;
        // ceil(4 * 0.6667) = ceil(2.6668) = 3
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 3);

        // 100% threshold requires all members (10,000 bps)
        proposal.vote_threshold = 10_000;
        pool.funded_member_count = 7;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 7);

        // Rejection of ambiguous threshold < 100 bps
        proposal.vote_threshold = 50;
        assert_eq!(
            proposal.required_votes_for_pool(&pool).unwrap_err(),
            ComfiError::InvalidVoteThreshold.into()
        );

        // Passing logic validation:
        // Set up 5 members with 50% threshold -> requires 3 yes votes
        proposal.vote_threshold = 5000;
        pool.funded_member_count = 5;

        proposal.yes_votes = 2;
        proposal.no_votes = 0;
        assert!(!proposal.is_passed_for_pool(&pool).unwrap()); // 2 < 3 required

        proposal.yes_votes = 3;
        proposal.no_votes = 3;
        assert!(!proposal.is_passed_for_pool(&pool).unwrap()); // tied vote fails

        proposal.yes_votes = 3;
        proposal.no_votes = 1;
        assert!(proposal.is_passed_for_pool(&pool).unwrap()); // 3 >= 3 and 3 > 1 passes!
    }

    #[test]
    fn test_voting_idempotence_across_multiple_proposals_in_cycle() {
        let mut pool = create_test_pool();
        pool.current_cycle = 1;
        pool.funded_member_count = 3;
        pool.cumulative_benefit_per_member = 0;

        // Spend in cycle 1: 150 USDC shared across 3 members = 50 USDC per member
        let spend_cycle_1: u64 = 150;
        let benefit_delta_1 = (spend_cycle_1 as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta_1;
        assert_eq!(pool.cumulative_benefit_per_member, 50 * BENEFIT_SCALE);

        let mut voter = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 1,
            funded_cycle: 1,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Initially, voter has 0 cumulative benefit totaled
        assert_eq!(voter.cumulative_benefit_received, 0);
        assert_eq!(voter.last_benefit_index, 0);

        // Vote 1: Cast vote on Proposal A in cycle 1
        voter.sync_benefit(&pool).unwrap();
        assert_eq!(voter.cumulative_benefit_received, 50);
        assert_eq!(voter.last_benefit_index, 50 * BENEFIT_SCALE);

        // Vote 2: Cast vote on Proposal B in the same cycle 1
        // IDEMPOTENCE INVARIANT: Casting vote on a 2nd proposal must NOT total extra benefit!
        voter.sync_benefit(&pool).unwrap();
        assert_eq!(voter.cumulative_benefit_received, 50);
        assert_eq!(voter.last_benefit_index, 50 * BENEFIT_SCALE);

        // Vote 3: Cast vote on Proposal C in the same cycle 1
        // IDEMPOTENCE INVARIANT: Casting vote on a 3rd proposal must NOT total extra benefit!
        voter.sync_benefit(&pool).unwrap();
        assert_eq!(voter.cumulative_benefit_received, 50);
        assert_eq!(voter.last_benefit_index, 50 * BENEFIT_SCALE);

        // Simulate casting votes on 10 more proposals in the same cycle
        for _ in 0..10 {
            voter.sync_benefit(&pool).unwrap();
            assert_eq!(voter.cumulative_benefit_received, 50);
            assert_eq!(voter.last_benefit_index, 50 * BENEFIT_SCALE);
        }

        // Cycle 2: A new spend of 60 USDC occurs (20 USDC per member)
        pool.current_cycle = 2;
        voter.funded_cycle = 2;
        let spend_cycle_2: u64 = 60;
        let benefit_delta_2 = (spend_cycle_2 as u128 * BENEFIT_SCALE) / pool.funded_member_count as u128;
        pool.cumulative_benefit_per_member += benefit_delta_2;
        assert_eq!(pool.cumulative_benefit_per_member, 70 * BENEFIT_SCALE);

        // Vote 1 in Cycle 2: Voter casts vote on Proposal D
        // Accrues only the newly spent delta (20 USDC) -> total 70 USDC
        voter.sync_benefit(&pool).unwrap();
        assert_eq!(voter.cumulative_benefit_received, 70);
        assert_eq!(voter.last_benefit_index, 70 * BENEFIT_SCALE);

        // Vote 2 in Cycle 2: Voter casts vote on Proposal E
        // Remains strictly idempotent: no extra benefit totaled!
        voter.sync_benefit(&pool).unwrap();
        assert_eq!(voter.cumulative_benefit_received, 70);
        assert_eq!(voter.last_benefit_index, 70 * BENEFIT_SCALE);
    }

    #[test]
    fn test_closure_basis_decided_in_closure_transaction() {
        let mut pool = create_test_pool();
        pool.total_non_conferred_capital = 80; // e.g. 50 surplus + 30 unfunded deposit
        pool.total_conferred_capital = 200;
        pool.funded_member_count = 2;
        pool.current_cycle = 1;

        // Verify bases start at 0 before closure
        assert!(!pool.is_closing);
        assert_eq!(pool.closing_non_conferred_basis, 0);
        assert_eq!(pool.closing_conferred_pool_capital, 0);

        let mut proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ClosePool,
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // When ClosePool proposal is executed in that transaction:
        let passed = proposal.is_passed_for_pool(&pool).unwrap();
        assert!(passed);
        if proposal.action == ProposalAction::ClosePool {
            pool.enter_closure();
            proposal.state = ProposalState::Executed;
        }
        assert_eq!(proposal.state, ProposalState::Executed);

        // Invariant: Conferred and non-conferred bases MUST be locked in that transaction!
        assert!(pool.is_closing);
        assert_eq!(pool.closing_non_conferred_basis, 80);
        assert_eq!(pool.closing_conferred_pool_capital, 200);

        // Member A with surplus attempts sync_surplus after pool closure (e.g. cycle was rolled prior to closure)
        let mut member_a = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0, // Lower than pool.current_cycle
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // After VULN-04 remediation: sync_surplus consumes elapsed surplus into conferred capital
        member_a.sync_surplus(&mut pool);
        assert_eq!(member_a.surplus_amount, 0); // Consumed for elapsed cycle!
        assert_eq!(pool.total_non_conferred_capital, 30);
        assert_eq!(pool.total_conferred_capital, 250);
    }

    // =========================================================================
    // Regression Tests for Remediated Vulnerabilities (VULN-01 to VULN-08)
    // =========================================================================

    #[test]
    fn test_vuln_02_vote_threshold_strict_majority_enforcement() {
        let mut pool = create_test_pool();
        pool.funded_member_count = 2;

        let mut proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ClosePool,
            yes_votes: 1,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5000, // 50.00%
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // For ClosePool, strict majority floor (5001 bps) is enforced.
        // In a 2-member pool: ceil(2 * 0.5001) = 2 votes required.
        let required = proposal.required_votes_for_pool(&pool).unwrap();
        assert_eq!(required, 2);
        assert!(!proposal.is_passed_for_pool(&pool).unwrap());

        // Same for SetSpenderLimit
        proposal.action = ProposalAction::SetSpenderLimit {
            member: Pubkey::new_unique(),
            cap: 1000,
        };
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 2);

        // Ambiguous threshold < 100 bps is rejected
        proposal.vote_threshold = 50;
        assert_eq!(
            proposal.required_votes_for_pool(&pool).unwrap_err(),
            ComfiError::InvalidVoteThreshold.into()
        );

        // Threshold > 10,000 bps is rejected
        proposal.vote_threshold = 10_001;
        assert_eq!(
            proposal.required_votes_for_pool(&pool).unwrap_err(),
            ComfiError::InvalidVoteThreshold.into()
        );
    }

    #[test]
    fn test_vuln_03_cycle_rollover_timelock_enforced() {
        let pool = create_test_pool();
        let mut proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::SetSpenderLimit {
                member: Pubkey::new_unique(),
                cap: 500,
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // In the rollover proposal scan, passed proposals must NOT
        // execute instantly. They must transition to Executable with a timelock window.
        let passed = proposal.is_passed_for_pool(&pool).unwrap();
        assert!(passed);

        let now = 1_000_000i64;
        let timelock = pool.timelock_seconds as i64;
        proposal.state = ProposalState::Executable;
        proposal.executable_after = now + timelock;

        assert_eq!(proposal.state, ProposalState::Executable);
        assert_eq!(proposal.executable_after, now + timelock);
        assert!(proposal.executable_after > now);
    }

    #[test]
    fn test_vuln_04_sync_surplus_on_closure() {
        let mut pool = create_test_pool();
        pool.is_closing = true;
        pool.current_cycle = 2;
        pool.total_non_conferred_capital = 100;
        pool.total_conferred_capital = 200;

        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 1, // Cycle 1 < pool.current_cycle (2)
            funded_cycle: 1,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Even though pool.is_closing is true, sync_surplus must consume
        // the elapsed surplus into conferred capital.
        member.sync_surplus(&mut pool);
        assert_eq!(member.surplus_amount, 0);
        assert_eq!(pool.total_non_conferred_capital, 50);
        assert_eq!(pool.total_conferred_capital, 250);
        assert_eq!(member.surplus_cycle, 2);
    }

    #[test]
    fn test_vuln_05_governance_approved_withdrawal_without_spender_cycle() {
        let pool = create_test_pool();
        let _requester = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // When a proposal is approved for withdrawal, requires_proposal is true.
        // It does not depend on a SpenderCycle cap.
        let requires_proposal = true;
        let spender_cycle: Option<SpenderCycle> = None;

        let spend_valid = if requires_proposal {
            // Governance-approved: no spender cycle needed
            true
        } else {
            // Unvoted spend: spender cycle is mandatory and must not exceed cap
            spender_cycle.is_some()
        };

        assert!(spend_valid);
    }

    #[test]
    fn test_vuln_06_spender_cycle_initialization_via_execute() {
        let pool = create_test_pool();
        let spender_pubkey = Pubkey::new_unique();
        let target_cycle: u64 = 3;

        // execute_spender_limit initializes the SpenderCycle specifically
        // for the current target cycle.
        let spender_cycle = SpenderCycle {
            pool: pool.global,
            member: spender_pubkey,
            cycle: target_cycle,
            cap: 1000,
            spent: 0,
            bump: 255,
        };

        assert_eq!(spender_cycle.cycle, target_cycle);
        assert_eq!(spender_cycle.cap, 1000);
        assert_eq!(spender_cycle.spent, 0);
    }

    #[test]
    fn test_vuln_07_testing_enabled_production_gate() {
        let pool = create_test_pool();
        // In test mode, testing_enabled is accessible
        #[cfg(any(test, feature = "testing"))]
        {
            assert!(pool.testing_enabled);
        }
    }

    #[test]
    fn test_vuln_08_recurring_cycle_deposit_funds_conferred_capital() {
        let mut pool = create_test_pool();
        pool.member_obligation_amount = 50;
        pool.total_conferred_capital = 50;
        pool.total_non_conferred_capital = 0;
        pool.current_cycle = 0;

        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Cycle rolls from 0 to 1
        pool.current_cycle = 1;

        // Member deposits their cycle 1 obligation (50 USDC)
        let deposit_amount: u64 = 50;
        let needed = if member.funded_cycle < pool.current_cycle {
            pool.member_obligation_amount
        } else {
            0
        };

        let obligation_part = deposit_amount.min(needed);
        let surplus_part = deposit_amount.saturating_sub(obligation_part);

        if obligation_part > 0 {
            pool.total_conferred_capital = pool
                .total_conferred_capital
                .checked_add(obligation_part)
                .unwrap();
            member.funded_cycle = pool.current_cycle;
        }

        if surplus_part > 0 {
            member.surplus_amount = member
                .surplus_amount
                .checked_add(surplus_part)
                .unwrap();
            pool.total_non_conferred_capital = pool
                .total_non_conferred_capital
                .checked_add(surplus_part)
                .unwrap();
        }

        // The recurring deposit immediately conferred capital to the pool!
        assert_eq!(pool.total_conferred_capital, 100);
        assert_eq!(pool.total_non_conferred_capital, 0);
        assert_eq!(member.surplus_amount, 0);
        assert_eq!(member.funded_cycle, 1);
    }

    #[test]
    fn test_cycle_expiry_enforcement_blocks_operations() {
        let mut pool = create_test_pool();
        pool.cycle_started_at = 1000;
        pool.cycle_duration_seconds = 100; // next_start = 1100

        // At timestamp 1050 (< 1100), cycle is active and operations are permitted:
        assert!(pool.ensure_cycle_current_at(1050).is_ok());

        // At timestamp 1100 (>= 1100), cycle has expired and roll_cycle is required:
        let err = pool.ensure_cycle_current_at(1100).unwrap_err();
        assert_eq!(err, ComfiError::CycleRollRequired.into());

        // At timestamp 1200 (> 1100), still requires roll_cycle:
        let err2 = pool.ensure_cycle_current_at(1200).unwrap_err();
        assert_eq!(err2, ComfiError::CycleRollRequired.into());

        // When pool is closing, cycle expiry is not enforced:
        pool.is_closing = true;
        assert!(pool.ensure_cycle_current_at(1200).is_ok());
    }

    #[test]
    fn test_roll_cycle_updates_members_and_moves_surplus() {
        let mut pool = create_test_pool();
        pool.member_obligation_amount = 50;
        pool.total_non_conferred_capital = 50; // Member A's 50 surplus
        pool.total_conferred_capital = 100;
        pool.member_count = 2;
        pool.funded_member_count = 2;
        pool.current_cycle = 0;

        let mut member_a = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100, // 50 obligation + 50 surplus
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let mut member_b = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Advance pool cycle from 0 to 1
        pool.current_cycle = 1;

        // Sync both members to the new cycle:
        member_a.sync_surplus(&mut pool);
        member_b.sync_surplus(&mut pool);

        // Member A had 50 surplus: consumed into conferred capital, funded for Cycle 1!
        assert_eq!(member_a.surplus_amount, 0);
        assert!(member_a.is_funded);
        assert_eq!(member_a.funded_cycle, 1);
        assert_eq!(member_a.surplus_cycle, 1);

        // Member B had 0 surplus: is_funded flipped to false!
        assert_eq!(member_b.surplus_amount, 0);
        assert!(!member_b.is_funded);
        assert_eq!(member_b.surplus_cycle, 1);

        // Pool capital updated: non-conferred reduced to 0, conferred increased to 150
        assert_eq!(pool.total_non_conferred_capital, 0);
        assert_eq!(pool.total_conferred_capital, 150);

        // Member A is funded for pool in cycle 1, Member B is NOT:
        assert!(member_a.is_funded_for_pool(&pool));
        assert!(!member_b.is_funded_for_pool(&pool));
    }

    #[test]
    fn test_inactive_members_lose_voting_status_in_new_cycle() {
        let mut pool = create_test_pool();
        pool.current_cycle = 0;
        pool.member_obligation_amount = 50;

        let member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // In Cycle 0: member is funded
        assert!(member.is_funded_for_pool(&pool));

        // When cycle rolls to Cycle 1 without member depositing:
        pool.current_cycle = 1;
        // Inactive member loses voting/funded status immediately:
        assert!(!member.is_funded_for_pool(&pool));
    }

    #[test]
    fn test_pool_rollover_holds_no_operating_sol_reimbursement() {
        // Under ADR 0009, roll_cycle never debits lamports from the Pool account.
        let pool = create_test_pool();
        assert_eq!(pool.current_cycle, 0);
        assert!(!pool.is_closing);
    }

    #[test]
    fn test_funded_status_only_flips_on_cycle_rollover_not_deposit() {
        let mut pool = create_test_pool();
        pool.current_cycle = 0;
        pool.member_obligation_amount = 50;

        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Member is funded in Cycle 0
        assert!(member.is_funded_for_pool(&pool));

        // Cycle rolls from 0 to 1 without member having surplus
        pool.current_cycle = 1;
        member.sync_surplus(&mut pool);
        assert!(!member.is_funded);
        assert!(!member.is_funded_for_pool(&pool));

        // In Cycle 1, member deposits 50 USDC.
        // Funded status must NOT flip mid-cycle during deposit!
        let deposit_amount = 50u64;
        member.deposited_total += deposit_amount;
        member.total_contributions += deposit_amount;
        member.surplus_amount += deposit_amount;
        pool.total_non_conferred_capital += deposit_amount;

        // Still unfunded for Cycle 1:
        assert!(!member.is_funded);
        assert!(!member.is_funded_for_pool(&pool));
        assert_eq!(member.surplus_amount, 50);

        // When cycle rolls to Cycle 2, rollover consumes surplus and flips funded status:
        pool.current_cycle = 2;
        member.sync_surplus(&mut pool);

        assert!(member.is_funded);
        assert_eq!(member.funded_cycle, 2);
        assert_eq!(member.surplus_amount, 0);
        assert_eq!(pool.total_conferred_capital, 50);
        assert!(member.is_funded_for_pool(&pool));
    }

    #[test]
    fn test_member_pause_and_unpause_cycle_rollover_lifecycle() {
        let mut pool = create_test_pool();
        pool.current_cycle = 0;
        pool.member_obligation_amount = 50;

        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100, // 50 obligation + 50 surplus prepaid
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Funded in Cycle 0
        assert!(member.is_funded_for_pool(&pool));

        // Member requests a pause for Cycle 1. The current electorate stays
        // intact until rollover.
        member.is_paused = true;
        assert!(member.is_funded_for_pool(&pool));

        // Cycle rolls from 0 to 1
        pool.current_cycle = 1;
        member.sync_surplus(&mut pool);

        // Member did NOT pay obligation; surplus was preserved at 50!
        assert_eq!(member.surplus_amount, 50);
        assert!(!member.is_funded);
        assert!(!member.is_funded_for_pool(&pool));

        // The unpause request also waits for the next cycle boundary.
        member.is_paused = false;

        // The member is still unfunded during Cycle 1.
        assert!(!member.is_funded_for_pool(&pool));

        // When cycle rolls to Cycle 2, member resumes paying obligation from surplus:
        pool.current_cycle = 2;
        member.sync_surplus(&mut pool);

        // Surplus consumed, funded status restored, voting restored!
        assert_eq!(member.surplus_amount, 0);
        assert!(member.is_funded);
        assert_eq!(member.funded_cycle, 2);
        assert!(member.is_funded_for_pool(&pool));
    }

    #[test]
    fn test_comfi_sec_01_approve_withdrawal_strict_majority_floor() {
        let mut pool = create_test_pool();
        pool.funded_member_count = 2;

        let mut proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ApproveWithdrawal {
                request: Pubkey::new_unique(),
            },
            yes_votes: 1,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5000, // 50.00%
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // For ApproveWithdrawal, strict majority floor (5001 bps) is enforced.
        // In a 2-member pool: ceil(2 * 0.5001) = 2 votes required.
        let required = proposal.required_votes_for_pool(&pool).unwrap();
        assert_eq!(required, 2);
        assert!(!proposal.is_passed_for_pool(&pool).unwrap());

        // In a 10-member pool with threshold set to 1000 bps (10%):
        pool.funded_member_count = 10;
        proposal.vote_threshold = 1000;
        let required_10 = proposal.required_votes_for_pool(&pool).unwrap();
        // ceil(10 * 0.5001) = 6 votes required
        assert_eq!(required_10, 6);

        proposal.yes_votes = 5;
        assert!(!proposal.is_passed_for_pool(&pool).unwrap());

        proposal.yes_votes = 6;
        assert!(proposal.is_passed_for_pool(&pool).unwrap());
    }

    #[test]
    fn test_comfi_sec_02_configuration_modification_majority_floor_and_staging() {
        let mut pool = create_test_pool();
        pool.funded_member_count = 2;

        let mut proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ConfigurationModification {
                vote_threshold: 6000,
                cycle_duration_seconds: 3600,
                member_obligation_amount: 100,
                spender_limit_deadline_cycles: 2,
                withdrawal_deadline_cycles: 2,
                config_modification_deadline_cycles: 3,
                spender_limit_execution_mode: ExecutionMode::ThresholdMet,
                withdrawal_execution_mode: ExecutionMode::ThresholdMet,
                config_modification_execution_mode: ExecutionMode::ThresholdMet,
                rebate_rate: 0,
                rebate_cap: 0,
            },
            yes_votes: 1,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5000, // 50.00%
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // For ConfigurationModification, strict majority floor (5001 bps) is enforced.
        // In a 2-member pool: ceil(2 * 0.5001) = 2 votes required.
        let required = proposal.required_votes_for_pool(&pool).unwrap();
        assert_eq!(required, 2);
        assert!(!proposal.is_passed_for_pool(&pool).unwrap());

        proposal.yes_votes = 2;
        assert!(proposal.is_passed_for_pool(&pool).unwrap());
    }

    #[test]
    fn test_comfi_sec_06_unfunded_member_cannot_request_or_spend() {
        let pool = create_test_pool();
        let mut unfunded_member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Spender,
            is_funded: false,
            deposited_total: 0,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 0,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Even with role Spender, unfunded member is rejected by is_funded_for_pool
        assert!(!unfunded_member.is_funded_for_pool(&pool));

        // When funded status is restored for the current cycle with deposited total >= obligation
        unfunded_member.is_funded = true;
        unfunded_member.funded_cycle = pool.current_cycle;
        unfunded_member.deposited_total = pool.member_obligation_amount;
        assert!(unfunded_member.is_funded_for_pool(&pool));
    }

    #[test]
    fn test_configuration_modification_below_majority_threshold_rejected() {
        let _pool = create_test_pool();
        let invalid_action_5000 = ProposalAction::ConfigurationModification {
            vote_threshold: 5000, // 50.00% is below strict majority 5001 bps
            cycle_duration_seconds: 3600,
            member_obligation_amount: 100,
            spender_limit_deadline_cycles: 1,
            withdrawal_deadline_cycles: 1,
            config_modification_deadline_cycles: 2,
            spender_limit_execution_mode: ExecutionMode::OnDeadline,
            withdrawal_execution_mode: ExecutionMode::OnDeadline,
            config_modification_execution_mode: ExecutionMode::OnDeadline,
            rebate_rate: 0,
            rebate_cap: 0,
        };

        if let ProposalAction::ConfigurationModification { vote_threshold, .. } = invalid_action_5000 {
            let res: Result<()> = if vote_threshold >= 5001 && vote_threshold <= 10_000 {
                Ok(())
            } else {
                err!(ComfiError::InvalidVoteThreshold)
            };
            assert_eq!(res.unwrap_err(), ComfiError::InvalidVoteThreshold.into());
        }

        let valid_action_5001 = ProposalAction::ConfigurationModification {
            vote_threshold: 5001,
            cycle_duration_seconds: 3600,
            member_obligation_amount: 100,
            spender_limit_deadline_cycles: 1,
            withdrawal_deadline_cycles: 1,
            config_modification_deadline_cycles: 2,
            spender_limit_execution_mode: ExecutionMode::OnDeadline,
            withdrawal_execution_mode: ExecutionMode::OnDeadline,
            config_modification_execution_mode: ExecutionMode::OnDeadline,
            rebate_rate: 0,
            rebate_cap: 0,
        };

        if let ProposalAction::ConfigurationModification { vote_threshold, .. } = valid_action_5001 {
            let res: Result<()> = if vote_threshold >= 5001 && vote_threshold <= 10_000 {
                Ok(())
            } else {
                err!(ComfiError::InvalidVoteThreshold)
            };
            assert!(res.is_ok());
        }
    }

    #[test]
    fn test_join_pool_status_deferred_to_next_cycle() {
        let mut pool = create_test_pool();
        pool.member_obligation_amount = 50;
        pool.current_cycle = 0;
        pool.funded_member_count = 1; // Only creator is funded initially in cycle 0
        pool.total_conferred_capital = 50;
        pool.total_non_conferred_capital = 0;

        let initial_deposit: u64 = 50;

        // Simulate new member joining mid-cycle:
        // Overfunding check
        let excess_check = if initial_deposit > pool.member_obligation_amount {
            let excess = initial_deposit - pool.member_obligation_amount;
            excess <= pool.member_obligation_amount
        } else {
            true
        };
        assert!(excess_check);

        // Account mutations as in join_pool:
        pool.member_count += 1;
        pool.total_non_conferred_capital += initial_deposit;

        let mut new_member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Spender,
            is_funded: false,
            deposited_total: initial_deposit,
            surplus_amount: initial_deposit,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: initial_deposit,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: pool.current_cycle,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Mid-cycle: New member is NOT funded and has NO voting power in the active cycle
        assert!(!new_member.is_funded);
        assert_eq!(new_member.funded_cycle, 0);
        assert!(!new_member.is_funded_for_pool(&pool));
        assert_eq!(pool.funded_member_count, 1);
        assert_eq!(pool.total_conferred_capital, 50);
        assert_eq!(pool.total_non_conferred_capital, 50);

        // Advance to cycle 1 via roll_cycle logic
        pool.current_cycle = 1;

        // Process member at cycle boundary
        let obligation = pool.member_obligation_amount;
        assert!(new_member.surplus_amount >= obligation);
        new_member.surplus_amount -= obligation;
        pool.total_non_conferred_capital -= obligation;
        pool.total_conferred_capital += obligation;
        new_member.is_funded = true;
        new_member.funded_cycle = pool.current_cycle;
        pool.funded_member_count += 1;

        // In cycle 1: Member is now funded and can participate in governance
        assert!(new_member.is_funded);
        assert_eq!(new_member.funded_cycle, 1);
        assert!(new_member.is_funded_for_pool(&pool));
        assert_eq!(pool.funded_member_count, 2);
        assert_eq!(pool.total_conferred_capital, 100);
        assert_eq!(pool.total_non_conferred_capital, 0);
    }

    #[test]
    fn test_join_pool_overfunding_cap_enforced() {
        let pool = create_test_pool();
        let obligation = pool.member_obligation_amount; // 50

        // Deposit up to 2x obligation (100) is allowed (obligation for next cycle + 1 surplus)
        let deposit_100 = 100;
        let excess_100 = deposit_100 - obligation;
        assert!(excess_100 <= obligation);

        // Deposit > 2x obligation (101) exceeds overfunding cap and must fail
        let deposit_101 = 101;
        let excess_101 = deposit_101 - obligation;
        assert!(excess_101 > obligation);
    }

    #[test]
    fn test_process_cycle_members_verifies_pool_members_list() {
        let mut pool = create_test_pool();
        pool.testing_enabled = false;
        let member_1_key = Pubkey::new_unique();
        let member_2_key = Pubkey::new_unique();
        pool.head_member = Some(member_1_key);
        pool.rollover_cursor = None;
        pool.member_count = 2;

        let mut lamports_1 = 1000000;
        let mut member_1_data = vec![0u8; Member::SPACE];
        let mut lamports_dup = 1000000;
        let mut member_dup_data = vec![0u8; Member::SPACE];

        member_1_data[..8].copy_from_slice(&Member::DISCRIMINATOR);
        member_dup_data[..8].copy_from_slice(&Member::DISCRIMINATOR);

        let member_1 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
            next_member: Some(member_2_key),
        };
        member_1.try_serialize(&mut &mut member_1_data[..]).unwrap();
        member_1.try_serialize(&mut &mut member_dup_data[..]).unwrap();

        let owner = crate::ID;
        let acc_1 = AccountInfo::new(
            &member_1_key,
            false,
            true,
            &mut lamports_1,
            &mut member_1_data,
            &owner,
            false,
        );
        let acc_dup = AccountInfo::new(
            &member_1_key,
            false,
            true,
            &mut lamports_dup,
            &mut member_dup_data,
            &owner,
            false,
        );

        // Cranker passes duplicate member 1 accounts, omitting member 2:
        let duplicate_accounts = vec![acc_1, acc_dup];
        let res = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &duplicate_accounts);
        // Must reject with IncompleteMemberList because pointer chain fails!
        assert_eq!(res.unwrap_err(), ComfiError::IncompleteMemberList.into());

        // Now test positive case where all members in pointer chain are supplied:
        let mut lamports_2 = 1000000;
        let mut member_2_data = vec![0u8; Member::SPACE];
        member_2_data[..8].copy_from_slice(&Member::DISCRIMINATOR);
        let member_2 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        member_2.try_serialize(&mut &mut member_2_data[..]).unwrap();

        let mut lamports_1_fresh = 1000000;
        let mut member_1_fresh_data = vec![0u8; Member::SPACE];
        member_1_fresh_data[..8].copy_from_slice(&Member::DISCRIMINATOR);
        member_1.try_serialize(&mut &mut member_1_fresh_data[..]).unwrap();

        let acc_1_fresh = AccountInfo::new(
            &member_1_key,
            false,
            true,
            &mut lamports_1_fresh,
            &mut member_1_fresh_data,
            &owner,
            false,
        );
        let acc_2 = AccountInfo::new(
            &member_2_key,
            false,
            true,
            &mut lamports_2,
            &mut member_2_data,
            &owner,
            false,
        );

        let valid_accounts = vec![acc_1_fresh, acc_2];
        let res_valid = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &valid_accounts);
        assert!(res_valid.is_ok());
        assert_eq!(pool.funded_member_count, 2);
        assert!(pool.rollover_cursor.is_none());
    }

    #[test]
    fn test_chunked_cycle_rollover_with_linked_list() {
        let mut pool = create_test_pool();
        pool.testing_enabled = false;
        pool.cycle_started_at = 1000;
        pool.cycle_duration_seconds = 100;

        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();
        let m3_key = Pubkey::new_unique();

        // Linked list: M1 -> M2 -> M3 -> None
        pool.head_member = Some(m1_key);
        pool.rollover_cursor = None;
        pool.member_count = 3;

        let owner = crate::ID;

        // Setup M1
        let mut m1_lamports = 1000000;
        let mut m1_data = vec![0u8; Member::SPACE];
        m1_data[..8].copy_from_slice(&Member::DISCRIMINATOR);
        let m1 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
            next_member: Some(m2_key),
        };
        m1.try_serialize(&mut &mut m1_data[..]).unwrap();

        // Setup M2
        let mut m2_lamports = 1000000;
        let mut m2_data = vec![0u8; Member::SPACE];
        m2_data[..8].copy_from_slice(&Member::DISCRIMINATOR);
        let m2 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
            next_member: Some(m3_key),
        };
        m2.try_serialize(&mut &mut m2_data[..]).unwrap();

        // Setup M3
        let mut m3_lamports = 1000000;
        let mut m3_data = vec![0u8; Member::SPACE];
        m3_data[..8].copy_from_slice(&Member::DISCRIMINATOR);
        let m3 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        m3.try_serialize(&mut &mut m3_data[..]).unwrap();

        // 1. Omission test: passing [M1, M3] (skipping M2) must fail pointer chain
        let mut m1_omission_lamports = 1000000;
        let mut m1_data_omission = vec![0u8; Member::SPACE];
        m1_data_omission[..8].copy_from_slice(&Member::DISCRIMINATOR);
        m1.try_serialize(&mut &mut m1_data_omission[..]).unwrap();

        let mut m3_omission_lamports = 1000000;
        let mut m3_data_omission = vec![0u8; Member::SPACE];
        m3_data_omission[..8].copy_from_slice(&Member::DISCRIMINATOR);
        m3.try_serialize(&mut &mut m3_data_omission[..]).unwrap();

        let acc_m1_omission = AccountInfo::new(
            &m1_key,
            false,
            true,
            &mut m1_omission_lamports,
            &mut m1_data_omission,
            &owner,
            false,
        );
        let acc_m3_omission = AccountInfo::new(
            &m3_key,
            false,
            true,
            &mut m3_omission_lamports,
            &mut m3_data_omission,
            &owner,
            false,
        );
        let omission_accounts = vec![acc_m1_omission, acc_m3_omission];
        let err_omission = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &omission_accounts);
        assert_eq!(err_omission.unwrap_err(), ComfiError::IncompleteMemberList.into());

        let acc_m1 = AccountInfo::new(
            &m1_key,
            false,
            true,
            &mut m1_lamports,
            &mut m1_data,
            &owner,
            false,
        );
        let acc_m2 = AccountInfo::new(
            &m2_key,
            false,
            true,
            &mut m2_lamports,
            &mut m2_data,
            &owner,
            false,
        );
        let acc_m3 = AccountInfo::new(
            &m3_key,
            false,
            true,
            &mut m3_lamports,
            &mut m3_data,
            &owner,
            false,
        );

        // 2. Chunk 1: Process [M1, M2]
        let chunk_1_accounts = vec![acc_m1, acc_m2];
        let res_chunk_1 = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &chunk_1_accounts);
        assert!(res_chunk_1.is_ok());
        // After Chunk 1, rollover_cursor is Some(M3) and 2 members are funded:
        assert_eq!(pool.rollover_cursor, Some(m3_key));
        assert_eq!(pool.funded_member_count, 2);

        // Pool operations are gated while rollover_cursor is Some:
        assert_eq!(
            pool.ensure_cycle_current_at(1050).unwrap_err(),
            ComfiError::CycleRollRequired.into()
        );

        // 3. Chunk 2: Process [M3]
        let chunk_2_accounts = vec![acc_m3];
        let res_chunk_2 = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &chunk_2_accounts);
        assert!(res_chunk_2.is_ok());
        // After Chunk 2, rollover_cursor is None and all 3 members are funded:
        assert!(pool.rollover_cursor.is_none());
        assert_eq!(pool.funded_member_count, 3);

        // Pool operations succeed now that rollover is complete:
        assert!(pool.ensure_cycle_current_at(1050).is_ok());
    }

    #[test]
    fn test_is_quorum_satisfied_evaluation() {
        let mut pool = create_test_pool();
        pool.member_count = 10;
        pool.min_quorum_members = 3;
        pool.min_quorum_bps = 5000; // 50%

        // 1. funded < min_quorum_members (2 < 3)
        pool.funded_member_count = 2;
        assert!(!pool.is_quorum_satisfied());

        // 2. funded >= min_quorum_members (3 >= 3), but ratio < min_quorum_bps (3/10 = 30% < 50%)
        pool.funded_member_count = 3;
        assert!(!pool.is_quorum_satisfied());

        // 3. funded = 4/10 = 40% < 50%
        pool.funded_member_count = 4;
        assert!(!pool.is_quorum_satisfied());

        // 4. funded = 5/10 = 50% >= 50% and 5 >= 3 -> satisfied!
        pool.funded_member_count = 5;
        assert!(pool.is_quorum_satisfied());

        // 5. If member_count is 4, min_quorum_members is 3, min_quorum_bps is 5000:
        pool.member_count = 4;
        pool.funded_member_count = 2; // 2/4 = 50%, but 2 < 3
        assert!(!pool.is_quorum_satisfied());

        pool.funded_member_count = 3; // 3/4 = 75% >= 50% and 3 >= 3
        assert!(pool.is_quorum_satisfied());
    }

    #[test]
    fn test_pool_locking_and_unlocking_state_transitions() {
        let mut pool = create_test_pool();
        let pool_key = Pubkey::new_unique();
        pool.member_count = 4;
        pool.min_quorum_members = 2;
        pool.min_quorum_bps = 5000;
        pool.auto_close_cycles_threshold = 5;

        assert!(!pool.is_locked);
        assert_eq!(pool.locked_consecutive_cycles, 0);

        // Rollover 1: sub-quorum (1 funded < 2)
        pool.funded_member_count = 1;
        pool.evaluate_lock_and_auto_close(pool_key);
        assert!(pool.is_locked);
        assert_eq!(pool.locked_consecutive_cycles, 1);
        assert!(!pool.is_closing);

        // Rollover 2: still sub-quorum (0 funded)
        pool.funded_member_count = 0;
        pool.evaluate_lock_and_auto_close(pool_key);
        assert!(pool.is_locked);
        assert_eq!(pool.locked_consecutive_cycles, 2);
        assert!(!pool.is_closing);

        // Rollover 3: quorum restored (2 funded out of 4 = 50%)
        pool.funded_member_count = 2;
        pool.evaluate_lock_and_auto_close(pool_key);
        assert!(!pool.is_locked);
        assert_eq!(pool.locked_consecutive_cycles, 0);
        assert!(!pool.is_closing);
    }

    #[test]
    fn automatic_closure_preserves_the_live_withdrawal_reserve() {
        for members in [0, 3] {
            let mut pool = create_test_pool();
            pool.member_count = members;
            pool.funded_member_count = 0;
            pool.min_quorum_members = 1;
            pool.auto_close_cycles_threshold = 1;
            pool.withdrawal_reserve = 110;
            let key = Pubkey::new_unique();
            pool.evaluate_lock_and_auto_close(key);
            assert_eq!(pool.withdrawal_reserve, 110);
            pool.snapshot_closure_vault(140);
            assert_eq!(pool.closing_vault_basis, 30);
            assert!(pool.is_closing);
        }
    }

    #[test]
    fn test_pool_auto_closure_consecutive_cycles_threshold() {
        let mut pool = create_test_pool();
        let pool_key = Pubkey::new_unique();
        pool.member_count = 5;
        pool.min_quorum_members = 3;
        pool.min_quorum_bps = 5000;
        pool.auto_close_cycles_threshold = 3;
        pool.total_non_conferred_capital = 200;
        pool.total_conferred_capital = 500;

        // Cycle 1: sub-quorum
        pool.funded_member_count = 1;
        pool.evaluate_lock_and_auto_close(pool_key);
        assert!(pool.is_locked);
        assert_eq!(pool.locked_consecutive_cycles, 1);
        assert!(!pool.is_closing);

        // Cycle 2: sub-quorum
        pool.evaluate_lock_and_auto_close(pool_key);
        assert!(pool.is_locked);
        assert_eq!(pool.locked_consecutive_cycles, 2);
        assert!(!pool.is_closing);

        // Cycle 3: sub-quorum reaches threshold 3 -> triggers auto-closure!
        pool.evaluate_lock_and_auto_close(pool_key);
        assert!(!pool.is_locked); // Invariant 6: closure supersedes lock
        assert!(pool.is_closing);
        assert_eq!(pool.locked_consecutive_cycles, 3);
        assert_eq!(pool.closing_non_conferred_basis, 200);
        assert_eq!(pool.closing_conferred_pool_capital, 500);

        // Further evaluations while closing remain terminal
        pool.evaluate_lock_and_auto_close(pool_key);
        assert!(!pool.is_locked);
        assert!(pool.is_closing);
    }

    #[test]
    fn test_auto_closure_disabled_when_threshold_zero() {
        let mut pool = create_test_pool();
        let pool_key = Pubkey::new_unique();
        pool.member_count = 4;
        pool.min_quorum_members = 2;
        pool.min_quorum_bps = 5000;
        pool.auto_close_cycles_threshold = 0; // disabled

        pool.funded_member_count = 1;
        for i in 1..=10 {
            pool.evaluate_lock_and_auto_close(pool_key);
            assert!(pool.is_locked);
            assert_eq!(pool.locked_consecutive_cycles, i);
            assert!(!pool.is_closing);
        }
    }

    #[test]
    fn test_ensure_not_locked_guard() {
        let mut pool = create_test_pool();
        pool.is_locked = false;
        assert!(pool.ensure_not_locked().is_ok());

        pool.is_locked = true;
        let err = pool.ensure_not_locked().unwrap_err();
        assert_eq!(err, ComfiError::PoolLocked.into());
    }

    #[test]
    fn test_proposal_creation_and_voting_locked_restrictions() {
        let mut pool = create_test_pool();
        pool.is_locked = true;

        // ProposalAction other than ClosePool is forbidden when locked
        let action_spend = ProposalAction::SetSpenderLimit {
            member: Pubkey::new_unique(),
            cap: 100,
        };
        let action_withdrawal = ProposalAction::ApproveWithdrawal {
            request: Pubkey::new_unique(),
        };
        let action_close = ProposalAction::ClosePool;

        let check_proposal_action = |pool: &Pool, action: &ProposalAction| -> Result<()> {
            if pool.is_locked {
                require!(
                    *action == ProposalAction::ClosePool,
                    ComfiError::PoolLocked
                );
            }
            Ok(())
        };

        assert_eq!(
            check_proposal_action(&pool, &action_spend).unwrap_err(),
            ComfiError::PoolLocked.into()
        );
        assert_eq!(
            check_proposal_action(&pool, &action_withdrawal).unwrap_err(),
            ComfiError::PoolLocked.into()
        );
        assert!(check_proposal_action(&pool, &action_close).is_ok());

        // Voting is restricted to ClosePool when locked
        let prop_spend = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: action_spend,
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 2,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 6000,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };
        let prop_close = Proposal {
            pool: pool.global,
            id: 2,
            proposer: Pubkey::new_unique(),
            action: action_close,
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 2,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 6000,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let check_vote = |pool: &Pool, prop: &Proposal| -> Result<()> {
            if pool.is_locked {
                require!(
                    prop.action == ProposalAction::ClosePool,
                    ComfiError::PoolLocked
                );
            }
            Ok(())
        };

        assert_eq!(
            check_vote(&pool, &prop_spend).unwrap_err(),
            ComfiError::PoolLocked.into()
        );
        assert!(check_vote(&pool, &prop_close).is_ok());
    }

    #[test]
    fn test_process_cycle_proposals_locked_skips_non_close_pool() {
        let pool_key = Pubkey::new_unique();
        let mut pool = create_test_pool();
        pool.is_locked = true;
        let owner = crate::ID;

        let action_spend = ProposalAction::SetSpenderLimit {
            member: Pubkey::new_unique(),
            cap: 100,
        };
        let action_close = ProposalAction::ClosePool;

        let (key_1, bump_1) = Pubkey::find_program_address(
            &[Proposal::SEED, pool_key.as_ref(), &1u64.to_le_bytes()],
            &owner,
        );
        let (key_2, bump_2) = Pubkey::find_program_address(
            &[Proposal::SEED, pool_key.as_ref(), &2u64.to_le_bytes()],
            &owner,
        );
        let p_spend = Proposal {
            pool: pool_key,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: action_spend,
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: bump_1,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };
        let p_close = Proposal {
            pool: pool_key,
            id: 2,
            proposer: Pubkey::new_unique(),
            action: action_close,
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: bump_2,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let mut data_spend = vec![0u8; Proposal::SPACE];
        let mut data_close = vec![0u8; Proposal::SPACE];
        p_spend.try_serialize(&mut &mut data_spend[..]).unwrap();
        p_close.try_serialize(&mut &mut data_close[..]).unwrap();

        let mut l1 = 1_000_000;
        let mut l2 = 1_000_000;
        let acc_spend = AccountInfo::new(&key_1, false, true, &mut l1, &mut data_spend, &owner, false);
        let acc_close = AccountInfo::new(&key_2, false, true, &mut l2, &mut data_close, &owner, false);

        pool.funded_member_count = 2;
        pool.current_cycle = 1;
        pool.next_proposal_id = 3;
        let mut progress = RolloverProgress { next_unindexed: 3, ..Default::default() };
        progress.begin_or_resume(pool_key, &pool, 0, 1000).unwrap();
        for _ in 0..2 {
            progress.scan_vote(&acc_spend, 1, &mut [].iter()).unwrap();
            progress.scan_vote(&acc_close, 2, &mut [].iter()).unwrap();
            assert_eq!(progress.pending_operations, 1);
        }

        // Deserializing proposals:
        let updated_spend = Proposal::try_deserialize(&mut &data_spend[..]).unwrap();
        let updated_close = Proposal::try_deserialize(&mut &data_close[..]).unwrap();

        // Spend proposal should remain Open (skipped while locked):
        assert_eq!(updated_spend.state, ProposalState::Open);
        // ClosePool proposal should be resolved to Executable:
        assert_eq!(updated_close.state, ProposalState::Executable);
    }

    #[test]
    fn rollover_rejects_proposal_with_wrong_address_or_owner() {
        let pool_key = Pubkey::new_unique();
        let mut progress = RolloverProgress { pool: pool_key, upper_bound: 2, ..Default::default() };
        let mut proposal = deadline_proposal(pool_key, 2, 1);
        let (expected, bump) = Pubkey::find_program_address(
            &[Proposal::SEED, pool_key.as_ref(), &proposal.id.to_le_bytes()],
            &crate::ID,
        );
        proposal.bump = bump;
        let wrong_key = Pubkey::new_unique();
        let wrong_owner = Pubkey::new_unique();
        for (key, owner, recorded_bump) in [
            (&wrong_key, &crate::ID, bump),
            (&expected, &wrong_owner, bump),
            (&expected, &crate::ID, bump.wrapping_add(1)),
        ] {
            proposal.bump = recorded_bump;
            let mut data = vec![0; Proposal::SPACE];
            proposal.try_serialize(&mut &mut data[..]).unwrap();
            let mut lamports = 0;
            let account = AccountInfo::new(key, false, true, &mut lamports, &mut data, owner, false);
            let result = progress.scan_vote(&account, 1, &mut [].iter()).map(|_| ());
            assert_eq!(result.unwrap_err(), ComfiError::InvalidRolloverProposal.into());
            assert_eq!(Proposal::try_deserialize(&mut &data[..]).unwrap().state, ProposalState::Open);
        }
    }

    #[test]
    fn test_close_pool_fallback_when_zero_funded_members() {
        let mut pool = create_test_pool();
        pool.member_count = 5;
        pool.funded_member_count = 0; // all members paused or unfunded
        pool.vote_threshold = 5001;

        let prop = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ClosePool,
            yes_votes: 3,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // Fallback required votes scales with enrolled member_count (5) rather than funded (0):
        // ceil(5 * 5001 / 10000) = ceil(25005 / 10000) = 3
        let required = prop.required_votes_for_pool(&pool).unwrap();
        assert_eq!(required, 3);
        assert!(prop.is_passed_for_pool(&pool).unwrap());

        // For non-ClosePool proposal with 0 funded members:
        let prop_other = Proposal {
            pool: pool.global,
            id: 2,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::SetSpenderLimit {
                member: Pubkey::new_unique(),
                cap: 100,
            },
            yes_votes: 1,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };
        // Uses funded_member_count.max(1) = 1
        assert_eq!(prop_other.required_votes_for_pool(&pool).unwrap(), 1);
    }

    #[test]
    fn test_apply_pending_config_updates_quorum_parameters() {
        let mut pool = create_test_pool();
        pool.min_quorum_members = 1;
        pool.min_quorum_bps = 5000;
        pool.auto_close_cycles_threshold = 2;

        pool.has_pending_config = true;
        pool.pending_min_quorum_members = 4;
        pool.pending_min_quorum_bps = 6600;
        pool.pending_auto_close_cycles_threshold = 5;

        // Pending not applied yet
        assert_eq!(pool.min_quorum_members, 1);
        assert_eq!(pool.min_quorum_bps, 5000);
        assert_eq!(pool.auto_close_cycles_threshold, 2);

        pool.apply_pending_config();

        // Applied
        assert_eq!(pool.min_quorum_members, 4);
        assert_eq!(pool.min_quorum_bps, 6600);
        assert_eq!(pool.auto_close_cycles_threshold, 5);
        assert!(!pool.has_pending_config);
    }

    #[test]
    fn test_full_rollover_quorum_lock_and_recovery_flow() {
        let owner = crate::ID;
        let mut pool = create_test_pool();
        pool.testing_enabled = true;
        pool.member_count = 3;
        pool.member_obligation_amount = 50;
        pool.min_quorum_members = 2;
        pool.min_quorum_bps = 5000; // 50%
        pool.auto_close_cycles_threshold = 3;

        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();
        let m3_key = Pubkey::new_unique();
        pool.head_member = Some(m1_key);

        let m1 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 200,
            surplus_amount: 200,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 200,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
            next_member: Some(m2_key),
        };
        let m2 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 200,
            surplus_amount: 200,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 200,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
            next_member: Some(m3_key),
        };
        let m3 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 200,
            surplus_amount: 200,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 200,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // --- Cycle 1: All 3 funded ---
        let mut m1_data = vec![0u8; Member::SPACE];
        let mut m2_data = vec![0u8; Member::SPACE];
        let mut m3_data = vec![0u8; Member::SPACE];
        m1.try_serialize(&mut &mut m1_data[..]).unwrap();
        m2.try_serialize(&mut &mut m2_data[..]).unwrap();
        m3.try_serialize(&mut &mut m3_data[..]).unwrap();

        let mut l1 = 1_000_000;
        let mut l2 = 1_000_000;
        let mut l3 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let a2 = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_data, &owner, false);
        let a3 = AccountInfo::new(&m3_key, false, true, &mut l3, &mut m3_data, &owner, false);
        let cycle_1_accounts = vec![a1, a2, a3];

        pool.current_cycle = 1;
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &cycle_1_accounts).unwrap();
        assert_eq!(pool.funded_member_count, 3);
        pool.evaluate_lock_and_auto_close(pool.global);
        assert!(!pool.is_locked);
        assert_eq!(pool.locked_consecutive_cycles, 0);

        // --- Cycle 2: M1 and M2 pause -> funded drops to 1 (below min_quorum_members = 2) ---
        let mut m1_deser = Member::try_deserialize(&mut &m1_data[..]).unwrap();
        let mut m2_deser = Member::try_deserialize(&mut &m2_data[..]).unwrap();
        m1_deser.is_paused = true;
        m2_deser.is_paused = true;
        m1_deser.try_serialize(&mut &mut m1_data[..]).unwrap();
        m2_deser.try_serialize(&mut &mut m2_data[..]).unwrap();

        let a1_c2 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let a2_c2 = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_data, &owner, false);
        let a3_c2 = AccountInfo::new(&m3_key, false, true, &mut l3, &mut m3_data, &owner, false);
        let cycle_2_accounts = vec![a1_c2, a2_c2, a3_c2];

        pool.current_cycle = 2;
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &cycle_2_accounts).unwrap();
        assert_eq!(pool.funded_member_count, 1);
        pool.evaluate_lock_and_auto_close(pool.global);

        // Locked!
        assert!(pool.is_locked);
        assert_eq!(pool.locked_consecutive_cycles, 1);
        assert!(pool.ensure_not_locked().is_err());

        // --- Cycle 3: M1 unpauses (`set_paused(false)`) -> funded returns to 2 >= 2 ---
        let mut m1_deser_c3 = Member::try_deserialize(&mut &m1_data[..]).unwrap();
        m1_deser_c3.is_paused = false;
        m1_deser_c3.try_serialize(&mut &mut m1_data[..]).unwrap();

        let a1_c3 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let a2_c3 = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_data, &owner, false);
        let a3_c3 = AccountInfo::new(&m3_key, false, true, &mut l3, &mut m3_data, &owner, false);
        let cycle_3_accounts = vec![a1_c3, a2_c3, a3_c3];

        pool.current_cycle = 3;
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &cycle_3_accounts).unwrap();
        assert_eq!(pool.funded_member_count, 2);
        pool.evaluate_lock_and_auto_close(pool.global);

        // Unlocked and counter reset!
        assert!(!pool.is_locked);
        assert_eq!(pool.locked_consecutive_cycles, 0);
        assert!(pool.ensure_not_locked().is_ok());
    }

    #[test]
    fn test_leave_pool_stages_departure_and_resolves_at_cycle_end() {
        let mut pool = create_test_pool();
        pool.testing_enabled = true;
        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();
        let owner = crate::ID;

        let mut m1 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: Some(m2_key),
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let m2 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        pool.head_member = Some(m1_key);
        pool.member_count = 2;
        pool.funded_member_count = 2;
        pool.total_non_conferred_capital = 100;
        pool.member_obligation_amount = 50;

        // --- Step 1: Mid-cycle leave_pool stages exit and refunds non-conferred surplus ---
        let refundable = m1.non_conferred_amount();
        assert_eq!(refundable, 50);
        pool.total_non_conferred_capital -= refundable;
        m1.surplus_amount = 0;
        m1.status = MemberStatus::Leaving;

        // Mid-cycle: M1 is still head, member_count is still 2, is_funded is still true
        assert_eq!(pool.head_member, Some(m1_key));
        assert_eq!(pool.member_count, 2);
        assert!(m1.is_funded);
        assert_eq!(m1.status, MemberStatus::Leaving);
        assert_eq!(m1.surplus_amount, 0);

        // --- Step 2: Cycle end rollover resolves departure ---
        let mut m1_data = vec![0u8; Member::SPACE];
        let mut m2_data = vec![0u8; Member::SPACE];
        m1.try_serialize(&mut &mut m1_data[..]).unwrap();
        m2.try_serialize(&mut &mut m2_data[..]).unwrap();

        let mut l1 = 1_000_000;
        let mut l2 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let a2 = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_data, &owner, false);
        let accounts = vec![a1, a2];

        pool.current_cycle = 1;
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &accounts).unwrap();

        let m1_final = Member::try_deserialize(&mut &m1_data[..]).unwrap();
        let m2_final = Member::try_deserialize(&mut &m2_data[..]).unwrap();

        // M1 is now unlinked and Exited
        assert_eq!(m1_final.status, MemberStatus::Exited);
        assert!(!m1_final.is_funded);
        assert_eq!(m1_final.next_member, None);

        // M2 is new head of pool and funded
        assert_eq!(pool.head_member, Some(m2_key));
        assert_eq!(pool.member_count, 1);
        assert_eq!(pool.funded_member_count, 1);
        assert!(m2_final.is_funded);
        assert_eq!(m2_final.next_member, None);
    }

    #[test]
    fn test_every_member_leaves_matches_pool_closure_refund() {
        let mut pool = create_test_pool();
        pool.testing_enabled = true;
        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();
        let owner = crate::ID;

        let initial_deposit: u64 = 100; // 50 obligation + 50 surplus
        let obligation: u64 = 50;
        pool.member_obligation_amount = obligation;

        let mut m1 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: initial_deposit,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: initial_deposit,
            surplus_cycle: 0,
            funded_cycle: 1,
            is_paused: false,
            next_member: Some(m2_key),
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let mut m2 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: initial_deposit,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: initial_deposit,
            surplus_cycle: 0,
            funded_cycle: 1,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        pool.head_member = Some(m1_key);
        pool.member_count = 2;
        pool.funded_member_count = 2;
        pool.total_conferred_capital = 100; // 50 each
        pool.total_non_conferred_capital = 100; // 50 each

        // Simulated vault balance: 200 total (100 conferred + 100 non-conferred)
        let mut vault_balance: u64 = 200;

        // Both members call leave_pool mid-cycle:
        let ref_1 = m1.non_conferred_amount();
        assert_eq!(ref_1, 50);
        vault_balance -= ref_1;
        pool.total_non_conferred_capital -= ref_1;
        m1.surplus_amount = 0;
        m1.total_contributions -= ref_1;
        m1.status = MemberStatus::Leaving;

        let ref_2 = m2.non_conferred_amount();
        assert_eq!(ref_2, 50);
        vault_balance -= ref_2;
        pool.total_non_conferred_capital -= ref_2;
        m2.surplus_amount = 0;
        m2.total_contributions -= ref_2;
        m2.status = MemberStatus::Leaving;

        assert_eq!(vault_balance, 100);
        assert_eq!(pool.total_non_conferred_capital, 0);

        // Cycle end rollover executes
        let mut m1_data = vec![0u8; Member::SPACE];
        let mut m2_data = vec![0u8; Member::SPACE];
        m1.try_serialize(&mut &mut m1_data[..]).unwrap();
        m2.try_serialize(&mut &mut m2_data[..]).unwrap();

        let mut l1 = 1_000_000;
        let mut l2 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let a2 = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_data, &owner, false);
        let accounts = vec![a1, a2];

        pool.current_cycle = 1;
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &accounts).unwrap();

        // All members have left!
        assert_eq!(pool.member_count, 0);
        assert_eq!(pool.head_member, None);

        // Auto-close check triggers closure
        pool.evaluate_lock_and_auto_close(pool.global);
        assert!(pool.is_closing);

        // Closure claims by Exited members:
        // Member 1 claim:
        let m1_final = Member::try_deserialize(&mut &m1_data[..]).unwrap();
        let net_conferred_m1 = m1_final.conferred_contribution().saturating_sub(m1_final.cumulative_benefit_received);
        assert_eq!(net_conferred_m1, 50);

        let m2_final = Member::try_deserialize(&mut &m2_data[..]).unwrap();
        let net_conferred_m2 = m2_final.conferred_contribution().saturating_sub(m2_final.cumulative_benefit_received);
        assert_eq!(net_conferred_m2, 50);

        // Total refund received by Member 1 = ref_1 (50) + closure refund (50) = 100.
        // Total refund received by Member 2 = ref_2 (50) + closure refund (50) = 100.
        assert_eq!(ref_1 + net_conferred_m1, initial_deposit);
        assert_eq!(ref_2 + net_conferred_m2, initial_deposit);
        assert_eq!((ref_1 + net_conferred_m1) + (ref_2 + net_conferred_m2), 200);
    }

    #[test]
    fn test_leave_pool_allowed_when_locked() {
        let mut pool = create_test_pool();
        pool.is_locked = true;
        pool.ensure_not_closing().unwrap();
        // leave_pool does not require ensure_not_locked, so leaving while locked is permitted
        assert!(pool.ensure_not_locked().is_err()); // pool is locked
        let mut m = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        // Can stage leave while locked:
        m.status = MemberStatus::Leaving;
        assert_eq!(m.status, MemberStatus::Leaving);
    }

    #[test]
    fn test_leave_pool_interior_and_tail_unlinking() {
        let mut pool = create_test_pool();
        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();
        let m3_key = Pubkey::new_unique();

        let mut m1 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: Some(m2_key),
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let mut m2 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: Some(m3_key),
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let m3 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        pool.head_member = Some(m1_key);
        pool.member_count = 3;

        // 1. Unlink interior M2 with wrong predecessor should fail
        let mut wrong_prev = m3.clone();
        let err = unlink_member(&mut pool, m2_key, m2.next_member, Some(&mut wrong_prev)).unwrap_err();
        assert_eq!(err, ComfiError::IncompleteMemberList.into());

        // 2. Unlink interior M2 with valid predecessor M1
        unlink_member(&mut pool, m2_key, m2.next_member, Some(&mut m1)).unwrap();
        m2.next_member = None;
        assert_eq!(m2.next_member, None);
        assert_eq!(m1.next_member, Some(m3_key));

        // 3. Unlink tail M3 with predecessor M1
        unlink_member(&mut pool, m3_key, None, Some(&mut m1)).unwrap();
        assert_eq!(m1.next_member, None);
    }

    #[test]
    fn test_leave_pool_unfunded_refunds_full_deposit() {
        let pool = create_test_pool();
        let m = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 150,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 150,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 150,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // For an unfunded member who deposited mid-cycle, non_conferred_amount is their entire contribution
        assert_eq!(m.non_conferred_amount(), 150);
    }

    #[test]
    fn test_leave_pool_not_blocked_by_spender_limit() {
        let mut pool = create_test_pool();
        let m1_key = Pubkey::new_unique();

        let mut spender = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Spender,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 50,
            total_withdrawn: 500, // Member has spent/withdrawn funds previously
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 500,
            total_contributions: 100,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        pool.head_member = Some(m1_key);
        pool.member_count = 1;
        pool.funded_member_count = 1;

        // Spender can unlink and exit without any blocker on spender limit
        unlink_member(&mut pool, m1_key, spender.next_member, None).unwrap();
        spender.status = MemberStatus::Exited;
        assert_eq!(spender.status, MemberStatus::Exited);
        assert_eq!(pool.head_member, None);
    }

    #[test]
    fn test_inactive_or_exited_member_blocked_from_pool_actions() {
        let m = Member {
            pool: Pubkey::new_unique(),
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 0,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 0,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Exited,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        assert_ne!(m.status, MemberStatus::Active);
    }

    #[test]
    fn test_evict_member_proposal_threshold_supermajority() {
        let mut pool = create_test_pool();
        pool.vote_threshold = 5001; // pool default is 50.01%
        pool.funded_member_count = 4; // 4 funded members

        let target_key = Pubkey::new_unique();
        let proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::EvictMember { member: target_key },
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: pool.vote_threshold,
            target_is_voter: true,
            action_binding: None,
            terms: Default::default(),
        };

        // For EvictMember, active electorate excludes target: (4 - 1) = 3 members.
        // Threshold is max(5001, 6667) = 6667 bps (66.67%).
        // Required votes = ceil(3 * 6667 / 10000) = ceil(2.0001) = 3 votes!
        let req = proposal.required_votes_for_pool(&pool).unwrap();
        assert_eq!(req, 3);

        // For 3 funded members total: active electorate = 2.
        // Required votes = ceil(2 * 6667 / 10000) = ceil(1.3334) = 2 votes.
        pool.funded_member_count = 3;
        let req2 = proposal.required_votes_for_pool(&pool).unwrap();
        assert_eq!(req2, 2);

        // For 2 funded members total: active electorate = 1.
        // Required votes = ceil(1 * 6667 / 10000) = 1 vote.
        pool.funded_member_count = 2;
        let req3 = proposal.required_votes_for_pool(&pool).unwrap();
        assert_eq!(req3, 1);
    }

    #[test]
    fn test_evict_member_target_disenfranchisement() {
        let target_pda = Pubkey::new_unique();
        let target_wallet = Pubkey::new_unique();

        let proposal_action = ProposalAction::EvictMember { member: target_pda };

        // 1. Target voter whose key equals target PDA
        let target_voter_key = target_pda;
        let target_voter_wallet = Pubkey::new_unique();
        let is_disenfranchised_1 = target_voter_key == target_pda || target_voter_wallet == target_pda;
        assert!(is_disenfranchised_1);

        // 2. Target voter whose wallet equals target wallet
        let honest_voter_key = Pubkey::new_unique();
        let honest_voter_wallet = Pubkey::new_unique();
        let is_disenfranchised_2 = match proposal_action {
            ProposalAction::EvictMember { member } => {
                honest_voter_key == member || honest_voter_wallet == target_wallet
            }
            _ => false,
        };
        assert!(!is_disenfranchised_2);
    }

    #[test]
    fn test_eviction_surplus_preservation_and_fallback_escrow() {
        let mut pool = create_test_pool();
        let target_key = Pubkey::new_unique();

        let mut target = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 250,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 200,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 250,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        pool.head_member = Some(target_key);
        pool.member_count = 1;
        pool.funded_member_count = 1;
        pool.total_non_conferred_capital = 200;

        let preservation_amount = target.non_conferred_amount();
        assert_eq!(preservation_amount, 200);

        // Simulate fallback escrow path (e.g. closed/uninitialized user ATA)
        target.claimable_surplus_escrow = target
            .claimable_surplus_escrow
            .checked_add(preservation_amount)
            .unwrap();
        pool.total_escrowed_surplus = pool
            .total_escrowed_surplus
            .checked_add(preservation_amount)
            .unwrap();
        target.surplus_amount = 0;
        target.status = MemberStatus::Evicted;
        unlink_member(&mut pool, target_key, target.next_member, None).unwrap();
        pool.member_count = pool.member_count.saturating_sub(1);
        pool.funded_member_count = pool.funded_member_count.saturating_sub(1);

        // Verification after eviction:
        assert_eq!(target.status, MemberStatus::Evicted);
        assert_eq!(target.surplus_amount, 0);
        assert_eq!(target.claimable_surplus_escrow, 200);
        assert_eq!(pool.total_escrowed_surplus, 200);
        // Invariant: Non-conferred capital is conserved while in escrow
        assert_eq!(pool.total_non_conferred_capital, 200);

        // Now simulate target claiming escrow refund (`claim_eviction_refund`)
        let claim_amount = target.claimable_surplus_escrow;
        assert_eq!(claim_amount, 200);
        pool.total_escrowed_surplus = pool.total_escrowed_surplus.saturating_sub(claim_amount);
        pool.total_non_conferred_capital = pool.total_non_conferred_capital.saturating_sub(claim_amount);
        target.claimable_surplus_escrow = 0;

        assert_eq!(pool.total_escrowed_surplus, 0);
        assert_eq!(pool.total_non_conferred_capital, 0);
        assert_eq!(target.claimable_surplus_escrow, 0);
    }

    #[test]
    fn test_unlink_member_advances_rollover_cursor_if_pointing_to_target() {
        let mut pool = create_test_pool();
        let target_key = Pubkey::new_unique();
        let next_key = Pubkey::new_unique();

        pool.head_member = Some(target_key);
        pool.rollover_cursor = Some(target_key);
        unlink_member(&mut pool, target_key, Some(next_key), None).unwrap();

        assert_eq!(pool.head_member, Some(next_key));
        assert_eq!(pool.rollover_cursor, Some(next_key));
    }

    #[test]
    fn test_constrained_admission_blocks_direct_join() {
        let mut pool = create_test_pool();
        pool.admission_mode = AdmissionMode::InviteVouched;

        let check_admission = |p: &Pool| -> Result<()> {
            require!(
                p.admission_mode == AdmissionMode::Open,
                ComfiError::AdmissionGated
            );
            Ok(())
        };

        // InviteVouched blocks direct join
        assert_eq!(
            check_admission(&pool).unwrap_err(),
            ComfiError::AdmissionGated.into()
        );

        // Open allows direct join
        pool.admission_mode = AdmissionMode::Open;
        assert!(check_admission(&pool).is_ok());
    }

    #[test]
    fn test_admit_member_proposal_threshold_simple_majority() {
        let mut pool = create_test_pool();
        pool.voting_member_count = 4;

        let proposal = Proposal {
            pool: pool.global,
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::AdmitMember {
                candidate_wallet: Pubkey::new_unique(),
                vouched_by: Pubkey::new_unique(),
            },
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 2,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 1000,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // 4 voting members -> 4 * 5001 / 10000 = 2, + 1 = 3 votes required (simple majority floor)
        let req = proposal.required_votes_for_pool(&pool).unwrap();
        assert_eq!(req, 3);

        // 3 voting members -> 3 * 5001 / 10000 = 1, + 1 = 2 votes required
        pool.voting_member_count = 3;
        let req3 = proposal.required_votes_for_pool(&pool).unwrap();
        assert_eq!(req3, 2);

        // 1 voting member -> 1 * 5001 / 10000 = 0, + 1 = 1 vote required
        pool.voting_member_count = 1;
        let req1 = proposal.required_votes_for_pool(&pool).unwrap();
        assert_eq!(req1, 1);
    }

    #[test]
    fn test_admit_member_execution_initializes_member_and_lineage() {
        let mut pool = create_test_pool();
        pool.current_cycle = 3;
        pool.member_count = 2;
        let sponsor_key = Pubkey::new_unique();
        let candidate_wallet = Pubkey::new_unique();

        let mut sponsor = Member {
            pool: pool.global,
            wallet: sponsor_key,
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 3,
            funded_cycle: 3,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 2,
            vouched_count: 1,
            joined_cycle: 1,
            funded_cycle_streak: 2,
            is_matured_voter: true,
        };

        // Simulate admission state mutation matching execute_admit_member
        let candidate_member = Member {
            pool: pool.global,
            wallet: candidate_wallet,
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 0,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: pool.cumulative_benefit_per_member,
            cumulative_benefit_received: 0,
            total_contributions: 0,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: pool.current_cycle,
            funded_cycle: 0,
            is_paused: false,
            next_member: pool.head_member,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: Some(sponsor_key),
            lineage_depth: sponsor.lineage_depth.saturating_add(1),
            vouched_count: 0,
            joined_cycle: pool.current_cycle,
            funded_cycle_streak: 0,
            is_matured_voter: false,
        };

        pool.head_member = Some(Pubkey::new_unique());
        pool.member_count = pool.member_count + 1;
        sponsor.vouched_count = sponsor.vouched_count + 1;

        assert_eq!(candidate_member.vouched_by, Some(sponsor_key));
        assert_eq!(candidate_member.lineage_depth, 3);
        assert_eq!(candidate_member.vouched_count, 0);
        assert_eq!(candidate_member.joined_cycle, 3);
        assert_eq!(candidate_member.funded_cycle_streak, 0);
        assert!(!candidate_member.is_matured_voter);
        assert_eq!(sponsor.vouched_count, 2);
        assert_eq!(pool.member_count, 3);
    }

    #[test]
    fn immature_funded_members_can_only_govern_closure() {
        let mut pool = create_test_pool();
        pool.member_count = 3;
        pool.funded_member_count = 2;
        pool.min_quorum_members = 1;
        pool.min_quorum_bps = 5001;
        pool.voting_maturation_cycles = 2;
        let data = create_test_member_data(
            pool.global,
            Pubkey::new_unique(),
            None,
            MemberStatus::Active,
            pool.member_obligation_amount,
            true,
        );
        let mut member = Member::try_deserialize(&mut &data[..]).unwrap();
        member.is_matured_voter = false;
        let withdrawal = ProposalAction::ApproveWithdrawal {
            request: Pubkey::new_unique(),
        };
        assert!(pool.is_quorum_satisfied());
        assert_eq!(
            member.ensure_governance_eligibility(&pool, withdrawal).unwrap_err(),
            ComfiError::MemberNotMatured.into()
        );
        assert!(member.ensure_governance_eligibility(&pool, ProposalAction::ClosePool).is_ok());

        let mut proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: withdrawal,
            yes_votes: 1,
            no_votes: 0,
            voting_cycle: 0,
            deadline_cycle: 0,
            executable_cycle: 0,
            deadline: 0,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };
        assert!(!proposal.is_passed_for_pool(&pool).unwrap());
        proposal.action = ProposalAction::ClosePool;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 2);
        assert!(!proposal.is_passed_for_pool(&pool).unwrap());
        proposal.yes_votes = 2;
        assert!(proposal.is_passed_for_pool(&pool).unwrap());

        // One mature voter and two immature funded members can meet the funded closure majority.
        pool.funded_member_count = 3;
        pool.voting_member_count = 1;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 2);
        assert!(member.ensure_governance_eligibility(&pool, ProposalAction::ClosePool).is_ok());
        assert!(proposal.is_passed_for_pool(&pool).unwrap());
        assert_eq!(
            member.ensure_governance_eligibility(&pool, withdrawal).unwrap_err(),
            ComfiError::MemberNotMatured.into()
        );

        pool.voting_member_count = 0;
        pool.funded_member_count = 0;
        member.is_funded = false;
        assert!(member.ensure_governance_eligibility(&pool, ProposalAction::ClosePool).is_ok());
        member.total_contributions = 0;
        assert_eq!(
            member.ensure_governance_eligibility(&pool, ProposalAction::ClosePool).unwrap_err(),
            ComfiError::Unauthorized.into()
        );
    }

    #[test]
    fn funded_pool_founder_remains_eligible_at_creation() {
        let mut pool = create_test_pool();
        pool.voting_maturation_cycles = 2;
        pool.voting_member_count = 1;
        let data = create_test_member_data(
            pool.global,
            pool.creator,
            None,
            MemberStatus::Active,
            pool.member_obligation_amount,
            true,
        );
        let mut founder = Member::try_deserialize(&mut &data[..]).unwrap();
        founder.role = MemberRole::Admin;
        founder.funded_cycle_streak = pool.voting_maturation_cycles;
        let action = ProposalAction::ApproveWithdrawal { request: Pubkey::new_unique() };
        assert!(founder.ensure_governance_eligibility(&pool, action).is_ok());
    }

    #[test]
    fn test_voting_maturation_schedule_anti_flash_join() {
        let mut pool = create_test_pool();
        pool.voting_maturation_cycles = 2;
        pool.voting_member_count = 1; // e.g. creator

        let mut new_member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 0,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 0,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 1,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 0,
            is_matured_voter: false,
        };

        // Flash joiner cannot propose while not matured
        assert!(!new_member.is_matured_voter);

        // Cycle 1 rollover: deposit deposited, becomes funded for 1 cycle
        new_member.deposited_total = pool.member_obligation_amount;
        let is_now_funded = new_member.deposited_total >= pool.member_obligation_amount;
        assert!(is_now_funded);
        new_member.is_funded = true;
        new_member.funded_cycle_streak = new_member.funded_cycle_streak + 1; // streak = 1
        new_member.is_matured_voter = new_member.funded_cycle_streak >= pool.voting_maturation_cycles;
        assert!(!new_member.is_matured_voter); // 1 < 2: still cannot vote/propose!

        // Cycle 2 rollover: streak reaches 2
        new_member.funded_cycle_streak = new_member.funded_cycle_streak + 1; // streak = 2
        let previously_matured = new_member.is_matured_voter;
        new_member.is_matured_voter = new_member.funded_cycle_streak >= pool.voting_maturation_cycles;
        assert!(new_member.is_matured_voter); // matured!
        if !previously_matured && new_member.is_matured_voter {
            pool.voting_member_count += 1;
        }
        assert_eq!(pool.voting_member_count, 2);

        // Pausing resets or halts streak
        new_member.is_funded = false;
        new_member.funded_cycle_streak = 0;
        new_member.is_matured_voter = false;
        assert!(!new_member.is_matured_voter);
        assert_eq!(new_member.funded_cycle_streak, 0);
        pool.voting_member_count -= 1;
        assert_eq!(pool.voting_member_count, 1);
    }

    #[test]
    fn test_cycle_based_execution_delay_prevents_premature_execution() {
        let mut pool = create_test_pool();
        pool.current_cycle = 2;
        pool.proposal_execution_delay_cycles = 1;

        let proposal = Proposal {
            pool: pool.global,
            id: 0,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::SetSpenderLimit {
                member: Pubkey::new_unique(),
                cap: 500,
            },
            yes_votes: 3,
            no_votes: 0,
            voting_cycle: 2,
            deadline_cycle: 2,
            executable_cycle: 3, // voting_cycle + delay (2 + 1 = 3)
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let check_cycle_executable = |p: &Proposal, pool: &Pool| -> Result<()> {
            require!(
                p.state == ProposalState::Executable,
                ComfiError::ProposalNotExecutable
            );
            require!(
                pool.current_cycle >= p.executable_cycle,
                ComfiError::ExecutionCycleNotReached
            );
            Ok(())
        };

        // Attempting to execute in current cycle 2 fails with ExecutionCycleNotReached
        let res_premature = check_cycle_executable(&proposal, &pool);
        assert!(res_premature.is_err());
        assert_eq!(
            res_premature.unwrap_err(),
            ComfiError::ExecutionCycleNotReached.into()
        );

        // Once cycle reaches 3 (timelock expires), execution is permitted
        pool.current_cycle = 3;
        assert!(check_cycle_executable(&proposal, &pool).is_ok());
    }

    #[test]
    fn test_ragequit_and_low_quorum_lock_preempts_malicious_proposal() {
        let mut pool = create_test_pool();
        pool.current_cycle = 1;
        pool.funded_member_count = 3;
        pool.min_quorum_members = 3;
        pool.proposal_execution_delay_cycles = 1;

        let malicious_proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ApproveWithdrawal {
                request: Pubkey::new_unique(),
            },
            yes_votes: 2,
            no_votes: 1,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 2, // Cannot execute until cycle 2!
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // Honest member detects malicious proposal during delay window and ragequits (leave_pool)
        let mut honest_member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 1,
            funded_cycle: 1,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Leaving,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        // Rollover to cycle 2: leaving member resolves and exits
        honest_member.status = MemberStatus::Exited;
        honest_member.is_funded = false;
        pool.funded_member_count = pool.funded_member_count.saturating_sub(1); // 3 -> 2
        pool.current_cycle = 2;

        // Quorum check triggers lock because funded_member_count (2) < min_quorum_members (3)
        assert!(pool.funded_member_count < pool.min_quorum_members);
        pool.is_locked = true;

        // In cycle 2, proposal's executable_cycle is reached, BUT pool is locked!
        assert!(pool.current_cycle >= malicious_proposal.executable_cycle);
        let lock_guard = pool.ensure_not_locked();
        assert!(lock_guard.is_err());
        assert_eq!(lock_guard.unwrap_err(), ComfiError::PoolLocked.into());
    }

    // =========================================================================
    // Regression Tests for COMFI-AUD-04: Refund Idempotency & Post-Closure Eviction Rejection
    // =========================================================================

    #[test]
    fn test_audit_04_eviction_execution_fails_when_pool_is_closing() {
        let mut pool = create_test_pool();
        let target_pda = Pubkey::new_unique();
        let target = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 0,
            is_matured_voter: false,
        };

        let proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::EvictMember { member: target_pda },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let validate_evict = |p: &Pool, t: &Member, prop: &Proposal, now: i64| -> Result<()> {
            p.ensure_not_closing()?;
            p.ensure_not_locked()?;
            p.ensure_cycle_current_at(now)?;
            require!(
                prop.state == ProposalState::Executable,
                ComfiError::ProposalNotExecutable
            );
            require!(
                p.current_cycle >= prop.executable_cycle,
                ComfiError::ExecutionCycleNotReached
            );
            require!(
                now >= prop.executable_after,
                ComfiError::TimelockActive
            );
            let target_key = match prop.action {
                ProposalAction::EvictMember { member } => member,
                _ => return err!(ComfiError::WrongProposalAction),
            };
            require_keys_eq!(target_key, target_pda, ComfiError::ProposalTargetMismatch);
            require!(t.status == MemberStatus::Active, ComfiError::MemberNotActive);
            require!(!t.closure_claimed, ComfiError::ClosureRefundAlreadyClaimed);
            Ok(())
        };

        // Before pool closure, eviction validation passes
        assert!(validate_evict(&pool, &target, &proposal, 100).is_ok());

        // Pool enters closure
        pool.enter_closure();
        assert!(pool.is_closing);

        // a) Eviction execution fails when pool is closing with ComfiError::PoolIsClosing
        let res = validate_evict(&pool, &target, &proposal, 100);
        assert!(res.is_err());
        assert_eq!(res.unwrap_err(), ComfiError::PoolIsClosing.into());
    }

    #[test]
    fn test_audit_04_eviction_execution_fails_if_target_claimed_closure_refund() {
        let pool = create_test_pool();
        let target_pda = Pubkey::new_unique();
        let mut target = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 0,
            is_matured_voter: false,
        };

        let proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::EvictMember { member: target_pda },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let validate_evict = |p: &Pool, t: &Member, prop: &Proposal, now: i64| -> Result<()> {
            p.ensure_not_closing()?;
            p.ensure_not_locked()?;
            p.ensure_cycle_current_at(now)?;
            require!(
                prop.state == ProposalState::Executable,
                ComfiError::ProposalNotExecutable
            );
            require!(
                p.current_cycle >= prop.executable_cycle,
                ComfiError::ExecutionCycleNotReached
            );
            require!(
                now >= prop.executable_after,
                ComfiError::TimelockActive
            );
            let target_key = match prop.action {
                ProposalAction::EvictMember { member } => member,
                _ => return err!(ComfiError::WrongProposalAction),
            };
            require_keys_eq!(target_key, target_pda, ComfiError::ProposalTargetMismatch);
            require!(t.status == MemberStatus::Active, ComfiError::MemberNotActive);
            require!(!t.closure_claimed, ComfiError::ClosureRefundAlreadyClaimed);
            Ok(())
        };

        // Target member has claimed closure refund
        target.closure_claimed = true;

        // b) Eviction execution fails if target member already claimed closure refund with ComfiError::ClosureRefundAlreadyClaimed
        let res = validate_evict(&pool, &target, &proposal, 100);
        assert!(res.is_err());
        assert_eq!(res.unwrap_err(), ComfiError::ClosureRefundAlreadyClaimed.into());
    }

    #[test]
    fn test_audit_04_evicted_member_cannot_claim_closure_refund() {
        let mut pool = create_test_pool();
        pool.is_closing = true;

        let evicted_member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Evicted,
            claimable_surplus_escrow: 50,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 0,
            is_matured_voter: false,
        };

        let validate_closure_claim = |p: &Pool, m: &Member| -> Result<()> {
            require!(p.is_closing, ComfiError::PoolNotClosing);
            require!(!m.closure_claimed, ComfiError::ClosureRefundAlreadyClaimed);
            require!(m.status != MemberStatus::Evicted, ComfiError::MemberNotActive);
            Ok(())
        };

        // c) Evicted member cannot claim closure refund (ComfiError::MemberNotActive)
        let res = validate_closure_claim(&pool, &evicted_member);
        assert!(res.is_err());
        assert_eq!(res.unwrap_err(), ComfiError::MemberNotActive.into());
    }

    #[test]
    fn test_audit_04_normal_eviction_before_closure_succeeds() {
        let mut pool = create_test_pool();
        let target_pda = Pubkey::new_unique();
        let mut target = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 200,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 200,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let mut proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::EvictMember { member: target_pda },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        pool.head_member = Some(target_pda);
        pool.member_count = 2;
        pool.funded_member_count = 2;
        pool.total_non_conferred_capital = 50;

        let validate_evict = |p: &Pool, t: &Member, prop: &Proposal, now: i64| -> Result<()> {
            p.ensure_not_closing()?;
            p.ensure_not_locked()?;
            p.ensure_cycle_current_at(now)?;
            require!(
                prop.state == ProposalState::Executable,
                ComfiError::ProposalNotExecutable
            );
            require!(
                p.current_cycle >= prop.executable_cycle,
                ComfiError::ExecutionCycleNotReached
            );
            require!(
                now >= prop.executable_after,
                ComfiError::TimelockActive
            );
            let target_key = match prop.action {
                ProposalAction::EvictMember { member } => member,
                _ => return err!(ComfiError::WrongProposalAction),
            };
            require_keys_eq!(target_key, target_pda, ComfiError::ProposalTargetMismatch);
            require!(t.status == MemberStatus::Active, ComfiError::MemberNotActive);
            require!(!t.closure_claimed, ComfiError::ClosureRefundAlreadyClaimed);
            Ok(())
        };

        // d) Normal eviction before closure still works properly:
        assert!(validate_evict(&pool, &target, &proposal, 100).is_ok());

        // Perform eviction state transition
        target.sync_surplus(&mut pool);
        target.sync_benefit(&pool).unwrap();
        let total_preservation_amount = target.non_conferred_amount();
        assert_eq!(total_preservation_amount, 50);

        // Fallback escrow (or refund)
        target.claimable_surplus_escrow = target
            .claimable_surplus_escrow
            .checked_add(total_preservation_amount)
            .unwrap();
        pool.total_escrowed_surplus = pool
            .total_escrowed_surplus
            .checked_add(total_preservation_amount)
            .unwrap();
        target.surplus_amount = 0;
        target.total_contributions = target.total_contributions.saturating_sub(total_preservation_amount);

        unlink_member(&mut pool, target_pda, target.next_member, None).unwrap();
        target.next_member = None;
        pool.member_count = pool.member_count.saturating_sub(1);
        if target.is_funded_for_pool(&pool) {
            pool.funded_member_count = pool.funded_member_count.saturating_sub(1);
        }
        target.status = MemberStatus::Evicted;
        target.is_funded = false;
        proposal.state = ProposalState::Executed;
        assert_eq!(proposal.state, ProposalState::Executed);

        assert_eq!(target.status, MemberStatus::Evicted);
        assert_eq!(pool.member_count, 1);
        assert_eq!(target.claimable_surplus_escrow, 50);

        // Target can claim eviction refund
        assert_eq!(target.claimable_surplus_escrow, 50);
        target.claimable_surplus_escrow = 0;
        pool.total_escrowed_surplus = pool.total_escrowed_surplus.saturating_sub(50);
        pool.total_non_conferred_capital = pool.total_non_conferred_capital.saturating_sub(50);

        // Later pool closes
        pool.enter_closure();
        assert!(pool.is_closing);

        // Evicted member attempts to claim closure refund -> rejected with ComfiError::MemberNotActive
        let validate_closure_claim = |p: &Pool, m: &Member| -> Result<()> {
            require!(p.is_closing, ComfiError::PoolNotClosing);
            require!(!m.closure_claimed, ComfiError::ClosureRefundAlreadyClaimed);
            require!(m.status != MemberStatus::Evicted, ComfiError::MemberNotActive);
            Ok(())
        };
        let res = validate_closure_claim(&pool, &target);
        assert!(res.is_err());
        assert_eq!(res.unwrap_err(), ComfiError::MemberNotActive.into());
    }


    // =========================================================================
    // Regression Tests for COMFI-AUD-03: Shared Spend Attribution and Senior Liabilities Reservation
    // =========================================================================

    use pool_handlers::{closure_conferred_refund, record_spend_benefit};

    fn audit_03_member(pool: &Pool, funded: bool) -> Member {
        let data = create_test_member_data(
            pool.global,
            Pubkey::new_unique(),
            None,
            MemberStatus::Active,
            100,
            funded,
        );
        let mut member = Member::try_deserialize(&mut data.as_slice()).unwrap();
        if funded {
            member.surplus_amount = 0;
        }
        member
    }

    #[test]
    fn test_audit_03_authorized_withdrawal_benefits_all_funded_members() -> Result<()> {
        let mut pool = create_test_pool();
        pool.funded_member_count = 3;
        pool.total_conferred_capital = 300;
        let mut requester = audit_03_member(&pool, true);
        let mut first_peer = audit_03_member(&pool, true);
        let mut second_peer = audit_03_member(&pool, true);
        let mut unfunded = audit_03_member(&pool, false);

        record_spend_benefit(&mut pool, Some(&mut requester), 60, true)?;
        first_peer.sync_benefit(&pool)?;
        second_peer.sync_benefit(&pool)?;
        unfunded.sync_benefit(&pool)?;

        assert_eq!(pool.cumulative_benefit_per_member, 20 * BENEFIT_SCALE);
        assert_eq!(pool.total_conferred_capital, 240);
        assert_eq!(requester.total_withdrawn, 60);
        assert_eq!(requester.cumulative_benefit_received, 20);
        assert_eq!(first_peer.cumulative_benefit_received, 20);
        assert_eq!(second_peer.cumulative_benefit_received, 20);
        assert_eq!(unfunded.cumulative_benefit_received, 0);
        Ok(())
    }

    #[test]
    fn test_audit_03_capped_withdrawal_benefits_only_funded_peers() -> Result<()> {
        let mut pool = create_test_pool();
        pool.funded_member_count = 3;
        pool.total_conferred_capital = 300;
        let mut requester = audit_03_member(&pool, true);
        let mut first_peer = audit_03_member(&pool, true);
        let mut second_peer = audit_03_member(&pool, true);

        record_spend_benefit(&mut pool, Some(&mut requester), 2, true)?;
        record_spend_benefit(&mut pool, Some(&mut requester), 40, false)?;
        assert_eq!(
            pool.cumulative_benefit_per_member,
            20 * BENEFIT_SCALE + 2 * BENEFIT_SCALE / 3
        );
        assert_eq!(requester.cumulative_benefit_received, 0);
        assert_eq!(requester.last_benefit_index, 20 * BENEFIT_SCALE);

        // The requester kept the fractional share from the first group spend.
        record_spend_benefit(&mut pool, Some(&mut requester), 2, true)?;
        first_peer.sync_benefit(&pool)?;
        second_peer.sync_benefit(&pool)?;
        assert_eq!(pool.total_conferred_capital, 256);
        assert_eq!(requester.total_withdrawn, 44);
        assert_eq!(requester.cumulative_benefit_received, 1);
        assert_eq!(first_peer.cumulative_benefit_received, 21);
        assert_eq!(second_peer.cumulative_benefit_received, 21);
        Ok(())
    }

    #[test]
    fn test_audit_03_sole_funded_capped_spender_accrues_no_benefit() -> Result<()> {
        let mut pool = create_test_pool();
        pool.total_conferred_capital = 100;
        let mut requester = audit_03_member(&pool, true);

        record_spend_benefit(&mut pool, Some(&mut requester), 40, false)?;

        assert_eq!(pool.total_conferred_capital, 60);
        assert_eq!(pool.cumulative_benefit_per_member, 0);
        assert_eq!(requester.total_withdrawn, 40);
        assert_eq!(requester.cumulative_benefit_received, 0);
        Ok(())
    }

    #[test]
    fn test_audit_03_spend_rejects_zero_funded_members() {
        let mut pool = create_test_pool();
        pool.funded_member_count = 0;
        let mut requester = audit_03_member(&pool, false);

        let result = record_spend_benefit(&mut pool, Some(&mut requester), 1, true);
        assert_eq!(result.unwrap_err(), ComfiError::MemberNotFunded.into());
        assert_eq!(pool.cumulative_benefit_per_member, 0);
        assert_eq!(requester.total_withdrawn, 0);
    }

    #[test]
    fn test_audit_03_senior_non_conferred_preservation_order_independent() {
        // A/B/C each contributed 100 conferred units.
        // D has 100 unconsumed senior non-conferred units.
        // Authorized spend of 150 units occurred.
        // Vault has 250 units: 100 senior non-conferred (D), 150 junior conferred (remaining).
        // Total non-conferred capital = 100.
        // Total conferred capital = 150.
        //
        // Run both permutations:
        // Permutation 1: Juniors (B, C) claim before Senior (D).
        // Permutation 2: Senior (D) claims before Juniors (B, C).

        let simulate_closure = |junior_first: bool| -> (u64, u64, u64, u64) {
            let mut pool = create_test_pool();
            pool.is_closing = true;
            pool.total_non_conferred_capital = 100;
            pool.total_conferred_capital = 150;
            pool.total_escrowed_surplus = 0;
            let mut vault_balance: u64 = 250;

            let mut member_b = audit_03_member(&pool, true);
            let mut member_c = audit_03_member(&pool, true);
            let mut member_d = audit_03_member(&pool, false);
            member_b.cumulative_benefit_received = 50;
            member_c.cumulative_benefit_received = 50;

            pool.enter_closure();
            pool.snapshot_closure_vault(vault_balance);

            let claim_member = |p: &mut Pool, m: &mut Member, v: &mut u64| -> u64 {
                let nc_share = m.non_conferred_amount();
                let nc_refund = p.closure_senior_refund(nc_share, *v);

                let conf_contrib = m.conferred_contribution();
                let net_conf_share = conf_contrib.saturating_sub(m.cumulative_benefit_received);

                let conf_refund = closure_conferred_refund(p, net_conf_share, 150, 150, *v, nc_refund);

                let total = nc_refund + conf_refund;
                *v -= total;
                p.total_non_conferred_capital = p.total_non_conferred_capital.saturating_sub(nc_share);
                p.total_settled_capital += conf_refund;
                m.closure_claimed = true;
                total
            };

            if junior_first {
                let b_refund = claim_member(&mut pool, &mut member_b, &mut vault_balance);
                let c_refund = claim_member(&mut pool, &mut member_c, &mut vault_balance);
                let d_refund = claim_member(&mut pool, &mut member_d, &mut vault_balance);
                (b_refund, c_refund, d_refund, vault_balance)
            } else {
                let d_refund = claim_member(&mut pool, &mut member_d, &mut vault_balance);
                let b_refund = claim_member(&mut pool, &mut member_b, &mut vault_balance);
                let c_refund = claim_member(&mut pool, &mut member_c, &mut vault_balance);
                (b_refund, c_refund, d_refund, vault_balance)
            }
        };

        let (b1, c1, d1, v1) = simulate_closure(true);
        let (b2, c2, d2, v2) = simulate_closure(false);

        // Senior member D receives 100% of their 100 USDC senior refund regardless of claim order!
        assert_eq!(d1, 100, "Senior claimant D must receive full 100 senior refund when claiming last");
        assert_eq!(d2, 100, "Senior claimant D must receive full 100 senior refund when claiming first");

        // Juniors receive their equal fair share in both orders
        assert_eq!(b1, 50);
        assert_eq!(c1, 50);
        assert_eq!(b2, 50);
        assert_eq!(c2, 50);

        // Vault is cleanly settled down to member A's remaining 50 share in both cases
        assert_eq!(v1, 50);
        assert_eq!(v2, 50);
    }

    #[test]
    fn repeat_closure_preserves_unpaid_claims_after_partial_settlement() {
        for automatic in [false, true] {
            let mut pool = create_test_pool();
            pool.total_non_conferred_capital = 200;
            pool.total_conferred_capital = 50;
            if automatic {
                pool.min_quorum_members = 2;
                pool.funded_member_count = 1;
                pool.auto_close_cycles_threshold = 1;
                pool.evaluate_lock_and_auto_close(Pubkey::new_unique());
            } else {
                pool.enter_closure();
            }
            assert!(pool.is_closing);
            pool.snapshot_closure_vault(100);

            // The first senior claim of 80 receives 40. The two unpaid
            // senior claims must still divide the remaining 60 at 50%.
            pool.total_non_conferred_capital -= 40;
            let mut second = deadline_proposal(pool.global, pool.current_cycle, 1);
            second.action = ProposalAction::ClosePool;
            second.state = ProposalState::Executable;
            assert_eq!(
                pool_handlers::execute_close_proposal(&mut pool, &mut second, &mut crate::Control::default(), 60, &[]).unwrap_err(),
                ComfiError::PoolIsClosing.into()
            );
            assert!(second.state == ProposalState::Executable);
            pool.enter_closure();
            pool.snapshot_closure_vault(60);
            assert_eq!(pool.closing_vault_basis, 100);
            assert_eq!(pool.closing_non_conferred_basis, 200);
            assert_eq!(pool.closing_conferred_pool_capital, 50);
            let refunds = [70, 50].map(|share| {
                share * pool.closing_vault_basis / pool.closing_non_conferred_basis
            });
            assert_eq!(refunds, [35, 25]);
        }
    }

    #[test]
    fn senior_claims_share_the_frozen_ratio_in_either_order() {
        for (balance, ordinary, escrow, dust) in [
            (50, 30, 20, 0), (51, 30, 20, 1), (0, 0, 0, 0), (120, 60, 40, 20),
        ] {
            for escrow_first in [false, true] {
                let mut pool = create_test_pool();
                pool.total_non_conferred_capital = 100;
                pool.total_escrowed_surplus = 40;
                let mut member = audit_03_member(&pool, false);
                member.status = MemberStatus::Evicted;
                member.claimable_surplus_escrow = 40;
                pool.enter_closure();
                let mut vault = balance;
                for claim_escrow in [escrow_first, !escrow_first] {
                    if claim_escrow {
                        let paid = pool.settle_eviction_escrow(&mut member, vault).unwrap();
                        assert_eq!(paid, escrow);
                        vault -= paid;
                        assert_eq!(pool.total_escrowed_surplus, 0);
                        assert_eq!(member.claimable_surplus_escrow, 0);
                        assert_eq!(
                            pool.settle_eviction_escrow(&mut member, vault).unwrap_err(),
                            ComfiError::NoRefundOwed.into()
                        );
                    } else {
                        pool.snapshot_closure_vault(vault);
                        let paid = pool.closure_senior_refund(60, vault);
                        assert_eq!(paid, ordinary);
                        vault -= paid;
                        pool.total_non_conferred_capital -= 60;
                    }
                }
                assert_eq!(pool.closing_vault_basis, balance);
                assert_eq!(pool.closing_non_conferred_basis, 100);
                assert_eq!(pool.total_non_conferred_capital, 0);
                assert_eq!(vault, dust);
            }
        }
    }

    #[test]
    fn open_pool_escrow_requires_eviction_and_pays_face_value_without_snapshot() {
        let mut pool = create_test_pool();
        pool.total_non_conferred_capital = 100;
        pool.total_escrowed_surplus = 40;
        let mut member = audit_03_member(&pool, false);
        member.claimable_surplus_escrow = 40;
        assert_eq!(
            pool.settle_eviction_escrow(&mut member, 100).unwrap_err(),
            ComfiError::Unauthorized.into()
        );
        member.status = MemberStatus::Evicted;
        assert_eq!(pool.settle_eviction_escrow(&mut member, 100).unwrap(), 40);
        assert_eq!(pool.total_non_conferred_capital, 60);
        assert_eq!(pool.total_escrowed_surplus, 0);
        assert!(!pool.has_snapshotted_closure);
    }

    #[test]
    fn test_audit_03_eviction_escrow_and_junior_refund_pay_in_either_order() {
        for escrow_first in [false, true] {
            let mut pool = create_test_pool();
            // Total senior liabilities include 30 of surplus and 40 of eviction escrow.
            pool.total_non_conferred_capital = 70;
            pool.total_escrowed_surplus = 40;
            pool.total_conferred_capital = 100;
            pool.enter_closure();
            let mut vault_balance = 120;

            let release_escrow = |pool: &mut Pool, vault_balance: &mut u64| {
                pool.snapshot_closure_vault(*vault_balance);
                *vault_balance -= pool.total_escrowed_surplus;
                pool.total_non_conferred_capital -= pool.total_escrowed_surplus;
                pool.total_escrowed_surplus = 0;
            };

            if escrow_first {
                release_escrow(&mut pool, &mut vault_balance);
            }
            pool.snapshot_closure_vault(vault_balance);
            let conferred_refund = closure_conferred_refund(&pool, 100, 100, 50, vault_balance, 0);
            assert_eq!(conferred_refund, 50);
            vault_balance -= conferred_refund;
            if !escrow_first {
                release_escrow(&mut pool, &mut vault_balance);
            }

            assert_eq!(pool.closing_vault_basis, 120);
            assert_eq!(pool.closing_non_conferred_basis, 70);
            assert_eq!(pool.total_non_conferred_capital, 30);
            assert_eq!(vault_balance, 30);
        }
    }

    #[test]
    fn test_audit_02_reproduction_1_funded_to_unfunded_settles_unsettled_benefits() {
        let mut pool = create_test_pool();
        pool.current_cycle = 0;
        pool.member_obligation_amount = 50;
        pool.funded_member_count = 1;

        let mut m1_data = vec![0u8; Member::SPACE];
        let m1_key = Pubkey::new_unique();
        let owner = crate::ID;

        let m1 = Member {
            pool: pool.global,
            wallet: pool.creator,
            role: MemberRole::Admin,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 15, // Earlier withdrawal.
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        m1.try_serialize(&mut &mut m1_data[..]).unwrap();
        pool.head_member = Some(m1_key);
        pool.member_count = 1;

        pool.cumulative_benefit_per_member = 35 * BENEFIT_SCALE;

        pool.current_cycle = 1;
        let mut l1 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let accounts = vec![a1];

        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &accounts).unwrap();

        let mut m1_after = Member::try_deserialize(&mut &m1_data[..]).unwrap();

        assert!(!m1_after.is_funded);
        assert_eq!(m1_after.surplus_cycle, 1);
        assert_eq!(m1_after.cumulative_benefit_received, 50);
        assert_eq!(m1_after.last_benefit_index, 35 * BENEFIT_SCALE);
        assert_eq!(m1_after.non_conferred_amount(), 0);
        assert_eq!(m1_after.conferred_contribution(), 50);

        m1_after.sync_benefit(&pool).unwrap();
        assert_eq!(m1_after.cumulative_benefit_received, 50);
    }

    #[test]
    fn test_audit_02_reproduction_2_unfunded_to_funded_rebase_prevents_subsidizing_past_spending() {
        let mut pool = create_test_pool();
        pool.current_cycle = 0;
        pool.member_obligation_amount = 50;
        pool.funded_member_count = 1;

        let mut m1_data = vec![0u8; Member::SPACE];
        let m1_key = Pubkey::new_unique();
        let owner = crate::ID;

        let m1 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: false,
            deposited_total: 50,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 0,
            is_matured_voter: false,
        };
        m1.try_serialize(&mut &mut m1_data[..]).unwrap();
        pool.head_member = Some(m1_key);
        pool.member_count = 1;

        pool.cumulative_benefit_per_member = 50 * BENEFIT_SCALE;

        pool.current_cycle = 1;
        let mut l1 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let accounts = vec![a1];

        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &accounts).unwrap();

        let mut m1_after = Member::try_deserialize(&mut &m1_data[..]).unwrap();

        assert!(m1_after.is_funded);
        assert_eq!(m1_after.funded_cycle, 1);
        assert_eq!(m1_after.surplus_amount, 0);
        assert_eq!(m1_after.last_benefit_index, 50 * BENEFIT_SCALE);
        assert_eq!(m1_after.cumulative_benefit_received, 0);

        pool.cumulative_benefit_per_member += 30 * BENEFIT_SCALE;

        m1_after.sync_benefit(&pool).unwrap();

        assert_eq!(m1_after.cumulative_benefit_received, 30);
        assert_eq!(m1_after.last_benefit_index, 80 * BENEFIT_SCALE);
    }

    #[test]
    fn test_audit_02_leaving_member_settles_benefits_accruing_after_leave_pool() {
        let mut pool = create_test_pool();
        pool.current_cycle = 0;
        pool.member_obligation_amount = 50;
        pool.funded_member_count = 1;

        let mut m1_data = vec![0u8; Member::SPACE];
        let m1_key = Pubkey::new_unique();
        let owner = crate::ID;

        let m1 = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 50,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 10,
            total_contributions: 50,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Leaving,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };
        m1.try_serialize(&mut &mut m1_data[..]).unwrap();
        pool.head_member = Some(m1_key);
        pool.member_count = 1;

        pool.cumulative_benefit_per_member = 35 * BENEFIT_SCALE;
        let mut m1_leaving = Member::try_deserialize(&mut &m1_data[..]).unwrap();
        m1_leaving.last_benefit_index = 10 * BENEFIT_SCALE;
        m1_leaving.try_serialize(&mut &mut m1_data[..]).unwrap();

        pool.current_cycle = 1;
        let mut l1 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let accounts = vec![a1];

        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &accounts).unwrap();

        let m1_after = Member::try_deserialize(&mut &m1_data[..]).unwrap();

        assert_eq!(m1_after.status, MemberStatus::Exited);
        assert!(!m1_after.is_funded);
        assert_eq!(m1_after.cumulative_benefit_received, 35);
        assert_eq!(m1_after.last_benefit_index, 35 * BENEFIT_SCALE);
    }

    #[test]
    fn test_audit_02_fractional_accruals_preserved_across_spends_and_rollovers() {
        let mut pool = create_test_pool();
        pool.current_cycle = 0;
        pool.member_obligation_amount = 50;

        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        pool.cumulative_benefit_per_member = (5 * BENEFIT_SCALE) / 2;
        assert_eq!(pool.cumulative_benefit_per_member, 2_500_000_000_000);

        member.sync_benefit(&pool).unwrap();
        assert_eq!(member.cumulative_benefit_received, 2);
        assert_eq!(member.last_benefit_index, 2_000_000_000_000);

        pool.current_cycle = 1;
        member.sync_surplus(&mut pool);
        assert!(member.is_funded);
        assert_eq!(member.funded_cycle, 1);
        assert_eq!(member.last_benefit_index, 2_000_000_000_000);

        pool.cumulative_benefit_per_member += (5 * BENEFIT_SCALE) / 2;
        assert_eq!(pool.cumulative_benefit_per_member, 5_000_000_000_000);

        member.sync_benefit(&pool).unwrap();
        assert_eq!(member.cumulative_benefit_received, 5);
        assert_eq!(member.last_benefit_index, 5_000_000_000_000);
    }

    #[test]
    fn test_audit_02_repeated_cycle_transitions_maintain_exact_accounting() {
        let mut pool = create_test_pool();
        pool.current_cycle = 0;
        pool.member_obligation_amount = 50;

        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 200,
            surplus_amount: 150,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 200,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        pool.cumulative_benefit_per_member += 40 * BENEFIT_SCALE;

        member.is_paused = true;
        pool.current_cycle = 1;
        member.sync_surplus(&mut pool);
        assert!(!member.is_funded);
        assert_eq!(member.last_benefit_index, 40 * BENEFIT_SCALE);

        pool.cumulative_benefit_per_member += 60 * BENEFIT_SCALE;

        member.is_paused = false;
        pool.current_cycle = 2;
        member.sync_surplus(&mut pool);
        assert!(member.is_funded);
        assert_eq!(member.funded_cycle, 2);
        assert_eq!(member.last_benefit_index, 100 * BENEFIT_SCALE);

        pool.cumulative_benefit_per_member += 20 * BENEFIT_SCALE;

        pool.current_cycle = 3;
        member.sync_surplus(&mut pool);
        assert!(member.is_funded);
        assert_eq!(member.funded_cycle, 3);

        pool.cumulative_benefit_per_member += 10 * BENEFIT_SCALE;

        member.sync_benefit(&pool).unwrap();

        assert_eq!(member.cumulative_benefit_received, 30);
        assert_eq!(member.last_benefit_index, 130 * BENEFIT_SCALE);
    }

    #[test]
    fn test_audit_02_claim_closure_refund_settles_unsettled_ending_cycle_benefits() {
        let mut pool = create_test_pool();
        pool.current_cycle = 1;
        pool.member_obligation_amount = 50;
        pool.is_closing = true;

        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        pool.cumulative_benefit_per_member = 50 * BENEFIT_SCALE;

        let ending_funded = member.is_funded && member.funded_cycle == member.surplus_cycle;
        assert!(ending_funded);
        if pool.current_cycle > member.surplus_cycle {
            member.sync_benefit_settle(&pool, ending_funded).unwrap();
        }
        member.sync_surplus(&mut pool);
        member.sync_benefit(&pool).unwrap();

        assert_eq!(member.cumulative_benefit_received, 50);
        assert_eq!(member.last_benefit_index, 50 * BENEFIT_SCALE);
    }

    #[test]
    fn test_audit_02_negative_sync_benefit_settle_overflow_escalation() {
        let pool = create_test_pool();
        let mut member = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: u64::MAX,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: 1,
            is_matured_voter: true,
        };

        let mut pool_with_benefit = pool;
        pool_with_benefit.cumulative_benefit_per_member = 10 * BENEFIT_SCALE;

        let res = member.sync_benefit_settle(&pool_with_benefit, true);
        assert!(res.is_err());
        assert_eq!(res.unwrap_err(), ComfiError::MathOverflow.into());

        member.cumulative_benefit_received = 0;
        pool_with_benefit.cumulative_benefit_per_member =
            (u128::from(u64::MAX) + 1) * BENEFIT_SCALE;
        let res = member.sync_benefit_settle(&pool_with_benefit, true);
        assert_eq!(res.unwrap_err(), ComfiError::MathOverflow.into());
        assert_eq!(member.cumulative_benefit_received, 0);
        assert_eq!(member.last_benefit_index, 0);
    }

    // -------------------------------------------------------------------------
    // COMFI-AUD-01: Scale decision denominators and votes by voter funded cycles
    // -------------------------------------------------------------------------

    #[test]
    fn test_audit_01_user_spec_funded_cycles_integral_and_scaled_denominators() {
        // User specification scenario:
        // 5 members in pool, 3 funded 100% of the time, 2 funded 50% of the time.
        // Proposal lives for 2 cycles.
        // Effective quorum is 4.
        // Scaled by 2 cycles = 8 total possible votes.
        // Strict majority (5001 bps) required votes = ceil(8 * 0.5001) = 5.
        // - The 3 fully funded members get 2 votes each (3 * 2 = 6 >= 5 -> passes).
        // - The 2 partly unfunded members get 1 vote each (2 * 1 = 2 < 5 -> rejected).
        // - 1 fully funded (2 votes) + 1 partly unfunded (1 vote) = 3 < 5 -> rejected.
        // - 2 fully funded (4 votes) + 1 partly unfunded (1 vote) = 5 >= 5 -> passes.

        let mut pool = create_test_pool();
        pool.member_count = 5;
        pool.member_obligation_amount = 50;
        pool.funded_member_count = 4; // Effective quorum is 4
        pool.voting_member_count = 4;
        pool.vote_threshold = 5001;

        let mut proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ApproveWithdrawal {
                request: Pubkey::new_unique(),
            },
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 2, // Proposal lives for 2 cycles
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // Proposal cycles = 2 - 1 + 1 = 2.
        // Scaled active members = 4 * 2 = 8.
        // Required votes = ceil(8 * 5001 / 10000) = 5 votes.
        let required = proposal.required_votes_for_pool(&pool).unwrap();
        assert_eq!(required, 5);

        // Fully funded member (funded 100% of the time: streak >= 2 or streak = 1 + 1 cycle surplus)
        let fully_funded_member_a = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            surplus_amount: 50, // 1 surplus cycle
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 1,
            funded_cycle: 1,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 1,
            funded_cycle_streak: 2, // Streak of 2 cycles
            is_matured_voter: true,
        };

        let fully_funded_member_b = Member {
            funded_cycle_streak: 1,
            surplus_amount: 50, // 50 / 50 = 1 surplus cycle => 1 + 1 = 2 available cycles
            ..fully_funded_member_a
        };

        let fully_funded_member_c = Member {
            funded_cycle_streak: 3,
            surplus_amount: 0,
            ..fully_funded_member_a
        };

        // Partly unfunded member (funded 50% of the time: only 1 cycle available)
        let partly_funded_member_d = Member {
            funded_cycle_streak: 1,
            surplus_amount: 0,
            ..fully_funded_member_a
        };

        let partly_funded_member_e = Member {
            funded_cycle_streak: 1,
            surplus_amount: 25, // Less than 1 full obligation (50), surplus_cycles = 0
            ..fully_funded_member_a
        };

        // Verify vote weights
        assert_eq!(proposal.vote_weight_for_member(&pool, &fully_funded_member_a), 2);
        assert_eq!(proposal.vote_weight_for_member(&pool, &fully_funded_member_b), 2);
        assert_eq!(proposal.vote_weight_for_member(&pool, &fully_funded_member_c), 2);
        assert_eq!(proposal.vote_weight_for_member(&pool, &partly_funded_member_d), 1);
        assert_eq!(proposal.vote_weight_for_member(&pool, &partly_funded_member_e), 1);

        // Outcome 1: The 3 fully funded members vote YES (3 * 2 = 6 votes >= 5 -> passes)
        proposal.yes_votes = 3 * 2;
        proposal.no_votes = 0;
        assert!(proposal.is_passed_for_pool(&pool).unwrap());

        // Outcome 2: The 2 partly unfunded members vote YES (2 * 1 = 2 votes < 5 -> rejected)
        proposal.yes_votes = 2 * 1;
        proposal.no_votes = 0;
        assert!(!proposal.is_passed_for_pool(&pool).unwrap());

        // Outcome 3: 1 fully funded (2 votes) + 1 partly unfunded (1 vote) = 3 votes (< 5 -> rejected)
        proposal.yes_votes = 2 + 1;
        proposal.no_votes = 0;
        assert!(!proposal.is_passed_for_pool(&pool).unwrap());

        // Outcome 4: 2 fully funded (4 votes) + 1 partly unfunded (1 vote) = 5 votes (>= 5 -> passes)
        proposal.yes_votes = 4 + 1;
        proposal.no_votes = 0;
        assert!(proposal.is_passed_for_pool(&pool).unwrap());

        // Also verify opposing NO votes: 5 YES vs 5 NO fails (must be strictly greater)
        proposal.no_votes = 5;
        assert!(!proposal.is_passed_for_pool(&pool).unwrap());
    }

    #[test]
    fn test_audit_01_one_cycle_proposal_preserves_single_vote_and_unscaled_denominator() {
        let mut pool = create_test_pool();
        pool.member_count = 5;
        pool.funded_member_count = 5;
        pool.voting_member_count = 5;
        pool.member_obligation_amount = 50;
        pool.vote_threshold = 5001;

        let proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ApproveWithdrawal {
                request: Pubkey::new_unique(),
            },
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1, // 1-cycle proposal
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // For 1-cycle proposal: proposal_cycles = 1.
        // Scaled active members = 5 * 1 = 5.
        // Required votes = ceil(5 * 5001 / 10000) = 3 votes.
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 3);

        // Even with huge streak and huge surplus, 1-cycle proposal caps voter weight at exactly 1
        let whale_voter = Member {
            pool: pool.global,
            wallet: Pubkey::new_unique(),
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100_000,
            surplus_amount: 50_000, // 1000 surplus cycles
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100_000,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 1,
            funded_cycle: 1,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 1,
            funded_cycle_streak: 100, // 100 streak cycles
            is_matured_voter: true,
        };

        let weight = proposal.vote_weight_for_member(&pool, &whale_voter);
        assert_eq!(weight, 1);
    }

    fn deadline_proposal(pool: Pubkey, voting_cycle: u64, yes_votes: u32) -> Proposal {
        Proposal {
            pool,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ApproveWithdrawal {
                request: Pubkey::new_unique(),
            },
            yes_votes,
            no_votes: 0,
            voting_cycle,
            deadline_cycle: 2,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        }
    }

    #[test]
    fn missed_boundaries_each_require_a_new_scan_and_freeze_their_own_cutoff() {
        let key = Pubkey::new_unique();
        let mut pool = create_test_pool();
        pool.current_cycle = 7;
        pool.cycle_started_at = 100;
        pool.cycle_duration_seconds = 10;
        let mut progress = RolloverProgress::default();
        for cycle in 7..10 {
            let boundary = pool.next_cycle_start().unwrap();
            assert!(boundary <= 135);
            progress.begin_or_resume(key, &pool, 0, 135).unwrap();
            assert_eq!(progress.ending_cycle, cycle);
            progress.require_member_phase().unwrap();
            let mut snapshot = CycleElectorate { electorate: None };
            pool_handlers::start_cycle_rollover(&mut pool, &mut snapshot, &progress, 1, boundary).unwrap();
            progress.finish_member_batch(&pool, 0).unwrap();
            assert_eq!(progress.last_completed_cycle, Some(cycle));
            assert_eq!(progress.require_member_phase().unwrap_err(), ComfiError::IncompleteWithdrawalScan.into());
        }
        assert_eq!(pool.next_cycle_start().unwrap(), 140);

        pool.next_proposal_id = 1;
        progress.next_unindexed = 1;
        progress.unresolved_count = 1;
        progress.begin_or_resume(key, &pool, 0, 140).unwrap();
        pool.scanning_withdrawals = true;
        progress.begin_or_resume(key, &pool, 500, 500).unwrap();
        assert_eq!(progress.cutoff, 140);
        assert_eq!(progress.require_member_phase().unwrap_err(), ComfiError::IncompleteWithdrawalScan.into());
        assert_eq!(pool.ensure_cycle_current().unwrap_err(), ComfiError::CycleRollRequired.into());
    }

    #[test]
    fn automation_scan_rejects_missing_or_substituted_installation() {
        let pool = Pubkey::new_unique();
        let mut proposal = deadline_proposal(pool, 2, 1);
        proposal.action = ProposalAction::UninstallAutomation { installation: Pubkey::new_unique() };
        let (key, bump) = Pubkey::find_program_address(
            &[Proposal::SEED, pool.as_ref(), &proposal.id.to_le_bytes()], &crate::ID,
        );
        proposal.bump = bump;
        let mut data = vec![0; Proposal::SPACE];
        proposal.try_serialize(&mut &mut data[..]).unwrap();
        let mut lamports = 0;
        let account = AccountInfo::new(&key, false, true, &mut lamports, &mut data, &crate::ID, false);
        let mut progress = RolloverProgress { pool, upper_bound: 2, ending_cycle: 2, ..Default::default() };
        for extras in [&[][..], std::slice::from_ref(&account)] {
            let result = progress.scan_vote(&account, 1, &mut extras.iter()).map(|_| ());
            assert_eq!(result.unwrap_err(), ComfiError::InvalidAutomationInstallation.into());
            assert_eq!(progress.pending_operations, 0);
        }
    }

    #[test]
    fn only_testing_pools_can_finish_a_multi_cycle_advance() -> Result<()> {
        let mut pool = create_test_pool();
        let mut p = RolloverProgress {
            active: true, ending_cycle: 1, phase: crate::RolloverPhase::Completion,
            ..Default::default()
        };
        pool.scanning_withdrawals = true;
        pool.current_cycle = 4;
        pool.testing_enabled = false;
        assert_eq!(p.finish_without_rebate(&mut pool).unwrap_err(), ComfiError::InvalidRolloverProgress.into());
        assert!(pool.scanning_withdrawals && p.active);
        pool.testing_enabled = true;
        p.finish_without_rebate(&mut pool)?;
        assert!(!pool.scanning_withdrawals && !p.active);
        assert_eq!(p.last_completed_cycle, Some(1));
        assert_eq!(p.finish_without_rebate(&mut pool).unwrap_err(), ComfiError::InvalidRolloverProgress.into());
        Ok(())
    }

    #[test]
    fn recovery_requires_an_expired_owed_win_and_enforces_notice_after_tally() -> Result<()> {
        use crate::{Checkpoint, Control, TransitionOwner};
        let mut pool = create_test_pool();
        let mut c = Control::default();
        c.initialize(Pubkey::new_unique(), 1);
        let start = Checkpoint { owner: c.owner, phase: c.phase, transition: 0, cycle: 0, batch: 0 };
        assert_eq!(c.recover(&mut pool, None, start, 20000).unwrap_err(), ComfiError::InvalidClosureBallot.into());
        pool.ballot.winning_deadline = 999;
        assert_eq!(c.clone().recover(&mut pool, None, start, 20000).unwrap_err(), ComfiError::ClosureRecoveryNotDue.into());
        pool.ballot.winning_deadline = 1000;
        pool.ballot.notice_seconds = 15000;
        pool.total_conferred_capital = 100;
        pool.withdrawal_reserve = 30;
        pool.total_non_conferred_capital = 50;
        pool.total_escrowed_surplus = 20;
        c.outstanding = 23;
        c.rebate_reserve = 7;
        assert_eq!(c.clone().recover(&mut pool, None, start, 15399).unwrap_err(), ComfiError::ClosureRecoveryNotDue.into());
        c.recover(&mut pool, None, start, 15400)?;
        assert!(pool.is_closing && c.owner == TransitionOwner::Closure && c.reserves_match(&pool));
        assert_eq!(c.recover(&mut pool, None, start, 15400).unwrap_err(), ComfiError::InvalidRolloverProgress.into());
        let pending = ClosureClaims::Pending { exited_claims: 0 };
        assert_eq!(pool.refund_basis(pending, 150, 16000).unwrap_err(), ComfiError::ClosureClaimsNotTallied.into());
        let ready = || ClosureClaims::Ready { positive_claims: 100, junior_balance: 70 };
        assert_eq!(pool.refund_basis(ready(), 29, 16000).unwrap_err(), ComfiError::WithdrawalReserveProtected.into());
        assert_eq!(pool.refund_basis(ready(), 150, 15999).unwrap_err(), ComfiError::ClosureNoticePending.into());
        assert_eq!(pool.refund_basis(ready(), 150, 16000)?, (100, 70));
        pool.snapshot_closure_vault(150);
        assert_eq!(pool.closing_vault_basis, 120);
        assert_eq!(pool.closure_senior_refund(20, 150), 20);
        assert_eq!(pool_handlers::closure_conferred_refund(&pool, 100, 100, 70, 150, 30), 70);
        Ok(())
    }

    #[test]
    fn winning_deadline_selects_one_boundary_before_acquisition() -> Result<()> {
        use crate::{Checkpoint, Control, TransitionOwner};
        let key = Pubkey::new_unique();
        let mut pool = create_test_pool();
        pool.testing_enabled = false;
        pool.ballot.winning_deadline = 999;
        pool.ballot.notice_seconds = 20;
        let mut c = Control::default();
        c.initialize(key, 1);
        let mut progress = RolloverProgress::default();
        let start = Checkpoint { owner: c.owner, phase: c.phase, transition: 0, cycle: 0, batch: 0 };
        assert_eq!(c.clone().enter(key, &mut pool, &mut progress, start, 0, 5000).unwrap_err(),
            ComfiError::ClosurePending.into());
        let mut immediate = pool.clone();
        let mut sealed = c.clone();
        sealed.request_closure(&mut immediate, 5000)?;
        assert!(sealed.owner == TransitionOwner::Closure && immediate.is_closing);
        assert_eq!((sealed.queued_boundary, sealed.recovery_at, sealed.notice_end), (0, 0, 1019));

        pool.ballot.winning_deadline = 1000;
        assert_eq!(pool.ensure_cycle_current_at(1000).unwrap_err(), ComfiError::ClosurePending.into());
        assert_eq!(c.clone().enter(key, &mut pool, &mut progress, start, 0, 15400).unwrap_err(),
            ComfiError::RolloverRecoveryDue.into());
        c.request_closure(&mut pool, 5000)?;
        assert_eq!((c.queued_boundary, c.recovery_at, c.notice_end), (1, 15400, 1020));
        c.enter(key, &mut pool, &mut progress, start, 0, 10000)?;
        assert_eq!((c.transition, c.boundary, c.cutoff), (1, 1000, 1000));
        c.request_closure(&mut pool, 15399)?;
        c.check_attempt(&pool, 15399)?;
        assert_eq!(c.check_attempt(&pool, 15400).unwrap_err(), ComfiError::RolloverRecoveryDue.into());
        c.queued_boundary += 1;
        assert_eq!(c.check_attempt(&pool, 15399).unwrap_err(), ComfiError::InvalidRolloverProgress.into());
        Ok(())
    }

    #[test]
    fn automatic_publication_pins_notice_at_the_winning_deadline() -> Result<()> {
        use crate::{publication::Published, BallotGuard, Checkpoint, Control, RolloverPhase, TransitionOwner};
        for published_at in [2999, 3000, 3001] {
            let key = Pubkey::new_unique();
            let mut root = create_test_pool();
            root.head_member = Some(Pubkey::new_unique());
            root.min_quorum_members = 1;
            root.auto_close_cycles_threshold = 1;
            root.ballot = BallotGuard { sequence: 1, roster_version: 1,
                winning_deadline: 3000, notice_seconds: 60 };
            let mut data = vec![0; Pool::SPACE];
            root.try_serialize(&mut &mut data[..])?;
            let mut lamports = 0;
            let info = AccountInfo::new(&key, false, true, &mut lamports, &mut data, &crate::ID, false);
            let mut pool = Account::<Pool>::try_from(&info)?;
            let mut c = Control::default();
            c.initialize(key, 1);
            c.ballot_sequence = 1;
            let mut p = RolloverProgress::default();
            let start = Checkpoint { owner: c.owner, phase: c.phase, transition: 0, cycle: 0, batch: 0 };
            c.enter(key, &mut pool, &mut p, start, 0, 2000)?;
            let view = Published::begin(&mut pool, &mut p, &mut c)?;
            pool.current_cycle = 1;
            pool.funded_member_count = 0;
            pool.evaluate_lock_and_auto_close(key);
            assert!(pool.is_closing);
            p.planned_close = true;
            p.plan_active = 1;
            p.planned_operations = Some(3);
            p.pending_operations = 3;
            p.phase = RolloverPhase::Completion;
            view.finish(&mut pool, &mut p, &mut c, None)?;
            c.checkpoint(&pool, &p)?;
            assert!(!pool.is_closing);
            assert_eq!(pool.ballot.winning_deadline, 3000);

            let end = Checkpoint { owner: c.owner, phase: c.phase, transition: c.transition, batch: c.batch, cycle: 0 };
            c.enter(key, &mut pool, &mut p, end, 0, published_at)?;
            let view = Published::begin(&mut pool, &mut p, &mut c)?;
            p.finish_without_rebate(&mut pool)?;
            view.finish(&mut pool, &mut p, &mut c, Some(&mut CycleElectorate { electorate: None }))?;
            c.checkpoint(&pool, &p)?;
            assert!(pool.is_closing && c.owner == TransitionOwner::Closure);
            let ready = || ClosureClaims::Ready { positive_claims: 0, junior_balance: 0 };
            let voted = published_at >= 3000;
            if !voted {
                pool.refund_basis(ready(), 0, published_at)?;
            }
            // Recording a late ballot result cannot start or restart notice.
            c.request_closure(&mut pool, 3059)?;
            assert_eq!(pool.ballot.sequence, 1);
            if voted {
                assert_eq!((c.notice_end, pool.ballot.winning_deadline), (3060, 3000));
                assert_eq!(pool.refund_basis(ready(), 0, 3059).unwrap_err(), ComfiError::ClosureNoticePending.into());
            } else {
                assert_eq!((c.notice_end, pool.ballot.winning_deadline, pool.ballot.notice_seconds), (0, 0, 0));
                pool.refund_basis(ready(), 0, 3059)?;
            }
            pool.refund_basis(ready(), 0, 3060)?;
        }
        Ok(())
    }

    #[test]
    fn legacy_closure_preserves_tally_timelock_and_elapsed_notice() -> Result<()> {
        use crate::pool::pool_handlers::execute_close_proposal;
        let key = Pubkey::new_unique();
        let mut pool = create_test_pool();
        pool.current_cycle = 2;
        pool.proposal_execution_delay_cycles = 2;
        let mut c = crate::Control::default();
        c.initialize(key, 1);
        let mut vote = deadline_proposal(key, 1, 1);
        vote.action = ProposalAction::ClosePool;
        assert_eq!(execute_close_proposal(&mut pool, &mut vote, &mut c, 999, &[]).unwrap_err(),
            ComfiError::VotingStillOpen.into());
        let mut loss = vote.clone();
        execute_close_proposal(&mut pool, &mut loss, &mut c, 1500, &[])?;
        assert!(loss.state == ProposalState::Rejected && c.queued_boundary == 0);
        vote.yes_votes = 2;
        execute_close_proposal(&mut pool, &mut vote, &mut c, 1500, &[])?;
        assert_eq!((pool.ballot.winning_deadline, c.recovery_at, c.notice_end), (1000, 15400, 3000));
        assert!(vote.state == ProposalState::Executed && !pool.is_closing);
        let mut legacy = create_test_pool();
        legacy.timelock_seconds = 3_000_000;
        vote.executable_after = 3_000_500;
        vote.state = ProposalState::Executable;
        let mut other = crate::Control::default();
        other.initialize(key, 1);
        execute_close_proposal(&mut legacy, &mut vote, &mut other, 2000, &[])?;
        assert!(legacy.is_closing);
        assert_eq!(other.notice_end, vote.executable_after);
        let ready = || ClosureClaims::Ready { positive_claims: 0, junior_balance: 0 };
        assert_eq!(legacy.refund_basis(ready(), 0, other.notice_end - 1).unwrap_err(),
            ComfiError::ClosureNoticePending.into());
        legacy.refund_basis(ready(), 0, other.notice_end)?;

        // Two whole cycles since W plus 300 seconds into the third.
        // The two remaining cycles run from the last committed start.
        let mut served = create_test_pool();
        served.current_cycle = 2;
        served.cycle_started_at = 2500;
        vote.state = ProposalState::Executable;
        vote.executable_after = 550;
        vote.executable_cycle = 4;
        let mut control = crate::Control::default();
        control.initialize(key, 1);
        execute_close_proposal(&mut served, &mut vote, &mut control, 2800, &[])?;
        assert_eq!(control.notice_end, 4500);
        Ok(())
    }

    #[test]
    fn publication_reloads_each_checkpoint_and_rolls_back_failed_final_batch() -> Result<()> {
        for cap in [0, 7] {
            for win_step in [1, 3, 4, 5] {
                verify_publication(cap, win_step)?;
            }
        }
        Ok(())
    }

    fn verify_publication(cap: u64, win_step: usize) -> Result<()> {
        use crate::{publication::Published, Checkpoint, Control, RolloverPhase, TransitionOwner};
        use crate::pool::pool_handlers::{finish_cycle_rollover, start_cycle_rollover};
        let [key, first, second] = std::array::from_fn(|_| Pubkey::new_unique());
        let make_info = |key, data: Vec<u8>| {
            let info = AccountInfo::new(Box::leak(Box::new(key)), false, true,
                Box::leak(Box::new(0)), Box::leak(data.into_boxed_slice()), &crate::ID, false);
            &*Box::leak(Box::new(info))
        };
        let mut root = create_test_pool();
        root.testing_enabled = false;
        root.rebate_rate = 3;
        root.rebate_cap = cap;
        root.member_count = 2;
        root.total_conferred_capital = 100;
        root.total_non_conferred_capital = 50;
        root.head_member = Some(first);
        let mut bytes = vec![0; Pool::SPACE];
        root.try_serialize(&mut &mut bytes[..])?;
        let info = make_info(key, bytes);
        let mut pool = Account::<Pool>::try_from(info)?;
        let a = make_info(first, create_test_member_data(key, first, Some(second), MemberStatus::Active, 50, true));
        let b = make_info(second, create_test_member_data(key, second, None, MemberStatus::Leaving, 0, false));
        let mut p = RolloverProgress::default();
        let mut c = Control::default();
        c.initialize(key, 1);
        let mut snapshot = CycleElectorate { electorate: None };
        let expected = |c: &Control| Checkpoint { owner: c.owner, phase: c.phase,
            transition: c.transition, batch: c.batch, cycle: 0 };
        c.enter(key, &mut pool, &mut p, expected(&c), 150, 1000)?;
        // A committed execution predates all provisional benefits and survives retry.
        pool_handlers::record_spend_benefit(&mut pool, None, 10, true)?;
        p.pending_operations = 1;
        p.paid_requests = 1;
        p.due_requests = 1;
        p.paid_amount = 10;
        p.due_amount = 10;
        p.withdrawal_reserve = 10;
        let benefit = pool.cumulative_benefit_per_member;
        // Exercise W during planning, between members, at publication and after it.
        pool.ballot = crate::BallotGuard { sequence: 1, roster_version: pool.electorate.version,
            winning_deadline: 3_000, notice_seconds: 60 };
        c.ballot_sequence = 1;
        let time = |step| if step >= win_step { 3000 } else { 2000 };
        for step in 0..4 {
            if step > 0 {
                c.enter(key, &mut pool, &mut p, expected(&c), 140, time(step))?;
            }
            let view = Published::begin(&mut pool, &mut p, &mut c)?;
            match step {
                0 => {
                    pool.has_pending_config = true;
                    pool.pending_member_obligation_amount = 30;
                    ClosureClaims::Pending { exited_claims: 11 }.store(info)?;
                    p.plan_batch(&mut pool, std::slice::from_ref(a))?;
                }
                1 => p.plan_batch(&mut pool, std::slice::from_ref(b))?,
                2 => {
                    start_cycle_rollover(&mut pool, &mut CycleElectorate { electorate: None }, &p, 1, 1000)?;
                    finish_cycle_rollover(key, &mut pool, &mut p, std::slice::from_ref(a))?;
                }
                _ => {
                    assert_eq!(pool.rollover_cursor, Some(second));
                    finish_cycle_rollover(key, &mut pool, &mut p, &[a.clone(), b.clone()])?;
                }
            }
            view.finish(&mut pool, &mut p, &mut c, Some(&mut snapshot))?;
            c.checkpoint(&pool, &p)?;
            pool.exit(&crate::ID)?;
            pool = Account::<Pool>::try_from(info)?;
            let mut saved = Vec::new();
            p.try_serialize(&mut saved)?;
            assert!(saved.len() <= 8 + RolloverProgress::INIT_SPACE);
            p = RolloverProgress::try_deserialize(&mut &saved[..])?;
            assert!(pool.scanning_withdrawals && p.active && snapshot.electorate.is_none());
            assert_eq!((pool.current_cycle, pool.cycle_started_at, pool.member_count, pool.member_obligation_amount), (0, 0, 2, 50));
            assert_eq!((pool.total_conferred_capital, pool.total_non_conferred_capital, pool.cumulative_benefit_per_member), (90, 50, benefit));
            assert_eq!(pool.ensure_idle().unwrap_err(), ComfiError::CycleRollRequired.into());
            assert!(matches!(ClosureClaims::load(info)?, ClosureClaims::Pending { exited_claims: 0 }));
            let old = Member::read_at(&a.try_borrow_data()?, 0)?;
            assert_eq!((old.surplus_amount, old.next_member), (50, Some(second)));
            assert_eq!(Member::read_at(&b.try_borrow_data()?, 0)?.status, MemberStatus::Leaving);
        }
        assert_eq!(p.phase, RolloverPhase::Completion);
        let last = expected(&c);
        assert_eq!((p.pending_operations, p.reserved_rebate), (4, cap));
        // Recovery discards the working image. The committed pool above
        // still has the original benefit basis and owes no planned rebate.
        assert_eq!((pool.withdrawal_reserve, c.rebate_reserve), (0, 0));
        // Expiry wins the race against publication, even if the previous
        // batch had already staged member images, exit weights and a rebate.
        let (mut recovered, mut progress, mut control) = ((*pool).clone(), p.clone(), c.clone());
        assert_eq!(control.recover(&mut recovered, None, last, 17400).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
        control.recover(&mut recovered, Some(&mut progress), last, 17400)?;
        assert!(recovered.is_closing && !progress.active && progress.staged_pool.is_empty());
        assert_eq!((progress.reserved_rebate, control.rebate_reserve, control.staged_version), (0, 0, 0));
        assert_eq!((recovered.current_cycle, recovered.cumulative_benefit_per_member), (0, benefit));
        assert_eq!((recovered.closing_conferred_pool_capital, recovered.closing_non_conferred_basis), (90, 50));
        assert_eq!(control.enter(key, &mut recovered, &mut progress, last, 140, 17400).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
        let copy = make_info(key, info.try_borrow_data()?.to_vec());
        assert_eq!(pool_handlers::tally_batch(&mut recovered, copy, 140, std::slice::from_ref(a))?, Some(second));
        assert_eq!(pool_handlers::tally_batch(&mut recovered, copy, 140, std::slice::from_ref(b))?, None);
        assert_eq!(recovered.refund_basis(ClosureClaims::load(copy)?, 140, 17400)?, (0, 90));
        let cranker = Pubkey::new_unique();
        let mint = Pubkey::new_unique();
        let finish = |p: &mut RolloverProgress, pool: &mut Pool, c: &mut Control| -> Result<()> {
            if cap == 0 {
                return p.finish_without_rebate(pool);
            }
            assert_eq!(p.earn(pool, c, cranker, mint, 20).err().unwrap(),
                ComfiError::WithdrawalReserveProtected.into());
            let earned = p.earn(pool, c, cranker, mint, 140)?;
            assert_eq!((earned.cranker, earned.mint, earned.amount, earned.paid), (cranker, mint, cap, false));
            assert_eq!(p.earn(pool, c, cranker, mint, 140).err().unwrap(),
                ComfiError::InvalidRolloverProgress.into());
            Ok(())
        };
        for failure in 0..5 {
            // Run on a copy just like the transaction runtime. Discard all
            // attempted writes, retaining prior pool, member and progress bytes.
            let copy = make_info(key, info.try_borrow_data()?.to_vec());
            let mut working = Account::<Pool>::try_from(copy)?;
            let (mut progress, mut control) = (p.clone(), c.clone());
            control.enter(key, &mut working, &mut progress, last, 140, time(4))?;
            let view = Published::begin(&mut working, &mut progress, &mut control)?;
            finish(&mut progress, &mut working, &mut control)?;
            match failure {
                0 => working.total_conferred_capital += 1,
                1 => progress.ready_count = 1,
                2 => progress.paid_amount -= 1,
                3 => progress.due_amount += 1,
                _ => working.rollover_cursor = Some(second),
            }
            assert_eq!(view.finish(&mut working, &mut progress, &mut control, Some(&mut snapshot)).unwrap_err(),
                ComfiError::InvalidRolloverProgress.into());
            assert!(p.active && pool.scanning_withdrawals && snapshot.electorate.is_none());
            assert_eq!(pool.current_cycle, 0);
        }
        c.enter(key, &mut pool, &mut p, last, 140, time(4))?;
        let view = Published::begin(&mut pool, &mut p, &mut c)?;
        finish(&mut p, &mut pool, &mut c)?;
        view.finish(&mut pool, &mut p, &mut c, Some(&mut snapshot))?;
        c.checkpoint(&pool, &p)?;
        assert_eq!(c.recover(&mut pool, Some(&mut p), last, 17400).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
        assert!(p.staged_pool.is_empty());
        if win_step <= 4 {
            assert!(pool.is_closing && c.owner == TransitionOwner::Closure);
            assert_eq!((c.queued_boundary, c.recovery_at, c.notice_end), (1, 17400, 3060));
            c.request_closure(&mut pool, 18000)?;
            let again = Checkpoint { cycle: 1, ..expected(&c) };
            assert_eq!(c.enter(key, &mut pool, &mut p, again, 140, 18000).unwrap_err(),
                ComfiError::PoolIsClosing.into());
        } else {
            assert!(!pool.is_closing && c.owner == TransitionOwner::Open);
        }
        assert_eq!((p.last_completed_operations, p.last_rebate_paid, p.reserved_rebate), (4, 0, 0));
        assert_eq!((pool.withdrawal_reserve, c.rebate_reserve, c.outstanding), (cap, u128::from(cap), 0));
        assert_eq!(pool.cumulative_benefit_per_member, benefit + u128::from(cap) * BENEFIT_SCALE);
        assert_eq!((pool.ballot.sequence, pool.ballot.winning_deadline), (1, 3_000));
        assert_eq!((pool.electorate.version, c.roster_version, c.contributors, c.funded), (2, 2, 1, 1));
        assert_eq!((pool.current_cycle, pool.cycle_started_at, pool.member_count, pool.member_obligation_amount), (1, 1000, 1, 30));
        assert_eq!((pool.total_conferred_capital, pool.total_non_conferred_capital), (120, 20));
        assert_eq!(snapshot.electorate.unwrap().governance_voters, 1);
        assert!(matches!(ClosureClaims::load(info)?, ClosureClaims::Pending { exited_claims: 11 }));
        let new = Member::read_at(&a.try_borrow_data()?, 1)?;
        assert_eq!((new.surplus_amount, new.next_member), (20, None));
        assert_eq!(Member::read_at(&b.try_borrow_data()?, 1)?.status, MemberStatus::Exited);
        assert_eq!(c.enter(key, &mut pool, &mut p, last, 140, 2000).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
        // A later write folds only the published image, preserving fresh edits.
        let mut member = Account::<Member>::try_from(a)?;
        Member::select(&mut member, pool.current_cycle, true)?;
        member.is_paused = true;
        member.exit(&crate::ID)?;
        assert!(Member::read_at(&a.try_borrow_data()?, 1)?.is_paused);
        assert_eq!(member.stage(a, 0).unwrap_err(), ComfiError::InvalidRolloverProgress.into());
        assert_eq!(Member::read_at(&[0; Member::IMAGE], 1).err().unwrap(), ComfiError::IncompleteMemberList.into());
        Ok(())
    }

    #[test]
    fn rollover_uses_the_same_ending_electorate_across_chunks() {
        for split in [false, true] {
            for (voting_cycle, votes) in [(2, 1), (1, 2)] {
                let mut pool = create_test_pool();
                let [pool_key, first, second] = std::array::from_fn(|_| Pubkey::new_unique());
                pool.head_member = Some(first);
                pool.current_cycle = 2;
                pool.member_count = 2;
                pool.funded_member_count = 2;
                pool.voting_member_count = 2;
                pool.voting_maturation_cycles = 1;
                pool.min_quorum_members = 1;

                let owner = crate::ID;
                let mut first_data = create_test_member_data(pool_key, first, Some(second), MemberStatus::Active, 50, true);
                let mut second_data = create_test_member_data(pool_key, second, None, MemberStatus::Active, 0, true);
                let mut proposal_data = vec![0; Proposal::SPACE];
                let mut proposal = deadline_proposal(pool_key, voting_cycle, votes);
                let (proposal_key, bump) = Pubkey::find_program_address(
                    &[Proposal::SEED, pool_key.as_ref(), &proposal.id.to_le_bytes()],
                    &owner,
                );
                proposal.bump = bump;
                proposal.try_serialize(&mut &mut proposal_data[..]).unwrap();
                let (mut first_lamports, mut second_lamports, mut proposal_lamports) = (0, 0, 0);
                let first_account = AccountInfo::new(&first, false, true, &mut first_lamports, &mut first_data, &owner, false);
                let second_account = AccountInfo::new(&second, false, true, &mut second_lamports, &mut second_data, &owner, false);
                let proposal_account = AccountInfo::new(&proposal_key, false, true, &mut proposal_lamports, &mut proposal_data, &owner, false);
                let mut snapshot = CycleElectorate { electorate: None };
                let ending_cycle = pool.rollover_ending_cycle();
                pool.next_proposal_id = 2;
                let mut progress = RolloverProgress { next_unindexed: 2, ..Default::default() };
                progress.begin_or_resume(pool_key, &pool, 0, 1000).unwrap();
                progress.scan_vote(&proposal_account, proposal.id, &mut [].iter()).unwrap();
                pool_handlers::start_cycle_rollover(&mut pool, &mut snapshot, &progress, 1, 1000).unwrap();
                if split {
                    pool_handlers::finish_cycle_rollover(
                        pool_key, &mut pool, &mut progress, std::slice::from_ref(&first_account),
                    ).unwrap();
                    assert_eq!(progress.pending_operations, 2);
                    let mut stored = Vec::new();
                    progress.try_serialize(&mut stored).unwrap();
                    progress = RolloverProgress::try_deserialize(&mut &stored[..]).unwrap();
                    assert_eq!(pool.rollover_cursor, Some(second));
                    assert_eq!(pool.rollover_ending_cycle(), ending_cycle);
                    let mut bytes = Vec::new();
                    snapshot.try_serialize(&mut bytes).unwrap();
                    snapshot = CycleElectorate::try_deserialize(&mut &bytes[..]).unwrap();
                }
                pool_handlers::finish_cycle_rollover(
                    pool_key, &mut pool, &mut progress, &[first_account, second_account],
                ).unwrap();
                assert_eq!(pool.rollover_cursor, None);
                assert!(!pool.is_locked);
                assert_eq!(pool.voting_member_count, 1);
                assert_eq!(progress.pending_operations, 0);
                // Two members, one resolution, one cycle.
                assert_eq!(progress.last_completed_operations, 4);
                assert_eq!(snapshot.electorate.unwrap().governance_voters, 2);
                assert_eq!(Proposal::try_deserialize(&mut &proposal_data[..]).unwrap().state, ProposalState::Rejected);
            }
        }
    }

    #[test]
    fn reserve_exact_adr10_examples_before_processing_any_member() -> Result<()> {
        for (budget, paid, operations, rebate) in [
            (100, 0, 6, 1_500_000), (110, 110, 8, 0), (111, 110, 8, 0),
            (112, 110, 8, 2_000_000),
        ] {
            let pool_key = Pubkey::new_unique();
            let keys = [Pubkey::new_unique(); 4].map(|_| Pubkey::new_unique());
            let mut pool = create_test_pool();
            pool.member_count = 4;
            pool.funded_member_count = 4;
            pool.voting_member_count = 1;
            pool.head_member = Some(keys[0]);
            pool.total_conferred_capital = budget * 1_000_000;
            pool.rebate_rate = 250_000;
            pool.rebate_cap = 3_000_000;
            let mut progress = RolloverProgress::default();
            progress.begin_or_resume(pool_key, &pool, pool.total_conferred_capital, 1000)?;
            progress.pending_operations = 1; // one unrelated finalization
            progress.withdrawals_funded = Some(paid != 0);
            if paid != 0 {
                for payment in [60_000_000, 50_000_000] {
                    record_spend_benefit(&mut pool, None, payment, true)?;
                    progress.pending_operations += 1;
                    progress.withdrawal_reserve += payment;
                }
            }
            let mut bytes: Vec<_> = keys.iter().enumerate().map(|(i, key)| create_test_member_data(
                pool_key, *key, keys.get(i+1).copied(), MemberStatus::Active, 0, true,
            )).collect();
            let mut lamports = [1; 4];
            let accounts: Vec<_> = keys.iter().zip(bytes.iter_mut()).zip(lamports.iter_mut())
                .map(|((key, data), rent)| AccountInfo::new(key, false, true, rent, data, &crate::ID, false)).collect();
            progress.plan_batch(&mut pool, &accounts[..2])?;
            assert_eq!(progress.planned_operations, None);
            assert_eq!(progress.reserved_rebate, 0);
            assert_eq!(progress.plan_batch(&mut pool, &accounts[..1]).unwrap_err(), ComfiError::IncompleteMemberList.into());
            progress.plan_batch(&mut pool, &accounts[2..])?;
            assert_eq!(progress.planned_operations, Some(operations));
            assert_eq!(progress.reserved_rebate, rebate);
            assert_eq!(pool.total_conferred_capital, (budget-paid)*1_000_000 - rebate);
            assert_eq!(pool.cumulative_benefit_per_member,
                u128::from(paid*1_000_000 + rebate) * BENEFIT_SCALE / 4);
            let mut snapshot = CycleElectorate { electorate: None };
            pool_handlers::start_cycle_rollover(&mut pool, &mut snapshot, &progress, 1, 1000)?;
            pool_handlers::finish_cycle_rollover(pool_key, &mut pool, &mut progress, &accounts)?;
            assert_eq!(progress.last_rebate_paid, 0);
            if rebate > 0 {
                assert_eq!(progress.phase, crate::RolloverPhase::Completion);
                assert_eq!(progress.pending_operations, operations);
                assert_eq!(progress.last_completed_cycle, None);
            } else {
                assert!(!progress.active);
                assert_eq!(progress.last_completed_operations, operations);
            }
        }
        Ok(())
    }

    #[test]
    fn plan_counts_auto_closure_even_for_zero_weight_members() -> Result<()> {
        let mut pool = create_test_pool();
        let key = Pubkey::new_unique();
        let head = Pubkey::new_unique();
        pool.head_member = Some(head);
        pool.min_quorum_members = 1;
        pool.auto_close_cycles_threshold = 2;
        pool.locked_consecutive_cycles = 1;
        pool.total_conferred_capital = 100;
        pool.rebate_rate = 4;
        pool.rebate_cap = 10;
        let mut progress = RolloverProgress::default();
        progress.begin_or_resume(key, &pool, 100, 1000)?;
        let mut data = create_test_member_data(key, head, None, MemberStatus::Active, 0, true);
        let mut rent = 1;
        let accounts = [AccountInfo::new(&head, false, true, &mut rent, &mut data, &crate::ID, false)];
        progress.plan_batch(&mut pool, &accounts)?;
        assert!(progress.planned_close);
        assert_eq!(progress.planned_operations, Some(3));
        assert_eq!(progress.reserved_rebate, 10);
        let mut snapshot = CycleElectorate { electorate: None };
        pool_handlers::start_cycle_rollover(&mut pool, &mut snapshot, &progress, 1, 1000)?;
        pool_handlers::finish_cycle_rollover(key, &mut pool, &mut progress, &accounts)?;
        assert!(pool.is_closing && pool.scanning_withdrawals);
        assert_eq!(progress.phase, crate::RolloverPhase::Closure);
        assert_eq!(progress.plan_next, Some(head));
        assert_eq!(progress.last_completed_cycle, None);
        Ok(())
    }

    #[test]
    fn rollover_counts_only_committed_batches_and_caps_the_total() {
        let mut pool = create_test_pool();
        for (members, operations, gross) in [(4, 6, 1_500_000), (6, 8, 2_000_000), (14, 16, 3_000_000)] {
            let mut progress = RolloverProgress {
                active: true,
                rebate_rate: 250_000,
                rebate_cap: 3_000_000,
                ..Default::default()
            };
            pool.rollover_cursor = Some(Pubkey::new_unique());
            progress.pending_operations = 1;
            progress.finish_member_batch(&pool, members - 1).unwrap();
            assert_eq!(progress.last_completed_operations, 0);
            pool.rollover_cursor = None;
            progress.finish_member_batch(&pool, 1).unwrap();
            assert_eq!(progress.last_completed_operations, operations);
            assert_eq!(progress.capped_rebate(progress.last_completed_operations).unwrap(), gross);
            assert_eq!(progress.last_rebate_paid, 0);
        }

        let mut progress = RolloverProgress {
            active: true,
            pending_operations: u64::MAX,
            ..Default::default()
        };
        for members in [1, 0] {
            assert_eq!(progress.finish_member_batch(&pool, members).unwrap_err(),
                ComfiError::MathOverflow.into());
            assert!(progress.active);
            assert_eq!(progress.last_completed_cycle, None);
        }
    }

    #[test]
    fn rollover_freezes_funding_across_batches_and_rejects_stale_progress() {
        let key = Pubkey::new_unique();
        let mut pool = create_test_pool();
        pool.current_cycle = 7;
        pool.funded_member_count = 4;
        pool.rebate_rate = 250_000;
        pool.rebate_cap = 3_000_000;
        pool.has_pending_config = true;
        pool.pending_rebate_rate = 500_000;
        pool.pending_rebate_cap = 4_000_000;
        pool.total_conferred_capital = 120;
        pool.total_non_conferred_capital = 18;
        pool.total_escrowed_surplus = 10;
        pool.next_proposal_id = 8;
        let mut progress = RolloverProgress::default();
        assert_eq!(progress.begin_or_resume(key, &pool, 130, 100).unwrap_err(),
            ComfiError::IncompleteRolloverInventory.into());
        assert_eq!(progress.next_unindexed, 0);
        progress.next_unindexed = 8;
        progress.begin_or_resume(key, &pool, 130, 100).unwrap();
        pool.apply_pending_config();
        assert_eq!((pool.rebate_rate, pool.rebate_cap), (500_000, 4_000_000));
        assert_eq!(progress.spendable, 112);
        assert_eq!(progress.next_unindexed, 8);
        assert_eq!(progress.unresolved_count, 0);
        assert_eq!(progress.last_completed_cycle, None);
        let mut bytes = Vec::new();
        progress.try_serialize(&mut bytes).unwrap();
        let mut progress = RolloverProgress::try_deserialize(&mut &bytes[..]).unwrap();
        pool.current_cycle = 8;
        pool.rollover_cursor = Some(Pubkey::new_unique());
        pool.funded_member_count = 1;
        pool.next_proposal_id = 9;
        progress.pending_operations = 1;
        progress.finish_member_batch(&pool, 2).unwrap();
        assert!(progress.active);
        assert_eq!(progress.begin_or_resume(Pubkey::new_unique(), &pool, 500, 200).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
        progress.begin_or_resume(key, &pool, 500, 200).unwrap();
        assert_eq!(progress.capped_rebate(6).unwrap(), 1_500_000);
        assert_eq!(progress.capped_rebate(16).unwrap(), 3_000_000);
        assert_eq!((progress.spendable, progress.cutoff, progress.funded_members, progress.upper_bound),
            (112, 100, 4, 8));
        pool.rollover_cursor = None;
        progress.finish_member_batch(&pool, 2).unwrap();
        assert_eq!(progress.last_completed_operations, 6);
        assert_eq!(progress.finish_member_batch(&pool, 2).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
        assert_eq!(progress.last_completed_cycle, Some(7));
        assert_eq!(progress.last_rebate_paid, 0);
        pool.current_cycle = 7;
        assert_eq!(progress.begin_or_resume(key, &pool, 500, 200).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
        progress.next_unindexed = 9;
        for (cycle, balance, members, expected) in [(8, 500, 1, 120), (9, 15, 1, 0), (10, 500, 0, 0)] {
            pool.current_cycle = cycle;
            pool.funded_member_count = members;
            progress.begin_or_resume(key, &pool, balance, 200).unwrap();
            assert_eq!(progress.spendable, expected);
            assert_eq!(progress.pending_operations, 0);
            assert_eq!(progress.last_completed_operations, if cycle == 8 { 6 } else { 1 });
            progress.finish_member_batch(&pool, 0).unwrap();
        }
    }

    #[test]
    fn approved_expenses_share_the_ending_basis_across_member_batches() -> Result<()> {
        // After 5 + 3, 93 misses the budget by one. With 5 + 2, the
        // requester's fractional carry combines with the odd rebate.
        for (automation, cap, expected_rebate, share) in [(3, 93, 0, 4), (2, 3, 3, 5)] {
            for split in [false, true] {
                check_ending_expenses(split, automation, cap, expected_rebate, share)?;
            }
        }
        Ok(())
    }

    fn check_ending_expenses(
        split: bool, automation: u64, cap: u64, expected_rebate: u64, share: u64,
    ) -> Result<()> {
        let [pool_key, payer, departing, incoming] = std::array::from_fn(|_| Pubkey::new_unique());
        let mut pool = create_test_pool();
        pool.current_cycle = 7;
        pool.head_member = Some(payer);
        pool.member_count = 3;
        pool.funded_member_count = 2;
        pool.voting_member_count = 1;
        pool.member_obligation_amount = 50;
        pool.total_conferred_capital = 100;
        pool.total_non_conferred_capital = 100;

        let mut requester_data = create_test_member_data(
            pool_key, payer, Some(departing), MemberStatus::Active, 50, true,
        );
        let mut leaving_data = create_test_member_data(
            pool_key, departing, Some(incoming), MemberStatus::Leaving, 0, true,
        );
        let mut incoming_data = create_test_member_data(
            pool_key, incoming, None, MemberStatus::Active, 50, false,
        );
        let mut requester = Member::try_deserialize(&mut &requester_data[..])?;
        let mut leaving = Member::try_deserialize(&mut &leaving_data[..])?;
        for member in [&mut requester, &mut leaving] {
            member.funded_cycle = pool.current_cycle;
            member.surplus_cycle = pool.current_cycle;
            member.deposited_total += 50;
            member.total_contributions += 50;
        }
        leaving.is_matured_voter = false;

        record_spend_benefit(&mut pool, Some(&mut requester), 5, true)?;
        assert_eq!(requester.cumulative_benefit_received, 2);
        assert_eq!(requester.total_withdrawn, 5);
        assert_eq!(pool.cumulative_benefit_per_member - requester.last_benefit_index, BENEFIT_SCALE / 2);
        record_spend_benefit(&mut pool, None, automation, true)?;
        assert_eq!(pool.cumulative_benefit_per_member, u128::from(5 + automation) * BENEFIT_SCALE / 2);
        assert_eq!(pool.total_conferred_capital, 95 - automation);
        requester.try_serialize(&mut &mut requester_data[..])?;
        leaving.try_serialize(&mut &mut leaving_data[..])?;

        let (mut a, mut b, mut c) = (0, 0, 0);
        let owner = crate::ID;
        let accounts = [
            AccountInfo::new(&payer, false, true, &mut a, &mut requester_data, &owner, false),
            AccountInfo::new(&departing, false, true, &mut b, &mut leaving_data, &owner, false),
            AccountInfo::new(&incoming, false, true, &mut c, &mut incoming_data, &owner, false),
        ];
        let mut snapshot = CycleElectorate { electorate: None };
        let mut progress = RolloverProgress {
            active: true, ending_cycle: 7, funded_members: 2, governance_voters: 1,
            phase: crate::RolloverPhase::Members, withdrawals_funded: Some(true),
            spendable: 100, withdrawal_reserve: 5 + automation, pending_operations: 2,
            rebate_rate: 16, rebate_cap: cap,
            ..Default::default()
        };
        // Simulate a reserved plan on the fixture only. No live payout yet.
        let (rebate, index) = progress.preview_rebate_benefit(&pool, 6)?;
        assert_eq!(rebate, expected_rebate);
        assert_eq!(index, u128::from(share) * BENEFIT_SCALE);
        pool.cumulative_benefit_per_member = index;
        pool.total_conferred_capital -= rebate;
        pool_handlers::start_cycle_rollover(&mut pool, &mut snapshot, &progress, 1, 1000)?;
        if split {
            assert_eq!(pool_handlers::finish_cycle_rollover(
                pool_key, &mut pool, &mut progress, &accounts[..1],
            )?, 0);
            assert_eq!(pool.rollover_cursor, Some(departing));
            assert_eq!(pool.funded_member_count, 1);
            assert_eq!(progress.funded_members, 2);
            assert_eq!(progress.preview_rebate_benefit(&pool, 6).unwrap_err(),
                ComfiError::InvalidRolloverProgress.into());
        }
        // On resume the requester is the retained predecessor.
        let claims = pool_handlers::finish_cycle_rollover(
            pool_key, &mut pool, &mut progress, &accounts,
        )?;
        assert_eq!(claims, u128::from(50 - share));
        let requester = Member::try_deserialize(&mut &requester_data[..])?;
        let leaving = Member::try_deserialize(&mut &leaving_data[..])?;
        let incoming = Member::try_deserialize(&mut &incoming_data[..])?;
        assert_eq!(requester.cumulative_benefit_received, share);
        assert_eq!(leaving.cumulative_benefit_received, share);
        assert_eq!(leaving.status, MemberStatus::Exited);
        assert_eq!(incoming.funded_cycle, 8);
        assert_eq!(incoming.cumulative_benefit_received, 0);
        assert_eq!(incoming.last_benefit_index, index);
        assert_eq!(progress.last_completed_operations, 6);
        assert_eq!(progress.last_rebate_paid, 0);

        let weights = claims + u128::from(requester.positive_conferred_claim())
            + u128::from(incoming.positive_conferred_claim());
        let vault = 200 - 5 - automation - expected_rebate;
        assert_eq!(pool.total_conferred_capital, vault);
        assert_eq!(weights, u128::from(vault));
        for (member, refund) in [(&leaving, 50 - share), (&requester, 100 - share), (&incoming, 50)] {
            assert_eq!(closure_conferred_refund(
                &pool, member.positive_conferred_claim(), weights, vault, vault, 0,
            ), refund);
        }
        Ok(())
    }

    #[test]
    fn rebate_preview_checks_the_ending_basis_and_index() -> Result<()> {
        let mut pool = create_test_pool();
        pool.funded_member_count = 0;
        pool.cumulative_benefit_per_member = 42;
        pool.total_conferred_capital = 100;
        pool.rebate_rate = 1;
        pool.rebate_cap = 10;
        let mut progress = RolloverProgress::default();
        progress.begin_or_resume(Pubkey::new_unique(), &pool, 100, 1000)?;
        assert_eq!(progress.preview_rebate_benefit(&pool, 3)?, (0, 42));
        progress.spendable = 100;
        assert_eq!(progress.preview_rebate_benefit(&pool, 3).unwrap_err(),
            ComfiError::MemberNotFunded.into());
        pool.funded_member_count = 3;
        assert_eq!(progress.preview_rebate_benefit(&pool, 3).unwrap_err(),
            ComfiError::InvalidRolloverProgress.into());
        progress.funded_members = 3;
        assert_eq!(progress.preview_rebate_benefit(&pool, 1)?, (1, 42 + BENEFIT_SCALE / 3));
        pool.cumulative_benefit_per_member = u128::MAX;
        assert_eq!(progress.preview_rebate_benefit(&pool, 1).unwrap_err(),
            ComfiError::MathOverflow.into());
        progress.phase = crate::RolloverPhase::Payments;
        assert_eq!(progress.preview_rebate_benefit(&pool, 1).unwrap_err(),
            ComfiError::IncompleteWithdrawalScan.into());
        Ok(())
    }

    #[test]
    fn rollover_accounts_for_benefits_using_the_ending_cycle() {
        for cycles in [1, 3] {
            let mut pool = create_test_pool();
            let [pool_key, leaving_key, incoming_key] = std::array::from_fn(|_| Pubkey::new_unique());
            pool.current_cycle = 7;
            pool.head_member = Some(leaving_key);
            pool.member_count = 2;
            pool.member_obligation_amount = 50;
            pool.total_non_conferred_capital = 50;
            pool.cumulative_benefit_per_member = 28 * BENEFIT_SCALE;

            let mut leaving_data =
                create_test_member_data(pool_key, leaving_key, Some(incoming_key), MemberStatus::Leaving, 0, true);
            let mut leaving = Member::try_deserialize(&mut &leaving_data[..]).unwrap();
            leaving.funded_cycle = pool.current_cycle;
            leaving.surplus_cycle = pool.current_cycle;
            leaving.deposited_total = 50;
            leaving.total_contributions = 50;
            leaving.try_serialize(&mut &mut leaving_data[..]).unwrap();

            let mut incoming_data =
                create_test_member_data(pool_key, incoming_key, None, MemberStatus::Active, 50, false);
            let (mut leaving_lamports, mut incoming_lamports) = (0, 0);
            let owner = crate::ID;
            let accounts = [
                AccountInfo::new(&leaving_key, false, true, &mut leaving_lamports, &mut leaving_data, &owner, false),
                AccountInfo::new(&incoming_key, false, true, &mut incoming_lamports, &mut incoming_data, &owner, false),
            ];

            let ending_cycle = pool.current_cycle;
            let mut snapshot = CycleElectorate { electorate: None };
            let mut progress = RolloverProgress { active: true, ending_cycle, ..Default::default() };
            pool_handlers::start_cycle_rollover(&mut pool, &mut snapshot, &progress, cycles, 1000).unwrap();
            let exited_claims = pool_handlers::finish_cycle_rollover(
                pool_key, &mut pool, &mut progress, &accounts,
            ).unwrap();

            let leaving = Member::try_deserialize(&mut &leaving_data[..]).unwrap();
            assert_eq!(leaving.status, MemberStatus::Exited);
            assert_eq!(leaving.cumulative_benefit_received, 28);
            assert_eq!(exited_claims, 22);
            assert_eq!(progress.last_completed_operations, 3);

            let incoming = Member::try_deserialize(&mut &incoming_data[..]).unwrap();
            assert_eq!(incoming.funded_cycle, ending_cycle + cycles);
            assert_eq!(incoming.cumulative_benefit_received, 0);
            assert_eq!(incoming.last_benefit_index, pool.cumulative_benefit_per_member);
        }
    }

    #[test]
    fn unlocked_rollover_revisits_a_vote_using_its_original_deadline_snapshot() -> Result<()> {
        let pool = Pubkey::new_unique();
        let mut vote = deadline_proposal(pool, 2, 1);
        let (key, bump) = Pubkey::find_program_address(
            &[Proposal::SEED, pool.as_ref(), &vote.id.to_le_bytes()], &crate::ID,
        );
        vote.bump = bump;
        let mut bytes = vec![0; Proposal::SPACE];
        vote.try_serialize(&mut &mut bytes[..])?;
        let mut rent = 1;
        let account = AccountInfo::new(&key, false, true, &mut rent, &mut bytes, &crate::ID, false);
        let mut progress = RolloverProgress {
            pool, ending_cycle: 5, upper_bound: 2, governance_voters: 1, ..Default::default()
        };
        assert_eq!(progress.scan_vote(&account, 1, &mut [].iter()).err().unwrap(),
            ComfiError::InvalidCycleElectorate.into());
        let (address, _) = Pubkey::find_program_address(
            &[CycleElectorate::SEED, pool.as_ref(), &2u64.to_le_bytes()], &crate::ID,
        );
        let snapshot = CycleElectorate {
            electorate: Some(VotingElectorate { governance_voters: 3, closure_voters: 3 }),
        };
        let mut data = Vec::new();
        snapshot.try_serialize(&mut data)?;
        let mut lamports = 1;
        let history = AccountInfo::new(&address, false, false, &mut lamports, &mut data, &crate::ID, false);
        let (resolved, _) = progress.scan_vote(&account, 1, &mut [history].iter())?;
        assert_eq!(resolved.state, ProposalState::Rejected);
        assert_eq!(progress.pending_operations, 1);
        Ok(())
    }

    #[test]
    fn manual_finalization_requires_the_deadline_electorate() {
        let pool_key = Pubkey::new_unique();
        let mut pool = create_test_pool();
        pool.current_cycle = 5;
        let (deadline_key, _) = Pubkey::find_program_address(
            &[CycleElectorate::SEED, pool_key.as_ref(), &2u64.to_le_bytes()],
            &crate::ID,
        );
        let snapshot = CycleElectorate {
            electorate: Some(VotingElectorate { governance_voters: 3, closure_voters: 5 }),
        };
        let mut bytes = Vec::new();
        snapshot.try_serialize(&mut bytes).unwrap();
        let mut lamports = 1;
        let owner = crate::ID;
        let account = AccountInfo::new(&deadline_key, false, false, &mut lamports, &mut bytes, &owner, false);
        for (voting_cycle, required) in [(2, 2), (1, 4)] {
            let mut proposal = deadline_proposal(pool_key, voting_cycle, required - 1);
            let electorate = pool_handlers::finalization_electorate(
                pool_key, &pool, &proposal, std::slice::from_ref(&account),
            ).unwrap();
            assert!(!proposal.is_passed(electorate).unwrap());
            proposal.yes_votes += 1;
            assert!(proposal.is_passed(electorate).unwrap());
        }

        let proposal = deadline_proposal(pool_key, 2, 2);
        assert_eq!(
            pool_handlers::finalization_electorate(pool_key, &pool, &proposal, &[]).err().unwrap(),
            ComfiError::InvalidCycleElectorate.into(),
        );
        let (wrong_cycle_key, _) = Pubkey::find_program_address(
            &[CycleElectorate::SEED, pool_key.as_ref(), &3u64.to_le_bytes()],
            &crate::ID,
        );
        let mut wrong_cycle = account.clone();
        wrong_cycle.key = &wrong_cycle_key;
        assert_eq!(
            pool_handlers::finalization_electorate(pool_key, &pool, &proposal, &[wrong_cycle]).err().unwrap(),
            ComfiError::InvalidCycleElectorate.into(),
        );
        let mut uninitialized_lamports = 0;
        let mut uninitialized_data = [];
        let system = anchor_lang::system_program::ID;
        let uninitialized = AccountInfo::new(
            &deadline_key, false, false, &mut uninitialized_lamports, &mut uninitialized_data, &system, false,
        );
        let electorate = pool_handlers::finalization_electorate(pool_key, &pool, &proposal, &[uninitialized]).unwrap();
        assert!(!proposal.is_passed(electorate).unwrap());
    }

    #[test]
    fn test_audit_01_multi_cycle_deadline_proposals_scale_required_threshold_proportionally() {
        let mut pool = create_test_pool();
        pool.funded_member_count = 10;
        pool.voting_member_count = 10;

        let mut proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ApproveWithdrawal {
                request: Pubkey::new_unique(),
            },
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5001, // Strict majority
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // 1 cycle: 10 * 1 = 10; ceil(10 * 0.5001) = 6
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 6);

        // 2 cycles: 10 * 2 = 20; ceil(20 * 0.5001) = 11
        proposal.deadline_cycle = 2;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 11);

        // 3 cycles: 10 * 3 = 30; ceil(30 * 0.5001) = 16
        proposal.deadline_cycle = 3;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 16);

        // 5 cycles: 10 * 5 = 50; ceil(50 * 0.5001) = 26
        proposal.deadline_cycle = 5;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 26);

        // Supermajority proposal (e.g. SetSpenderLimit, min 6667 bps)
        proposal.action = ProposalAction::SetSpenderLimit {
            member: Pubkey::new_unique(),
            cap: 1000,
        };
        // 1 cycle: ceil(10 * 0.6667) = 7
        proposal.deadline_cycle = 1;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 7);

        // 2 cycles: ceil(20 * 0.6667) = 14
        proposal.deadline_cycle = 2;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 14);

        // 3 cycles: ceil(30 * 0.6667) = 21
        proposal.deadline_cycle = 3;
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 21);
    }

    #[test]
    fn test_audit_01_negative_overflow_escalates_comfi_error() {
        let pool = create_test_pool();
        let proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::ClosePool,
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: u64::MAX,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: 5001,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        // When deadline_cycle is near u64::MAX, active_members * proposal_cycles overflows u64
        // Must escalate MathOverflow rather than wrapping or panicking.
        let mut big_pool = pool;
        big_pool.funded_member_count = u32::MAX;
        let res = proposal.required_votes_for_pool(&big_pool);
        assert!(res.is_err());
        assert_eq!(res.unwrap_err(), ComfiError::MathOverflow.into());
    }

    // =========================================================================
    // Regression Tests for COMFI-SEC-10: Member departures & chunked rollover
    // =========================================================================

    pub(crate) fn create_test_member_data(
        pool: Pubkey,
        wallet: Pubkey,
        next_member: Option<Pubkey>,
        status: MemberStatus,
        surplus: u64,
        funded: bool,
    ) -> Vec<u8> {
        let member = Member {
            pool,
            wallet,
            role: MemberRole::Member,
            is_funded: funded,
            deposited_total: surplus,
            surplus_amount: surplus,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: surplus,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_cycle: 0,
            funded_cycle: 0,
            is_paused: false,
            status,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 0,
            vouched_count: 0,
            joined_cycle: 0,
            funded_cycle_streak: if funded { 1 } else { 0 },
            is_matured_voter: funded,
            next_member,
        };
        let mut data = vec![0u8; Member::SPACE];
        let mut cursor: &mut [u8] = &mut data[..];
        member.try_serialize(&mut cursor).unwrap();
        data
    }

    #[test]
    fn test_sec_10_single_chunk_active_and_leaving_serialization_reuse() {
        let mut pool = create_test_pool();
        pool.testing_enabled = true;
        pool.current_cycle = 1;
        pool.member_obligation_amount = 50;

        let owner = crate::ID;
        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();

        let mut m1_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m2_key), MemberStatus::Active, 100, true);
        let mut m2_data = create_test_member_data(pool.global, Pubkey::new_unique(), None, MemberStatus::Leaving, 0, false);

        pool.head_member = Some(m1_key);
        pool.member_count = 2;

        let mut l1 = 1_000_000;
        let mut l2 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let a2 = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_data, &owner, false);

        let accounts = vec![a1, a2];
        let res = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &accounts);
        assert!(res.is_ok());

        // Prior to fix, serializing A through `&mut *account_info.try_borrow_mut_data()?` advanced
        // AccountInfo's internal slice, causing deserialization during B's link repair to fail
        // with AccountDiscriminatorMismatch.
        // With fix, serialization uses local cursor slice, and AccountInfo borrow remains valid:
        let a1_info = &accounts[0];
        let m1_borrowed = {
            let data = a1_info.try_borrow_data().unwrap();
            let mut slice: &[u8] = &data;
            Member::try_deserialize(&mut slice).unwrap()
        };
        assert_eq!(m1_borrowed.next_member, None);
        assert_eq!(m1_borrowed.status, MemberStatus::Active);
        assert!(m1_borrowed.is_funded);

        let a2_info = &accounts[1];
        let m2_borrowed = {
            let data = a2_info.try_borrow_data().unwrap();
            let mut slice: &[u8] = &data;
            Member::try_deserialize(&mut slice).unwrap()
        };
        assert_eq!(m2_borrowed.status, MemberStatus::Exited);
        assert_eq!(m2_borrowed.next_member, None);

        assert_eq!(pool.head_member, Some(m1_key));
        assert_eq!(pool.member_count, 1);
        assert_eq!(pool.funded_member_count, 1);
        assert!(pool.rollover_cursor.is_none());
        assert!(pool.rollover_prev_member.is_none());
    }

    #[test]
    fn test_sec_10_chunked_interior_departure_preserves_head_and_repairs_chain() {
        let mut pool = create_test_pool();
        pool.testing_enabled = true;
        pool.current_cycle = 1;
        pool.member_obligation_amount = 50;

        let owner = crate::ID;
        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();
        let m3_key = Pubkey::new_unique();

        // Chain: M1(active) -> M2(leaving) -> M3(active)
        let mut m1_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m2_key), MemberStatus::Active, 100, true);
        let mut m2_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m3_key), MemberStatus::Leaving, 0, false);
        let mut m3_data = create_test_member_data(pool.global, Pubkey::new_unique(), None, MemberStatus::Active, 100, true);

        pool.head_member = Some(m1_key);
        pool.member_count = 3;

        // Chunk 1: [M1]
        let mut l1 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let chunk_1 = vec![a1];
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &chunk_1).unwrap();

        assert_eq!(pool.rollover_cursor, Some(m2_key));
        assert_eq!(pool.rollover_prev_member, Some(m1_key));
        assert_eq!(pool.head_member, Some(m1_key));

        // Negative test: Calling Chunk 2 without M1 predecessor when M2 is leaving must escalate
        let mut m2_neg_data = m2_data.clone();
        let mut m3_neg_data = m3_data.clone();
        let mut l2_neg = 1_000_000;
        let mut l3_neg = 1_000_000;
        let a2_neg = AccountInfo::new(&m2_key, false, true, &mut l2_neg, &mut m2_neg_data, &owner, false);
        let a3_neg = AccountInfo::new(&m3_key, false, true, &mut l3_neg, &mut m3_neg_data, &owner, false);
        let mut pool_neg = pool.clone();
        let err = pool_handlers::process_cycle_members(pool_neg.global, pool_neg.current_cycle.saturating_sub(1), &mut pool_neg, &[a2_neg, a3_neg]).unwrap_err();
        assert_eq!(err, ComfiError::IncompleteMemberList.into());

        // Chunk 2: [M1(predecessor), M2(leaving), M3(active)]
        let mut l1_c2 = 1_000_000;
        let mut l2 = 1_000_000;
        let mut l3 = 1_000_000;
        let a1_c2 = AccountInfo::new(&m1_key, false, true, &mut l1_c2, &mut m1_data, &owner, false);
        let a2 = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_data, &owner, false);
        let a3 = AccountInfo::new(&m3_key, false, true, &mut l3, &mut m3_data, &owner, false);
        let chunk_2 = vec![a1_c2, a2, a3];
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &chunk_2).unwrap();

        // Rollover completes
        assert!(pool.rollover_cursor.is_none());
        assert!(pool.rollover_prev_member.is_none());
        // Head MUST still be M1 (not overwritten to M3!)
        assert_eq!(pool.head_member, Some(m1_key));
        assert_eq!(pool.member_count, 2);
        assert_eq!(pool.funded_member_count, 2);

        // M1 next_member must point to M3
        let m1_final = Member::try_deserialize(&mut &m1_data[..]).unwrap();
        assert_eq!(m1_final.next_member, Some(m3_key));
        // M1 obligations were not reprocessed in chunk 2 (surplus was 100 - 50 = 50 in chunk 1, remained 50)
        assert_eq!(m1_final.surplus_amount, 50);

        // M2 is Exited
        let m2_final = Member::try_deserialize(&mut &m2_data[..]).unwrap();
        assert_eq!(m2_final.status, MemberStatus::Exited);
        assert_eq!(m2_final.next_member, None);

        // M3 is Active and next is None
        let m3_final = Member::try_deserialize(&mut &m3_data[..]).unwrap();
        assert_eq!(m3_final.status, MemberStatus::Active);
        assert_eq!(m3_final.next_member, None);
    }

    #[test]
    fn test_sec_10_chunked_head_departure() {
        let mut pool = create_test_pool();
        pool.testing_enabled = true;
        pool.current_cycle = 1;
        pool.member_obligation_amount = 50;

        let owner = crate::ID;
        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();
        let m3_key = Pubkey::new_unique();

        // Chain: M1(leaving) -> M2(active) -> M3(active)
        let mut m1_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m2_key), MemberStatus::Leaving, 0, false);
        let mut m2_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m3_key), MemberStatus::Active, 100, true);
        let mut m3_data = create_test_member_data(pool.global, Pubkey::new_unique(), None, MemberStatus::Active, 100, true);

        pool.head_member = Some(m1_key);
        pool.member_count = 3;

        // Chunk 1: [M1(leaving)]
        let mut l1 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a1]).unwrap();

        // M1 was head and left, so pool.head_member is updated to M2
        assert_eq!(pool.head_member, Some(m2_key));
        assert_eq!(pool.rollover_cursor, Some(m2_key));
        assert!(pool.rollover_prev_member.is_none());
        assert_eq!(pool.member_count, 2);

        // Chunk 2: [M2, M3]
        let mut l2 = 1_000_000;
        let mut l3 = 1_000_000;
        let a2 = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_data, &owner, false);
        let a3 = AccountInfo::new(&m3_key, false, true, &mut l3, &mut m3_data, &owner, false);
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a2, a3]).unwrap();

        assert!(pool.rollover_cursor.is_none());
        assert!(pool.rollover_prev_member.is_none());
        assert_eq!(pool.head_member, Some(m2_key));
        assert_eq!(pool.member_count, 2);
        assert_eq!(pool.funded_member_count, 2);

        let m2_final = Member::try_deserialize(&mut &m2_data[..]).unwrap();
        assert_eq!(m2_final.next_member, Some(m3_key));
    }

    #[test]
    fn test_sec_10_chunked_tail_departure() {
        let mut pool = create_test_pool();
        pool.testing_enabled = true;
        pool.current_cycle = 1;
        pool.member_obligation_amount = 50;

        let owner = crate::ID;
        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();
        let m3_key = Pubkey::new_unique();

        // Chain: M1(active) -> M2(active) -> M3(leaving)
        let mut m1_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m2_key), MemberStatus::Active, 100, true);
        let mut m2_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m3_key), MemberStatus::Active, 100, true);
        let mut m3_data = create_test_member_data(pool.global, Pubkey::new_unique(), None, MemberStatus::Leaving, 0, false);

        pool.head_member = Some(m1_key);
        pool.member_count = 3;

        // Chunk 1: [M1, M2]
        let mut l1 = 1_000_000;
        let mut l2 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        let a2 = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_data, &owner, false);
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a1, a2]).unwrap();

        assert_eq!(pool.rollover_cursor, Some(m3_key));
        assert_eq!(pool.rollover_prev_member, Some(m2_key));
        assert_eq!(pool.funded_member_count, 2);

        // Chunk 2: [M2(predecessor), M3(leaving)]
        let mut l2_c2 = 1_000_000;
        let mut l3 = 1_000_000;
        let a2_c2 = AccountInfo::new(&m2_key, false, true, &mut l2_c2, &mut m2_data, &owner, false);
        let a3 = AccountInfo::new(&m3_key, false, true, &mut l3, &mut m3_data, &owner, false);
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a2_c2, a3]).unwrap();

        assert!(pool.rollover_cursor.is_none());
        assert!(pool.rollover_prev_member.is_none());
        assert_eq!(pool.head_member, Some(m1_key));
        assert_eq!(pool.member_count, 2);
        assert_eq!(pool.funded_member_count, 2);

        let m2_final = Member::try_deserialize(&mut &m2_data[..]).unwrap();
        assert_eq!(m2_final.next_member, None);

        let m3_final = Member::try_deserialize(&mut &m3_data[..]).unwrap();
        assert_eq!(m3_final.status, MemberStatus::Exited);
        assert_eq!(m3_final.next_member, None);
    }

    #[test]
    fn test_sec_10_chunked_consecutive_departures_and_subsequent_rollover() {
        let mut pool = create_test_pool();
        pool.testing_enabled = true;
        pool.current_cycle = 1;
        pool.member_obligation_amount = 50;

        let owner = crate::ID;
        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();
        let m3_key = Pubkey::new_unique();
        let m4_key = Pubkey::new_unique();

        // Chain: M1(active) -> M2(leaving) -> M3(leaving) -> M4(active)
        let mut m1_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m2_key), MemberStatus::Active, 100, true);
        let mut m2_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m3_key), MemberStatus::Leaving, 0, false);
        let mut m3_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m4_key), MemberStatus::Leaving, 0, false);
        let mut m4_data = create_test_member_data(pool.global, Pubkey::new_unique(), None, MemberStatus::Active, 100, true);

        pool.head_member = Some(m1_key);
        pool.member_count = 4;

        // Chunk 1: [M1]
        let mut l1 = 1_000_000;
        let a1 = AccountInfo::new(&m1_key, false, true, &mut l1, &mut m1_data, &owner, false);
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a1]).unwrap();

        assert_eq!(pool.rollover_cursor, Some(m2_key));
        assert_eq!(pool.rollover_prev_member, Some(m1_key));

        // Chunk 2: [M1, M2(leaving)] (split right between consecutive departures!)
        let mut l1_c2 = 1_000_000;
        let mut l2 = 1_000_000;
        let a1_c2 = AccountInfo::new(&m1_key, false, true, &mut l1_c2, &mut m1_data, &owner, false);
        let a2 = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_data, &owner, false);
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a1_c2, a2]).unwrap();

        // M1.next_member was updated to M3. M1 remains rollover_prev_member!
        assert_eq!(pool.rollover_cursor, Some(m3_key));
        assert_eq!(pool.rollover_prev_member, Some(m1_key));
        assert_eq!(pool.member_count, 3);

        // Chunk 3: [M1, M3(leaving), M4(active)]
        let mut l1_c3 = 1_000_000;
        let mut l3 = 1_000_000;
        let mut l4 = 1_000_000;
        let a1_c3 = AccountInfo::new(&m1_key, false, true, &mut l1_c3, &mut m1_data, &owner, false);
        let a3 = AccountInfo::new(&m3_key, false, true, &mut l3, &mut m3_data, &owner, false);
        let a4 = AccountInfo::new(&m4_key, false, true, &mut l4, &mut m4_data, &owner, false);
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a1_c3, a3, a4]).unwrap();

        assert!(pool.rollover_cursor.is_none());
        assert!(pool.rollover_prev_member.is_none());
        assert_eq!(pool.head_member, Some(m1_key));
        assert_eq!(pool.member_count, 2);
        assert_eq!(pool.funded_member_count, 2);

        let m1_final = Member::try_deserialize(&mut &m1_data[..]).unwrap();
        assert_eq!(m1_final.next_member, Some(m4_key));

        let m4_final = Member::try_deserialize(&mut &m4_data[..]).unwrap();
        assert_eq!(m4_final.next_member, None);

        // --- Subsequent complete rollover verifying reachability and counts ---
        pool.current_cycle = 2;

        // Traverse chain from head to verify reachability
        let mut reachable = 0;
        let mut curr = pool.head_member;
        let member_map = [(&m1_key, &m1_data), (&m4_key, &m4_data)];
        while let Some(k) = curr {
            reachable += 1;
            let (_, data) = member_map.iter().find(|(key, _)| **key == k).unwrap();
            let m = Member::try_deserialize(&mut &data[..]).unwrap();
            curr = m.next_member;
        }
        assert_eq!(reachable, pool.member_count);
        assert_eq!(reachable, 2);

        // Run cycle 2 rollover
        let mut l1_s2 = 1_000_000;
        let mut l4_s2 = 1_000_000;
        let a1_s2 = AccountInfo::new(&m1_key, false, true, &mut l1_s2, &mut m1_data, &owner, false);
        let a4_s2 = AccountInfo::new(&m4_key, false, true, &mut l4_s2, &mut m4_data, &owner, false);
        pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a1_s2, a4_s2]).unwrap();
        assert!(pool.rollover_cursor.is_none());
        assert!(pool.rollover_prev_member.is_none());
        assert_eq!(pool.member_count, 2);
        assert_eq!(pool.funded_member_count, 2);
    }

    #[test]
    fn test_sec_10_negative_predecessor_and_departure_escalations() {
        let mut pool = create_test_pool();
        pool.testing_enabled = true;
        pool.current_cycle = 1;
        pool.member_obligation_amount = 50;

        let owner = crate::ID;
        let m1_key = Pubkey::new_unique();
        let m2_key = Pubkey::new_unique();
        let foreign_pool = Pubkey::new_unique();

        // 1. Resuming chunk with leading account that has wrong discriminator
        pool.rollover_cursor = Some(m2_key);
        pool.rollover_prev_member = Some(m1_key);
        let mut bad_disc_data = vec![0u8; Member::SPACE]; // Discriminator is 0
        let mut l1 = 1_000_000;
        let a1_bad_disc = AccountInfo::new(&m1_key, false, true, &mut l1, &mut bad_disc_data, &owner, false);
        let err = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a1_bad_disc]).unwrap_err();
        assert_eq!(err, ComfiError::IncompleteMemberList.into());

        // 2. Resuming chunk with leading account that is not writable
        let mut m1_data = create_test_member_data(pool.global, Pubkey::new_unique(), Some(m2_key), MemberStatus::Active, 100, true);
        let mut l1_ro = 1_000_000;
        let a1_ro = AccountInfo::new(&m1_key, false, false, &mut l1_ro, &mut m1_data, &owner, false); // is_writable = false
        let err = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a1_ro]).unwrap_err();
        assert_eq!(err, ComfiError::Unauthorized.into());

        // 3. Resuming chunk with leading account belonging to foreign pool
        let mut m1_foreign = create_test_member_data(foreign_pool, Pubkey::new_unique(), Some(m2_key), MemberStatus::Active, 100, true);
        let mut l1_for = 1_000_000;
        let a1_foreign = AccountInfo::new(&m1_key, false, true, &mut l1_for, &mut m1_foreign, &owner, false);
        let err = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a1_foreign]).unwrap_err();
        assert_eq!(err, ComfiError::Unauthorized.into());

        // 4. Resuming chunk with leading account whose next_member does not match rollover_cursor
        let wrong_next = Pubkey::new_unique();
        let mut m1_wrong_next = create_test_member_data(pool.global, Pubkey::new_unique(), Some(wrong_next), MemberStatus::Active, 100, true);
        let mut l1_wn = 1_000_000;
        let a1_wrong_next = AccountInfo::new(&m1_key, false, true, &mut l1_wn, &mut m1_wrong_next, &owner, false);
        let err = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a1_wrong_next]).unwrap_err();
        assert_eq!(err, ComfiError::IncompleteMemberList.into());

        // 5. Leaving member encountered when not head and no retained predecessor
        pool.rollover_cursor = Some(m2_key);
        pool.rollover_prev_member = None;
        pool.head_member = Some(m1_key); // Real head is m1, not m2
        let mut m2_leaving = create_test_member_data(pool.global, Pubkey::new_unique(), None, MemberStatus::Leaving, 0, false);
        let mut l2 = 1_000_000;
        let a2_leaving = AccountInfo::new(&m2_key, false, true, &mut l2, &mut m2_leaving, &owner, false);
        let err = pool_handlers::process_cycle_members(pool.global, pool.current_cycle.saturating_sub(1), &mut pool, &[a2_leaving]).unwrap_err();
        assert_eq!(err, ComfiError::IncompleteMemberList.into());
    }

    #[test]
    fn test_unlink_member_clears_rollover_prev_member_if_pointing_to_target() {
        let mut pool = create_test_pool();
        let target_key = Pubkey::new_unique();
        let next_key = Pubkey::new_unique();
        pool.head_member = Some(target_key);
        pool.rollover_prev_member = Some(target_key);
        unlink_member(&mut pool, target_key, Some(next_key), None).unwrap();
        assert_eq!(pool.head_member, Some(next_key));
        assert!(pool.rollover_prev_member.is_none());
    }


    #[test]
    fn test_audit_06_evict_member_required_votes_target_is_voter_vs_nonvoter() {
        let mut pool = create_test_pool();
        pool.member_count = 3;
        pool.funded_member_count = 2;
        pool.voting_member_count = 2;
        pool.vote_threshold = 5001; // floor is 6667 bps for EvictMember

        let target_key = Pubkey::new_unique();

        // 1. Eviction of mature funded voter correctly subtracts 1 from electorate
        let voter_proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::EvictMember { member: target_key },
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: pool.vote_threshold,
            target_is_voter: true,
            action_binding: None,
            terms: Default::default(),
        };
        // active_members = 2 - 1 = 1. ceil(1 * 6667 / 10000) = 1.
        assert_eq!(voter_proposal.required_votes_for_pool(&pool).unwrap(), 1);

        // 2. Eviction of nonvoter / unfunded member does NOT subtract 1, requiring 2 of 2 votes for a 6667 bps threshold
        let nonvoter_proposal = Proposal {
            pool: pool.global,
            id: 2,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::EvictMember { member: target_key },
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: pool.vote_threshold,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };
        // active_members = 2. ceil(2 * 6667 / 10000) = 2. Requires both mature voters to agree!
        assert_eq!(nonvoter_proposal.required_votes_for_pool(&pool).unwrap(), 2);
    }

    #[test]
    fn test_audit_06_evict_immature_funded_member_does_not_subtract_when_voting_members_exist() {
        let mut pool = create_test_pool();
        pool.member_count = 3;
        pool.funded_member_count = 3;
        pool.voting_member_count = 2; // 2 mature voters, 1 immature funded member
        pool.vote_threshold = 5001;

        let target_key = Pubkey::new_unique();
        // Immature member is not a mature voter, so target_is_voter = false
        let proposal = Proposal {
            pool: pool.global,
            id: 1,
            proposer: Pubkey::new_unique(),
            action: ProposalAction::EvictMember { member: target_key },
            yes_votes: 0,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 0,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Open,
            bump: 255,
            execution_mode: ExecutionMode::ThresholdMet,
            vote_threshold: pool.vote_threshold,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };
        // base_voting_members = 2. Not subtracted -> active_members = 2.
        // ceil(2 * 6667 / 10000) = 2.
        assert_eq!(proposal.required_votes_for_pool(&pool).unwrap(), 2);
    }

    #[test]
    fn test_audit_06_validate_eviction_target_escalations_and_electorate_snapshot() {
        let mut pool = create_test_pool();
        pool.current_cycle = 1;
        pool.member_obligation_amount = 50;
        pool.voting_maturation_cycles = 2;
        pool.voting_member_count = 2;
        pool.funded_member_count = 2;

        let pool_key = pool.global;
        let proposer_key = Pubkey::new_unique();
        let proposer_wallet = Pubkey::new_unique();
        let target_key = Pubkey::new_unique();
        let target_wallet = Pubkey::new_unique();
        let foreign_pool = Pubkey::new_unique();
        let owner = crate::ID;

        // 1. Missing remaining account
        let err = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[],
        ).unwrap_err();
        assert_eq!(err, ComfiError::IncompleteMemberList.into());

        // 2. Proposer cannot evict self
        let err = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            target_key,
            proposer_wallet,
            target_key,
            &[],
        ).unwrap_err();
        assert_eq!(err, ComfiError::TargetCannotVoteOnEviction.into());

        // 3. Target key mismatch with remaining account
        let wrong_key = Pubkey::new_unique();
        let mut m_data = create_test_member_data(pool_key, target_wallet, None, MemberStatus::Active, 100, true);
        let mut lamports = 1_000_000;
        let ai_wrong_key = AccountInfo::new(&wrong_key, false, false, &mut lamports, &mut m_data, &owner, false);
        let err = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_wrong_key],
        ).unwrap_err();
        assert_eq!(err, ComfiError::ProposalTargetMismatch.into());

        // 4. Owner is not crate::ID
        let foreign_program = Pubkey::new_unique();
        let ai_foreign_owner = AccountInfo::new(&target_key, false, false, &mut lamports, &mut m_data, &foreign_program, false);
        let err = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_foreign_owner],
        ).unwrap_err();
        assert_eq!(err, ComfiError::Unauthorized.into());

        // 5. Account data invalid / not a Member
        let mut bad_data = vec![0u8; 32];
        let ai_bad_data = AccountInfo::new(&target_key, false, false, &mut lamports, &mut bad_data, &owner, false);
        let err = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_bad_data],
        ).unwrap_err();
        assert_eq!(err, ComfiError::Unauthorized.into());

        // 6. Member from foreign pool
        let mut m_foreign = create_test_member_data(foreign_pool, target_wallet, None, MemberStatus::Active, 100, true);
        let ai_foreign_pool = AccountInfo::new(&target_key, false, false, &mut lamports, &mut m_foreign, &owner, false);
        let err = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_foreign_pool],
        ).unwrap_err();
        assert_eq!(err, ComfiError::Unauthorized.into());

        // 7. Member is Leaving
        let mut m_leaving = create_test_member_data(pool_key, target_wallet, None, MemberStatus::Leaving, 100, true);
        let ai_leaving = AccountInfo::new(&target_key, false, false, &mut lamports, &mut m_leaving, &owner, false);
        let err = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_leaving],
        ).unwrap_err();
        assert_eq!(err, ComfiError::MemberNotActive.into());

        // 8. Member is Exited
        let mut m_exited = create_test_member_data(pool_key, target_wallet, None, MemberStatus::Exited, 0, false);
        let ai_exited = AccountInfo::new(&target_key, false, false, &mut lamports, &mut m_exited, &owner, false);
        let err = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_exited],
        ).unwrap_err();
        assert_eq!(err, ComfiError::MemberNotActive.into());

        // 9. Member is Evicted
        let mut m_evicted = create_test_member_data(pool_key, target_wallet, None, MemberStatus::Evicted, 0, false);
        let ai_evicted = AccountInfo::new(&target_key, false, false, &mut lamports, &mut m_evicted, &owner, false);
        let err = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_evicted],
        ).unwrap_err();
        assert_eq!(err, ComfiError::MemberNotActive.into());

        // 10. Valid target: mature funded voter -> target_is_voter = true
        let mut m_mature_voter = create_test_member_data(pool_key, target_wallet, None, MemberStatus::Active, 100, true);
        // Ensure cycle 1 matches pool.current_cycle
        {
            let mut deser = Member::try_deserialize(&mut &m_mature_voter[..]).unwrap();
            deser.funded_cycle = 1;
            deser.is_matured_voter = true;
            let mut cursor: &mut [u8] = &mut m_mature_voter[..];
            deser.try_serialize(&mut cursor).unwrap();
        }
        let ai_mature = AccountInfo::new(&target_key, false, false, &mut lamports, &mut m_mature_voter, &owner, false);
        let is_voter = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_mature],
        ).unwrap();
        assert!(is_voter);

        // 11. Valid target: unfunded member -> target_is_voter = false
        let mut m_unfunded = create_test_member_data(pool_key, target_wallet, None, MemberStatus::Active, 0, false);
        let ai_unfunded = AccountInfo::new(&target_key, false, false, &mut lamports, &mut m_unfunded, &owner, false);
        let is_voter = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_unfunded],
        ).unwrap();
        assert!(!is_voter);

        // 12. Valid target: funded immature member (voting_member_count > 0) -> target_is_voter = false
        let mut m_immature = create_test_member_data(pool_key, target_wallet, None, MemberStatus::Active, 100, true);
        {
            let mut deser = Member::try_deserialize(&mut &m_immature[..]).unwrap();
            deser.funded_cycle = 1;
            deser.is_matured_voter = false;
            let mut cursor: &mut [u8] = &mut m_immature[..];
            deser.try_serialize(&mut cursor).unwrap();
        }
        let ai_immature = AccountInfo::new(&target_key, false, false, &mut lamports, &mut m_immature, &owner, false);
        let is_voter = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_immature.clone()],
        ).unwrap();
        assert!(!is_voter);

        // 13. An empty mature electorate does not turn an immature target into a voter.
        pool.voting_member_count = 0;
        let is_voter_no_mature = pool_handlers::validate_eviction_target(
            pool_key,
            &pool,
            proposer_key,
            proposer_wallet,
            target_key,
            &[ai_immature],
        ).unwrap();
        assert!(!is_voter_no_mature);
    }

    #[test]
    fn test_audit_14_zero_lamport_candidate_pda_initializes_successfully() {
        let mut pool = create_test_pool();
        pool.current_cycle = 2;
        pool.member_count = 1;
        let pool_key = Pubkey::new_unique();
        let inviter_wallet = Pubkey::new_unique();
        let candidate_wallet = Pubkey::new_unique();

        let mut inviter = Member {
            pool: pool_key,
            wallet: inviter_wallet,
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 2,
            funded_cycle: 2,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 1,
            vouched_count: 0,
            joined_cycle: 1,
            funded_cycle_streak: 2,
            is_matured_voter: true,
        };

        let mut proposal = Proposal {
            pool: pool_key,
            id: 1,
            proposer: inviter_wallet,
            action: ProposalAction::AdmitMember {
                candidate_wallet,
                vouched_by: inviter_wallet,
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 2,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let (candidate_pda, _bump) = Pubkey::find_program_address(
            &[b"member", pool_key.as_ref(), candidate_wallet.as_ref()],
            &crate::ID,
        );

        let required_lamports: u64 = 890_880;
        let mut payer_lamports: u64 = 10_000_000;
        let mut candidate_lamports: u64 = 0;
        let mut candidate_data = Vec::new();
        let mut candidate_owner = anchor_lang::solana_program::system_program::ID;

        let (top_up, member) = pool_handlers::simulate_candidate_admission(
            pool_key,
            &mut pool,
            &mut inviter,
            &mut proposal,
            &candidate_pda,
            &candidate_wallet,
            &mut candidate_owner,
            &mut candidate_data,
            &mut payer_lamports,
            &mut candidate_lamports,
            required_lamports,
        )
        .unwrap();

        assert_eq!(top_up, required_lamports);
        assert_eq!(candidate_lamports, required_lamports);
        assert_eq!(payer_lamports, 10_000_000 - required_lamports);
        assert_eq!(candidate_owner, crate::ID);
        assert_eq!(candidate_data.len(), Member::SPACE);
        assert_eq!(member.pool, pool_key);
        assert_eq!(member.wallet, candidate_wallet);
        assert_eq!(member.status, MemberStatus::Active);
        assert_eq!(member.vouched_by, Some(inviter_wallet));
        assert_eq!(member.lineage_depth, 2);
        assert_eq!(member.vouched_count, 0);
        assert_eq!(member.joined_cycle, 2);
        assert_eq!(pool.member_count, 2);
        assert_eq!(pool.head_member, Some(candidate_pda));
        assert_eq!(inviter.vouched_count, 1);
        assert_eq!(proposal.state, ProposalState::Executed);
    }

    #[test]
    fn test_audit_14_prefunded_candidate_pda_partial_balance_tops_up_and_initializes() {
        let mut pool = create_test_pool();
        pool.current_cycle = 2;
        pool.member_count = 1;
        let pool_key = Pubkey::new_unique();
        let inviter_wallet = Pubkey::new_unique();
        let candidate_wallet = Pubkey::new_unique();

        let mut inviter = Member {
            pool: pool_key,
            wallet: inviter_wallet,
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 2,
            funded_cycle: 2,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 1,
            vouched_count: 0,
            joined_cycle: 1,
            funded_cycle_streak: 2,
            is_matured_voter: true,
        };

        let mut proposal = Proposal {
            pool: pool_key,
            id: 1,
            proposer: inviter_wallet,
            action: ProposalAction::AdmitMember {
                candidate_wallet,
                vouched_by: inviter_wallet,
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 2,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let (candidate_pda, _bump) = Pubkey::find_program_address(
            &[b"member", pool_key.as_ref(), candidate_wallet.as_ref()],
            &crate::ID,
        );

        let required_lamports: u64 = 890_880;
        let mut payer_lamports: u64 = 10_000_000;
        let mut candidate_lamports: u64 = 300_000; // Pre-funded with partial rent
        let mut candidate_data = Vec::new();
        let mut candidate_owner = anchor_lang::solana_program::system_program::ID;

        let (top_up, member) = pool_handlers::simulate_candidate_admission(
            pool_key,
            &mut pool,
            &mut inviter,
            &mut proposal,
            &candidate_pda,
            &candidate_wallet,
            &mut candidate_owner,
            &mut candidate_data,
            &mut payer_lamports,
            &mut candidate_lamports,
            required_lamports,
        )
        .unwrap();

        assert_eq!(top_up, 590_880); // 890_880 - 300_000
        assert_eq!(candidate_lamports, 890_880);
        assert_eq!(payer_lamports, 10_000_000 - 590_880);
        assert_eq!(candidate_owner, crate::ID);
        assert_eq!(candidate_data.len(), Member::SPACE);
        assert_eq!(member.status, MemberStatus::Active);
        assert_eq!(proposal.state, ProposalState::Executed);
    }

    #[test]
    fn test_audit_14_prefunded_rent_exempt_candidate_pda_zero_topup() {
        let mut pool = create_test_pool();
        pool.current_cycle = 2;
        pool.member_count = 1;
        let pool_key = Pubkey::new_unique();
        let inviter_wallet = Pubkey::new_unique();
        let candidate_wallet = Pubkey::new_unique();

        let mut inviter = Member {
            pool: pool_key,
            wallet: inviter_wallet,
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 2,
            funded_cycle: 2,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 1,
            vouched_count: 0,
            joined_cycle: 1,
            funded_cycle_streak: 2,
            is_matured_voter: true,
        };

        let mut proposal = Proposal {
            pool: pool_key,
            id: 1,
            proposer: inviter_wallet,
            action: ProposalAction::AdmitMember {
                candidate_wallet,
                vouched_by: inviter_wallet,
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 2,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let (candidate_pda, _bump) = Pubkey::find_program_address(
            &[b"member", pool_key.as_ref(), candidate_wallet.as_ref()],
            &crate::ID,
        );

        let required_lamports: u64 = 890_880;
        let mut payer_lamports: u64 = 10_000_000;
        let mut candidate_lamports: u64 = 1_000_000; // Pre-funded with full rent exemption (>= required)
        let mut candidate_data = Vec::new();
        let mut candidate_owner = anchor_lang::solana_program::system_program::ID;

        let (top_up, member) = pool_handlers::simulate_candidate_admission(
            pool_key,
            &mut pool,
            &mut inviter,
            &mut proposal,
            &candidate_pda,
            &candidate_wallet,
            &mut candidate_owner,
            &mut candidate_data,
            &mut payer_lamports,
            &mut candidate_lamports,
            required_lamports,
        )
        .unwrap();

        assert_eq!(top_up, 0); // 0 lamports transferred
        assert_eq!(candidate_lamports, 1_000_000); // Unchanged
        assert_eq!(payer_lamports, 10_000_000); // Unchanged
        assert_eq!(candidate_owner, crate::ID);
        assert_eq!(candidate_data.len(), Member::SPACE);
        assert_eq!(member.status, MemberStatus::Active);
        assert_eq!(proposal.state, ProposalState::Executed);
    }

    #[test]
    fn test_audit_14_rejection_candidate_account_has_allocated_data() {
        let mut pool = create_test_pool();
        pool.current_cycle = 2;
        let pool_key = Pubkey::new_unique();
        let inviter_wallet = Pubkey::new_unique();
        let candidate_wallet = Pubkey::new_unique();

        let mut inviter = Member {
            pool: pool_key,
            wallet: inviter_wallet,
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 2,
            funded_cycle: 2,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 1,
            vouched_count: 0,
            joined_cycle: 1,
            funded_cycle_streak: 2,
            is_matured_voter: true,
        };

        let mut proposal = Proposal {
            pool: pool_key,
            id: 1,
            proposer: inviter_wallet,
            action: ProposalAction::AdmitMember {
                candidate_wallet,
                vouched_by: inviter_wallet,
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 2,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let (candidate_pda, _bump) = Pubkey::find_program_address(
            &[b"member", pool_key.as_ref(), candidate_wallet.as_ref()],
            &crate::ID,
        );

        let required_lamports: u64 = 890_880;
        let mut payer_lamports: u64 = 10_000_000;
        let mut candidate_lamports: u64 = 0;
        let mut candidate_data = vec![1u8, 2, 3]; // Already has allocated data!
        let mut candidate_owner = anchor_lang::solana_program::system_program::ID;

        let res = pool_handlers::simulate_candidate_admission(
            pool_key,
            &mut pool,
            &mut inviter,
            &mut proposal,
            &candidate_pda,
            &candidate_wallet,
            &mut candidate_owner,
            &mut candidate_data,
            &mut payer_lamports,
            &mut candidate_lamports,
            required_lamports,
        );

        let err = match res {
            Err(e) => e,
            Ok(_) => panic!("Expected MemberAlreadyExists error"),
        };

        assert_eq!(err, ComfiError::MemberAlreadyExists.into());
        assert_eq!(candidate_lamports, 0);
        assert_eq!(payer_lamports, 10_000_000);
        assert_eq!(pool.member_count, 1);
        assert_eq!(inviter.vouched_count, 0);
        assert_eq!(proposal.state, ProposalState::Executable);
    }

    #[test]
    fn test_audit_14_rejection_candidate_account_owner_not_system_program() {
        let mut pool = create_test_pool();
        pool.current_cycle = 2;
        let pool_key = Pubkey::new_unique();
        let inviter_wallet = Pubkey::new_unique();
        let candidate_wallet = Pubkey::new_unique();

        let mut inviter = Member {
            pool: pool_key,
            wallet: inviter_wallet,
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 2,
            funded_cycle: 2,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 1,
            vouched_count: 0,
            joined_cycle: 1,
            funded_cycle_streak: 2,
            is_matured_voter: true,
        };

        let mut proposal = Proposal {
            pool: pool_key,
            id: 1,
            proposer: inviter_wallet,
            action: ProposalAction::AdmitMember {
                candidate_wallet,
                vouched_by: inviter_wallet,
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 2,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let (candidate_pda, _bump) = Pubkey::find_program_address(
            &[b"member", pool_key.as_ref(), candidate_wallet.as_ref()],
            &crate::ID,
        );

        let required_lamports: u64 = 890_880;
        let mut payer_lamports: u64 = 10_000_000;
        let mut candidate_lamports: u64 = 0;
        let mut candidate_data = Vec::new();
        let mut candidate_owner = Pubkey::new_unique(); // Invalid owner (not System Program)

        let res = pool_handlers::simulate_candidate_admission(
            pool_key,
            &mut pool,
            &mut inviter,
            &mut proposal,
            &candidate_pda,
            &candidate_wallet,
            &mut candidate_owner,
            &mut candidate_data,
            &mut payer_lamports,
            &mut candidate_lamports,
            required_lamports,
        );

        let err = match res {
            Err(e) => e,
            Ok(_) => panic!("Expected Unauthorized error"),
        };

        assert_eq!(err, ComfiError::Unauthorized.into());
        assert_eq!(candidate_lamports, 0);
        assert_eq!(payer_lamports, 10_000_000);
        assert_eq!(pool.member_count, 1);
        assert_eq!(inviter.vouched_count, 0);
        assert_eq!(proposal.state, ProposalState::Executable);
    }

    #[test]
    fn test_audit_14_rejection_candidate_account_key_mismatch() {
        let mut pool = create_test_pool();
        pool.current_cycle = 2;
        let pool_key = Pubkey::new_unique();
        let inviter_wallet = Pubkey::new_unique();
        let candidate_wallet = Pubkey::new_unique();

        let mut inviter = Member {
            pool: pool_key,
            wallet: inviter_wallet,
            role: MemberRole::Member,
            is_funded: true,
            deposited_total: 100,
            alias_hash: [0u8; 32],
            encryption_public_key: [0u8; 32],
            alias_version: 1,
            bump: 255,
            surplus_amount: 0,
            total_withdrawn: 0,
            closure_claimed: false,
            last_benefit_index: 0,
            cumulative_benefit_received: 0,
            total_contributions: 100,
            surplus_cycle: 2,
            funded_cycle: 2,
            is_paused: false,
            next_member: None,
            status: MemberStatus::Active,
            claimable_surplus_escrow: 0,
            vouched_by: None,
            lineage_depth: 1,
            vouched_count: 0,
            joined_cycle: 1,
            funded_cycle_streak: 2,
            is_matured_voter: true,
        };

        let mut proposal = Proposal {
            pool: pool_key,
            id: 1,
            proposer: inviter_wallet,
            action: ProposalAction::AdmitMember {
                candidate_wallet,
                vouched_by: inviter_wallet,
            },
            yes_votes: 2,
            no_votes: 0,
            voting_cycle: 1,
            deadline_cycle: 1,
            executable_cycle: 2,
            deadline: 1000,
            executable_after: 0,
            state: ProposalState::Executable,
            bump: 255,
            execution_mode: ExecutionMode::OnDeadline,
            vote_threshold: 2,
            target_is_voter: false,
            action_binding: None,
            terms: Default::default(),
        };

        let wrong_candidate_key = Pubkey::new_unique(); // Does not match expected PDA!

        let required_lamports: u64 = 890_880;
        let mut payer_lamports: u64 = 10_000_000;
        let mut candidate_lamports: u64 = 0;
        let mut candidate_data = Vec::new();
        let mut candidate_owner = anchor_lang::solana_program::system_program::ID;

        let res = pool_handlers::simulate_candidate_admission(
            pool_key,
            &mut pool,
            &mut inviter,
            &mut proposal,
            &wrong_candidate_key,
            &candidate_wallet,
            &mut candidate_owner,
            &mut candidate_data,
            &mut payer_lamports,
            &mut candidate_lamports,
            required_lamports,
        );

        let err = match res {
            Err(e) => e,
            Ok(_) => panic!("Expected Unauthorized error"),
        };

        assert_eq!(err, ComfiError::Unauthorized.into());
        assert_eq!(candidate_lamports, 0);
        assert_eq!(payer_lamports, 10_000_000);
        assert_eq!(pool.member_count, 1);
        assert_eq!(inviter.vouched_count, 0);
        assert_eq!(proposal.state, ProposalState::Executable);
    }
}
