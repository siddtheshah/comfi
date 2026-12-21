use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
};
use anchor_spl::token::{self, Token, TokenAccount, Transfer};
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};

declare_id!("H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK");

pub const AUTOMATION_INTERFACE_VERSION: u16 = 1;
pub const MAX_TYPE_ID_LEN: usize = 64;
pub const MAX_TITLE_LEN: usize = 80;
pub const MAX_DESCRIPTION_LEN: usize = 160;
pub const MAX_CONFIG_LEN: usize = 384;

pub const KIND_CUSTOM: u8 = 0;
pub const KIND_WEEKLY_BOOKING: u8 = 1;
pub const KIND_RECEIPT_REWARD: u8 = 2;

pub const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");
pub const BOOKING_COMMITMENT_DOMAIN: &[u8] = b"comfi:ref-auto:weekly-booking:v1\0";
pub const RECEIPT_COMMITMENT_DOMAIN: &[u8] = b"comfi:ref-auto:receipt-reward:v1\0";

fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    solana_sha256_hasher::hash(bytes).to_bytes()
}

fn ix_discriminator(name: &str) -> [u8; 8] {
    let preimage = format!("global:{name}");
    let hash = sha256_bytes(preimage.as_bytes());
    let mut out = [0u8; 8];
    out.copy_from_slice(&hash[..8]);
    out
}

fn valid_text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

fn valid_type_id(value: &str) -> bool {
    fn slug(part: &str) -> bool {
        let last = part.as_bytes().last();
        part.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && last.is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && part
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    }
    if value.len() > MAX_TYPE_ID_LEN {
        return false;
    }
    let Some((name, version)) = value.split_once('@') else {
        return false;
    };
    let Some((provider, kind)) = name.split_once('/') else {
        return false;
    };
    slug(provider)
        && slug(kind)
        && version
            .as_bytes()
            .first()
            .is_some_and(|b| (b'1'..=b'9').contains(b))
        && version.bytes().all(|b| b.is_ascii_digit())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ParsedRule {
    kind: u8,
    primary_amount_usdc: u64,
    secondary_rule_value: u64,
    caller_reward_usdc: u64,
    duration_minutes: u16,
    subject_hash: [u8; 32],
}

fn parse_config_for_type(type_id: &str, config_bytes: &[u8]) -> Result<ParsedRule> {
    require!(
        !config_bytes.is_empty() && config_bytes.len() <= MAX_CONFIG_LEN,
        ProviderError::InvalidConfiguration
    );
    let parsed: serde_json::Map<String, serde_json::Value> =
        serde_json::from_slice(config_bytes).map_err(|_| ProviderError::InvalidConfiguration)?;

    if type_id == "comfi/weekly-booking@1" {
        require!(parsed.len() == 6, ProviderError::InvalidConfiguration);
        let venue = parsed
            .get("venue")
            .and_then(|v| v.as_str())
            .filter(|s| valid_text(s, 80))
            .ok_or(ProviderError::InvalidConfiguration)?;
        let weekday = parsed
            .get("weekday")
            .and_then(|v| v.as_str())
            .ok_or(ProviderError::InvalidConfiguration)?;
        let weekday_idx: u64 = match weekday {
            "Monday" => 0,
            "Tuesday" => 1,
            "Wednesday" => 2,
            "Thursday" => 3,
            "Friday" => 4,
            "Saturday" => 5,
            "Sunday" => 6,
            _ => return err!(ProviderError::InvalidConfiguration),
        };
        let start_utc = parsed
            .get("startUtc")
            .and_then(|v| v.as_str())
            .ok_or(ProviderError::InvalidConfiguration)?;
        require!(
            start_utc.len() == 5 && &start_utc[2..3] == ":",
            ProviderError::InvalidConfiguration
        );
        let hour: u64 = start_utc[0..2]
            .parse()
            .map_err(|_| ProviderError::InvalidConfiguration)?;
        let minute: u64 = start_utc[3..5]
            .parse()
            .map_err(|_| ProviderError::InvalidConfiguration)?;
        require!(
            hour < 24 && minute < 60,
            ProviderError::InvalidConfiguration
        );
        let duration = parsed
            .get("durationMinutes")
            .and_then(|v| v.as_u64())
            .filter(|&d| (1..=1440).contains(&d))
            .ok_or(ProviderError::InvalidConfiguration)?;
        let price = parsed
            .get("priceUsdcAtomic")
            .and_then(|v| v.as_u64())
            .filter(|&p| p > 0)
            .ok_or(ProviderError::InvalidConfiguration)?;
        let caller_reward = parsed
            .get("callerRewardUsdcAtomic")
            .and_then(|v| v.as_u64())
            .ok_or(ProviderError::InvalidConfiguration)?;
        Ok(ParsedRule {
            kind: KIND_WEEKLY_BOOKING,
            primary_amount_usdc: price,
            secondary_rule_value: weekday_idx * 1440 + hour * 60 + minute,
            caller_reward_usdc: caller_reward,
            duration_minutes: duration as u16,
            subject_hash: sha256_bytes(venue.as_bytes()),
        })
    } else if type_id == "comfi/receipt-reward@1" {
        require!(parsed.len() == 5, ProviderError::InvalidConfiguration);
        let category = parsed
            .get("category")
            .and_then(|v| v.as_str())
            .filter(|s| valid_text(s, 48))
            .ok_or(ProviderError::InvalidConfiguration)?;
        let _instructions = parsed
            .get("reviewInstructions")
            .and_then(|v| v.as_str())
            .filter(|s| valid_text(s, 120))
            .ok_or(ProviderError::InvalidConfiguration)?;
        let reward = parsed
            .get("rewardUsdcAtomic")
            .and_then(|v| v.as_u64())
            .filter(|&r| r > 0)
            .ok_or(ProviderError::InvalidConfiguration)?;
        let minimum = parsed
            .get("minimumReceiptUsdcAtomic")
            .and_then(|v| v.as_u64())
            .filter(|&m| m > 0)
            .ok_or(ProviderError::InvalidConfiguration)?;
        let caller_reward = parsed
            .get("callerRewardUsdcAtomic")
            .and_then(|v| v.as_u64())
            .ok_or(ProviderError::InvalidConfiguration)?;
        Ok(ParsedRule {
            kind: KIND_RECEIPT_REWARD,
            primary_amount_usdc: reward,
            secondary_rule_value: minimum,
            caller_reward_usdc: caller_reward,
            duration_minutes: 0,
            subject_hash: sha256_bytes(category.as_bytes()),
        })
    } else {
        Ok(ParsedRule {
            kind: KIND_CUSTOM,
            primary_amount_usdc: 0,
            secondary_rule_value: 0,
            caller_reward_usdc: 0,
            duration_minutes: 0,
            subject_hash: sha256_bytes(config_bytes),
        })
    }
}

fn verify_comfi_dispatch(automation: &Automation, dispatch_signer: &Pubkey) -> Result<()> {
    let (expected_dispatch, _) = Pubkey::find_program_address(
        &[
            b"automation_dispatch",
            automation.comfi_installation.as_ref(),
        ],
        &automation.comfi_program,
    );
    require_keys_eq!(
        *dispatch_signer,
        expected_dispatch,
        ProviderError::UnauthorizedDispatch
    );
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn booking_commitment_message(
    parent_deployer: &Pubkey,
    automation: &Pubkey,
    slot_key: u64,
    due_at: i64,
    cutoff_at: i64,
    venue_usdc: &Pubkey,
    price_usdc: u64,
    caller_reward_usdc: u64,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        BOOKING_COMMITMENT_DOMAIN.len() + 32 * 4 + 8 * 5,
    );
    out.extend_from_slice(BOOKING_COMMITMENT_DOMAIN);
    out.extend_from_slice(crate::ID.as_ref());
    out.extend_from_slice(parent_deployer.as_ref());
    out.extend_from_slice(automation.as_ref());
    out.extend_from_slice(&slot_key.to_le_bytes());
    out.extend_from_slice(&due_at.to_le_bytes());
    out.extend_from_slice(&cutoff_at.to_le_bytes());
    out.extend_from_slice(venue_usdc.as_ref());
    out.extend_from_slice(&price_usdc.to_le_bytes());
    out.extend_from_slice(&caller_reward_usdc.to_le_bytes());
    out
}

#[allow(clippy::too_many_arguments)]
pub fn receipt_commitment_message(
    parent_deployer: &Pubkey,
    automation: &Pubkey,
    receipt_hash: &[u8; 32],
    category_hash: &[u8; 32],
    receipt_amount_usdc: u64,
    expires_at: i64,
    claimant_owner: &Pubkey,
    claimant_usdc: &Pubkey,
    reward_usdc: u64,
    caller_reward_usdc: u64,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        RECEIPT_COMMITMENT_DOMAIN.len() + 32 * 7 + 8 * 4,
    );
    out.extend_from_slice(RECEIPT_COMMITMENT_DOMAIN);
    out.extend_from_slice(crate::ID.as_ref());
    out.extend_from_slice(parent_deployer.as_ref());
    out.extend_from_slice(automation.as_ref());
    out.extend_from_slice(receipt_hash);
    out.extend_from_slice(category_hash);
    out.extend_from_slice(&receipt_amount_usdc.to_le_bytes());
    out.extend_from_slice(&expires_at.to_le_bytes());
    out.extend_from_slice(claimant_owner.as_ref());
    out.extend_from_slice(claimant_usdc.as_ref());
    out.extend_from_slice(&reward_usdc.to_le_bytes());
    out.extend_from_slice(&caller_reward_usdc.to_le_bytes());
    out
}

