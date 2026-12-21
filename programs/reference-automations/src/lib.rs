use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
    system_instruction,
};

declare_id!("H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK");

pub const AUTOMATION_INTERFACE_VERSION: u16 = 1;
pub const MAX_TYPE_ID_LEN: usize = 64;
pub const MAX_TITLE_LEN: usize = 80;
pub const MAX_DESCRIPTION_LEN: usize = 160;
pub const MAX_CONFIG_LEN: usize = 384;

pub const KIND_CUSTOM: u8 = 0;
pub const KIND_WEEKLY_BOOKING: u8 = 1;
pub const KIND_RECEIPT_REWARD: u8 = 2;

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
    primary_amount_lamports: u64,
    secondary_rule_value: u64,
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
        require!(parsed.len() == 5, ProviderError::InvalidConfiguration);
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
            .get("priceLamports")
            .and_then(|v| v.as_u64())
            .filter(|&p| p > 0)
            .ok_or(ProviderError::InvalidConfiguration)?;
        Ok(ParsedRule {
            kind: KIND_WEEKLY_BOOKING,
            primary_amount_lamports: price,
            secondary_rule_value: weekday_idx * 1440 + hour * 60 + minute,
            duration_minutes: duration as u16,
            subject_hash: sha256_bytes(venue.as_bytes()),
        })
    } else if type_id == "comfi/receipt-reward@1" {
        require!(parsed.len() == 4, ProviderError::InvalidConfiguration);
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
            .get("rewardLamports")
            .and_then(|v| v.as_u64())
            .filter(|&r| r > 0)
            .ok_or(ProviderError::InvalidConfiguration)?;
        let minimum = parsed
            .get("minimumReceiptLamports")
            .and_then(|v| v.as_u64())
            .filter(|&m| m > 0)
            .ok_or(ProviderError::InvalidConfiguration)?;
        Ok(ParsedRule {
            kind: KIND_RECEIPT_REWARD,
            primary_amount_lamports: reward,
            secondary_rule_value: minimum,
            duration_minutes: 0,
            subject_hash: sha256_bytes(category.as_bytes()),
        })
    } else {
        Ok(ParsedRule {
            kind: KIND_CUSTOM,
            primary_amount_lamports: 0,
            secondary_rule_value: 0,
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

/// Parent `AutomationDeployer` account.
/// Its first 6 fields strictly match `comfi::AutomationDeployerHeader`, followed by shared
/// provider-level state (venue court slot reservations, accredited reviewer authority, and
/// cross-pool settlement counters) that child `Automation` instances read and mutate.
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
    pub reserved_slot_key: u64,
    pub total_settled_operations: u64,
    pub total_settled_lamports: u64,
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
        + 8 * 5
        + 1;
}

/// Per-pool `Automation` instance account created by a parent `AutomationDeployer`.
/// Its first 8 fields strictly match `comfi::AutomationHeader`, followed by pool-specific
/// configuration and runtime state.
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
    pub primary_amount_lamports: u64,
    pub secondary_rule_value: u64,
    pub duration_minutes: u16,
    pub subject_hash: [u8; 32],
    pub executed_count: u64,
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
        + 8 * 2
        + 2
        + 32
        + 8
        + 32
        + (4 + MAX_CONFIG_LEN)
        + 1;
}

#[account]
pub struct ReceiptClaimRecord {
    pub automation: Pubkey,
    pub receipt_hash: [u8; 32],
    pub claimant: Pubkey,
    pub reward_lamports: u64,
    pub bump: u8,
}

impl ReceiptClaimRecord {
    pub const SPACE: usize = 8 + 32 + 32 + 32 + 8 + 1;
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

#[derive(Accounts)]
#[instruction(slot_key: u64, request_id: [u8; 32])]
pub struct BookWeeklySlot<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub service_authority: Signer<'info>,
    #[account(mut, has_one = parent_deployer @ ProviderError::ParentDeployerMismatch)]
    pub automation: Box<Account<'info, Automation>>,
    #[account(mut)]
    pub parent_deployer: Box<Account<'info, AutomationDeployer>>,
    /// CHECK: Instance authority PDA `[b"automation_authority", automation]` signing `pull_automation_sol`.
    #[account(
        mut,
        seeds = [b"automation_authority", automation.key().as_ref()],
        bump = automation.authority_bump
    )]
    pub instance_authority: UncheckedAccount<'info>,
    /// CHECK: ComFi program matching `automation.comfi_program`.
    pub comfi_program: UncheckedAccount<'info>,
    /// CHECK: ComFi `Pool` matching `automation.parent_pool`.
    pub pool: UncheckedAccount<'info>,
    /// CHECK: ComFi `AutomationInstallation` matching `automation.comfi_installation`.
    #[account(mut)]
    pub installation: UncheckedAccount<'info>,
    /// CHECK: ComFi `PoolAutomationVault` PDA.
    #[account(mut)]
    pub automation_vault: UncheckedAccount<'info>,
    /// CHECK: Approved policy recipient on ComFi (either `instance_authority` or `venue_payout`).
    #[account(mut)]
    pub policy_recipient: UncheckedAccount<'info>,
    /// CHECK: Final venue payout destination.
    #[account(mut)]
    pub venue_payout: UncheckedAccount<'info>,
    /// CHECK: Executable `reference_automations` program info passed to ComFi deployment verification.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Optional `ProgramData` account for upgradeable loader verification in ComFi.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    /// CHECK: ComFi `AutomationSettlement` PDA initialized by `pull_automation_sol`.
    #[account(mut)]
    pub settlement: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(receipt_hash: [u8; 32], category: String, receipt_amount_lamports: u64, request_id: [u8; 32])]
