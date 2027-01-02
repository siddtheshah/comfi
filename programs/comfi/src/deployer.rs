use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token::{Mint, Token, TokenAccount},
};
use crate::pool::{transfer_user_tokens, AdmissionMode, ExecutionMode, Member, MemberRole, MemberStatus, Pool};
use crate::ComfiError;

#[account]
pub struct GlobalConfig {
    pub administrator: Pubkey,
    pub usdc_mint: Pubkey,
    pub treasury_usdc: Pubkey,
    pub paused_new_pools: bool,
    pub next_pool_id: u64,
    pub bump: u8,
}

impl GlobalConfig {
    pub const SPACE: usize = 8 + 32 * 3 + 1 + 8 + 1;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct CreatePoolArgs {
    pub member_cap: u32,
    pub minimum_deposit: u64,
    pub member_obligation_amount: u64,
    pub initial_deposit: u64,
    pub enrollment_fee: u64,
    pub vote_threshold: u32,
    pub voting_period_seconds: i64,
    pub timelock_seconds: i64,
    pub cycle_duration_seconds: i64,
    pub creator_alias_hash: [u8; 32],
    pub creator_encryption_public_key: [u8; 32],
    pub testing_enabled: bool,
    pub spender_limit_deadline_cycles: u64,
    pub withdrawal_deadline_cycles: u64,
    pub config_modification_deadline_cycles: u64,
    pub spender_limit_execution_mode: ExecutionMode,
    pub withdrawal_execution_mode: ExecutionMode,
    pub config_modification_execution_mode: ExecutionMode,
    pub closure_timing: Option<crate::ClosureSettings>,
}

pub fn validate_create_pool(paused_new_pools: bool, args: &CreatePoolArgs) -> Result<()> {
    require!(!paused_new_pools, ComfiError::NewPoolsPaused);
    // Keep the existing u32 YES/NO fields safe even at maximum duration.
    require!(
        args.member_cap > 0
            && u64::from(args.member_cap) * crate::pool::MAX_DEADLINE_CYCLES <= u64::from(u32::MAX),
        ComfiError::InvalidMemberCap
    );
    require!(
        args.initial_deposit >= args.minimum_deposit,
        ComfiError::DepositBelowMinimum
    );
    require!(
        args.vote_threshold >= 5001 && args.vote_threshold <= 10_000,
        ComfiError::InvalidVoteThreshold
    );
    require!(
        (0..=crate::pool::MAX_TIMELOCK_SECONDS).contains(&args.timelock_seconds),
        ComfiError::InvalidTimelock
    );
    args.closure_timing.unwrap_or_default().resolve(args.cycle_duration_seconds)?;
    crate::pool::validate_proposal_deadlines(
        args.spender_limit_deadline_cycles,
        args.withdrawal_deadline_cycles,
        args.config_modification_deadline_cycles,
    )?;
    #[cfg(not(any(test, feature = "testing")))]
    require!(!args.testing_enabled, ComfiError::TestingNotEnabled);
    require!(args.member_obligation_amount > 0, ComfiError::InvalidAmount);
    if args.initial_deposit >= args.member_obligation_amount {
        let excess = args.initial_deposit
            .checked_sub(args.member_obligation_amount)
            .ok_or(ComfiError::MathOverflow)?;
        require!(
            excess <= args.member_obligation_amount,
            ComfiError::OverfundingCapExceeded
        );
    }
    Ok(())
}

pub fn authenticate_program_upgrade_authority(
    administrator: &Pubkey,
    program_data: Option<&AccountInfo>,
) -> Result<()> {
    #[cfg(not(any(test, feature = "testing")))]
    let is_test_mode = false;
    #[cfg(any(test, feature = "testing"))]
    let is_test_mode = true;

    authenticate_program_upgrade_authority_internal(administrator, program_data, is_test_mode)
}

pub fn authenticate_program_upgrade_authority_internal(
    administrator: &Pubkey,
    program_data: Option<&AccountInfo>,
    is_test_mode: bool,
) -> Result<()> {
    let (expected_program_data, _) = Pubkey::find_program_address(
        &[crate::ID.as_ref()],
        &anchor_lang::solana_program::bpf_loader_upgradeable::id(),
    );

    if let Some(program_data_acc) = program_data {
        if program_data_acc.key != &expected_program_data {
            return err!(ComfiError::Unauthorized);
        }
        if program_data_acc.owner != &anchor_lang::solana_program::bpf_loader_upgradeable::id() {
            return err!(ComfiError::Unauthorized);
        }
        let data = program_data_acc
            .try_borrow_data()
            .map_err(|_| ComfiError::Unauthorized)?;
        if data.len() < 45 {
            return err!(ComfiError::Unauthorized);
        }
        let tag = u32::from_le_bytes(
            data[0..4]
                .try_into()
                .map_err(|_| ComfiError::Unauthorized)?,
        );
        if tag != 3 {
            return err!(ComfiError::Unauthorized);
        }
        if data[12] != 1 {
            return err!(ComfiError::Unauthorized);
        }
        if &data[13..45] != administrator.as_ref() {
            return err!(ComfiError::Unauthorized);
        }
        Ok(())
    } else {
        if !is_test_mode {
            return err!(ComfiError::Unauthorized);
        }
        Ok(())
    }
}

#[derive(Accounts)]
pub struct InitializeGlobalConfig<'info> {
    #[account(mut)]
    pub administrator: Signer<'info>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(constraint = treasury_usdc.mint == usdc_mint.key() @ ComfiError::WrongMint)]
    pub treasury_usdc: Account<'info, TokenAccount>,
    #[account(init, payer = administrator, space = GlobalConfig::SPACE, seeds = [b"global"], bump)]
    pub global: Account<'info, GlobalConfig>,
    pub system_program: Program<'info, System>,
    /// CHECK: Optional program data account used to authenticate the program upgrade authority during initialization.
    pub program_data: Option<UncheckedAccount<'info>>,
}