pub fn verify_ed25519_instruction_data(
    data: &[u8],
    expected_signer: &Pubkey,
    expected_message: &[u8],
) -> Result<()> {
    // Self-contained single-signature Ed25519 precompile layout:
    // [num_signatures(1), padding(1), sig_off(2), sig_ix(2), pk_off(2), pk_ix(2), msg_off(2), msg_len(2), msg_ix(2)]
    require!(data.len() >= 16, ProviderError::InvalidEvidenceSignature);
    require!(
        data[0] == 1 && data[1] == 0,
        ProviderError::InvalidEvidenceSignature
    );
    let read_u16 = |offset: usize| -> u16 {
        u16::from_le_bytes([data[offset], data[offset + 1]])
    };
    let sig_offset = read_u16(2) as usize;
    let sig_ix = read_u16(4);
    let pk_offset = read_u16(6) as usize;
    let pk_ix = read_u16(8);
    let msg_offset = read_u16(10) as usize;
    let msg_size = read_u16(12) as usize;
    let msg_ix = read_u16(14);

    // Reject cross-instruction references so an unrelated verified signature cannot be spoofed.
    require!(
        sig_ix == u16::MAX && pk_ix == u16::MAX && msg_ix == u16::MAX,
        ProviderError::InvalidEvidenceSignature
    );
    require!(
        sig_offset >= 16
            && sig_offset.checked_add(64).is_some_and(|end| end <= data.len())
            && pk_offset >= 16
            && pk_offset.checked_add(32).is_some_and(|end| end <= data.len())
            && msg_offset >= 16
            && msg_size == expected_message.len()
            && msg_offset.checked_add(msg_size).is_some_and(|end| end <= data.len()),
        ProviderError::InvalidEvidenceSignature
    );
    require!(
        &data[pk_offset..pk_offset + 32] == expected_signer.as_ref(),
        ProviderError::InvalidEvidenceSignature
    );
    require!(
        &data[msg_offset..msg_offset + msg_size] == expected_message,
        ProviderError::InvalidEvidenceSignature
    );
    Ok(())
}

fn verify_ed25519_precompile(
    instructions: &AccountInfo,
    expected_signer: &Pubkey,
    expected_message: &[u8],
) -> Result<()> {
    let index = load_current_index_checked(instructions)?;
    require!(index > 0, ProviderError::InvalidEvidenceSignature);
    let prev = load_instruction_at_checked((index - 1) as usize, instructions)?;
    require!(
        prev.program_id == ED25519_PROGRAM_ID && prev.accounts.is_empty(),
        ProviderError::InvalidEvidenceSignature
    );
    verify_ed25519_instruction_data(&prev.data, expected_signer, expected_message)
}

fn transfer_instance_usdc<'info>(
    _token_program: &Program<'info, Token>,
    from: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    instance_authority: &AccountInfo<'info>,
    automation_key: Pubkey,
    authority_bump: u8,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let signer_seeds: &[&[u8]] = &[
        b"automation_authority",
        automation_key.as_ref(),
        &[authority_bump],
    ];
    token::transfer(
        CpiContext::new_with_signer(
            Token::id(),
            Transfer {
                from: from.to_account_info(),
                to: to.to_account_info(),
                authority: instance_authority.clone(),
            },
            &[signer_seeds],
        ),
        amount,
    )
}

/// Parent `AutomationDeployer` account.
/// Its first 6 fields strictly match `comfi::AutomationDeployerHeader`, followed by shared
/// provider-level state (accredited service/reviewer authority and cross-pool settlement counters).
#[account]
pub struct AutomationDeployer {
    pub interface_version: u16,
    pub authority: Pubkey,
    pub implementation_program: Pubkey,
    pub type_id: String,
    pub title: String,
    pub description: String,
    // Provider-specific deployer state:
    pub deployer_seed: [u8; 32],
    pub service_authority: Pubkey,
    pub deployed_instances: u64,
    pub active_installations: u64,
    pub total_settled_operations: u64,
    pub total_settled_usdc: u64,
    pub bump: u8,
}

impl AutomationDeployer {
    pub const SPACE: usize = 8
        + 2
        + 32
        + 32
        + (4 + MAX_TYPE_ID_LEN)
        + (4 + MAX_TITLE_LEN)
        + (4 + MAX_DESCRIPTION_LEN)
        + 32
        + 32
        + 8 * 4
        + 1;
}