pub struct ClaimReceiptReward<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub reviewer: Signer<'info>,
    #[account(mut, has_one = parent_deployer @ ProviderError::ParentDeployerMismatch)]
    pub automation: Box<Account<'info, Automation>>,
    #[account(mut)]
    pub parent_deployer: Box<Account<'info, AutomationDeployer>>,
    #[account(
        init,
        payer = payer,
        space = ReceiptClaimRecord::SPACE,
        seeds = [b"receipt_claim", automation.key().as_ref(), &receipt_hash],
        bump
    )]
    pub claim_record: Box<Account<'info, ReceiptClaimRecord>>,
    /// CHECK: Instance authority PDA `[b"automation_authority", automation]` signing `pull_automation_sol`.
    #[account(
        mut,
        seeds = [b"automation_authority", automation.key().as_ref()],
        bump = automation.authority_bump
    )]
    pub instance_authority: UncheckedAccount<'info>,
    /// CHECK: External claimant receiving the SOL reward (requires no pool membership).
    #[account(mut)]
    pub claimant: UncheckedAccount<'info>,
    /// CHECK: ComFi program matching `automation.comfi_program`.
    pub comfi_program: UncheckedAccount<'info>,
    /// CHECK: ComFi `Pool` matching `automation.parent_pool`.
    pub pool: UncheckedAccount<'info>,
    /// CHECK: ComFi `AutomationInstallation` matching `automation.comfi_installation`.
    #[account(mut)]
    pub installation: UncheckedAccount<'info>,
    /// CHECK: ComFi `PoolAutomationVault` PDA.
    #[account(mut)]
    pub automation_vault: UncheckedAccount<'info>,
    /// CHECK: Approved policy recipient on ComFi (typically `instance_authority` or `claimant`).
    #[account(mut)]
    pub policy_recipient: UncheckedAccount<'info>,
    /// CHECK: Executable `reference_automations` program info passed to ComFi deployment verification.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Optional `ProgramData` account for upgradeable loader verification in ComFi.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    /// CHECK: ComFi `AutomationSettlement` PDA initialized by `pull_automation_sol`.
    #[account(mut)]
    pub settlement: UncheckedAccount<'info>,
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