#[derive(Accounts)]
pub struct UpdateGlobalConfig<'info> {
    #[account(mut, seeds = [b"global"], bump = global.bump, has_one = administrator)]
    pub global: Account<'info, GlobalConfig>,
    pub administrator: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(args: CreatePoolArgs)]
pub struct CreatePool<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(mut, seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(
        mut,
        constraint = creator_usdc.owner == creator.key() @ ComfiError::Unauthorized,
        constraint = creator_usdc.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub creator_usdc: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        address = global.treasury_usdc @ ComfiError::InvalidTreasury,
        constraint = treasury_usdc.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub treasury_usdc: Box<Account<'info, TokenAccount>>,
    #[account(
        init,
        payer = creator,
        space = Pool::SPACE,
        seeds = [b"pool".as_ref(), &global.next_pool_id.to_le_bytes()],
        bump
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(init, payer = creator, space = crate::Control::SPACE,
        seeds = [crate::Control::SEED, pool.key().as_ref()], bump)]
    pub control: Box<Account<'info, crate::Control>>,
    #[account(
        init_if_needed,
        payer = creator,
        associated_token::mint = usdc_mint,
        associated_token::authority = pool
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = global.usdc_mint @ ComfiError::WrongMint)]
    pub usdc_mint: Box<Account<'info, Mint>>,
    #[account(
        init,
        payer = creator,
        space = Member::SPACE,
        seeds = [b"member", pool.key().as_ref(), creator.key().as_ref()],
        bump
    )]
    pub creator_member: Box<Account<'info, Member>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

pub mod deployer_handlers {
    use super::*;

    pub fn initialize_global_config(
        ctx: Context<InitializeGlobalConfig>,
    ) -> Result<()> {
        authenticate_program_upgrade_authority(
            &ctx.accounts.administrator.key(),
            ctx.accounts.program_data.as_deref(),
        )?;

        let global = &mut ctx.accounts.global;
        global.administrator = ctx.accounts.administrator.key();
        global.usdc_mint = ctx.accounts.usdc_mint.key();
        global.treasury_usdc = ctx.accounts.treasury_usdc.key();
        global.paused_new_pools = false;
        global.next_pool_id = 0;
        global.bump = ctx.bumps.global;
        Ok(())
    }

    pub fn update_global_config(
        ctx: Context<UpdateGlobalConfig>,
        new_treasury_usdc: Pubkey,
    ) -> Result<()> {
        let global = &mut ctx.accounts.global;
        global.treasury_usdc = new_treasury_usdc;
        Ok(())
    }