/// Per-pool `Automation` instance account created by a parent `AutomationDeployer`.
/// Its first 8 fields strictly match `comfi::AutomationHeader`, followed by pool-specific
/// USDC configuration and runtime counters. Holds zero operating SOL.
#[account]
pub struct Automation {
    pub interface_version: u16,
    pub parent_pool: Pubkey,
    pub parent_deployer: Pubkey,
    pub deployer_program: Pubkey,
    pub authority_bump: u8,
    pub installed: bool,
    pub config_revision: u64,
    pub config_hash: [u8; 32],
    // Provider-specific instance state:
    pub comfi_program: Pubkey,
    pub comfi_installation: Pubkey,
    pub kind: u8,
    pub primary_amount_usdc: u64,
    pub secondary_rule_value: u64,
    pub caller_reward_usdc: u64,
    pub duration_minutes: u16,
    pub subject_hash: [u8; 32],
    pub executed_count: u64,
    pub total_paid_usdc: u64,
    pub total_caller_rewards_usdc: u64,
    pub last_operation_tag: [u8; 32],
    pub config_bytes: Vec<u8>,
    pub bump: u8,
}

impl Automation {
    pub const SPACE: usize = 8
        + 2
        + 32 * 3
        + 1
        + 1
        + 8
        + 32
        + 32 * 2
        + 1
        + 8 * 3
        + 2
        + 32
        + 8 * 3
        + 32
        + (4 + MAX_CONFIG_LEN)
        + 1;
}

/// Shared venue slot reservation record scoped to `(parent_deployer, slot_key)`.
/// Prevents double-booking a slot across all pools sharing this venue deployer
/// and prevents duplicate crank payouts on retry or competing submission.
#[account]
#[derive(InitSpace)]
pub struct SlotBookingRecord {
    pub parent_deployer: Pubkey,
    pub automation: Pubkey,
    pub pool: Pubkey,
    pub slot_key: u64,
    pub venue_usdc: Pubkey,
    pub price_usdc: u64,
    pub caller_reward_usdc: u64,
    pub cranker: Pubkey,
    pub executed_at: i64,
    pub bump: u8,
}

/// Per-instance receipt fulfillment record scoped to `(automation, receipt_hash)`.
/// Prevents duplicate payouts even under config changes or competing relayers.
#[account]
#[derive(InitSpace)]
pub struct ReceiptClaimRecord {
    pub automation: Pubkey,
    pub receipt_hash: [u8; 32],
    pub claimant: Pubkey,
    pub claimant_usdc: Pubkey,
    pub reward_usdc: u64,
    pub caller_reward_usdc: u64,
    pub cranker: Pubkey,
    pub executed_at: i64,
    pub bump: u8,
}

#[derive(Accounts)]
#[instruction(deployer_seed: [u8; 32])]
pub struct CreateDeployer<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        init,
        payer = authority,
        space = AutomationDeployer::SPACE,
        seeds = [b"deployer", authority.key().as_ref(), &deployer_seed],
        bump
    )]
    pub deployer: Box<Account<'info, AutomationDeployer>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DeployAutomation<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub parent_deployer: Box<Account<'info, AutomationDeployer>>,
    /// CHECK: Immutable ComFi pool address bound to this instance.
    pub parent_pool: UncheckedAccount<'info>,
    #[account(
        init,
        payer = payer,
        space = Automation::SPACE,
        seeds = [b"automation", parent_deployer.key().as_ref(), parent_pool.key().as_ref()],
        bump
    )]
    pub automation: Box<Account<'info, Automation>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct LifecycleHook<'info> {
    #[account(mut, has_one = parent_deployer @ ProviderError::ParentDeployerMismatch)]
    pub automation: Box<Account<'info, Automation>>,
    #[account(mut)]
    pub parent_deployer: Box<Account<'info, AutomationDeployer>>,
    /// CHECK: Verified against `automation.deployer_program`.
    pub deployer_program: UncheckedAccount<'info>,
    pub dispatch_authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct GovernedCall<'info> {
    pub dispatch_authority: Signer<'info>,
    #[account(mut, has_one = parent_deployer @ ProviderError::ParentDeployerMismatch)]
    pub automation: Box<Account<'info, Automation>>,
    #[account(mut)]
    pub parent_deployer: Box<Account<'info, AutomationDeployer>>,
}

/// Request USDC from the parent ComFi pool treasury via `request_automation_withdrawal`.
/// The calling wallet/keeper pays SOL for the WithdrawalRequest account; a funded pool
/// member later settles the request under the pool's USDC cap or approval proposal.
#[derive(Accounts)]
pub struct RequestPoolUsdc<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub service_authority: Signer<'info>,
    #[account(has_one = service_authority @ ProviderError::UnauthorizedServiceAuthority)]
    pub parent_deployer: Box<Account<'info, AutomationDeployer>>,
    #[account(
        has_one = parent_deployer @ ProviderError::ParentDeployerMismatch,
        constraint = automation.installed @ ProviderError::AutomationNotInstalled
    )]
    pub automation: Box<Account<'info, Automation>>,
    /// CHECK: Instance authority PDA signing the ComFi withdrawal request CPI.
    #[account(
        seeds = [b"automation_authority", automation.key().as_ref()],
        bump = automation.authority_bump
    )]
    pub instance_authority: UncheckedAccount<'info>,
    /// CHECK: Bound to `automation.comfi_program`.
    #[account(address = automation.comfi_program @ ProviderError::InvalidPoolOrComfiProgram)]
    pub comfi_program: UncheckedAccount<'info>,
    /// CHECK: Bound to `automation.parent_pool`.
    #[account(mut, address = automation.parent_pool @ ProviderError::InvalidPoolOrComfiProgram)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: Bound to `automation.comfi_installation`.
    #[account(address = automation.comfi_installation @ ProviderError::InvalidPoolOrComfiProgram)]
    pub installation: UncheckedAccount<'info>,
    /// CHECK: Executable program info verified by ComFi.
    #[account(address = crate::ID @ ProviderError::InvalidPoolOrComfiProgram)]
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Optional ProgramData verified by ComFi for upgradeable programs.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    /// CHECK: ComFi initializes the canonical WithdrawalRequest PDA.
    #[account(mut)]
    pub request: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Permissionless weekly court booking crank. Any wallet may submit with a valid