#[allow(clippy::too_many_arguments)]
fn cpi_pull_from_comfi<'info>(
    comfi_program: &AccountInfo<'info>,
    instance_authority: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    pool: &AccountInfo<'info>,
    installation: &AccountInfo<'info>,
    automation_vault: &AccountInfo<'info>,
    policy_recipient: &AccountInfo<'info>,
    implementation_program: &AccountInfo<'info>,
    implementation_program_data: Option<&AccountInfo<'info>>,
    settlement: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    automation_key: Pubkey,
    authority_bump: u8,
    amount_lamports: u64,
    request_id: [u8; 32],
) -> Result<()> {
    let mut data = Vec::with_capacity(8 + 9 + 8 + 32);
    data.extend_from_slice(&ix_discriminator("pull_automation_sol"));
    Some(amount_lamports).serialize(&mut data)?;
    amount_lamports.serialize(&mut data)?;
    request_id.serialize(&mut data)?;

    let pd_meta = match implementation_program_data {
        Some(pd) => AccountMeta::new_readonly(*pd.key, false),
        None => AccountMeta::new_readonly(*comfi_program.key, false),
    };

    let metas = vec![
        AccountMeta::new_readonly(*instance_authority.key, true),
        AccountMeta::new(*payer.key, true),
        AccountMeta::new_readonly(*pool.key, false),
        AccountMeta::new(*installation.key, false),
        AccountMeta::new(*automation_vault.key, false),
        AccountMeta::new(*policy_recipient.key, false),
        AccountMeta::new_readonly(*implementation_program.key, false),
        pd_meta,
        AccountMeta::new(*settlement.key, false),
        AccountMeta::new_readonly(*system_program.key, false),
    ];

    let mut infos = vec![
        instance_authority.clone(),
        payer.clone(),
        pool.clone(),
        installation.clone(),
        automation_vault.clone(),
        policy_recipient.clone(),
        implementation_program.clone(),
    ];
    if let Some(pd) = implementation_program_data {
        infos.push(pd.clone());
    } else {
        infos.push(comfi_program.clone());
    }
    infos.push(settlement.clone());
    infos.push(system_program.clone());
    infos.push(comfi_program.clone());

    let signer_seeds: &[&[u8]] = &[
        b"automation_authority",
        automation_key.as_ref(),
        &[authority_bump],
    ];
    invoke_signed(
        &Instruction {
            program_id: *comfi_program.key,
            accounts: metas,
            data,
        },
        &infos,
        &[signer_seeds],
    )?;
    Ok(())
}

/// Localnet adapter for exercising the shared treasury interface without
/// defining a merchant protocol or granting a service operator production access.
#[cfg(feature = "testing")]
#[derive(Accounts)]
pub struct TestRequestUsdc<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub service_authority: Signer<'info>,
    #[account(has_one = service_authority)]
    pub parent_deployer: Box<Account<'info, AutomationDeployer>>,
    #[account(has_one = parent_deployer, constraint = automation.installed)]
    pub automation: Box<Account<'info, Automation>>,
    /// CHECK: The instance PDA signs the ComFi request below.
    #[account(seeds = [b"automation_authority", automation.key().as_ref()], bump = automation.authority_bump)]
    pub instance_authority: UncheckedAccount<'info>,
    /// CHECK: Bound when installed.
    #[account(address = automation.comfi_program)]
    pub comfi_program: UncheckedAccount<'info>,
    /// CHECK: Bound when installed.
    #[account(mut, address = automation.parent_pool)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: Bound when installed.
    #[account(address = automation.comfi_installation)]
    pub installation: UncheckedAccount<'info>,
    /// CHECK: Executable and deployment checked by ComFi.
    #[account(address = crate::ID)]
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified by ComFi.
    pub implementation_program_data: UncheckedAccount<'info>,
    /// CHECK: ComFi initializes the canonical request PDA.
    #[account(mut)]
    pub request: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[program]
pub mod reference_automations {
    use super::*;

    #[cfg(feature = "testing")]
    pub fn test_request_usdc(
        ctx: Context<TestRequestUsdc>,
        recipient: Pubkey,
        amount: u64,
        justification_hash: [u8; 32],
        requires_proposal: bool,
    ) -> Result<()> {
        let a = ctx.accounts;
        let mut data = ix_discriminator("request_automation_withdrawal").to_vec();
        (recipient, amount, justification_hash, requires_proposal).serialize(&mut data)?;
        let ix = Instruction {
            program_id: a.comfi_program.key(),
            accounts: vec![
                AccountMeta::new(a.payer.key(), true),
                AccountMeta::new_readonly(a.instance_authority.key(), true),
                AccountMeta::new(a.pool.key(), false),
                AccountMeta::new_readonly(a.installation.key(), false),
                AccountMeta::new_readonly(a.implementation_program.key(), false),
                AccountMeta::new_readonly(a.implementation_program_data.key(), false),
                AccountMeta::new(a.request.key(), false),
                AccountMeta::new_readonly(a.system_program.key(), false),
            ],
            data,
        };
        invoke_signed(
            &ix,
            &a.to_account_infos(),
            &[&[b"automation_authority", a.automation.key().as_ref(), &[a.automation.authority_bump]]],
        )?;
        Ok(())
    }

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
            reserved_slot_key: 0,
            total_settled_operations: 0,
            total_settled_lamports: 0,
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
            primary_amount_lamports: 0,
            secondary_rule_value: 0,
            duration_minutes: 0,
            subject_hash: [0u8; 32],
            executed_count: 0,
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
        automation.primary_amount_lamports = rule.primary_amount_lamports;
        automation.secondary_rule_value = rule.secondary_rule_value;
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
        automation.primary_amount_lamports = rule.primary_amount_lamports;
        automation.secondary_rule_value = rule.secondary_rule_value;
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