    pub fn pause_new_pool_creation(ctx: Context<UpdateGlobalConfig>, paused: bool) -> Result<()> {
        ctx.accounts.global.paused_new_pools = paused;
        Ok(())
    }

    pub fn create_pool(ctx: Context<CreatePool>, args: CreatePoolArgs) -> Result<()> {
        validate_create_pool(ctx.accounts.global.paused_new_pools, &args)?;

        let settings = args.closure_timing.unwrap_or_default();
        let timing = settings.resolve(args.cycle_duration_seconds)?;
        timing.deadline(Clock::get()?.unix_timestamp)?;
        let is_funded = args.initial_deposit >= args.member_obligation_amount;
        let initial_conferred = if is_funded { args.member_obligation_amount } else { 0 };
        let initial_surplus = args.initial_deposit
            .checked_sub(initial_conferred)
            .ok_or(ComfiError::MathOverflow)?;

        transfer_user_tokens(
            &ctx.accounts.token_program,
            &ctx.accounts.creator_usdc,
            &ctx.accounts.treasury_usdc,
            &ctx.accounts.creator,
            args.enrollment_fee,
        )?;
        transfer_user_tokens(
            &ctx.accounts.token_program,
            &ctx.accounts.creator_usdc,
            &ctx.accounts.vault,
            &ctx.accounts.creator,
            args.initial_deposit,
        )?;

        let pool = &mut ctx.accounts.pool;
        ctx.accounts.control.initialize(pool.key(), ctx.bumps.control);
        pool.global = ctx.accounts.global.key();
        pool.id = ctx.accounts.global.next_pool_id;
        pool.creator = ctx.accounts.creator.key();
        pool.vault = ctx.accounts.vault.key();
        pool.member_cap = args.member_cap;
        pool.member_count = 1;
        pool.minimum_deposit = args.minimum_deposit;
        pool.member_obligation_amount = args.member_obligation_amount;
        pool.vote_threshold = args.vote_threshold;
        pool.voting_period_seconds = args.voting_period_seconds;
        pool.timelock_seconds = args.timelock_seconds;
        pool.current_cycle = 0;
        pool.cycle_duration_seconds = args.cycle_duration_seconds;
        pool.cycle_started_at = Clock::get()?.unix_timestamp;
        pool.next_request_id = 0;
        pool.next_proposal_id = 0;
        pool.bump = ctx.bumps.pool;
        #[cfg(any(test, feature = "testing"))]
        {
            pool.testing_enabled = args.testing_enabled;
        }
        #[cfg(not(any(test, feature = "testing")))]
        {
            pool.testing_enabled = false;
        }
        pool.has_pending_config = false;
        pool.rebate_rate = 0;
        pool.rebate_cap = 0;
        pool.pending_rebate_rate = 0;
        pool.pending_rebate_cap = 0;
        pool.scanning_withdrawals = false;
        pool.withdrawal_reserve = 0;
        pool.pending_approvals = 0;
        pool.pending_vote_threshold = args.vote_threshold;
        pool.pending_cycle_duration_seconds = args.cycle_duration_seconds;
        pool.pending_member_obligation_amount = args.member_obligation_amount;
        pool.spender_limit_deadline_cycles = args.spender_limit_deadline_cycles;
        pool.withdrawal_deadline_cycles = args.withdrawal_deadline_cycles;
        pool.config_modification_deadline_cycles = args.config_modification_deadline_cycles;
        pool.pending_spender_limit_deadline_cycles = args.spender_limit_deadline_cycles;
        pool.pending_withdrawal_deadline_cycles = args.withdrawal_deadline_cycles;
        pool.pending_config_modification_deadline_cycles = args.config_modification_deadline_cycles;
        pool.spender_limit_execution_mode = args.spender_limit_execution_mode;
        pool.withdrawal_execution_mode = args.withdrawal_execution_mode;
        pool.config_modification_execution_mode = args.config_modification_execution_mode;
        pool.pending_spender_limit_execution_mode = args.spender_limit_execution_mode;
        pool.pending_withdrawal_execution_mode = args.withdrawal_execution_mode;
        pool.pending_config_modification_execution_mode = args.config_modification_execution_mode;
        pool.is_closing = false;
        pool.total_non_conferred_capital = initial_surplus;
        pool.close_deadline_cycles = settings.cycles;
        pool.close_execution_mode = ExecutionMode::OnDeadline;
        pool.total_escrowed_surplus = 0;
        pool.eviction_deadline_cycles = args.withdrawal_deadline_cycles;
        pool.eviction_execution_mode = ExecutionMode::OnDeadline;
        pool.pending_eviction_deadline_cycles = args.withdrawal_deadline_cycles;
        pool.pending_eviction_execution_mode = ExecutionMode::OnDeadline;
        pool.total_settled_capital = 0;
        pool.funded_member_count = if is_funded { 1 } else { 0 };
        pool.cumulative_benefit_per_member = 0;
        pool.total_conferred_capital = initial_conferred;
        pool.has_snapshotted_closure = false;
        pool.closing_vault_basis = 0;
        pool.closing_non_conferred_basis = 0;
        pool.closing_conferred_pool_capital = 0;
        pool.head_member = Some(ctx.accounts.creator_member.key());
        pool.rollover_cursor = None;
        pool.rollover_prev_member = None;
        pool.is_locked = false;
        pool.min_quorum_members = 1;
        pool.min_quorum_bps = 5001;
        pool.locked_consecutive_cycles = 0;
        pool.auto_close_cycles_threshold = 0;
        pool.pending_min_quorum_members = 1;
        pool.pending_min_quorum_bps = 5001;
        pool.pending_auto_close_cycles_threshold = 0;
        pool.admission_mode = AdmissionMode::InviteVouched;
        pool.voting_maturation_cycles = 2;
        pool.proposal_execution_delay_cycles = 1;
        pool.voting_member_count = if is_funded { 1 } else { 0 };
        pool.pending_admission_mode = None;
        pool.pending_voting_maturation_cycles = None;
        pool.pending_proposal_execution_delay_cycles = None;
        ctx.accounts.global.next_pool_id = ctx
            .accounts
            .global
            .next_pool_id
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;

        let member = &mut ctx.accounts.creator_member;
        member.pool = pool.key();
        member.wallet = ctx.accounts.creator.key();
        member.role = MemberRole::Admin;
        member.is_funded = is_funded;
        member.deposited_total = args.initial_deposit;
        member.surplus_amount = initial_surplus;
        member.total_withdrawn = 0;
        member.closure_claimed = false;
        member.last_benefit_index = 0;
        member.cumulative_benefit_received = 0;
        member.total_contributions = args.initial_deposit;
        member.alias_hash = args.creator_alias_hash;
        member.encryption_public_key = args.creator_encryption_public_key;
        member.alias_version = 1;
        member.bump = ctx.bumps.creator_member;
        member.surplus_cycle = 0;
        member.funded_cycle = if is_funded { 0 } else { 0 };
        member.is_paused = false;
        member.next_member = None;
        member.status = MemberStatus::Active;
        member.claimable_surplus_escrow = 0;
        member.vouched_by = None;
        member.lineage_depth = 0;
        member.vouched_count = 0;
        member.joined_cycle = 0;
        member.funded_cycle_streak = if is_funded { 2 } else { 0 };
        member.is_matured_voter = is_funded;
        pool.closure_timing = timing;
        pool.electorate.advance()?;
        pool.electorate.include(member)?;
        ctx.accounts.control.roster_version = pool.electorate.version;
        ctx.accounts.control.funded = u64::from(pool.electorate.funded);
        ctx.accounts.control.contributors = u64::from(pool.electorate.contributors);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_args() -> CreatePoolArgs {
        CreatePoolArgs {
            member_cap: 10,
            minimum_deposit: 100,
            member_obligation_amount: 50,
            initial_deposit: 100,
            enrollment_fee: 10,
            vote_threshold: 5001,
            closure_timing: None,
            voting_period_seconds: 604800,
            timelock_seconds: 86400,
            cycle_duration_seconds: 2592000,
            creator_alias_hash: [0u8; 32],
            creator_encryption_public_key: [0u8; 32],
            testing_enabled: false,
            spender_limit_deadline_cycles: 1,
            withdrawal_deadline_cycles: 1,
            config_modification_deadline_cycles: 2,
            spender_limit_execution_mode: ExecutionMode::OnDeadline,
            withdrawal_execution_mode: ExecutionMode::OnDeadline,
            config_modification_execution_mode: ExecutionMode::OnDeadline,
        }
    }

    #[test]
    fn test_global_config_space_constant() {
        assert_eq!(GlobalConfig::SPACE, 8 + 32 * 3 + 1 + 8 + 1);
        assert_eq!(GlobalConfig::SPACE, 114);
    }

    #[test]
    fn test_validate_create_pool_success() {
        let args = valid_args();
        assert!(validate_create_pool(false, &args).is_ok());
    }

    #[test]
    fn pool_timelock_leaves_room_for_the_rollover_cutoff() {
        let mut args = valid_args();
        let max = crate::pool::MAX_TIMELOCK_SECONDS;
        for seconds in [-1, max + 1, i64::MAX] {
            args.timelock_seconds = seconds;
            assert_eq!(validate_create_pool(false, &args).unwrap_err(), ComfiError::InvalidTimelock.into());
        }
        for seconds in [0, max] {
            args.timelock_seconds = seconds;
            validate_create_pool(false, &args).unwrap();
        }
    }

    #[test]
    fn test_validate_create_pool_paused() {
        let args = valid_args();
        let err = validate_create_pool(true, &args).unwrap_err();
        assert_eq!(err, ComfiError::NewPoolsPaused.into());
    }

    #[test]
    fn test_validate_create_pool_zero_member_cap() {
        let mut args = valid_args();
        args.member_cap = u32::MAX;
        assert_eq!(validate_create_pool(false, &args).unwrap_err(), ComfiError::InvalidMemberCap.into());
        args.member_cap = 0;
        let err = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err, ComfiError::InvalidMemberCap.into());
    }