/// venue-signed Ed25519 commitment, front SOL fees & booking-record rent, and
/// atomically pay the venue in USDC plus earn any configured caller reward in USDC.
#[derive(Accounts)]
#[instruction(slot_key: u64)]
pub struct CrankWeeklyBooking<'info> {
    #[account(mut)]
    pub cranker: Signer<'info>,
    #[account(
        mut,
        has_one = parent_deployer @ ProviderError::ParentDeployerMismatch,
        constraint = automation.installed && automation.kind == KIND_WEEKLY_BOOKING @ ProviderError::AutomationNotInstalled
    )]
    pub automation: Box<Account<'info, Automation>>,
    #[account(mut)]
    pub parent_deployer: Box<Account<'info, AutomationDeployer>>,
    #[account(
        init,
        payer = cranker,
        space = 8 + SlotBookingRecord::INIT_SPACE,
        seeds = [b"slot_booking", parent_deployer.key().as_ref(), &slot_key.to_le_bytes()],
        bump
    )]
    pub slot_booking: Box<Account<'info, SlotBookingRecord>>,
    /// CHECK: Instance authority PDA signing USDC transfers from `instance_usdc`.
    #[account(
        seeds = [b"automation_authority", automation.key().as_ref()],
        bump = automation.authority_bump
    )]
    pub instance_authority: UncheckedAccount<'info>,
    #[account(
        mut,
        constraint = instance_usdc.owner == instance_authority.key() @ ProviderError::InvalidInstanceUsdcAccount
    )]
    pub instance_usdc: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        dup,
        constraint = venue_usdc.mint == instance_usdc.mint @ ProviderError::WrongMint,
        constraint = venue_usdc.key() != instance_usdc.key() @ ProviderError::InvalidPayoutRouting
    )]
    pub venue_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, dup)]
    pub cranker_usdc: Option<Box<Account<'info, TokenAccount>>>,
    /// CHECK: Canonical Solana instructions sysvar inspected for the venue's Ed25519 signature.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Permissionless charity receipt reward crank. Any wallet (claimant, provider keeper,
/// or independent relayer) may submit with a valid reviewer-signed Ed25519 commitment
/// bound to the recipient. Pays the recipient and optional caller reward in USDC atomically.
#[derive(Accounts)]
#[instruction(receipt_hash: [u8; 32])]
pub struct CrankReceiptReward<'info> {
    #[account(mut)]
    pub cranker: Signer<'info>,
    #[account(
        mut,
        has_one = parent_deployer @ ProviderError::ParentDeployerMismatch,
        constraint = automation.installed && automation.kind == KIND_RECEIPT_REWARD @ ProviderError::AutomationNotInstalled
    )]
    pub automation: Box<Account<'info, Automation>>,
    #[account(mut)]
    pub parent_deployer: Box<Account<'info, AutomationDeployer>>,
    #[account(
        init,
        payer = cranker,
        space = 8 + ReceiptClaimRecord::INIT_SPACE,
        seeds = [b"receipt_claim", automation.key().as_ref(), &receipt_hash],
        bump
    )]
    pub claim_record: Box<Account<'info, ReceiptClaimRecord>>,
    /// CHECK: Instance authority PDA signing USDC transfers from `instance_usdc`.
    #[account(
        seeds = [b"automation_authority", automation.key().as_ref()],
        bump = automation.authority_bump
    )]
    pub instance_authority: UncheckedAccount<'info>,
    #[account(
        mut,
        constraint = instance_usdc.owner == instance_authority.key() @ ProviderError::InvalidInstanceUsdcAccount
    )]
    pub instance_usdc: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        dup,
        constraint = claimant_usdc.mint == instance_usdc.mint @ ProviderError::WrongMint,
        constraint = claimant_usdc.key() != instance_usdc.key() @ ProviderError::InvalidPayoutRouting
    )]
    pub claimant_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, dup)]
    pub cranker_usdc: Option<Box<Account<'info, TokenAccount>>>,
    /// CHECK: Canonical Solana instructions sysvar inspected for the reviewer's Ed25519 signature.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SubmitAutomationProposal<'info> {
    pub provider_authority: Signer<'info>,
    #[account(mut)]
    pub proposal_rent_payer: Signer<'info>,
    #[account(has_one = parent_deployer @ ProviderError::ParentDeployerMismatch)]
    pub automation: Box<Account<'info, Automation>>,
    pub parent_deployer: Box<Account<'info, AutomationDeployer>>,
    /// CHECK: Instance authority PDA `[b"automation_authority", automation]` signing `create_automation_proposal`.
    #[account(
        seeds = [b"automation_authority", automation.key().as_ref()],
        bump = automation.authority_bump
    )]
    pub instance_authority: UncheckedAccount<'info>,
    /// CHECK: ComFi program matching `automation.comfi_program`.
    pub comfi_program: UncheckedAccount<'info>,
    /// CHECK: ComFi `Pool` matching `automation.parent_pool`.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: ComFi `AutomationInstallation` matching `automation.comfi_installation`.
    #[account(mut)]
    pub installation: UncheckedAccount<'info>,
    /// CHECK: Executable `reference_automations` program info passed to ComFi deployment verification.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Optional `ProgramData` account for upgradeable loader verification in ComFi.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    /// CHECK: Staged `AutomationProposalSpec` on ComFi.
    pub proposal_spec: UncheckedAccount<'info>,
    /// CHECK: Target `Proposal` PDA on ComFi to initialize.
    #[account(mut)]
    pub proposal: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[program]
pub mod reference_automations {
    use super::*;

    pub fn create_deployer(
        ctx: Context<CreateDeployer>,
        deployer_seed: [u8; 32],
        type_id: String,
        title: String,
        description: String,
        service_authority: Pubkey,
    ) -> Result<()> {
        require!(
            valid_type_id(&type_id)
                && valid_text(&title, MAX_TITLE_LEN)
                && valid_text(&description, MAX_DESCRIPTION_LEN)
                && service_authority != Pubkey::default(),
            ProviderError::InvalidDeployerMetadata
        );
        ctx.accounts.deployer.set_inner(AutomationDeployer {
            interface_version: AUTOMATION_INTERFACE_VERSION,
            authority: ctx.accounts.authority.key(),
            implementation_program: crate::ID,
            type_id,
            title,
            description,
            deployer_seed,
            service_authority,
            deployed_instances: 0,
            active_installations: 0,
            total_settled_operations: 0,
            total_settled_usdc: 0,
            bump: ctx.bumps.deployer,
        });
        Ok(())
    }