    pub fn book_weekly_slot<'info>(
        ctx: Context<'info, BookWeeklySlot<'info>>,
        slot_key: u64,
        request_id: [u8; 32],
    ) -> Result<()> {
        let automation = &mut ctx.accounts.automation;
        let deployer = &mut ctx.accounts.parent_deployer;
        require!(
            automation.installed && automation.kind == KIND_WEEKLY_BOOKING,
            ProviderError::AutomationNotInstalled
        );
        require!(slot_key > 0, ProviderError::InvalidBookingSlot);
        require_keys_eq!(
            ctx.accounts.service_authority.key(),
            deployer.service_authority,
            ProviderError::UnauthorizedServiceAuthority
        );
        require!(
            deployer.reserved_slot_key != slot_key,
            ProviderError::SlotAlreadyBookedOnDeployer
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

        let price = automation.primary_amount_lamports;
        let auto_key = automation.key();
        let auth_bump = automation.authority_bump;

        cpi_pull_from_comfi(
            &ctx.accounts.comfi_program.to_account_info(),
            &ctx.accounts.instance_authority.to_account_info(),
            &ctx.accounts.payer.to_account_info(),
            &ctx.accounts.pool.to_account_info(),
            &ctx.accounts.installation.to_account_info(),
            &ctx.accounts.automation_vault.to_account_info(),
            &ctx.accounts.policy_recipient.to_account_info(),
            &ctx.accounts.implementation_program.to_account_info(),
            ctx.accounts.implementation_program_data.as_deref(),
            &ctx.accounts.settlement.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            auto_key,
            auth_bump,
            price,
            request_id,
        )?;

        if ctx.accounts.venue_payout.key() != ctx.accounts.policy_recipient.key() {
            require_keys_eq!(
                ctx.accounts.policy_recipient.key(),
                ctx.accounts.instance_authority.key(),
                ProviderError::InvalidPayoutRouting
            );
            let signer_seeds: &[&[u8]] = &[
                b"automation_authority",
                auto_key.as_ref(),
                &[auth_bump],
            ];
            invoke_signed(
                &system_instruction::transfer(
                    &ctx.accounts.instance_authority.key(),
                    &ctx.accounts.venue_payout.key(),
                    price,
                ),
                &[
                    ctx.accounts.instance_authority.to_account_info(),
                    ctx.accounts.venue_payout.to_account_info(),
                    ctx.accounts.system_program.to_account_info(),
                ],
                &[signer_seeds],
            )?;
        }

        deployer.reserved_slot_key = slot_key;
        deployer.total_settled_operations = deployer
            .total_settled_operations
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        deployer.total_settled_lamports = deployer
            .total_settled_lamports
            .checked_add(price)
            .ok_or(ProviderError::MathOverflow)?;
        automation.executed_count = automation
            .executed_count
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        automation.last_operation_tag = request_id;
        Ok(())
    }

    pub fn claim_receipt_reward<'info>(
        ctx: Context<'info, ClaimReceiptReward<'info>>,
        receipt_hash: [u8; 32],
        category: String,
        receipt_amount_lamports: u64,
        request_id: [u8; 32],
    ) -> Result<()> {
        let automation = &mut ctx.accounts.automation;
        let deployer = &mut ctx.accounts.parent_deployer;
        require!(
            automation.installed && automation.kind == KIND_RECEIPT_REWARD,
            ProviderError::AutomationNotInstalled
        );
        require_keys_eq!(
            ctx.accounts.reviewer.key(),
            deployer.service_authority,
            ProviderError::UnauthorizedServiceAuthority
        );
        require!(
            sha256_bytes(category.as_bytes()) == automation.subject_hash
                && receipt_amount_lamports >= automation.secondary_rule_value,
            ProviderError::IneligibleReceipt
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

        let reward = automation.primary_amount_lamports;
        let auto_key = automation.key();
        let auth_bump = automation.authority_bump;

        cpi_pull_from_comfi(
            &ctx.accounts.comfi_program.to_account_info(),
            &ctx.accounts.instance_authority.to_account_info(),
            &ctx.accounts.payer.to_account_info(),
            &ctx.accounts.pool.to_account_info(),
            &ctx.accounts.installation.to_account_info(),
            &ctx.accounts.automation_vault.to_account_info(),
            &ctx.accounts.policy_recipient.to_account_info(),
            &ctx.accounts.implementation_program.to_account_info(),
            ctx.accounts.implementation_program_data.as_deref(),
            &ctx.accounts.settlement.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            auto_key,
            auth_bump,
            reward,
            request_id,
        )?;

        if ctx.accounts.claimant.key() != ctx.accounts.policy_recipient.key() {
            require_keys_eq!(
                ctx.accounts.policy_recipient.key(),
                ctx.accounts.instance_authority.key(),
                ProviderError::InvalidPayoutRouting
            );
            let signer_seeds: &[&[u8]] = &[
                b"automation_authority",
                auto_key.as_ref(),
                &[auth_bump],
            ];
            invoke_signed(
                &system_instruction::transfer(
                    &ctx.accounts.instance_authority.key(),
                    &ctx.accounts.claimant.key(),
                    reward,
                ),
                &[
                    ctx.accounts.instance_authority.to_account_info(),
                    ctx.accounts.claimant.to_account_info(),
                    ctx.accounts.system_program.to_account_info(),
                ],
                &[signer_seeds],
            )?;
        }

        ctx.accounts.claim_record.set_inner(ReceiptClaimRecord {
            automation: auto_key,
            receipt_hash,
            claimant: ctx.accounts.claimant.key(),
            reward_lamports: reward,
            bump: ctx.bumps.claim_record,
        });
        deployer.total_settled_operations = deployer
            .total_settled_operations
            .checked_add(1)
            .ok_or(ProviderError::MathOverflow)?;
        deployer.total_settled_lamports = deployer
            .total_settled_lamports
            .checked_add(reward)
            .ok_or(ProviderError::MathOverflow)?;
        automation.executed_count = automation
            .executed_count
            .checked_add(1)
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
    #[msg("This slot is already booked on the parent venue deployer.")]
    SlotAlreadyBookedOnDeployer,
    #[msg("Receipt category or amount does not satisfy the reward threshold.")]
    IneligibleReceipt,
    #[msg("Downstream payout requires instance_authority as the ComFi policy recipient.")]
    InvalidPayoutRouting,
    #[msg("Invalid automation proposal action payload.")]
    InvalidProposalPayload,
    #[msg("Arithmetic overflow.")]
    MathOverflow,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_weekly_booking_and_receipt_reward_configs_and_rejects_malformed_inputs() {
        let booking_json = br#"{"venue":"Riverside Tennis","weekday":"Tuesday","startUtc":"23:00","durationMinutes":60,"priceLamports":20000000}"#;
        let booking = parse_config_for_type("comfi/weekly-booking@1", booking_json).unwrap();
        assert_eq!(booking.kind, KIND_WEEKLY_BOOKING);
        assert_eq!(booking.primary_amount_lamports, 20_000_000);
        assert_eq!(booking.secondary_rule_value, 1440 + 23 * 60);
        assert_eq!(booking.duration_minutes, 60);

        assert_eq!(
            parse_config_for_type(
                "comfi/weekly-booking@1",
                br#"{"venue":"Riverside","weekday":"Funday","startUtc":"23:00","durationMinutes":60,"priceLamports":10}"#
            )
            .unwrap_err(),
            ProviderError::InvalidConfiguration.into()
        );

        let reward_json = br#"{"category":"Food pantry supplies","reviewInstructions":"Check receipt.","rewardLamports":10000000,"minimumReceiptLamports":25000000}"#;
        let reward = parse_config_for_type("comfi/receipt-reward@1", reward_json).unwrap();
        assert_eq!(reward.kind, KIND_RECEIPT_REWARD);
        assert_eq!(reward.primary_amount_lamports, 10_000_000);
        assert_eq!(reward.secondary_rule_value, 25_000_000);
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
            reserved_slot_key: 42,
            total_settled_operations: 5,
            total_settled_lamports: 100,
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
            primary_amount_lamports: 100,
            secondary_rule_value: 200,
            duration_minutes: 60,
            subject_hash: [3u8; 32],
            executed_count: 0,
            last_operation_tag: [0u8; 32],
            config_bytes: vec![b'{', b'}'],
            bump: 252,
        };
        auto.try_serialize(&mut auto_buf).unwrap();
        assert_eq!(&auto_buf[..8], &sha256_bytes(b"account:Automation")[..8]);
        assert!(auto_buf.len() <= Automation::SPACE);
    }
}