    #[test]
    fn test_validate_create_pool_deposit_below_minimum() {
        let mut args = valid_args();
        args.minimum_deposit = 200;
        args.initial_deposit = 100;
        let err = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err, ComfiError::DepositBelowMinimum.into());
    }

    #[test]
    fn test_validate_create_pool_overfunding_cap_exceeded() {
        let mut args = valid_args();
        // obligation is 50, maximum surplus is 50, so max allowed initial_deposit is 100
        args.initial_deposit = 101;
        let err = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err, ComfiError::OverfundingCapExceeded.into());
    }

    #[test]
    fn test_validate_create_pool_invalid_vote_threshold_zero() {
        let mut args = valid_args();
        args.vote_threshold = 0;
        let err = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err, ComfiError::InvalidVoteThreshold.into());
    }

    #[test]
    fn test_validate_create_pool_invalid_vote_threshold_below_min() {
        let mut args = valid_args();
        args.vote_threshold = 5000; // Below strict majority minimum floor (5001 bps)
        let err = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err, ComfiError::InvalidVoteThreshold.into());

        args.vote_threshold = 99;
        let err2 = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err2, ComfiError::InvalidVoteThreshold.into());
    }

    #[test]
    fn test_validate_create_pool_invalid_vote_threshold_exceeds_cap() {
        let mut args = valid_args();
        args.vote_threshold = 10_001;
        let err = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err, ComfiError::InvalidVoteThreshold.into());
    }

    #[test]
    fn creation_rejects_zero_obligation_even_with_zero_deposit() {
        let mut args = valid_args();
        args.member_obligation_amount = 0;
        args.minimum_deposit = 0;
        args.initial_deposit = 0;
        assert_eq!(validate_create_pool(false, &args).unwrap_err(), ComfiError::InvalidAmount.into());
    }

    #[test]
    fn create_pool_limits_cycles_to_one_leap_year() {
        let mut args = valid_args();
        args.cycle_duration_seconds = 366 * 86400;
        validate_create_pool(false, &args).unwrap();
        for invalid in [366 * 86400 + 1, i64::MAX] {
            args.cycle_duration_seconds = invalid;
            assert_eq!(validate_create_pool(false, &args).unwrap_err(), ComfiError::InvalidCycleDuration.into());
        }
    }

    #[test]
    fn test_validate_create_pool_zero_cycle_duration() {
        let mut args = valid_args();
        args.cycle_duration_seconds = 0;
        let err = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err, ComfiError::InvalidCycleDuration.into());
    }

    #[test]
    fn creation_bounds_each_deadline() {
        let max = crate::pool::MAX_DEADLINE_CYCLES;
        let mut args = valid_args();
        args.spender_limit_deadline_cycles = max;
        args.withdrawal_deadline_cycles = max;
        args.config_modification_deadline_cycles = max;
        validate_create_pool(false, &args).unwrap();
        for invalid in [max + 1, u64::MAX] {
            for field in 0..3 {
                let mut bad = args.clone();
                match field {
                    0 => bad.spender_limit_deadline_cycles = invalid,
                    1 => bad.withdrawal_deadline_cycles = invalid,
                    _ => bad.config_modification_deadline_cycles = invalid,
                }
                assert_eq!(
                    validate_create_pool(false, &bad).unwrap_err(),
                    ComfiError::InvalidProposalDeadline.into()
                );
            }
        }
    }

    #[test]
    fn test_validate_create_pool_zero_spender_limit_deadline_cycles() {
        let mut args = valid_args();
        args.spender_limit_deadline_cycles = 0;
        let err = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err, ComfiError::InvalidProposalDeadline.into());
    }

    #[test]
    fn test_validate_create_pool_zero_withdrawal_deadline_cycles() {
        let mut args = valid_args();
        args.withdrawal_deadline_cycles = 0;
        let err = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err, ComfiError::InvalidProposalDeadline.into());
    }

    #[test]
    fn test_validate_create_pool_zero_config_modification_deadline_cycles() {
        let mut args = valid_args();
        args.config_modification_deadline_cycles = 0;
        let err = validate_create_pool(false, &args).unwrap_err();
        assert_eq!(err, ComfiError::InvalidProposalDeadline.into());
    }

    #[test]
    fn test_global_config_state_mutation() {
        let mut config = GlobalConfig {
            administrator: Pubkey::new_unique(),
            usdc_mint: Pubkey::new_unique(),
            treasury_usdc: Pubkey::new_unique(),
            paused_new_pools: false,
            next_pool_id: 0,
            bump: 254,
        };

        // Update treasury
        let new_treasury = Pubkey::new_unique();
        config.treasury_usdc = new_treasury;
        assert_eq!(config.treasury_usdc, new_treasury);

        // Toggle pause
        config.paused_new_pools = true;
        assert!(config.paused_new_pools);
        config.paused_new_pools = false;
        assert!(!config.paused_new_pools);

        // Next pool id increment
        config.next_pool_id = config.next_pool_id.checked_add(1).unwrap();
        assert_eq!(config.next_pool_id, 1);
    }

    fn mock_program_data_buffer(authority: &Pubkey) -> Vec<u8> {
        let mut data = vec![0u8; 45];
        data[0..4].copy_from_slice(&3u32.to_le_bytes());
        data[4..12].copy_from_slice(&100u64.to_le_bytes());
        data[12] = 1;
        data[13..45].copy_from_slice(authority.as_ref());
        data
    }

    #[test]
    fn test_authenticate_program_upgrade_authority_valid_succeeds() {
        let admin = Pubkey::new_unique();
        let (expected_program_data, _) = Pubkey::find_program_address(
            &[crate::ID.as_ref()],
            &anchor_lang::solana_program::bpf_loader_upgradeable::id(),
        );
        let mut lamports = 100_000_000;
        let mut data = mock_program_data_buffer(&admin);
        let owner = anchor_lang::solana_program::bpf_loader_upgradeable::id();
        let account_info = AccountInfo::new(
            &expected_program_data,
            false,
            false,
            &mut lamports,
            &mut data,
            &owner,
            false,
        );

        // Succeeds in both test mode and production mode
        assert!(authenticate_program_upgrade_authority_internal(&admin, Some(&account_info), false).is_ok());
        assert!(authenticate_program_upgrade_authority(&admin, Some(&account_info)).is_ok());
    }

    #[test]
    fn test_authenticate_program_upgrade_authority_unauthorized_attacker_fails() {
        let admin = Pubkey::new_unique();
        let attacker = Pubkey::new_unique();
        let (expected_program_data, _) = Pubkey::find_program_address(
            &[crate::ID.as_ref()],
            &anchor_lang::solana_program::bpf_loader_upgradeable::id(),
        );
        let mut lamports = 100_000_000;
        let mut data = mock_program_data_buffer(&admin);
        let owner = anchor_lang::solana_program::bpf_loader_upgradeable::id();
        let account_info = AccountInfo::new(
            &expected_program_data,
            false,
            false,
            &mut lamports,
            &mut data,
            &owner,
            false,
        );

        let err = authenticate_program_upgrade_authority_internal(&attacker, Some(&account_info), false).unwrap_err();
        assert_eq!(err, ComfiError::Unauthorized.into());

        let err2 = authenticate_program_upgrade_authority(&attacker, Some(&account_info)).unwrap_err();
        assert_eq!(err2, ComfiError::Unauthorized.into());
    }

    #[test]
    fn test_authenticate_program_upgrade_authority_forged_account_or_owner_fails() {
        let admin = Pubkey::new_unique();
        let (expected_program_data, _) = Pubkey::find_program_address(
            &[crate::ID.as_ref()],
            &anchor_lang::solana_program::bpf_loader_upgradeable::id(),
        );
        let mut lamports = 100_000_000;
        let mut data = mock_program_data_buffer(&admin);
        let owner = anchor_lang::solana_program::bpf_loader_upgradeable::id();

        // Forged account address
        let fake_key = Pubkey::new_unique();
        let fake_acc = AccountInfo::new(
            &fake_key,
            false,
            false,
            &mut lamports,
            &mut data,
            &owner,
            false,
        );
        let err = authenticate_program_upgrade_authority(&admin, Some(&fake_acc)).unwrap_err();
        assert_eq!(err, ComfiError::Unauthorized.into());

        // Forged owner
        let fake_owner = Pubkey::new_unique();
        let mut data2 = mock_program_data_buffer(&admin);
        let fake_owner_acc = AccountInfo::new(
            &expected_program_data,
            false,
            false,
            &mut lamports,
            &mut data2,
            &fake_owner,
            false,
        );
        let err2 = authenticate_program_upgrade_authority(&admin, Some(&fake_owner_acc)).unwrap_err();
        assert_eq!(err2, ComfiError::Unauthorized.into());
    }

    #[test]
    fn test_authenticate_program_upgrade_authority_malformed_buffer_fails() {
        let admin = Pubkey::new_unique();
        let (expected_program_data, _) = Pubkey::find_program_address(
            &[crate::ID.as_ref()],
            &anchor_lang::solana_program::bpf_loader_upgradeable::id(),
        );
        let mut lamports = 100_000_000;
        let owner = anchor_lang::solana_program::bpf_loader_upgradeable::id();

        // Too short (< 45 bytes)
        let mut short_data = vec![0u8; 44];
        let short_acc = AccountInfo::new(
            &expected_program_data,
            false,
            false,
            &mut lamports,
            &mut short_data,
            &owner,
            false,
        );
        let err = authenticate_program_upgrade_authority(&admin, Some(&short_acc)).unwrap_err();
        assert_eq!(err, ComfiError::Unauthorized.into());

        // Wrong tag (not 3, e.g. 2 for Program)
        let mut bad_tag_data = mock_program_data_buffer(&admin);
        bad_tag_data[0..4].copy_from_slice(&2u32.to_le_bytes());
        let bad_tag_acc = AccountInfo::new(
            &expected_program_data,
            false,
            false,
            &mut lamports,
            &mut bad_tag_data,
            &owner,
            false,
        );
        let err2 = authenticate_program_upgrade_authority(&admin, Some(&bad_tag_acc)).unwrap_err();
        assert_eq!(err2, ComfiError::Unauthorized.into());

        // Option tag not Some(1)
        let mut none_opt_data = mock_program_data_buffer(&admin);
        none_opt_data[12] = 0;
        let none_opt_acc = AccountInfo::new(
            &expected_program_data,
            false,
            false,
            &mut lamports,
            &mut none_opt_data,
            &owner,
            false,
        );
        let err3 = authenticate_program_upgrade_authority(&admin, Some(&none_opt_acc)).unwrap_err();
        assert_eq!(err3, ComfiError::Unauthorized.into());
    }

    #[test]
    fn test_authenticate_program_upgrade_authority_missing_program_data() {
        let admin = Pubkey::new_unique();

        // Non-test mode: strictly rejects with Unauthorized
        let err = authenticate_program_upgrade_authority_internal(&admin, None, false).unwrap_err();
        assert_eq!(err, ComfiError::Unauthorized.into());

        // Test mode: allows None
        let ok = authenticate_program_upgrade_authority_internal(&admin, None, true);
        assert!(ok.is_ok());
        let ok_default = authenticate_program_upgrade_authority(&admin, None);
        assert!(ok_default.is_ok());
    }
}