    pub fn deploy_automation(
        ctx: Context<DeployAutomation>,
        comfi_program: Pubkey,
    ) -> Result<()> {
        require!(
            comfi_program != Pubkey::default()
                && comfi_program != crate::ID
                && ctx.accounts.parent_pool.key() != Pubkey::default(),
            ProviderError::InvalidPoolOrComfiProgram
        );
        let deployer = &mut ctx.accounts.parent_deployer;
        let automation_key = ctx.accounts.automation.key();
        let (_, authority_bump) = Pubkey::find_program_address(
            &[b"automation_authority", automation_key.as_ref()],
            &crate::ID,
        );
        let (comfi_installation, _) = Pubkey::find_program_address(
            &[
                b"automation_installation",
                ctx.accounts.parent_pool.key().as_ref(),
                automation_key.as_ref(),
            ],
            &comfi_program,
        );

        ctx.accounts.automation.set_inner(Automation {
            interface_version: AUTOMATION_INTERFACE_VERSION,
            parent_pool: ctx.accounts.parent_pool.key(),
            parent_deployer: deployer.key(),
            deployer_program: crate::ID,
            authority_bump,
            installed: false,
            config_revision: 0,
            config_hash: [0u8; 32],
            comfi_program,
            comfi_installation,
            kind: KIND_CUSTOM,
            primary_amount_usdc: 0,
            secondary_rule_value: 0,
            caller_reward_usdc: 0,
            duration_minutes: 0,
            subject_hash: [0u8; 32],
            executed_count: 0,
            total_paid_usdc: 0,
            total_caller_rewards_usdc: 0,
            last_operation_tag: [0u8; 32],
            config_bytes: Vec::new(),
            bump: ctx.bumps.automation,
        });
        deployer.deployed_instances = deployer
            .deployed_instances
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        Ok(())
    }

    pub fn automation_install(
        ctx: Context<LifecycleHook>,
        pool: Pubkey,
        initial_config: Vec<u8>,
    ) -> Result<()> {
        let automation = &mut ctx.accounts.automation;
        let deployer = &mut ctx.accounts.parent_deployer;
        require_keys_eq!(
            pool,
            automation.parent_pool,
            ProviderError::InvalidPoolOrComfiProgram
        );
        require_keys_eq!(
            ctx.accounts.deployer_program.key(),
            automation.deployer_program,
            ProviderError::ParentDeployerMismatch
        );
        verify_comfi_dispatch(automation, &ctx.accounts.dispatch_authority.key())?;

        let rule = parse_config_for_type(&deployer.type_id, &initial_config)?;
        let was_installed = automation.installed;

        automation.installed = true;
        automation.config_revision = 1;
        automation.config_hash = sha256_bytes(&initial_config);
        automation.kind = rule.kind;
        automation.primary_amount_usdc = rule.primary_amount_usdc;
        automation.secondary_rule_value = rule.secondary_rule_value;
        automation.caller_reward_usdc = rule.caller_reward_usdc;
        automation.duration_minutes = rule.duration_minutes;
        automation.subject_hash = rule.subject_hash;
        automation.config_bytes = initial_config;

        if !was_installed {
            deployer.active_installations = deployer
                .active_installations
                .checked_add(1)
                .ok_or(ProviderError::MathOverflow)?;
        }
        Ok(())
    }

    pub fn automation_configure(
        ctx: Context<LifecycleHook>,
        config_bytes: Vec<u8>,
    ) -> Result<()> {
        let automation = &mut ctx.accounts.automation;
        let deployer = &ctx.accounts.parent_deployer;
        require!(automation.installed, ProviderError::AutomationNotInstalled);
        require_keys_eq!(
            ctx.accounts.deployer_program.key(),
            automation.deployer_program,
            ProviderError::ParentDeployerMismatch
        );
        verify_comfi_dispatch(automation, &ctx.accounts.dispatch_authority.key())?;

        let rule = parse_config_for_type(&deployer.type_id, &config_bytes)?;
        automation.config_revision = automation
            .config_revision
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        automation.config_hash = sha256_bytes(&config_bytes);
        automation.kind = rule.kind;
        automation.primary_amount_usdc = rule.primary_amount_usdc;
        automation.secondary_rule_value = rule.secondary_rule_value;
        automation.caller_reward_usdc = rule.caller_reward_usdc;
        automation.duration_minutes = rule.duration_minutes;
        automation.subject_hash = rule.subject_hash;
        automation.config_bytes = config_bytes;
        Ok(())
    }

    pub fn automation_uninstall(ctx: Context<LifecycleHook>) -> Result<()> {
        let automation = &mut ctx.accounts.automation;
        let deployer = &mut ctx.accounts.parent_deployer;
        require_keys_eq!(
            ctx.accounts.deployer_program.key(),
            automation.deployer_program,
            ProviderError::ParentDeployerMismatch
        );
        verify_comfi_dispatch(automation, &ctx.accounts.dispatch_authority.key())?;

        if automation.installed {
            automation.installed = false;
            deployer.active_installations = deployer.active_installations.saturating_sub(1);
        }
        Ok(())
    }

    pub fn record_governed_call(
        ctx: Context<GovernedCall>,
        operation_tag: [u8; 32],
    ) -> Result<()> {
        let automation = &mut ctx.accounts.automation;
        let deployer = &mut ctx.accounts.parent_deployer;
        require!(automation.installed, ProviderError::AutomationNotInstalled);
        verify_comfi_dispatch(automation, &ctx.accounts.dispatch_authority.key())?;

        automation.executed_count = automation
            .executed_count
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        automation.last_operation_tag = operation_tag;
        deployer.total_settled_operations = deployer
            .total_settled_operations
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        Ok(())
    }

    pub fn request_pool_usdc(
        ctx: Context<RequestPoolUsdc>,
        recipient: Pubkey,
        amount: u64,
        justification_hash: [u8; 32],
        requires_proposal: bool,
    ) -> Result<()> {
        let a = ctx.accounts;
        let mut data = ix_discriminator("request_automation_withdrawal").to_vec();
        (recipient, amount, justification_hash, requires_proposal).serialize(&mut data)?;

        let pd_meta = match &a.implementation_program_data {
            Some(pd) => AccountMeta::new_readonly(pd.key(), false),
            None => AccountMeta::new_readonly(a.comfi_program.key(), false),
        };
        let metas = vec![
            AccountMeta::new(a.payer.key(), true),
            AccountMeta::new_readonly(a.instance_authority.key(), true),
            AccountMeta::new(a.pool.key(), false),
            AccountMeta::new_readonly(a.installation.key(), false),
            AccountMeta::new_readonly(a.implementation_program.key(), false),
            pd_meta,
            AccountMeta::new(a.request.key(), false),
            AccountMeta::new_readonly(a.system_program.key(), false),
        ];
        let mut infos = vec![
            a.payer.to_account_info(),
            a.instance_authority.to_account_info(),
            a.pool.to_account_info(),
            a.installation.to_account_info(),
            a.implementation_program.to_account_info(),
        ];
        if let Some(pd) = &a.implementation_program_data {
            infos.push(pd.to_account_info());
        } else {
            infos.push(a.comfi_program.to_account_info());
        }
        infos.push(a.request.to_account_info());
        infos.push(a.system_program.to_account_info());
        infos.push(a.comfi_program.to_account_info());

        invoke_signed(
            &Instruction {
                program_id: a.comfi_program.key(),
                accounts: metas,
                data,
            },
            &infos,
            &[&[
                b"automation_authority",
                a.automation.key().as_ref(),
                &[a.automation.authority_bump],
            ]],
        )?;
        Ok(())
    }

    pub fn crank_weekly_booking(
        ctx: Context<CrankWeeklyBooking>,
        slot_key: u64,
        due_at: i64,
        cutoff_at: i64,
        claim_reward: bool,
    ) -> Result<()> {
        require!(slot_key > 0, ProviderError::InvalidBookingSlot);
        require!(cutoff_at > due_at, ProviderError::InvalidScheduleWindow);

        let now = Clock::get()?.unix_timestamp;
        require!(now >= due_at, ProviderError::OperationNotDue);
        require!(now <= cutoff_at, ProviderError::OperationExpired);

        let automation = &mut ctx.accounts.automation;
        let deployer = &mut ctx.accounts.parent_deployer;
        let auto_key = automation.key();
        let price = automation.primary_amount_usdc;
        let advertised_reward = automation.caller_reward_usdc;

        let commitment = booking_commitment_message(
            &deployer.key(),
            &auto_key,
            slot_key,
            due_at,
            cutoff_at,
            &ctx.accounts.venue_usdc.key(),
            price,
            advertised_reward,
        );
        verify_ed25519_precompile(
            &ctx.accounts.instructions.to_account_info(),
            &deployer.service_authority,
            &commitment,
        )?;

        let caller_reward = if claim_reward { advertised_reward } else { 0 };
        let total_debit = price
            .checked_add(caller_reward)
            .ok_or(ProviderError::MathOverflow)?;
        require!(
            ctx.accounts.instance_usdc.amount >= total_debit,
            ProviderError::InsufficientInstanceFunds
        );

        let cranker_reward_account = if caller_reward > 0 {
            let acc = ctx
                .accounts
                .cranker_usdc
                .as_ref()
                .ok_or(ProviderError::MissingCrankerRewardAccount)?;
            require_keys_eq!(
                acc.owner,
                ctx.accounts.cranker.key(),
                ProviderError::InvalidCrankerRewardAccount
            );
            require_keys_eq!(
                acc.mint,
                ctx.accounts.instance_usdc.mint,
                ProviderError::WrongMint
            );
            require!(
                acc.key() != ctx.accounts.instance_usdc.key(),
                ProviderError::InvalidCrankerRewardAccount
            );
            Some(acc)
        } else {
            None
        };

        let instance_auth = ctx.accounts.instance_authority.to_account_info();
        transfer_instance_usdc(
            &ctx.accounts.token_program,
            &ctx.accounts.instance_usdc,
            &ctx.accounts.venue_usdc,
            &instance_auth,
            auto_key,
            automation.authority_bump,
            price,
        )?;
        if let Some(cranker_usdc) = cranker_reward_account {
            transfer_instance_usdc(
                &ctx.accounts.token_program,
                &ctx.accounts.instance_usdc,
                cranker_usdc,
                &instance_auth,
                auto_key,
                automation.authority_bump,
                caller_reward,
            )?;
        }

        ctx.accounts.slot_booking.set_inner(SlotBookingRecord {
            parent_deployer: deployer.key(),
            automation: auto_key,
            pool: automation.parent_pool,
            slot_key,
            venue_usdc: ctx.accounts.venue_usdc.key(),
            price_usdc: price,
            caller_reward_usdc: caller_reward,
            cranker: ctx.accounts.cranker.key(),
            executed_at: now,
            bump: ctx.bumps.slot_booking,
        });

        deployer.total_settled_operations = deployer
            .total_settled_operations
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        deployer.total_settled_usdc = deployer
            .total_settled_usdc
            .checked_add(total_debit)
            .ok_or(ProviderError::MathOverflow)?;
        automation.executed_count = automation
            .executed_count
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        automation.total_paid_usdc = automation
            .total_paid_usdc
            .checked_add(price)
            .ok_or(ProviderError::MathOverflow)?;
        automation.total_caller_rewards_usdc = automation
            .total_caller_rewards_usdc
            .checked_add(caller_reward)
            .ok_or(ProviderError::MathOverflow)?;
        automation.last_operation_tag = sha256_bytes(&slot_key.to_le_bytes());
        Ok(())
    }

    pub fn crank_receipt_reward(
        ctx: Context<CrankReceiptReward>,
        receipt_hash: [u8; 32],
        category: String,
        receipt_amount_usdc: u64,
        expires_at: i64,
        claim_reward: bool,
    ) -> Result<()> {
        require!(receipt_hash != [0u8; 32], ProviderError::IneligibleReceipt);
        let now = Clock::get()?.unix_timestamp;
        require!(now <= expires_at, ProviderError::OperationExpired);

        let automation = &mut ctx.accounts.automation;
        let deployer = &mut ctx.accounts.parent_deployer;
        let category_hash = sha256_bytes(category.as_bytes());
        require!(
            category_hash == automation.subject_hash
                && receipt_amount_usdc >= automation.secondary_rule_value,
            ProviderError::IneligibleReceipt
        );

        let auto_key = automation.key();
        let reward = automation.primary_amount_usdc;
        let advertised_caller_reward = automation.caller_reward_usdc;

        let commitment = receipt_commitment_message(
            &deployer.key(),
            &auto_key,
            &receipt_hash,
            &category_hash,
            receipt_amount_usdc,
            expires_at,
            &ctx.accounts.claimant_usdc.owner,
            &ctx.accounts.claimant_usdc.key(),
            reward,
            advertised_caller_reward,
        );
        verify_ed25519_precompile(
            &ctx.accounts.instructions.to_account_info(),
            &deployer.service_authority,
            &commitment,
        )?;

        let caller_reward = if claim_reward {
            advertised_caller_reward
        } else {
            0
        };
        let total_debit = reward
            .checked_add(caller_reward)
            .ok_or(ProviderError::MathOverflow)?;
        require!(
            ctx.accounts.instance_usdc.amount >= total_debit,
            ProviderError::InsufficientInstanceFunds
        );

        let cranker_reward_account = if caller_reward > 0 {
            let acc = ctx
                .accounts
                .cranker_usdc
                .as_ref()
                .ok_or(ProviderError::MissingCrankerRewardAccount)?;
            require_keys_eq!(
                acc.owner,
                ctx.accounts.cranker.key(),
                ProviderError::InvalidCrankerRewardAccount
            );
            require_keys_eq!(
                acc.mint,
                ctx.accounts.instance_usdc.mint,
                ProviderError::WrongMint
            );
            require!(
                acc.key() != ctx.accounts.instance_usdc.key(),
                ProviderError::InvalidCrankerRewardAccount
            );
            Some(acc)
        } else {
            None
        };

        let instance_auth = ctx.accounts.instance_authority.to_account_info();
        transfer_instance_usdc(
            &ctx.accounts.token_program,
            &ctx.accounts.instance_usdc,
            &ctx.accounts.claimant_usdc,
            &instance_auth,
            auto_key,
            automation.authority_bump,
            reward,
        )?;
        if let Some(cranker_usdc) = cranker_reward_account {
            transfer_instance_usdc(
                &ctx.accounts.token_program,
                &ctx.accounts.instance_usdc,
                cranker_usdc,
                &instance_auth,
                auto_key,
                automation.authority_bump,
                caller_reward,
            )?;
        }

        ctx.accounts.claim_record.set_inner(ReceiptClaimRecord {
            automation: auto_key,
            receipt_hash,
            claimant: ctx.accounts.claimant_usdc.owner,
            claimant_usdc: ctx.accounts.claimant_usdc.key(),
            reward_usdc: reward,
            caller_reward_usdc: caller_reward,
            cranker: ctx.accounts.cranker.key(),
            executed_at: now,
            bump: ctx.bumps.claim_record,
        });

        deployer.total_settled_operations = deployer
            .total_settled_operations
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        deployer.total_settled_usdc = deployer
            .total_settled_usdc
            .checked_add(total_debit)
            .ok_or(ProviderError::MathOverflow)?;
        automation.executed_count = automation
            .executed_count
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        automation.total_paid_usdc = automation
            .total_paid_usdc
            .checked_add(reward)
            .ok_or(ProviderError::MathOverflow)?;
        automation.total_caller_rewards_usdc = automation
            .total_caller_rewards_usdc
            .checked_add(caller_reward)
            .ok_or(ProviderError::MathOverflow)?;
        automation.last_operation_tag = receipt_hash;
        Ok(())
    }

    pub fn submit_automation_proposal<'info>(
        ctx: Context<'info, SubmitAutomationProposal<'info>>,
        action_bytes: Vec<u8>,
    ) -> Result<()> {
        let automation = &ctx.accounts.automation;
        let deployer = &ctx.accounts.parent_deployer;
        require!(automation.installed, ProviderError::AutomationNotInstalled);
        require_keys_eq!(
            ctx.accounts.provider_authority.key(),
            deployer.authority,
            ProviderError::UnauthorizedServiceAuthority
        );
        require_keys_eq!(
            ctx.accounts.comfi_program.key(),
            automation.comfi_program,
            ProviderError::InvalidPoolOrComfiProgram
        );
        require_keys_eq!(
            ctx.accounts.pool.key(),
            automation.parent_pool,
            ProviderError::InvalidPoolOrComfiProgram
        );
        require_keys_eq!(
            ctx.accounts.installation.key(),
            automation.comfi_installation,
            ProviderError::InvalidPoolOrComfiProgram
        );
        require!(
            action_bytes.len() == 65 && (action_bytes[0] == 7 || action_bytes[0] == 8),
            ProviderError::InvalidProposalPayload
        );

        let mut data = Vec::with_capacity(8 + action_bytes.len());
        data.extend_from_slice(&ix_discriminator("create_automation_proposal"));
        data.extend_from_slice(&action_bytes);

        let pd_meta = match &ctx.accounts.implementation_program_data {
            Some(pd) => AccountMeta::new_readonly(pd.key(), false),
            None => AccountMeta::new_readonly(ctx.accounts.comfi_program.key(), false),
        };
        let metas = vec![
            AccountMeta::new_readonly(ctx.accounts.instance_authority.key(), true),
            AccountMeta::new(ctx.accounts.proposal_rent_payer.key(), true),
            AccountMeta::new(ctx.accounts.pool.key(), false),
            AccountMeta::new(ctx.accounts.installation.key(), false),
            AccountMeta::new_readonly(ctx.accounts.implementation_program.key(), false),
            pd_meta,
            AccountMeta::new_readonly(ctx.accounts.proposal_spec.key(), false),
            AccountMeta::new(ctx.accounts.proposal.key(), false),
            AccountMeta::new_readonly(ctx.accounts.system_program.key(), false),
        ];

        let mut infos = vec![
            ctx.accounts.instance_authority.to_account_info(),
            ctx.accounts.proposal_rent_payer.to_account_info(),
            ctx.accounts.pool.to_account_info(),
            ctx.accounts.installation.to_account_info(),
            ctx.accounts.implementation_program.to_account_info(),
        ];
        if let Some(pd) = &ctx.accounts.implementation_program_data {
            infos.push(pd.to_account_info());
        } else {
            infos.push(ctx.accounts.comfi_program.to_account_info());
        }
        infos.push(ctx.accounts.proposal_spec.to_account_info());
        infos.push(ctx.accounts.proposal.to_account_info());
        infos.push(ctx.accounts.system_program.to_account_info());
        infos.push(ctx.accounts.comfi_program.to_account_info());

        let auto_key = automation.key();
        let signer_seeds: &[&[u8]] = &[
            b"automation_authority",
            auto_key.as_ref(),
            &[automation.authority_bump],
        ];
        invoke_signed(
            &Instruction {
                program_id: ctx.accounts.comfi_program.key(),
                accounts: metas,
                data,
            },
            &infos,
            &[signer_seeds],
        )?;
        Ok(())
    }
}

#[error_code]
pub enum ProviderError {
    #[msg("Invalid deployer metadata or authority.")]
    InvalidDeployerMetadata,
    #[msg("Invalid pool or ComFi program address.")]
    InvalidPoolOrComfiProgram,
    #[msg("Automation configuration JSON does not match deployer schema.")]
    InvalidConfiguration,
    #[msg("Parent deployer does not match this automation instance.")]
    ParentDeployerMismatch,
    #[msg("Lifecycle or governed call must be signed by ComFi installation dispatch authority.")]
    UnauthorizedDispatch,
    #[msg("Automation instance is not installed.")]
    AutomationNotInstalled,
    #[msg("Caller is not the parent deployer's authorized service or reviewer key.")]
    UnauthorizedServiceAuthority,
    #[msg("Booking slot identifier must be positive.")]
    InvalidBookingSlot,
    #[msg("Schedule window cutoff must be strictly after the due time.")]
    InvalidScheduleWindow,
    #[msg("Scheduled operation is not due yet.")]
    OperationNotDue,
    #[msg("Operation commitment or cutoff deadline has expired.")]
    OperationExpired,
    #[msg("Receipt category or amount does not satisfy the reward threshold.")]
    IneligibleReceipt,
    #[msg("Missing or invalid Ed25519 provider evidence signature.")]
    InvalidEvidenceSignature,
    #[msg("Instance USDC account must be owned by the instance authority PDA.")]
    InvalidInstanceUsdcAccount,
    #[msg("Token mint does not match the instance USDC account.")]
    WrongMint,
    #[msg("Payout destination cannot equal the instance USDC account.")]
    InvalidPayoutRouting,
    #[msg("Automation instance USDC balance is insufficient for payout and caller reward.")]
    InsufficientInstanceFunds,
    #[msg("Cranker USDC token account is required to claim a positive caller reward.")]
    MissingCrankerRewardAccount,
    #[msg("Cranker reward token account must be owned by the cranker wallet.")]
    InvalidCrankerRewardAccount,
    #[msg("Invalid automation proposal action payload.")]
    InvalidProposalPayload,
    #[msg("Arithmetic overflow.")]
    MathOverflow,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_ed25519_ix_data(signer: &Pubkey, msg: &[u8], ix_index: u16) -> Vec<u8> {
        let sig_offset: u16 = 16;
        let pk_offset: u16 = 16 + 64;
        let msg_offset: u16 = 16 + 64 + 32;
        let mut data = Vec::with_capacity(msg_offset as usize + msg.len());
        data.push(1);
        data.push(0);
        data.extend_from_slice(&sig_offset.to_le_bytes());
        data.extend_from_slice(&ix_index.to_le_bytes());
        data.extend_from_slice(&pk_offset.to_le_bytes());
        data.extend_from_slice(&ix_index.to_le_bytes());
        data.extend_from_slice(&msg_offset.to_le_bytes());
        data.extend_from_slice(&(msg.len() as u16).to_le_bytes());
        data.extend_from_slice(&ix_index.to_le_bytes());
        data.extend_from_slice(&[0x55u8; 64]);
        data.extend_from_slice(signer.as_ref());
        data.extend_from_slice(msg);
        data
    }

    #[test]
    fn parses_usdc_booking_and_receipt_reward_configs_and_rejects_malformed_inputs() {
        let booking_json = br#"{"venue":"Riverside Tennis","weekday":"Tuesday","startUtc":"23:00","durationMinutes":60,"priceUsdcAtomic":20000000,"callerRewardUsdcAtomic":250000}"#;
        let booking = parse_config_for_type("comfi/weekly-booking@1", booking_json).unwrap();
        assert_eq!(booking.kind, KIND_WEEKLY_BOOKING);
        assert_eq!(booking.primary_amount_usdc, 20_000_000);
        assert_eq!(booking.caller_reward_usdc, 250_000);
        assert_eq!(booking.secondary_rule_value, 1440 + 23 * 60);
        assert_eq!(booking.duration_minutes, 60);

        // Zero caller reward is allowed (provider keeper runs unpaid)
        let zero_reward = br#"{"venue":"Riverside Tennis","weekday":"Tuesday","startUtc":"23:00","durationMinutes":60,"priceUsdcAtomic":20000000,"callerRewardUsdcAtomic":0}"#;
        assert_eq!(
            parse_config_for_type("comfi/weekly-booking@1", zero_reward)
                .unwrap()
                .caller_reward_usdc,
            0
        );

        assert_eq!(
            parse_config_for_type(
                "comfi/weekly-booking@1",
                br#"{"venue":"Riverside","weekday":"Funday","startUtc":"23:00","durationMinutes":60,"priceUsdcAtomic":10,"callerRewardUsdcAtomic":0}"#
            )
            .unwrap_err(),
            ProviderError::InvalidConfiguration.into()
        );

        let reward_json = br#"{"category":"Food pantry supplies","reviewInstructions":"Check receipt.","rewardUsdcAtomic":10000000,"minimumReceiptUsdcAtomic":25000000,"callerRewardUsdcAtomic":250000}"#;
        let reward = parse_config_for_type("comfi/receipt-reward@1", reward_json).unwrap();
        assert_eq!(reward.kind, KIND_RECEIPT_REWARD);
        assert_eq!(reward.primary_amount_usdc, 10_000_000);
        assert_eq!(reward.secondary_rule_value, 25_000_000);
        assert_eq!(reward.caller_reward_usdc, 250_000);
    }

    #[test]
    fn ed25519_evidence_verifier_accepts_valid_payload_and_rejects_forgery_or_cross_ix_offsets() {
        let signer = Pubkey::new_unique();
        let other = Pubkey::new_unique();
        let deployer = Pubkey::new_unique();
        let automation = Pubkey::new_unique();
        let venue_usdc = Pubkey::new_unique();
        let msg = booking_commitment_message(
            &deployer,
            &automation,
            202650,
            1_790_000_000,
            1_790_003_600,
            &venue_usdc,
            20_000_000,
            250_000,
        );

        let valid = build_ed25519_ix_data(&signer, &msg, u16::MAX);
        verify_ed25519_instruction_data(&valid, &signer, &msg).unwrap();

        // Wrong signer rejected
        assert_eq!(
            verify_ed25519_instruction_data(&valid, &other, &msg).unwrap_err(),
            ProviderError::InvalidEvidenceSignature.into()
        );

        // Tampered destination rejected
        let tampered_msg = booking_commitment_message(
            &deployer,
            &automation,
            202650,
            1_790_000_000,
            1_790_003_600,
            &other,
            20_000_000,
            250_000,
        );
        assert_eq!(
            verify_ed25519_instruction_data(&valid, &signer, &tampered_msg).unwrap_err(),
            ProviderError::InvalidEvidenceSignature.into()
        );

        // Cross-instruction offset spoofing rejected
        let cross_ix = build_ed25519_ix_data(&signer, &msg, 0);
        assert_eq!(
            verify_ed25519_instruction_data(&cross_ix, &signer, &msg).unwrap_err(),
            ProviderError::InvalidEvidenceSignature.into()
        );
    }

    #[test]
    fn account_discriminators_and_headers_match_comfi_wire_specification() {
        let mut deployer_buf = Vec::new();
        let deployer = AutomationDeployer {
            interface_version: 1,
            authority: Pubkey::new_unique(),
            implementation_program: crate::ID,
            type_id: "comfi/weekly-booking@1".into(),
            title: "Weekly booking".into(),
            description: "Court rental deployer".into(),
            deployer_seed: [1u8; 32],
            service_authority: Pubkey::new_unique(),
            deployed_instances: 2,
            active_installations: 1,
            total_settled_operations: 5,
            total_settled_usdc: 100,
            bump: 254,
        };
        deployer.try_serialize(&mut deployer_buf).unwrap();
        assert_eq!(
            &deployer_buf[..8],
            &sha256_bytes(b"account:AutomationDeployer")[..8]
        );
        assert!(deployer_buf.len() <= AutomationDeployer::SPACE);

        let mut auto_buf = Vec::new();
        let auto = Automation {
            interface_version: 1,
            parent_pool: Pubkey::new_unique(),
            parent_deployer: Pubkey::new_unique(),
            deployer_program: crate::ID,
            authority_bump: 253,
            installed: true,
            config_revision: 1,
            config_hash: [9u8; 32],
            comfi_program: Pubkey::new_unique(),
            comfi_installation: Pubkey::new_unique(),
            kind: KIND_WEEKLY_BOOKING,
            primary_amount_usdc: 20_000_000,
            secondary_rule_value: 200,
            caller_reward_usdc: 250_000,
            duration_minutes: 60,
            subject_hash: [3u8; 32],
            executed_count: 0,
            total_paid_usdc: 0,
            total_caller_rewards_usdc: 0,
            last_operation_tag: [0u8; 32],
            config_bytes: vec![b'{', b'}'],
            bump: 252,
        };
        auto.try_serialize(&mut auto_buf).unwrap();
        assert_eq!(&auto_buf[..8], &sha256_bytes(b"account:Automation")[..8]);
        assert!(auto_buf.len() <= Automation::SPACE);
    }
}
