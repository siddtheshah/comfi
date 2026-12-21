use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    bpf_loader_upgradeable,
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
    system_instruction,
};
use solana_sdk_ids::bpf_loader;

use crate::{
    assert_executable, ComfiError, ExecutionMode, GlobalConfig, Pool, Proposal, ProposalAction,
    ProposalState,
};

pub const AUTOMATION_INTERFACE_VERSION: u16 = 1;
pub const MAX_AUTOMATION_TYPE_ID_LEN: usize = 64;
pub const MAX_AUTOMATION_TITLE_LEN: usize = 80;
pub const MAX_AUTOMATION_DESCRIPTION_LEN: usize = 160;
pub const MAX_AUTOMATION_CONFIG_LEN: usize = 384;
pub const MAX_AUTOMATION_CALLS: usize = 4;
pub const MAX_AUTOMATION_CALL_DATA_TOTAL: usize = 384;
pub const MAX_AUTOMATION_CALL_ACCOUNTS_TOTAL: usize = 12;

pub const AUTOMATION_AUTHORITY_SEED: &[u8] = b"automation_authority";
pub const AUTOMATION_DISPATCH_SEED: &[u8] = b"automation_dispatch";
pub const REGISTERED_DEPLOYER_SEED: &[u8] = b"automation_deployer";
pub const AUTOMATION_INSTALLATION_SEED: &[u8] = b"automation_installation";
pub const AUTOMATION_SPEC_SEED: &[u8] = b"automation_spec";
pub const AUTOMATION_VAULT_SEED: &[u8] = b"automation_vault";
pub const AUTOMATION_SETTLEMENT_SEED: &[u8] = b"automation_settlement";

pub fn account_discriminator(name: &str) -> [u8; 8] {
    let preimage = format!("account:{name}");
    let digest = solana_sha256_hasher::hash(preimage.as_bytes()).to_bytes();
    let mut out = [0u8; 8];
    out.copy_from_slice(&digest[..8]);
    out
}

pub fn instruction_discriminator(name: &str) -> [u8; 8] {
    let preimage = format!("global:{name}");
    let digest = solana_sha256_hasher::hash(preimage.as_bytes()).to_bytes();
    let mut out = [0u8; 8];
    out.copy_from_slice(&digest[..8]);
    out
}

pub fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    solana_sha256_hasher::hash(bytes).to_bytes()
}

pub fn valid_text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

pub fn valid_type_id(value: &str) -> bool {
    fn slug(part: &str) -> bool {
        let last = part.as_bytes().last();
        part.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && last.is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
            && part
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    }
    if value.len() > MAX_AUTOMATION_TYPE_ID_LEN {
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
            .is_some_and(|byte| (b'1'..=b'9').contains(byte))
        && version.bytes().all(|byte| byte.is_ascii_digit())
}

/// Standard wire header prefix for a provider-owned `AutomationDeployer` account.
/// Provider programs write `account_discriminator("AutomationDeployer")` followed by this
/// Borsh-encoded header and any provider-specific deployer state (e.g. venue slot inventory,
/// merchant authorities, accredited receipt reviewers, or instance counters).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct AutomationDeployerHeader {
    pub interface_version: u16,
    pub authority: Pubkey,
    pub implementation_program: Pubkey,
    pub type_id: String,
    pub title: String,
    pub description: String,
}

impl AutomationDeployerHeader {
    pub fn validate_fields(&self) -> Result<()> {
        require!(
            self.interface_version == AUTOMATION_INTERFACE_VERSION,
            ComfiError::InvalidAutomationInterfaceVersion
        );
        require!(
            self.authority != Pubkey::default()
                && self.implementation_program != Pubkey::default()
                && self.implementation_program != crate::ID
                && self.implementation_program != System::id()
                && valid_type_id(&self.type_id)
                && valid_text(&self.title, MAX_AUTOMATION_TITLE_LEN)
                && valid_text(&self.description, MAX_AUTOMATION_DESCRIPTION_LEN),
            ComfiError::InvalidAutomationDeployer
        );
        Ok(())
    }

    pub fn deserialize_from_account_bytes(data: &[u8]) -> Result<Self> {
        if data.len() < 8 || data[..8] != account_discriminator("AutomationDeployer") {
            return err!(ComfiError::InvalidAutomationDeployer);
        }
        let mut cursor = &data[8..];
        let header =
            Self::deserialize(&mut cursor).map_err(|_| ComfiError::InvalidAutomationDeployer)?;
        header.validate_fields()?;
        Ok(header)
    }

    pub fn read_from_account(
        deployer_info: &AccountInfo,
        deployer_program_info: &AccountInfo,
        implementation_program_info: &AccountInfo,
    ) -> Result<Self> {
        require!(
            deployer_program_info.executable
                && deployer_program_info.key() != crate::ID
                && deployer_program_info.key() != System::id(),
            ComfiError::InvalidAutomationProgram
        );
        require!(
            implementation_program_info.executable
                && implementation_program_info.key() != crate::ID
                && implementation_program_info.key() != System::id(),
            ComfiError::InvalidAutomationProgram
        );
        require_keys_eq!(
            *deployer_info.owner,
            deployer_program_info.key(),
            ComfiError::InvalidAutomationDeployer
        );
        let data = deployer_info
            .try_borrow_data()
            .map_err(|_| ComfiError::InvalidAutomationDeployer)?;
        let header = Self::deserialize_from_account_bytes(&data)?;
        require_keys_eq!(
            header.implementation_program,
            implementation_program_info.key(),
            ComfiError::InvalidAutomationProgram
        );
        Ok(header)
    }
}

/// Standard wire header prefix for a provider-owned per-pool `Automation` instance account.
/// Provider programs write `account_discriminator("Automation")` followed by this Borsh-encoded
/// header and any provider-specific instance state. It immutably binds `parent_pool` and
/// `parent_deployer` (owned by `deployer_program`) so the automation can interact with its
/// parent deployer and authenticate draws into ComFi via its canonical `authority` PDA.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct AutomationHeader {
    pub interface_version: u16,
    pub parent_pool: Pubkey,
    pub parent_deployer: Pubkey,
    pub deployer_program: Pubkey,
    pub authority_bump: u8,
    pub installed: bool,
    pub config_revision: u64,
    pub config_hash: [u8; 32],
}

impl AutomationHeader {
    pub fn deserialize_from_account_bytes(data: &[u8]) -> Result<Self> {
        if data.len() < 8 || data[..8] != account_discriminator("Automation") {
            return err!(ComfiError::InvalidAutomationInstance);
        }
        let mut cursor = &data[8..];
        let header =
            Self::deserialize(&mut cursor).map_err(|_| ComfiError::InvalidAutomationInstance)?;
        require!(
            header.interface_version == AUTOMATION_INTERFACE_VERSION,
            ComfiError::InvalidAutomationInterfaceVersion
        );
        Ok(header)
    }

    pub fn derive_authority(instance: &Pubkey, implementation_program: &Pubkey) -> (Pubkey, u8) {
        Pubkey::find_program_address(
            &[AUTOMATION_AUTHORITY_SEED, instance.as_ref()],
            implementation_program,
        )
    }

    pub fn read_from_account(
        instance_info: &AccountInfo,
        expected_pool: &Pubkey,
        expected_deployer: &Pubkey,
        expected_deployer_program: &Pubkey,
        expected_implementation_program: &Pubkey,
    ) -> Result<(Self, Pubkey)> {
        require_keys_eq!(
            *instance_info.owner,
            *expected_implementation_program,
            ComfiError::InvalidAutomationInstance
        );
        let data = instance_info
            .try_borrow_data()
            .map_err(|_| ComfiError::InvalidAutomationInstance)?;
        let header = Self::deserialize_from_account_bytes(&data)?;
        require_keys_eq!(
            header.parent_pool,
            *expected_pool,
            ComfiError::InvalidAutomationInstance
        );
        require_keys_eq!(
            header.parent_deployer,
            *expected_deployer,
            ComfiError::InvalidAutomationInstance
        );
        require_keys_eq!(
            header.deployer_program,
            *expected_deployer_program,
            ComfiError::InvalidAutomationInstance
        );
        let (expected_authority, canonical_bump) =
            Self::derive_authority(instance_info.key, expected_implementation_program);
        require!(
            header.authority_bump == canonical_bump,
            ComfiError::InvalidAutomationInstance
        );
        Ok((header, expected_authority))
    }
}

/// Inspects an executable Solana program and its optional BPF Upgradeable Loader `ProgramData`
/// account, returning `(deployed_slot, upgrade_authority)`.
pub fn inspect_program_deployment(
    program_info: &AccountInfo,
    program_data_info: Option<&AccountInfo>,
) -> Result<(u64, Option<Pubkey>)> {
    require!(
        program_info.executable
            && program_info.key() != crate::ID
            && program_info.key() != System::id(),
        ComfiError::InvalidAutomationProgram
    );
    if *program_info.owner == bpf_loader_upgradeable::id() {
        let pd = program_data_info.ok_or(ComfiError::InvalidAutomationProgram)?;
        let (expected_pd, _) = Pubkey::find_program_address(
            &[program_info.key.as_ref()],
            &bpf_loader_upgradeable::id(),
        );
        require_keys_eq!(
            *pd.key,
            expected_pd,
            ComfiError::InvalidAutomationProgram
        );
        require_keys_eq!(
            *pd.owner,
            bpf_loader_upgradeable::id(),
            ComfiError::InvalidAutomationProgram
        );
        let prog_bytes = program_info
            .try_borrow_data()
            .map_err(|_| ComfiError::InvalidAutomationProgram)?;
        if prog_bytes.len() >= 36 {
            let prog_tag = u32::from_le_bytes(
                prog_bytes[0..4]
                    .try_into()
                    .map_err(|_| ComfiError::InvalidAutomationProgram)?,
            );
            require!(prog_tag == 2, ComfiError::InvalidAutomationProgram);
            let linked_pd = Pubkey::new_from_array(
                prog_bytes[4..36]
                    .try_into()
                    .map_err(|_| ComfiError::InvalidAutomationProgram)?,
            );
            require_keys_eq!(linked_pd, expected_pd, ComfiError::InvalidAutomationProgram);
        }
        let data = pd
            .try_borrow_data()
            .map_err(|_| ComfiError::InvalidAutomationProgram)?;
        require!(data.len() >= 45, ComfiError::InvalidAutomationProgram);
        let tag = u32::from_le_bytes(
            data[0..4]
                .try_into()
                .map_err(|_| ComfiError::InvalidAutomationProgram)?,
        );
        require!(tag == 3, ComfiError::InvalidAutomationProgram);
        let slot = u64::from_le_bytes(
            data[4..12]
                .try_into()
                .map_err(|_| ComfiError::InvalidAutomationProgram)?,
        );
        let upgrade_authority = match data[12] {
            0 => None,
            1 => {
                let raw: [u8; 32] = data[13..45]
                    .try_into()
                    .map_err(|_| ComfiError::InvalidAutomationProgram)?;
                Some(Pubkey::new_from_array(raw))
            }
            _ => return err!(ComfiError::InvalidAutomationProgram),
        };
        Ok((slot, upgrade_authority))
    } else if *program_info.owner == bpf_loader::id() {
        require!(
            program_data_info.is_none(),
            ComfiError::InvalidAutomationProgram
        );
        Ok((0, None))
    } else {
        err!(ComfiError::InvalidAutomationProgram)
    }
}

/// ComFi-owned catalog registration for a verified on-chain `AutomationDeployer`.
/// Allows discovery across arbitrary provider programs via `getProgramAccounts` on ComFi,
/// while proving the parent `AutomationDeployer` and `implementation_program` exist on-chain
/// and were registered by `deployer.authority`.
#[account]
pub struct RegisteredAutomationDeployer {
    pub listed: bool,
    pub deployer: Pubkey,
    pub deployer_program: Pubkey,
    pub implementation_program: Pubkey,
    pub authority: Pubkey,
    pub interface_version: u16,
    pub approved_deployment_slot: u64,
    pub type_id: String,
    pub title: String,
    pub description: String,
    pub bump: u8,
}

impl RegisteredAutomationDeployer {
    pub const SPACE: usize = 8
        + 1
        + 32 * 4
        + 2
        + 8
        + (4 + MAX_AUTOMATION_TYPE_ID_LEN)
        + (4 + MAX_AUTOMATION_TITLE_LEN)
        + (4 + MAX_AUTOMATION_DESCRIPTION_LEN)
        + 1;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum AutomationInstallationStatus {
    Prepared,
    Active,
    Uninstalled,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub struct AutomationGovernanceConfig {
    pub vote_threshold: u32,
    pub timelock_seconds: i64,
    pub deadline_cycles: u64,
    pub execution_mode: ExecutionMode,
    pub max_pending_proposals: u16,
    pub pending_proposals: u16,
    pub proposal_rent_payer: Pubkey,
}

impl AutomationGovernanceConfig {
    pub const SIZE: usize = 4 + 8 + 8 + 1 + 2 + 2 + 32;

    pub fn default_for_pool(pool: &Pool) -> Self {
        Self {
            vote_threshold: pool.vote_threshold.max(6667),
            timelock_seconds: pool.timelock_seconds,
            deadline_cycles: pool.spender_limit_deadline_cycles.min(crate::pool::MAX_DEADLINE_CYCLES),
            execution_mode: pool.spender_limit_execution_mode,
            max_pending_proposals: 0,
            pending_proposals: 0,
            proposal_rent_payer: Pubkey::default(),
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub struct AutomationSolPolicy {
    pub recipient: Pubkey,
    pub start_ts: i64,
    pub expiry_ts: i64,
    pub lifetime_cap_lamports: u64,
    pub lifetime_drawn_lamports: u64,
    pub per_draw_cap_lamports: u64,
    pub window_seconds: i64,
    pub window_cap_lamports: u64,
    pub window_start_ts: i64,
    pub window_drawn_lamports: u64,
}

impl AutomationSolPolicy {
    pub const SIZE: usize = 32 + 8 * 9;

    pub fn disabled() -> Self {
        Self {
            recipient: Pubkey::default(),
            start_ts: 0,
            expiry_ts: 0,
            lifetime_cap_lamports: 0,
            lifetime_drawn_lamports: 0,
            per_draw_cap_lamports: 0,
            window_seconds: 0,
            window_cap_lamports: 0,
            window_start_ts: 0,
            window_drawn_lamports: 0,
        }
    }

    /// Evaluates a draw request at `now` against `spendable_pool_sol`, advancing any elapsed
    /// spending window and mutating policy counters on success.
    pub fn settle_draw(
        &mut self,
        now: i64,
        spendable_pool_sol: u64,
        max_lamports: Option<u64>,
        min_lamports: u64,
    ) -> Result<u64> {
        require!(
            self.recipient != Pubkey::default()
                && self.expiry_ts > self.start_ts
                && now >= self.start_ts
                && now < self.expiry_ts,
            ComfiError::AutomationAllowanceInsufficient
        );
        if let Some(requested_max) = max_lamports {
            require!(
                requested_max > 0 && requested_max >= min_lamports,
                ComfiError::InvalidAmount
            );
        }

        let remaining_lifetime = self
            .lifetime_cap_lamports
            .saturating_sub(self.lifetime_drawn_lamports);
        let mut allowed = spendable_pool_sol.min(remaining_lifetime);

        if let Some(requested_max) = max_lamports {
            allowed = allowed.min(requested_max);
        }
        if self.per_draw_cap_lamports > 0 {
            allowed = allowed.min(self.per_draw_cap_lamports);
        }

        let mut next_window_start = self.window_start_ts;
        let mut next_window_drawn = self.window_drawn_lamports;
        if self.window_seconds > 0 {
            let elapsed = now
                .checked_sub(self.start_ts)
                .ok_or(ComfiError::MathOverflow)?;
            let window_index = elapsed
                .checked_div(self.window_seconds)
                .ok_or(ComfiError::MathOverflow)?;
            let computed_window_start = self
                .start_ts
                .checked_add(
                    window_index
                        .checked_mul(self.window_seconds)
                        .ok_or(ComfiError::MathOverflow)?,
                )
                .ok_or(ComfiError::MathOverflow)?;
            if computed_window_start > next_window_start {
                next_window_start = computed_window_start;
                next_window_drawn = 0;
            }
            let remaining_window = self.window_cap_lamports.saturating_sub(next_window_drawn);
            allowed = allowed.min(remaining_window);
        }

        require!(
            allowed > 0 && allowed >= min_lamports,
            ComfiError::AutomationAllowanceInsufficient
        );

        self.lifetime_drawn_lamports = self
            .lifetime_drawn_lamports
            .checked_add(allowed)
            .ok_or(ComfiError::MathOverflow)?;
        if self.window_seconds > 0 {
            self.window_start_ts = next_window_start;
            self.window_drawn_lamports = next_window_drawn
                .checked_add(allowed)
                .ok_or(ComfiError::MathOverflow)?;
        }
        Ok(allowed)
    }
}

/// ComFi-owned link from one `Pool` to one provider `Automation` instance.
/// Records the parent deployer, approved implementation program deployment slot, instance and
/// PDA authority, generation, configuration revision, governance rules, and SOL spending policy.
#[account]
pub struct AutomationInstallation {
    pub pool: Pubkey,
    pub parent_deployer: Pubkey,
    pub deployer_program: Pubkey,
    pub implementation_program: Pubkey,
    pub instance: Pubkey,
    pub instance_authority: Pubkey,
    pub dispatch_authority_bump: u8,
    pub status: AutomationInstallationStatus,
    pub approved_deployment_slot: u64,
    pub program_upgrade_authority: Option<Pubkey>,
    pub generation: u64,
    pub config_revision: u64,
    pub config_hash: [u8; 32],
    pub policy_revision: u64,
    pub governance: AutomationGovernanceConfig,
    pub policy: AutomationSolPolicy,
    pub originating_proposal: Pubkey,
    pub bump: u8,
}

impl AutomationInstallation {
    /// Identity only, never a Member account. Reinstallation or a new approved
    /// binary invalidates both pending requests and previously granted limits.
    pub fn usdc_spender(&self, installation: Pubkey) -> Pubkey {
        Pubkey::find_program_address(
            &[
                b"automation_spender",
                installation.as_ref(),
                &self.generation.to_le_bytes(),
                &self.approved_deployment_slot.to_le_bytes(),
            ],
            &crate::ID,
        ).0
    }

    pub fn verify_active_provider(
        &self,
        program: &AccountInfo,
        program_data: Option<&AccountInfo>,
    ) -> Result<()> {
        require!(
            self.status == AutomationInstallationStatus::Active,
            ComfiError::InvalidAutomationInstallation
        );
        require_keys_eq!(program.key(), self.implementation_program, ComfiError::InvalidAutomationProgram);
        let (slot, _) = inspect_program_deployment(program, program_data)?;
        require!(slot == self.approved_deployment_slot, ComfiError::AutomationDeploymentSuspended);
        Ok(())
    }

    pub const SPACE: usize = 8
        + 32 * 6
        + 1
        + 1
        + 8
        + (1 + 32)
        + 8
        + 8
        + 32
        + 8
        + AutomationGovernanceConfig::SIZE
        + AutomationSolPolicy::SIZE
        + 32
        + 1;
}

/// Dedicated ComFi-owned SOL vault per pool for automation spending.
/// Tracks credited SOL separately from the rent reserve and any unsolicited lamports.
#[account]
pub struct PoolAutomationVault {
    pub pool: Pubkey,
    pub credited_lamports: u64,
    pub rent_reserve_lamports: u64,
    pub credited_closure_recipient: Pubkey,
    pub rent_closure_recipient: Pubkey,
    pub unsolicited_closure_recipient: Pubkey,
    pub recipients_configured: bool,
    pub bump: u8,
}

impl PoolAutomationVault {
    pub const SPACE: usize = 8 + 32 + 8 + 8 + 32 * 3 + 1 + 1;

    pub fn spendable_lamports(&self, total_account_lamports: u64, min_rent: u64) -> u64 {
        let protected_reserve = self.rent_reserve_lamports.max(min_rent);
        let above_reserve = total_account_lamports.saturating_sub(protected_reserve);
        self.credited_lamports.min(above_reserve)
    }

    pub fn closure_distribution(&self, total_account_lamports: u64) -> (u64, u64, u64) {
        let credited = self.credited_lamports.min(total_account_lamports);
        let after_credited = total_account_lamports.saturating_sub(credited);
        let rent_share = self.rent_reserve_lamports.min(after_credited);
        let unsolicited = after_credited.saturating_sub(rent_share);
        (credited, rent_share, unsolicited)
    }
}

/// Queryable on-chain pull settlement and replay-prevention receipt scoped to
/// `(installation, generation, request_id)`.
#[account]
pub struct AutomationSettlement {
    pub pool: Pubkey,
    pub installation: Pubkey,
    pub generation: u64,
    pub policy_revision: u64,
    pub request_id: [u8; 32],
    pub amount_lamports: u64,
    pub recipient: Pubkey,
    pub settled_at: i64,
    pub bump: u8,
}

impl AutomationSettlement {
    pub const SPACE: usize = 8 + 32 + 32 + 8 + 8 + 32 + 8 + 32 + 8 + 1;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum AutomationSpecKind {
    Install,
    Configure,
    Invoke,
    ConfigureVault,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq, Debug)]
pub struct AutomationAccountRoleSpec {
    pub pubkey: Pubkey,
    pub is_writable: bool,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq, Debug)]
pub struct AutomationCallSpec {
    pub instruction_data: Vec<u8>,
    pub accounts: Vec<AutomationAccountRoleSpec>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub struct AutomationPolicyArgs {
    pub recipient: Pubkey,
    pub start_ts: i64,
    pub expiry_ts: i64,
    pub lifetime_cap_lamports: u64,
    pub per_draw_cap_lamports: u64,
    pub window_seconds: i64,
    pub window_cap_lamports: u64,
}

impl AutomationPolicyArgs {
    pub fn validate(&self) -> Result<()> {
        if self.lifetime_cap_lamports == 0 {
            require!(
                self.per_draw_cap_lamports == 0
                    && self.window_seconds == 0
                    && self.window_cap_lamports == 0,
                ComfiError::InvalidAutomationPolicy
            );
            return Ok(());
        }
        require!(
            self.recipient != Pubkey::default()
                && self.start_ts >= 0
                && self.expiry_ts > self.start_ts
                && (self.window_seconds == 0
                    && self.window_cap_lamports == 0
                    || self.window_seconds > 0 && self.window_cap_lamports > 0),
            ComfiError::InvalidAutomationPolicy
        );
        Ok(())
    }

    pub fn into_policy(self, prior_lifetime_drawn: u64) -> AutomationSolPolicy {
        AutomationSolPolicy {
            recipient: self.recipient,
            start_ts: self.start_ts,
            expiry_ts: self.expiry_ts,
            lifetime_cap_lamports: self.lifetime_cap_lamports,
            lifetime_drawn_lamports: prior_lifetime_drawn,
            per_draw_cap_lamports: self.per_draw_cap_lamports,
            window_seconds: self.window_seconds,
            window_cap_lamports: self.window_cap_lamports,
            window_start_ts: self.start_ts,
            window_drawn_lamports: 0,
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub struct AutomationGovernanceArgs {
    pub vote_threshold: u32,
    pub timelock_seconds: i64,
    pub deadline_cycles: u64,
    pub execution_mode: ExecutionMode,
    pub max_pending_proposals: u16,
    pub proposal_rent_payer: Pubkey,
}

impl AutomationGovernanceArgs {
    pub fn validate(&self) -> Result<()> {
        require!(
            (5001..=10_000).contains(&self.vote_threshold)
                && self.timelock_seconds >= 0
                && (1..=crate::pool::MAX_DEADLINE_CYCLES).contains(&self.deadline_cycles)
                && (self.max_pending_proposals == 0
                    || self.proposal_rent_payer != Pubkey::default()),
            ComfiError::InvalidAutomationGovernance
        );
        Ok(())
    }

    pub fn into_governance(self, pending_proposals: u16) -> Result<AutomationGovernanceConfig> {
        // Stored specs may predate the deadline bound.
        self.validate()?;
        Ok(AutomationGovernanceConfig {
            vote_threshold: self.vote_threshold,
            timelock_seconds: self.timelock_seconds,
            deadline_cycles: self.deadline_cycles,
            execution_mode: self.execution_mode,
            max_pending_proposals: self.max_pending_proposals,
            pending_proposals,
            proposal_rent_payer: self.proposal_rent_payer,
        })
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub struct AutomationVaultRecipientsArgs {
    pub credited_closure_recipient: Pubkey,
    pub rent_closure_recipient: Pubkey,
    pub unsolicited_closure_recipient: Pubkey,
}

impl AutomationVaultRecipientsArgs {
    pub fn validate(&self, vault_key: &Pubkey) -> Result<()> {
        require!(
            self.credited_closure_recipient != Pubkey::default()
                && self.rent_closure_recipient != Pubkey::default()
                && self.unsolicited_closure_recipient != Pubkey::default()
                && self.credited_closure_recipient != *vault_key
                && self.rent_closure_recipient != *vault_key
                && self.unsolicited_closure_recipient != *vault_key,
            ComfiError::InvalidAutomationSpec
        );
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq, Debug)]
pub struct AutomationProposalSpecArgs {
    pub kind: AutomationSpecKind,
    pub installation: Pubkey,
    pub expected_generation: u64,
    pub expected_config_revision: u64,
    pub approved_deployment_slot: u64,
    pub expires_at: i64,
    pub update_config: bool,
    pub config_bytes: Vec<u8>,
    pub policy: Option<AutomationPolicyArgs>,
    pub governance: Option<AutomationGovernanceArgs>,
    pub calls: Vec<AutomationCallSpec>,
    pub vault_recipients: Option<AutomationVaultRecipientsArgs>,
}

impl AutomationProposalSpecArgs {
    pub fn hash(&self) -> Result<[u8; 32]> {
        let mut serialized = Vec::new();
        self.serialize(&mut serialized)?;
        Ok(sha256_bytes(&serialized))
    }

    pub fn validate(&self, pool_key: &Pubkey, expected_hash: [u8; 32]) -> Result<()> {
        require!(
            self.config_bytes.len() <= MAX_AUTOMATION_CONFIG_LEN,
            ComfiError::InvalidAutomationSpec
        );
        require!(
            self.calls.len() <= MAX_AUTOMATION_CALLS,
            ComfiError::InvalidAutomationSpec
        );
        let total_call_data: usize = self.calls.iter().map(|c| c.instruction_data.len()).sum();
        let total_call_accounts: usize = self.calls.iter().map(|c| c.accounts.len()).sum();
        require!(
            total_call_data <= MAX_AUTOMATION_CALL_DATA_TOTAL
                && total_call_accounts <= MAX_AUTOMATION_CALL_ACCOUNTS_TOTAL,
            ComfiError::InvalidAutomationSpec
        );
        if let Some(policy) = &self.policy {
            policy.validate()?;
        }
        if let Some(gov) = &self.governance {
            gov.validate()?;
        }

        let (vault_pda, _) =
            Pubkey::find_program_address(&[AUTOMATION_VAULT_SEED, pool_key.as_ref()], &crate::ID);

        match self.kind {
            AutomationSpecKind::Install => {
                require!(
                    self.installation != Pubkey::default()
                        && self.calls.is_empty()
                        && self.vault_recipients.is_none(),
                    ComfiError::InvalidAutomationSpec
                );
            }
            AutomationSpecKind::Configure => {
                require!(
                    self.installation != Pubkey::default()
                        && self.calls.is_empty()
                        && self.vault_recipients.is_none()
                        && (self.update_config
                            || self.policy.is_some()
                            || self.governance.is_some()
                            || self.approved_deployment_slot > 0),
                    ComfiError::InvalidAutomationSpec
                );
            }
            AutomationSpecKind::Invoke => {
                require!(
                    self.installation != Pubkey::default()
                        && !self.calls.is_empty()
                        && self.calls.iter().all(|c| !c.instruction_data.is_empty())
                        && self.expires_at > 0
                        && !self.update_config
                        && self.config_bytes.is_empty()
                        && self.policy.is_none()
                        && self.governance.is_none()
                        && self.vault_recipients.is_none(),
                    ComfiError::InvalidAutomationSpec
                );
            }
            AutomationSpecKind::ConfigureVault => {
                let recipients = self
                    .vault_recipients
                    .as_ref()
                    .ok_or(ComfiError::InvalidAutomationSpec)?;
                recipients.validate(&vault_pda)?;
                require!(
                    self.installation == Pubkey::default()
                        && !self.update_config
                        && self.config_bytes.is_empty()
                        && self.policy.is_none()
                        && self.governance.is_none()
                        && self.calls.is_empty(),
                    ComfiError::InvalidAutomationSpec
                );
            }
        }

        require!(
            self.hash()? == expected_hash,
            ComfiError::InvalidAutomationSpec
        );
        Ok(())
    }
}

#[account]
pub struct AutomationProposalSpec {
    pub pool: Pubkey,
    pub spec_hash: [u8; 32],
    pub spec: AutomationProposalSpecArgs,
    pub bump: u8,
}

impl AutomationProposalSpec {
    pub const SPACE: usize = 8
        + 32
        + 32
        + 1 // kind
        + 32 // installation
        + 8 * 4 // generation, config_rev, slot, expires_at
        + 1 // update_config
        + (4 + MAX_AUTOMATION_CONFIG_LEN)
        + (1 + 32 + 8 * 6) // Option<AutomationPolicyArgs>
        + (1 + 4 + 8 + 8 + 1 + 2 + 32) // Option<AutomationGovernanceArgs>
        + (4 + MAX_AUTOMATION_CALLS * 8 + MAX_AUTOMATION_CALL_DATA_TOTAL + MAX_AUTOMATION_CALL_ACCOUNTS_TOTAL * 33)
        + (1 + 32 * 3) // Option<AutomationVaultRecipientsArgs>
        + 1;
}

#[derive(Accounts)]
pub struct PublishAutomationDeployer<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    /// CHECK: Verified against `AutomationDeployerHeader::read_from_account`.
    pub deployer: UncheckedAccount<'info>,
    /// CHECK: Verified executable owner of `deployer`.
    pub deployer_program: UncheckedAccount<'info>,
    /// CHECK: Verified executable implementation program published by `deployer`.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified BPF Upgradeable Loader ProgramData when `implementation_program` is upgradeable.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    #[account(
        init_if_needed,
        payer = authority,
        space = RegisteredAutomationDeployer::SPACE,
        seeds = [REGISTERED_DEPLOYER_SEED, deployer.key().as_ref()],
        bump
    )]
    pub catalog_entry: Box<Account<'info, RegisteredAutomationDeployer>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PrepareAutomationInstallation<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: Verified against `AutomationDeployerHeader::read_from_account`.
    pub deployer: UncheckedAccount<'info>,
    /// CHECK: Verified executable owner of `deployer`.
    pub deployer_program: UncheckedAccount<'info>,
    /// CHECK: Verified executable implementation program owning `instance`.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified BPF Upgradeable Loader ProgramData when `implementation_program` is upgradeable.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    /// CHECK: Verified against `AutomationHeader::read_from_account` (`parent_pool`, `parent_deployer`, authority PDA).
    pub instance: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        space = AutomationInstallation::SPACE,
        seeds = [AUTOMATION_INSTALLATION_SEED, pool.key().as_ref(), instance.key().as_ref()],
        bump
    )]
    pub installation: Box<Account<'info, AutomationInstallation>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(spec_hash: [u8; 32])]
pub struct StageAutomationSpec<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init_if_needed,
        payer = payer,
        space = AutomationProposalSpec::SPACE,
        seeds = [AUTOMATION_SPEC_SEED, pool.key().as_ref(), &spec_hash],
        bump
    )]
    pub proposal_spec: Box<Account<'info, AutomationProposalSpec>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateAutomationProposal<'info> {
    pub instance_authority: Signer<'info>,
    #[account(mut)]
    pub proposal_rent_payer: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub installation: Box<Account<'info, AutomationInstallation>>,
    /// CHECK: Verified executable implementation program matching `installation.implementation_program`.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified BPF Upgradeable Loader ProgramData for live deployment slot check.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    #[account(has_one = pool)]
    pub proposal_spec: Box<Account<'info, AutomationProposalSpec>>,
    #[account(
        init,
        payer = proposal_rent_payer,
        space = Proposal::SPACE,
        seeds = [b"proposal".as_ref(), pool.key().as_ref(), &pool.next_proposal_id.to_le_bytes()],
        bump
    )]
    pub proposal: Box<Account<'info, Proposal>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteConfigureAutomationVault<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(has_one = pool)]
    pub proposal_spec: Box<Account<'info, AutomationProposalSpec>>,
    #[account(
        init_if_needed,
        payer = executor,
        space = PoolAutomationVault::SPACE,
        seeds = [AUTOMATION_VAULT_SEED, pool.key().as_ref()],
        bump
    )]
    pub automation_vault: Box<Account<'info, PoolAutomationVault>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundAutomationVault<'info> {
    #[account(mut)]
    pub funder: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut,
        has_one = pool,
        seeds = [AUTOMATION_VAULT_SEED, pool.key().as_ref()],
        bump = automation_vault.bump
    )]
    pub automation_vault: Box<Account<'info, PoolAutomationVault>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteInstallAutomation<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(mut, has_one = pool)]
    pub installation: Box<Account<'info, AutomationInstallation>>,
    #[account(has_one = pool)]
    pub proposal_spec: Box<Account<'info, AutomationProposalSpec>>,
    /// CHECK: Parent `AutomationDeployer` bound to `installation`; forwarded to CPI so `Automation` can read/mutate or CPI into it.
    #[account(mut)]
    pub parent_deployer: UncheckedAccount<'info>,
    /// CHECK: Verified executable owner of `parent_deployer`.
    pub deployer_program: UncheckedAccount<'info>,
    /// CHECK: Verified executable implementation program matching `installation.implementation_program`.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified BPF Upgradeable Loader ProgramData for live deployment check.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    /// CHECK: Verified `Automation` instance account matching `installation.instance`.
    #[account(mut)]
    pub instance: UncheckedAccount<'info>,
    /// CHECK: Installation-scoped ComFi dispatch authority PDA `[b"automation_dispatch", installation]`.
    #[account(
        seeds = [AUTOMATION_DISPATCH_SEED, installation.key().as_ref()],
        bump = installation.dispatch_authority_bump
    )]
    pub dispatch_authority: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ExecuteConfigureAutomation<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(mut, has_one = pool)]
    pub installation: Box<Account<'info, AutomationInstallation>>,
    #[account(has_one = pool)]
    pub proposal_spec: Box<Account<'info, AutomationProposalSpec>>,
    /// CHECK: Parent `AutomationDeployer` bound to `installation`; forwarded to CPI when `update_config` is set.
    #[account(mut)]
    pub parent_deployer: UncheckedAccount<'info>,
    /// CHECK: Verified executable owner of `parent_deployer`.
    pub deployer_program: UncheckedAccount<'info>,
    /// CHECK: Verified executable implementation program matching `installation.implementation_program`.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified BPF Upgradeable Loader ProgramData for live deployment check.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    /// CHECK: Verified `Automation` instance account matching `installation.instance`.
    #[account(mut)]
    pub instance: UncheckedAccount<'info>,
    /// CHECK: Installation-scoped ComFi dispatch authority PDA `[b"automation_dispatch", installation]`.
    #[account(
        seeds = [AUTOMATION_DISPATCH_SEED, installation.key().as_ref()],
        bump = installation.dispatch_authority_bump
    )]
    pub dispatch_authority: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ExecuteInvokeAutomation<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(mut, has_one = pool)]
    pub installation: Box<Account<'info, AutomationInstallation>>,
    #[account(has_one = pool)]
    pub proposal_spec: Box<Account<'info, AutomationProposalSpec>>,
    /// CHECK: Verified executable implementation program matching `installation.implementation_program`.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified BPF Upgradeable Loader ProgramData for live deployment check.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    /// CHECK: Installation-scoped ComFi dispatch authority PDA `[b"automation_dispatch", installation]`.
    #[account(
        seeds = [AUTOMATION_DISPATCH_SEED, installation.key().as_ref()],
        bump = installation.dispatch_authority_bump
    )]
    pub dispatch_authority: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ExecuteUninstallAutomation<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(mut, has_one = pool)]
    pub installation: Box<Account<'info, AutomationInstallation>>,
    /// CHECK: Optional parent `AutomationDeployer` forwarded when `invoke_provider_hook` is true.
    #[account(mut)]
    pub parent_deployer: Option<UncheckedAccount<'info>>,
    /// CHECK: Optional owner program of `parent_deployer` when `invoke_provider_hook` is true.
    pub deployer_program: Option<UncheckedAccount<'info>>,
    /// CHECK: Optional `implementation_program` when `invoke_provider_hook` is true.
    pub implementation_program: Option<UncheckedAccount<'info>>,
    /// CHECK: Optional `instance` when `invoke_provider_hook` is true.
    #[account(mut)]
    pub instance: Option<UncheckedAccount<'info>>,
    /// CHECK: Installation-scoped ComFi dispatch authority PDA `[b"automation_dispatch", installation]`.
    #[account(
        seeds = [AUTOMATION_DISPATCH_SEED, installation.key().as_ref()],
        bump = installation.dispatch_authority_bump
    )]
    pub dispatch_authority: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(max_lamports: Option<u64>, min_lamports: u64, request_id: [u8; 32])]
pub struct PullAutomationSol<'info> {
    pub instance_authority: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub installation: Box<Account<'info, AutomationInstallation>>,
    #[account(
        mut,
        has_one = pool,
        seeds = [AUTOMATION_VAULT_SEED, pool.key().as_ref()],
        bump = automation_vault.bump
    )]
    pub automation_vault: Box<Account<'info, PoolAutomationVault>>,
    /// CHECK: Verified against `installation.policy.recipient`.
    #[account(mut)]
    pub recipient: UncheckedAccount<'info>,
    /// CHECK: Verified executable implementation program matching `installation.implementation_program`.
    pub implementation_program: UncheckedAccount<'info>,
    /// CHECK: Verified BPF Upgradeable Loader ProgramData for live deployment slot check.
    pub implementation_program_data: Option<UncheckedAccount<'info>>,
    #[account(
        init,
        payer = payer,
        space = AutomationSettlement::SPACE,
        seeds = [
            AUTOMATION_SETTLEMENT_SEED,
            installation.key().as_ref(),
            &installation.generation.to_le_bytes(),
            &request_id
        ],
        bump
    )]
    pub settlement: Box<Account<'info, AutomationSettlement>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FinalizeAutomationVaultClosure<'info> {
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut,
        has_one = pool,
        seeds = [AUTOMATION_VAULT_SEED, pool.key().as_ref()],
        bump = automation_vault.bump
    )]
    pub automation_vault: Box<Account<'info, PoolAutomationVault>>,
    /// CHECK: Verified against `automation_vault.credited_closure_recipient`.
    #[account(mut)]
    pub credited_recipient: UncheckedAccount<'info>,
    /// CHECK: Verified against `automation_vault.rent_closure_recipient`.
    #[account(mut)]
    pub rent_recipient: UncheckedAccount<'info>,
    /// CHECK: Verified against `automation_vault.unsolicited_closure_recipient`.
    #[account(mut)]
    pub unsolicited_recipient: UncheckedAccount<'info>,
}

pub fn publish_deployer(
    ctx: Context<PublishAutomationDeployer>,
    listed: bool,
) -> Result<()> {
    let header = AutomationDeployerHeader::read_from_account(
        &ctx.accounts.deployer.to_account_info(),
        &ctx.accounts.deployer_program.to_account_info(),
        &ctx.accounts.implementation_program.to_account_info(),
    )?;
    require_keys_eq!(
        header.authority,
        ctx.accounts.authority.key(),
        ComfiError::Unauthorized
    );
    let (slot, _) = inspect_program_deployment(
        &ctx.accounts.implementation_program.to_account_info(),
        ctx.accounts.implementation_program_data.as_deref(),
    )?;
    ctx.accounts
        .catalog_entry
        .set_inner(RegisteredAutomationDeployer {
            listed,
            deployer: ctx.accounts.deployer.key(),
            deployer_program: ctx.accounts.deployer_program.key(),
            implementation_program: ctx.accounts.implementation_program.key(),
            authority: header.authority,
            interface_version: header.interface_version,
            approved_deployment_slot: slot,
            type_id: header.type_id,
            title: header.title,
            description: header.description,
            bump: ctx.bumps.catalog_entry,
        });
    Ok(())
}

pub fn prepare_installation(ctx: Context<PrepareAutomationInstallation>) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;

    let deployer_header = AutomationDeployerHeader::read_from_account(
        &ctx.accounts.deployer.to_account_info(),
        &ctx.accounts.deployer_program.to_account_info(),
        &ctx.accounts.implementation_program.to_account_info(),
    )?;
    let (slot, upgrade_authority) = inspect_program_deployment(
        &ctx.accounts.implementation_program.to_account_info(),
        ctx.accounts.implementation_program_data.as_deref(),
    )?;
    let (instance_header, instance_authority) = AutomationHeader::read_from_account(
        &ctx.accounts.instance.to_account_info(),
        &pool.key(),
        &ctx.accounts.deployer.key(),
        &ctx.accounts.deployer_program.key(),
        &deployer_header.implementation_program,
    )?;

    let installation = &mut ctx.accounts.installation;
    if installation.pool != Pubkey::default() {
        require!(
            installation.status != AutomationInstallationStatus::Active,
            ComfiError::InvalidAutomationInstallation
        );
        require_keys_eq!(
            installation.pool,
            pool.key(),
            ComfiError::InvalidAutomationInstallation
        );
        require_keys_eq!(
            installation.instance,
            ctx.accounts.instance.key(),
            ComfiError::InvalidAutomationInstallation
        );
        installation.approved_deployment_slot = slot;
        installation.program_upgrade_authority = upgrade_authority;
        return Ok(());
    }

    let (_, dispatch_bump) = Pubkey::find_program_address(
        &[AUTOMATION_DISPATCH_SEED, installation.key().as_ref()],
        &crate::ID,
    );

    installation.set_inner(AutomationInstallation {
        pool: pool.key(),
        parent_deployer: ctx.accounts.deployer.key(),
        deployer_program: ctx.accounts.deployer_program.key(),
        implementation_program: deployer_header.implementation_program,
        instance: ctx.accounts.instance.key(),
        instance_authority,
        dispatch_authority_bump: dispatch_bump,
        status: AutomationInstallationStatus::Prepared,
        approved_deployment_slot: slot,
        program_upgrade_authority: upgrade_authority,
        generation: 0,
        config_revision: instance_header.config_revision,
        config_hash: instance_header.config_hash,
        policy_revision: 0,
        governance: AutomationGovernanceConfig::default_for_pool(pool),
        policy: AutomationSolPolicy::disabled(),
        originating_proposal: Pubkey::default(),
        bump: ctx.bumps.installation,
    });
    Ok(())
}

pub fn stage_spec(
    ctx: Context<StageAutomationSpec>,
    spec_hash: [u8; 32],
    args: AutomationProposalSpecArgs,
) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    args.validate(&pool.key(), spec_hash)?;
    if ctx.accounts.proposal_spec.pool != Pubkey::default() {
        require_keys_eq!(
            ctx.accounts.proposal_spec.pool,
            pool.key(),
            ComfiError::InvalidAutomationSpec
        );
        require!(
            ctx.accounts.proposal_spec.spec_hash == spec_hash,
            ComfiError::InvalidAutomationSpec
        );
        return Ok(());
    }
    ctx.accounts.proposal_spec.set_inner(AutomationProposalSpec {
        pool: pool.key(),
        spec_hash,
        spec: args,
        bump: ctx.bumps.proposal_spec,
    });
    Ok(())
}

fn load_comfi_account<T: AccountDeserialize>(
    info: &AccountInfo,
    expected_key: Pubkey,
    err: ComfiError,
) -> Result<T> {
    require_keys_eq!(expected_key, *info.key, ComfiError::ProposalTargetMismatch);
    require_keys_eq!(*info.owner, crate::ID, err);
    let data = info.try_borrow_data().map_err(|_| err)?;
    T::try_deserialize(&mut &data[..]).map_err(|_| err.into())
}

/// Validates member-submitted automation proposals during `create_proposal` and returns
/// optional installation-scoped `(deadline_cycles, execution_mode, vote_threshold)` overrides.
pub(crate) fn validate_member_automation_proposal(
    pool_key: Pubkey,
    action: ProposalAction,
    remaining_accounts: &[AccountInfo],
) -> Result<Option<(u64, ExecutionMode, u32)>> {
    match action {
        ProposalAction::InstallAutomation {
            installation,
            spec_hash,
        } => {
            require!(
                remaining_accounts.len() >= 2,
                ComfiError::InvalidAutomationSpec
            );
            let inst: AutomationInstallation = load_comfi_account(
                &remaining_accounts[0],
                installation,
                ComfiError::InvalidAutomationInstallation,
            )?;
            require_keys_eq!(
                inst.pool,
                pool_key,
                ComfiError::InvalidAutomationInstallation
            );
            require!(
                inst.status != AutomationInstallationStatus::Active,
                ComfiError::InvalidAutomationInstallation
            );
            let (expected_spec_pda, _) = Pubkey::find_program_address(
                &[AUTOMATION_SPEC_SEED, pool_key.as_ref(), &spec_hash],
                &crate::ID,
            );
            let spec_acc: AutomationProposalSpec = load_comfi_account(
                &remaining_accounts[1],
                expected_spec_pda,
                ComfiError::InvalidAutomationSpec,
            )?;
            require_keys_eq!(spec_acc.pool, pool_key, ComfiError::InvalidAutomationSpec);
            require!(
                spec_acc.spec_hash == spec_hash
                    && spec_acc.spec.kind == AutomationSpecKind::Install
                    && spec_acc.spec.installation == installation
                    && spec_acc.spec.expected_generation == inst.generation,
                ComfiError::InvalidAutomationSpec
            );
            Ok(None)
        }
        ProposalAction::ConfigureAutomation {
            installation,
            spec_hash,
        }
        | ProposalAction::InvokeAutomation {
            installation,
            spec_hash,
        } => {
            require!(
                remaining_accounts.len() >= 2,
                ComfiError::InvalidAutomationSpec
            );
            let inst: AutomationInstallation = load_comfi_account(
                &remaining_accounts[0],
                installation,
                ComfiError::InvalidAutomationInstallation,
            )?;
            require_keys_eq!(
                inst.pool,
                pool_key,
                ComfiError::InvalidAutomationInstallation
            );
            require!(
                inst.status == AutomationInstallationStatus::Active,
                ComfiError::InvalidAutomationInstallation
            );
            let (expected_spec_pda, _) = Pubkey::find_program_address(
                &[AUTOMATION_SPEC_SEED, pool_key.as_ref(), &spec_hash],
                &crate::ID,
            );
            let spec_acc: AutomationProposalSpec = load_comfi_account(
                &remaining_accounts[1],
                expected_spec_pda,
                ComfiError::InvalidAutomationSpec,
            )?;
            let expected_kind = match action {
                ProposalAction::ConfigureAutomation { .. } => AutomationSpecKind::Configure,
                _ => AutomationSpecKind::Invoke,
            };
            require!(
                spec_acc.pool == pool_key
                    && spec_acc.spec_hash == spec_hash
                    && spec_acc.spec.kind == expected_kind
                    && spec_acc.spec.installation == installation
                    && spec_acc.spec.expected_generation == inst.generation
                    && spec_acc.spec.expected_config_revision == inst.config_revision,
                ComfiError::InvalidAutomationSpec
            );
            Ok(Some((
                inst.governance.deadline_cycles,
                inst.governance.execution_mode,
                inst.governance.vote_threshold,
            )))
        }
        ProposalAction::UninstallAutomation { installation } => {
            let first = remaining_accounts
                .first()
                .ok_or(ComfiError::InvalidAutomationInstallation)?;
            let inst: AutomationInstallation = load_comfi_account(
                first,
                installation,
                ComfiError::InvalidAutomationInstallation,
            )?;
            require_keys_eq!(
                inst.pool,
                pool_key,
                ComfiError::InvalidAutomationInstallation
            );
            require!(
                inst.status == AutomationInstallationStatus::Active,
                ComfiError::InvalidAutomationInstallation
            );
            Ok(Some((
                inst.governance.deadline_cycles,
                inst.governance.execution_mode,
                inst.governance.vote_threshold,
            )))
        }
        ProposalAction::ConfigureAutomationVault { spec_hash } => {
            let first = remaining_accounts
                .first()
                .ok_or(ComfiError::InvalidAutomationSpec)?;
            let (expected_spec_pda, _) = Pubkey::find_program_address(
                &[AUTOMATION_SPEC_SEED, pool_key.as_ref(), &spec_hash],
                &crate::ID,
            );
            let spec_acc: AutomationProposalSpec = load_comfi_account(
                first,
                expected_spec_pda,
                ComfiError::InvalidAutomationSpec,
            )?;
            require!(
                spec_acc.pool == pool_key
                    && spec_acc.spec_hash == spec_hash
                    && spec_acc.spec.kind == AutomationSpecKind::ConfigureVault,
                ComfiError::InvalidAutomationSpec
            );
            Ok(None)
        }
        _ => Ok(None),
    }
}

/// Resolves installation-governed timelock during `finalize_proposal` / `test_finalize_proposal`
/// and releases a pending-proposal slot when `proposal.proposer == installation`.
pub(crate) fn on_finalize_installation_proposal(
    pool_key: Pubkey,
    installation_key: Pubkey,
    proposer_key: Pubkey,
    remaining_accounts: &[AccountInfo],
) -> Result<i64> {
    let first = remaining_accounts
        .first()
        .ok_or(ComfiError::InvalidAutomationInstallation)?;
    let mut inst: AutomationInstallation = load_comfi_account(
        first,
        installation_key,
        ComfiError::InvalidAutomationInstallation,
    )?;
    require_keys_eq!(
        inst.pool,
        pool_key,
        ComfiError::InvalidAutomationInstallation
    );
    let timelock = inst.governance.timelock_seconds;
    if proposer_key == installation_key {
        require!(
            first.is_writable,
            ComfiError::InvalidAutomationInstallation
        );
        inst.governance.pending_proposals = inst.governance.pending_proposals.saturating_sub(1);
        let mut data = first.try_borrow_mut_data()?;
        let mut cursor: &mut [u8] = &mut data[..];
        inst.try_serialize(&mut cursor)?;
    }
    Ok(timelock)
}

pub fn create_automation_proposal(
    ctx: Context<CreateAutomationProposal>,
    action: ProposalAction,
) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;

    let installation = &mut ctx.accounts.installation;
    require!(
        installation.status == AutomationInstallationStatus::Active,
        ComfiError::InvalidAutomationInstallation
    );
    require_keys_eq!(
        ctx.accounts.instance_authority.key(),
        installation.instance_authority,
        ComfiError::Unauthorized
    );
    require_keys_eq!(
        ctx.accounts.proposal_rent_payer.key(),
        installation.governance.proposal_rent_payer,
        ComfiError::Unauthorized
    );
    require!(
        installation.governance.pending_proposals < installation.governance.max_pending_proposals,
        ComfiError::AutomationProposalLimitReached
    );
    require_keys_eq!(
        ctx.accounts.implementation_program.key(),
        installation.implementation_program,
        ComfiError::InvalidAutomationProgram
    );
    let (live_slot, _) = inspect_program_deployment(
        &ctx.accounts.implementation_program.to_account_info(),
        ctx.accounts.implementation_program_data.as_deref(),
    )?;
    require!(
        live_slot == installation.approved_deployment_slot,
        ComfiError::AutomationDeploymentSuspended
    );

    let (target_installation, spec_hash, expected_kind) = match action {
        ProposalAction::ConfigureAutomation {
            installation,
            spec_hash,
        } => (installation, spec_hash, AutomationSpecKind::Configure),
        ProposalAction::InvokeAutomation {
            installation,
            spec_hash,
        } => (installation, spec_hash, AutomationSpecKind::Invoke),
        _ => return err!(ComfiError::WrongProposalAction),
    };
    require_keys_eq!(
        target_installation,
        installation.key(),
        ComfiError::ProposalTargetMismatch
    );
    let spec_acc = &ctx.accounts.proposal_spec;
    require!(
        spec_acc.spec_hash == spec_hash
            && spec_acc.spec.kind == expected_kind
            && spec_acc.spec.installation == installation.key()
            && spec_acc.spec.expected_generation == installation.generation
            && spec_acc.spec.expected_config_revision == installation.config_revision
            && spec_acc.spec.approved_deployment_slot == installation.approved_deployment_slot,
        ComfiError::InvalidAutomationSpec
    );

    let deadline_cycles = installation.governance.deadline_cycles;

    let clock = Clock::get()?;
    let pool = &mut ctx.accounts.pool;
    let (next_voting_cycle, deadline_cycle, deadline) =
        pool.proposal_window(deadline_cycles, clock.unix_timestamp)?;

    let proposal = &mut ctx.accounts.proposal;
    proposal.pool = pool.key();
    proposal.id = pool.next_proposal_id;
    proposal.proposer = installation.key();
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
    proposal.execution_mode = installation.governance.execution_mode;
    proposal.vote_threshold = installation.governance.vote_threshold;
    proposal.target_is_voter = false;

    pool.next_proposal_id = pool
        .next_proposal_id
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;
    installation.governance.pending_proposals = installation
        .governance
        .pending_proposals
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;
    Ok(())
}

pub fn execute_configure_vault(ctx: Context<ExecuteConfigureAutomationVault>) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;
    let proposal = &mut ctx.accounts.proposal;
    assert_executable(proposal, pool)?;
    let ProposalAction::ConfigureAutomationVault { spec_hash } = proposal.action else {
        return err!(ComfiError::WrongProposalAction);
    };
    let spec_acc = &ctx.accounts.proposal_spec;
    require!(
        spec_acc.spec_hash == spec_hash
            && spec_acc.spec.kind == AutomationSpecKind::ConfigureVault,
        ComfiError::InvalidAutomationSpec
    );
    let recipients = spec_acc
        .spec
        .vault_recipients
        .ok_or(ComfiError::InvalidAutomationSpec)?;
    let vault = &mut ctx.accounts.automation_vault;
    recipients.validate(&vault.key())?;
    let min_rent = Rent::get()?.minimum_balance(PoolAutomationVault::SPACE);
    let prior_credited = if vault.pool == pool.key() {
        vault.credited_lamports
    } else {
        0
    };
    let prior_reserve = if vault.pool == pool.key() {
        vault.rent_reserve_lamports.max(min_rent)
    } else {
        min_rent
    };
    vault.set_inner(PoolAutomationVault {
        pool: pool.key(),
        credited_lamports: prior_credited,
        rent_reserve_lamports: prior_reserve,
        credited_closure_recipient: recipients.credited_closure_recipient,
        rent_closure_recipient: recipients.rent_closure_recipient,
        unsolicited_closure_recipient: recipients.unsolicited_closure_recipient,
        recipients_configured: true,
        bump: ctx.bumps.automation_vault,
    });
    proposal.state = ProposalState::Executed;
    Ok(())
}

pub fn fund_vault(ctx: Context<FundAutomationVault>, amount_lamports: u64) -> Result<()> {
    require!(amount_lamports > 0, ComfiError::InvalidAmount);
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    let vault = &mut ctx.accounts.automation_vault;
    require!(
        vault.recipients_configured,
        ComfiError::AutomationVaultNotConfigured
    );
    anchor_lang::solana_program::program::invoke(
        &system_instruction::transfer(
            &ctx.accounts.funder.key(),
            &vault.key(),
            amount_lamports,
        ),
        &[
            ctx.accounts.funder.to_account_info(),
            vault.to_account_info(),
            ctx.accounts.system_program.to_account_info(),
        ],
    )?;
    vault.credited_lamports = vault
        .credited_lamports
        .checked_add(amount_lamports)
        .ok_or(ComfiError::MathOverflow)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn invoke_lifecycle_hook<'info>(
    implementation_program: &AccountInfo<'info>,
    instance: &AccountInfo<'info>,
    parent_deployer: &AccountInfo<'info>,
    deployer_program: &AccountInfo<'info>,
    dispatch_authority: &AccountInfo<'info>,
    installation_key: Pubkey,
    dispatch_bump: u8,
    instruction_data: Vec<u8>,
    extra_accounts: &[AccountInfo<'info>],
) -> Result<()> {
    let mut metas = vec![
        AccountMeta::new(*instance.key, false),
        if parent_deployer.is_writable {
            AccountMeta::new(*parent_deployer.key, false)
        } else {
            AccountMeta::new_readonly(*parent_deployer.key, false)
        },
        AccountMeta::new_readonly(*deployer_program.key, false),
        AccountMeta::new_readonly(*dispatch_authority.key, true),
    ];
    let mut infos = vec![
        instance.clone(),
        parent_deployer.clone(),
        deployer_program.clone(),
        dispatch_authority.clone(),
        implementation_program.clone(),
    ];
    for extra in extra_accounts {
        require!(
            *extra.owner != crate::ID || !extra.is_writable,
            ComfiError::Unauthorized
        );
        metas.push(if extra.is_writable {
            AccountMeta::new(*extra.key, false)
        } else {
            AccountMeta::new_readonly(*extra.key, false)
        });
        infos.push(extra.clone());
    }
    let ix = Instruction {
        program_id: *implementation_program.key,
        accounts: metas,
        data: instruction_data,
    };
    let signer_seeds: &[&[u8]] = &[
        AUTOMATION_DISPATCH_SEED,
        installation_key.as_ref(),
        &[dispatch_bump],
    ];
    invoke_signed(&ix, &infos, &[signer_seeds])?;
    Ok(())
}

pub fn execute_install<'info>(
    ctx: Context<'info, ExecuteInstallAutomation<'info>>,
) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;
    let proposal = &mut ctx.accounts.proposal;
    assert_executable(proposal, pool)?;

    let ProposalAction::InstallAutomation {
        installation: expected_inst,
        spec_hash,
    } = proposal.action
    else {
        return err!(ComfiError::WrongProposalAction);
    };
    let installation = &mut ctx.accounts.installation;
    require_keys_eq!(
        expected_inst,
        installation.key(),
        ComfiError::ProposalTargetMismatch
    );
    require!(
        installation.status != AutomationInstallationStatus::Active,
        ComfiError::InvalidAutomationInstallation
    );

    let spec_acc = &ctx.accounts.proposal_spec;
    require!(
        spec_acc.spec_hash == spec_hash
            && spec_acc.spec.kind == AutomationSpecKind::Install
            && spec_acc.spec.installation == installation.key(),
        ComfiError::InvalidAutomationSpec
    );
    require!(
        spec_acc.spec.expected_generation == installation.generation,
        ComfiError::StaleAutomationProposal
    );

    require_keys_eq!(
        ctx.accounts.parent_deployer.key(),
        installation.parent_deployer,
        ComfiError::InvalidAutomationDeployer
    );
    require_keys_eq!(
        ctx.accounts.deployer_program.key(),
        installation.deployer_program,
        ComfiError::InvalidAutomationProgram
    );
    require_keys_eq!(
        ctx.accounts.implementation_program.key(),
        installation.implementation_program,
        ComfiError::InvalidAutomationProgram
    );
    require_keys_eq!(
        ctx.accounts.instance.key(),
        installation.instance,
        ComfiError::InvalidAutomationInstance
    );

    let _deployer_header = AutomationDeployerHeader::read_from_account(
        &ctx.accounts.parent_deployer.to_account_info(),
        &ctx.accounts.deployer_program.to_account_info(),
        &ctx.accounts.implementation_program.to_account_info(),
    )?;
    let (live_slot, upgrade_auth) = inspect_program_deployment(
        &ctx.accounts.implementation_program.to_account_info(),
        ctx.accounts.implementation_program_data.as_deref(),
    )?;
    require!(
        live_slot == spec_acc.spec.approved_deployment_slot,
        ComfiError::StaleAutomationProposal
    );
    let (_, verified_authority) = AutomationHeader::read_from_account(
        &ctx.accounts.instance.to_account_info(),
        &pool.key(),
        &installation.parent_deployer,
        &installation.deployer_program,
        &installation.implementation_program,
    )?;
    require_keys_eq!(
        verified_authority,
        installation.instance_authority,
        ComfiError::InvalidAutomationInstance
    );

    let mut cpi_data = Vec::with_capacity(8 + 32 + 4 + spec_acc.spec.config_bytes.len());
    cpi_data.extend_from_slice(&instruction_discriminator("automation_install"));
    pool.key().serialize(&mut cpi_data)?;
    spec_acc.spec.config_bytes.serialize(&mut cpi_data)?;

    let inst_key = installation.key();
    let dispatch_bump = installation.dispatch_authority_bump;
    invoke_lifecycle_hook(
        &ctx.accounts.implementation_program.to_account_info(),
        &ctx.accounts.instance.to_account_info(),
        &ctx.accounts.parent_deployer.to_account_info(),
        &ctx.accounts.deployer_program.to_account_info(),
        &ctx.accounts.dispatch_authority.to_account_info(),
        inst_key,
        dispatch_bump,
        cpi_data,
        ctx.remaining_accounts,
    )?;

    let (post_header, _) = AutomationHeader::read_from_account(
        &ctx.accounts.instance.to_account_info(),
        &pool.key(),
        &installation.parent_deployer,
        &installation.deployer_program,
        &installation.implementation_program,
    )?;
    require!(
        post_header.installed,
        ComfiError::InvalidAutomationInstance
    );

    let next_generation = installation
        .generation
        .checked_add(1)
        .ok_or(ComfiError::MathOverflow)?;
    let config_hash = sha256_bytes(&spec_acc.spec.config_bytes);

    installation.status = AutomationInstallationStatus::Active;
    installation.approved_deployment_slot = live_slot;
    installation.program_upgrade_authority = upgrade_auth;
    installation.generation = next_generation;
    installation.config_revision = 1;
    installation.config_hash = config_hash;
    installation.policy_revision = 1;
    installation.policy = match spec_acc.spec.policy {
        Some(policy_args) => policy_args.into_policy(0),
        None => AutomationSolPolicy::disabled(),
    };
    installation.governance = match spec_acc.spec.governance {
        Some(gov_args) => gov_args.into_governance(0)?,
        None => AutomationGovernanceConfig::default_for_pool(pool),
    };
    installation.originating_proposal = proposal.key();
    proposal.state = ProposalState::Executed;
    Ok(())
}

pub fn execute_configure<'info>(
    ctx: Context<'info, ExecuteConfigureAutomation<'info>>,
) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;
    let proposal = &mut ctx.accounts.proposal;
    assert_executable(proposal, pool)?;

    let ProposalAction::ConfigureAutomation {
        installation: expected_inst,
        spec_hash,
    } = proposal.action
    else {
        return err!(ComfiError::WrongProposalAction);
    };
    let installation = &mut ctx.accounts.installation;
    require_keys_eq!(
        expected_inst,
        installation.key(),
        ComfiError::ProposalTargetMismatch
    );
    require!(
        installation.status == AutomationInstallationStatus::Active,
        ComfiError::InvalidAutomationInstallation
    );

    let spec_acc = &ctx.accounts.proposal_spec;
    require!(
        spec_acc.spec_hash == spec_hash
            && spec_acc.spec.kind == AutomationSpecKind::Configure
            && spec_acc.spec.installation == installation.key(),
        ComfiError::InvalidAutomationSpec
    );
    require!(
        spec_acc.spec.expected_generation == installation.generation
            && spec_acc.spec.expected_config_revision == installation.config_revision,
        ComfiError::StaleAutomationProposal
    );

    require_keys_eq!(
        ctx.accounts.parent_deployer.key(),
        installation.parent_deployer,
        ComfiError::InvalidAutomationDeployer
    );
    require_keys_eq!(
        ctx.accounts.deployer_program.key(),
        installation.deployer_program,
        ComfiError::InvalidAutomationProgram
    );
    require_keys_eq!(
        ctx.accounts.implementation_program.key(),
        installation.implementation_program,
        ComfiError::InvalidAutomationProgram
    );
    require_keys_eq!(
        ctx.accounts.instance.key(),
        installation.instance,
        ComfiError::InvalidAutomationInstance
    );

    let (live_slot, upgrade_auth) = inspect_program_deployment(
        &ctx.accounts.implementation_program.to_account_info(),
        ctx.accounts.implementation_program_data.as_deref(),
    )?;
    require!(
        live_slot == spec_acc.spec.approved_deployment_slot,
        ComfiError::StaleAutomationProposal
    );

    if spec_acc.spec.update_config {
        let mut cpi_data = Vec::with_capacity(8 + 4 + spec_acc.spec.config_bytes.len());
        cpi_data.extend_from_slice(&instruction_discriminator("automation_configure"));
        spec_acc.spec.config_bytes.serialize(&mut cpi_data)?;
        let inst_key = installation.key();
        let dispatch_bump = installation.dispatch_authority_bump;
        invoke_lifecycle_hook(
            &ctx.accounts.implementation_program.to_account_info(),
            &ctx.accounts.instance.to_account_info(),
            &ctx.accounts.parent_deployer.to_account_info(),
            &ctx.accounts.deployer_program.to_account_info(),
            &ctx.accounts.dispatch_authority.to_account_info(),
            inst_key,
            dispatch_bump,
            cpi_data,
            ctx.remaining_accounts,
        )?;
        installation.config_revision = installation
            .config_revision
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;
        installation.config_hash = sha256_bytes(&spec_acc.spec.config_bytes);
    }

    if let Some(policy_args) = spec_acc.spec.policy {
        let prior_drawn = installation.policy.lifetime_drawn_lamports;
        installation.policy = policy_args.into_policy(prior_drawn);
        installation.policy_revision = installation
            .policy_revision
            .checked_add(1)
            .ok_or(ComfiError::MathOverflow)?;
    }

    if let Some(gov_args) = spec_acc.spec.governance {
        let current_pending = installation.governance.pending_proposals;
        installation.governance = gov_args.into_governance(current_pending)?;
    }

    installation.approved_deployment_slot = live_slot;
    installation.program_upgrade_authority = upgrade_auth;
    proposal.state = ProposalState::Executed;
    Ok(())
}

pub fn execute_invoke<'info>(
    ctx: Context<'info, ExecuteInvokeAutomation<'info>>,
) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;
    let proposal = &mut ctx.accounts.proposal;
    assert_executable(proposal, pool)?;

    let ProposalAction::InvokeAutomation {
        installation: expected_inst,
        spec_hash,
    } = proposal.action
    else {
        return err!(ComfiError::WrongProposalAction);
    };
    let installation = &ctx.accounts.installation;
    require_keys_eq!(
        expected_inst,
        installation.key(),
        ComfiError::ProposalTargetMismatch
    );
    require!(
        installation.status == AutomationInstallationStatus::Active,
        ComfiError::InvalidAutomationInstallation
    );

    let spec_acc = &ctx.accounts.proposal_spec;
    require!(
        spec_acc.spec_hash == spec_hash
            && spec_acc.spec.kind == AutomationSpecKind::Invoke
            && spec_acc.spec.installation == installation.key(),
        ComfiError::InvalidAutomationSpec
    );
    require!(
        spec_acc.spec.expected_generation == installation.generation
            && spec_acc.spec.expected_config_revision == installation.config_revision
            && spec_acc.spec.approved_deployment_slot == installation.approved_deployment_slot,
        ComfiError::StaleAutomationProposal
    );

    let clock = Clock::get()?;
    require!(
        spec_acc.spec.expires_at > 0 && clock.unix_timestamp <= spec_acc.spec.expires_at,
        ComfiError::AutomationProposalExpired
    );

    require_keys_eq!(
        ctx.accounts.implementation_program.key(),
        installation.implementation_program,
        ComfiError::InvalidAutomationProgram
    );
    let (live_slot, _) = inspect_program_deployment(
        &ctx.accounts.implementation_program.to_account_info(),
        ctx.accounts.implementation_program_data.as_deref(),
    )?;
    require!(
        live_slot == installation.approved_deployment_slot,
        ComfiError::AutomationDeploymentSuspended
    );

    let dispatch_key = ctx.accounts.dispatch_authority.key();
    let inst_key = installation.key();
    let dispatch_bump = installation.dispatch_authority_bump;
    let signer_seeds: &[&[u8]] = &[
        AUTOMATION_DISPATCH_SEED,
        inst_key.as_ref(),
        &[dispatch_bump],
    ];
    let (vault_pda, _) =
        Pubkey::find_program_address(&[AUTOMATION_VAULT_SEED, pool.key().as_ref()], &crate::ID);

    for call in &spec_acc.spec.calls {
        let mut metas = Vec::with_capacity(call.accounts.len() + 1);
        let mut infos = Vec::with_capacity(call.accounts.len() + 2);
        metas.push(AccountMeta::new_readonly(dispatch_key, true));
        infos.push(ctx.accounts.dispatch_authority.to_account_info());

        for role in &call.accounts {
            require!(role.pubkey != dispatch_key, ComfiError::InvalidAutomationSpec);
            if role.is_writable {
                require!(
                    role.pubkey != pool.key()
                        && role.pubkey != pool.vault
                        && role.pubkey != vault_pda
                        && role.pubkey != ctx.accounts.global.key(),
                    ComfiError::Unauthorized
                );
            }
            let matched = ctx
                .remaining_accounts
                .iter()
                .find(|acc| *acc.key == role.pubkey)
                .ok_or(ComfiError::ProposalTargetMismatch)?;
            if role.is_writable {
                require!(
                    matched.is_writable && *matched.owner != crate::ID,
                    ComfiError::Unauthorized
                );
                metas.push(AccountMeta::new(role.pubkey, false));
            } else {
                metas.push(AccountMeta::new_readonly(role.pubkey, false));
            }
            infos.push(matched.clone());
        }
        infos.push(ctx.accounts.implementation_program.to_account_info());
        let ix = Instruction {
            program_id: installation.implementation_program,
            accounts: metas,
            data: call.instruction_data.clone(),
        };
        invoke_signed(&ix, &infos, &[signer_seeds])?;
    }

    proposal.state = ProposalState::Executed;
    Ok(())
}

pub fn execute_uninstall<'info>(
    ctx: Context<'info, ExecuteUninstallAutomation<'info>>,
    invoke_provider_hook: bool,
) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;
    let proposal = &mut ctx.accounts.proposal;
    assert_executable(proposal, pool)?;

    let ProposalAction::UninstallAutomation {
        installation: expected_inst,
    } = proposal.action
    else {
        return err!(ComfiError::WrongProposalAction);
    };
    let installation = &mut ctx.accounts.installation;
    require_keys_eq!(
        expected_inst,
        installation.key(),
        ComfiError::ProposalTargetMismatch
    );
    require!(
        installation.status == AutomationInstallationStatus::Active,
        ComfiError::InvalidAutomationInstallation
    );

    if invoke_provider_hook {
        let parent_deployer = ctx
            .accounts
            .parent_deployer
            .as_ref()
            .ok_or(ComfiError::InvalidAutomationDeployer)?;
        let deployer_program = ctx
            .accounts
            .deployer_program
            .as_ref()
            .ok_or(ComfiError::InvalidAutomationProgram)?;
        let implementation_program = ctx
            .accounts
            .implementation_program
            .as_ref()
            .ok_or(ComfiError::InvalidAutomationProgram)?;
        let instance = ctx
            .accounts
            .instance
            .as_ref()
            .ok_or(ComfiError::InvalidAutomationInstance)?;

        require_keys_eq!(
            parent_deployer.key(),
            installation.parent_deployer,
            ComfiError::InvalidAutomationDeployer
        );
        require_keys_eq!(
            deployer_program.key(),
            installation.deployer_program,
            ComfiError::InvalidAutomationProgram
        );
        require_keys_eq!(
            implementation_program.key(),
            installation.implementation_program,
            ComfiError::InvalidAutomationProgram
        );
        require_keys_eq!(
            instance.key(),
            installation.instance,
            ComfiError::InvalidAutomationInstance
        );

        let cpi_data = instruction_discriminator("automation_uninstall").to_vec();
        let inst_key = installation.key();
        let dispatch_bump = installation.dispatch_authority_bump;
        invoke_lifecycle_hook(
            &implementation_program.to_account_info(),
            &instance.to_account_info(),
            &parent_deployer.to_account_info(),
            &deployer_program.to_account_info(),
            &ctx.accounts.dispatch_authority.to_account_info(),
            inst_key,
            dispatch_bump,
            cpi_data,
            ctx.remaining_accounts,
        )?;
    }

    installation.status = AutomationInstallationStatus::Uninstalled;
    installation.policy.lifetime_cap_lamports = installation.policy.lifetime_drawn_lamports;
    installation.policy.per_draw_cap_lamports = 0;
    installation.policy.window_cap_lamports = 0;
    installation.governance.pending_proposals = 0;
    proposal.state = ProposalState::Executed;
    Ok(())
}

pub fn pull_sol(
    ctx: Context<PullAutomationSol>,
    max_lamports: Option<u64>,
    min_lamports: u64,
    request_id: [u8; 32],
) -> Result<u64> {
    let pool = &ctx.accounts.pool;
    pool.ensure_spending_open()?;

    let installation = &mut ctx.accounts.installation;
    installation.verify_active_provider(
        &ctx.accounts.implementation_program.to_account_info(),
        ctx.accounts.implementation_program_data.as_deref(),
    )?;
    require_keys_eq!(
        ctx.accounts.instance_authority.key(),
        installation.instance_authority,
        ComfiError::Unauthorized
    );

    let vault = &mut ctx.accounts.automation_vault;
    require!(
        vault.recipients_configured,
        ComfiError::AutomationVaultNotConfigured
    );
    require_keys_eq!(
        ctx.accounts.recipient.key(),
        installation.policy.recipient,
        ComfiError::RecipientMismatch
    );
    require!(
        ctx.accounts.recipient.key() != vault.key(),
        ComfiError::RecipientMismatch
    );

    let clock = Clock::get()?;
    let min_rent = Rent::get()?.minimum_balance(PoolAutomationVault::SPACE);
    let vault_lamports = vault.to_account_info().lamports();
    let spendable = vault.spendable_lamports(vault_lamports, min_rent);
    let drawn = installation.policy.settle_draw(
        clock.unix_timestamp,
        spendable,
        max_lamports,
        min_lamports,
    )?;

    vault.credited_lamports = vault
        .credited_lamports
        .checked_sub(drawn)
        .ok_or(ComfiError::MathOverflow)?;

    {
        let vault_info = vault.to_account_info();
        let recipient_info = ctx.accounts.recipient.to_account_info();
        **vault_info.try_borrow_mut_lamports()? = vault_info
            .lamports()
            .checked_sub(drawn)
            .ok_or(ComfiError::MathOverflow)?;
        **recipient_info.try_borrow_mut_lamports()? = recipient_info
            .lamports()
            .checked_add(drawn)
            .ok_or(ComfiError::MathOverflow)?;
    }

    ctx.accounts.settlement.set_inner(AutomationSettlement {
        pool: pool.key(),
        installation: installation.key(),
        generation: installation.generation,
        policy_revision: installation.policy_revision,
        request_id,
        amount_lamports: drawn,
        recipient: ctx.accounts.recipient.key(),
        settled_at: clock.unix_timestamp,
        bump: ctx.bumps.settlement,
    });
    Ok(drawn)
}

pub fn finalize_vault_closure(ctx: Context<FinalizeAutomationVaultClosure>) -> Result<()> {
    require!(ctx.accounts.pool.is_closing, ComfiError::PoolNotClosing);
    let vault = &ctx.accounts.automation_vault;
    require!(
        vault.recipients_configured,
        ComfiError::AutomationVaultNotConfigured
    );
    require_keys_eq!(
        ctx.accounts.credited_recipient.key(),
        vault.credited_closure_recipient,
        ComfiError::RecipientMismatch
    );
    require_keys_eq!(
        ctx.accounts.rent_recipient.key(),
        vault.rent_closure_recipient,
        ComfiError::RecipientMismatch
    );
    require_keys_eq!(
        ctx.accounts.unsolicited_recipient.key(),
        vault.unsolicited_closure_recipient,
        ComfiError::RecipientMismatch
    );
    require!(
        ctx.accounts.credited_recipient.key() != vault.key()
            && ctx.accounts.rent_recipient.key() != vault.key()
            && ctx.accounts.unsolicited_recipient.key() != vault.key(),
        ComfiError::RecipientMismatch
    );

    let vault_info = ctx.accounts.automation_vault.to_account_info();
    let total = vault_info.lamports();
    let (credited, rent_share, unsolicited) = vault.closure_distribution(total);

    **vault_info.try_borrow_mut_lamports()? = 0;

    if credited > 0 {
        let info = ctx.accounts.credited_recipient.to_account_info();
        **info.try_borrow_mut_lamports()? = info
            .lamports()
            .checked_add(credited)
            .ok_or(ComfiError::MathOverflow)?;
    }
    if rent_share > 0 {
        let info = ctx.accounts.rent_recipient.to_account_info();
        **info.try_borrow_mut_lamports()? = info
            .lamports()
            .checked_add(rent_share)
            .ok_or(ComfiError::MathOverflow)?;
    }
    if unsolicited > 0 {
        let info = ctx.accounts.unsolicited_recipient.to_account_info();
        **info.try_borrow_mut_lamports()? = info
            .lamports()
            .checked_add(unsolicited)
            .ok_or(ComfiError::MathOverflow)?;
    }

    vault_info.assign(&System::id());
    vault_info.resize(0)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn serialize_deployer_account(
        header: &AutomationDeployerHeader,
        trailing: &[u8],
    ) -> Vec<u8> {
        let mut out = account_discriminator("AutomationDeployer").to_vec();
        header.serialize(&mut out).unwrap();
        out.extend_from_slice(trailing);
        out
    }

    fn serialize_instance_account(header: &AutomationHeader, trailing: &[u8]) -> Vec<u8> {
        let mut out = account_discriminator("Automation").to_vec();
        header.serialize(&mut out).unwrap();
        out.extend_from_slice(trailing);
        out
    }

    fn upgradeable_program_buffers(
        program_id: &Pubkey,
        slot: u64,
        authority: Option<Pubkey>,
    ) -> (Pubkey, Vec<u8>, Vec<u8>) {
        let (pd_key, _) =
            Pubkey::find_program_address(&[program_id.as_ref()], &bpf_loader_upgradeable::id());
        let mut prog_data = vec![0u8; 36];
        prog_data[0..4].copy_from_slice(&2u32.to_le_bytes());
        prog_data[4..36].copy_from_slice(pd_key.as_ref());

        let mut pd_data = vec![0u8; 45];
        pd_data[0..4].copy_from_slice(&3u32.to_le_bytes());
        pd_data[4..12].copy_from_slice(&slot.to_le_bytes());
        match authority {
            Some(auth) => {
                pd_data[12] = 1;
                pd_data[13..45].copy_from_slice(auth.as_ref());
            }
            None => pd_data[12] = 0,
        }
        (pd_key, prog_data, pd_data)
    }

    #[test]
    fn deployer_and_instance_headers_verify_parent_bindings_and_allow_custom_provider_state() {
        let deployer_program = Pubkey::new_unique();
        let implementation_program = Pubkey::new_unique();
        let authority = Pubkey::new_unique();
        let deployer_key = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let instance_key = Pubkey::new_unique();
        let (_, authority_bump) =
            AutomationHeader::derive_authority(&instance_key, &implementation_program);

        let deployer_header = AutomationDeployerHeader {
            interface_version: AUTOMATION_INTERFACE_VERSION,
            authority,
            implementation_program,
            type_id: "riverside/weekly-booking@1".into(),
            title: "Riverside Tennis Deployer".into(),
            description: "Deploys court reservation automations sharing venue slot inventory.".into(),
        };
        let mut deployer_bytes =
            serialize_deployer_account(&deployer_header, &[0xAA, 0xBB, 0xCC, 0xDD]);

        let instance_header = AutomationHeader {
            interface_version: AUTOMATION_INTERFACE_VERSION,
            parent_pool: pool_key,
            parent_deployer: deployer_key,
            deployer_program,
            authority_bump,
            installed: false,
            config_revision: 0,
            config_hash: [7u8; 32],
        };
        let mut instance_bytes =
            serialize_instance_account(&instance_header, &[1, 2, 3, 4, 5, 6, 7, 8]);

        let loader = bpf_loader::id();
        let mut l1 = 1_000_000;
        let mut l2 = 1_000_000;
        let mut l3 = 1_000_000;
        let mut l4 = 1_000_000;
        let mut empty1 = [];
        let mut empty2 = [];
        let deployer_prog_info = AccountInfo::new(
            &deployer_program,
            false,
            false,
            &mut l1,
            &mut empty1,
            &loader,
            true,
        );
        let impl_prog_info = AccountInfo::new(
            &implementation_program,
            false,
            false,
            &mut l2,
            &mut empty2,
            &loader,
            true,
        );
        let deployer_info = AccountInfo::new(
            &deployer_key,
            false,
            true,
            &mut l3,
            &mut deployer_bytes,
            &deployer_program,
            false,
        );
        let instance_info = AccountInfo::new(
            &instance_key,
            false,
            true,
            &mut l4,
            &mut instance_bytes,
            &implementation_program,
            false,
        );

        let parsed_deployer = AutomationDeployerHeader::read_from_account(
            &deployer_info,
            &deployer_prog_info,
            &impl_prog_info,
        )
        .unwrap();
        assert_eq!(parsed_deployer, deployer_header);

        let (parsed_instance, derived_auth) = AutomationHeader::read_from_account(
            &instance_info,
            &pool_key,
            &deployer_key,
            &deployer_program,
            &implementation_program,
        )
        .unwrap();
        assert_eq!(parsed_instance, instance_header);
        assert_eq!(
            derived_auth,
            AutomationHeader::derive_authority(&instance_key, &implementation_program).0
        );

        // Wrong parent_deployer escalates immediately
        let wrong_deployer = Pubkey::new_unique();
        assert_eq!(
            AutomationHeader::read_from_account(
                &instance_info,
                &pool_key,
                &wrong_deployer,
                &deployer_program,
                &implementation_program,
            )
            .unwrap_err(),
            ComfiError::InvalidAutomationInstance.into()
        );

        // Wrong parent_pool escalates immediately
        let wrong_pool = Pubkey::new_unique();
        assert_eq!(
            AutomationHeader::read_from_account(
                &instance_info,
                &wrong_pool,
                &deployer_key,
                &deployer_program,
                &implementation_program,
            )
            .unwrap_err(),
            ComfiError::InvalidAutomationInstance.into()
        );
    }

    #[test]
    fn program_deployment_inspection_detects_slots_authorities_and_forgeries() {
        let program_id = Pubkey::new_unique();
        let upgrader = Pubkey::new_unique();
        let (pd_key, mut prog_bytes, mut pd_bytes) =
            upgradeable_program_buffers(&program_id, 4242, Some(upgrader));
        let loader = bpf_loader_upgradeable::id();
        let mut l1 = 1_000_000;
        let mut l2 = 1_000_000;
        let prog_info = AccountInfo::new(
            &program_id,
            false,
            false,
            &mut l1,
            &mut prog_bytes,
            &loader,
            true,
        );
        let pd_info = AccountInfo::new(
            &pd_key,
            false,
            false,
            &mut l2,
            &mut pd_bytes,
            &loader,
            false,
        );
        assert_eq!(
            inspect_program_deployment(&prog_info, Some(&pd_info)).unwrap(),
            (4242, Some(upgrader))
        );
        assert_eq!(
            inspect_program_deployment(&prog_info, None).unwrap_err(),
            ComfiError::InvalidAutomationProgram.into()
        );

        // Reject ComFi itself as automation implementation program (no self-spoofing)
        let comfi_id = crate::ID;
        let mut l3 = 1_000_000;
        let mut empty = [];
        let bpf_v2 = bpf_loader::id();
        let comfi_info = AccountInfo::new(
            &comfi_id,
            false,
            false,
            &mut l3,
            &mut empty,
            &bpf_v2,
            true,
        );
        assert_eq!(
            inspect_program_deployment(&comfi_info, None).unwrap_err(),
            ComfiError::InvalidAutomationProgram.into()
        );
    }

    #[test]
    fn sol_policy_enforces_lifetime_window_per_draw_minimum_and_expiry() {
        let recipient = Pubkey::new_unique();
        let args = AutomationPolicyArgs {
            recipient,
            start_ts: 1_000,
            expiry_ts: 20_000,
            lifetime_cap_lamports: 100,
            per_draw_cap_lamports: 40,
            window_seconds: 1_000,
            window_cap_lamports: 60,
        };
        args.validate().unwrap();
        let mut policy = args.into_policy(0);

        // Before start fails
        assert_eq!(
            policy.settle_draw(999, 500, Some(30), 10).unwrap_err(),
            ComfiError::AutomationAllowanceInsufficient.into()
        );

        // First draw capped by per_draw_cap_lamports (40) when requesting None (all available)
        assert_eq!(policy.settle_draw(1_100, 500, None, 40).unwrap(), 40);
        assert_eq!(policy.lifetime_drawn_lamports, 40);
        assert_eq!(policy.window_drawn_lamports, 40);

        // Second draw in same window capped by remaining window (60 - 40 = 20);
        // requiring min_lamports = 25 fails without mutating state
        assert_eq!(
            policy.settle_draw(1_500, 500, Some(40), 25).unwrap_err(),
            ComfiError::AutomationAllowanceInsufficient.into()
        );
        assert_eq!(policy.lifetime_drawn_lamports, 40);
        assert_eq!(policy.window_drawn_lamports, 40);

        // Accepting min_lamports = 20 settles 20
        assert_eq!(policy.settle_draw(1_500, 500, Some(40), 20).unwrap(), 20);
        assert_eq!(policy.lifetime_drawn_lamports, 60);
        assert_eq!(policy.window_drawn_lamports, 60);

        // Next window [2_000, 3_000) resets window counter; remaining lifetime is 40
        assert_eq!(policy.settle_draw(2_050, 500, Some(40), 40).unwrap(), 40);
        assert_eq!(policy.lifetime_drawn_lamports, 100);
        assert_eq!(policy.window_start_ts, 2_000);
        assert_eq!(policy.window_drawn_lamports, 40);

        // Lifetime exhausted
        assert_eq!(
            policy.settle_draw(3_050, 500, Some(10), 1).unwrap_err(),
            ComfiError::AutomationAllowanceInsufficient.into()
        );
    }

    #[test]
    fn vault_accounting_isolates_credited_sol_rent_reserve_and_unsolicited_lamports() {
        let vault = PoolAutomationVault {
            pool: Pubkey::new_unique(),
            credited_lamports: 50_000_000,
            rent_reserve_lamports: 2_000_000,
            credited_closure_recipient: Pubkey::new_unique(),
            rent_closure_recipient: Pubkey::new_unique(),
            unsolicited_closure_recipient: Pubkey::new_unique(),
            recipients_configured: true,
            bump: 254,
        };
        // Account holds 2M rent + 50M credited + 7M unsolicited = 59M
        assert_eq!(vault.spendable_lamports(59_000_000, 2_000_000), 50_000_000);
        assert_eq!(
            vault.closure_distribution(59_000_000),
            (50_000_000, 2_000_000, 7_000_000)
        );
    }

    #[test]
    fn proposal_spec_validates_hash_bounds_and_kind_invariants() {
        let pool = Pubkey::new_unique();
        let installation = Pubkey::new_unique();
        let mut spec = AutomationProposalSpecArgs {
            kind: AutomationSpecKind::Install,
            installation,
            expected_generation: 0,
            expected_config_revision: 0,
            approved_deployment_slot: 10,
            expires_at: 0,
            update_config: true,
            config_bytes: b"{\"venue\":\"Riverside\"}".to_vec(),
            policy: Some(AutomationPolicyArgs {
                recipient: Pubkey::new_unique(),
                start_ts: 100,
                expiry_ts: 200,
                lifetime_cap_lamports: 1_000_000,
                per_draw_cap_lamports: 500_000,
                window_seconds: 0,
                window_cap_lamports: 0,
            }),
            governance: Some(AutomationGovernanceArgs {
                vote_threshold: 6667,
                timelock_seconds: 60,
                deadline_cycles: 1,
                execution_mode: ExecutionMode::ThresholdMet,
                max_pending_proposals: 2,
                proposal_rent_payer: Pubkey::new_unique(),
            }),
            calls: vec![],
            vault_recipients: None,
        };
        let mut governance = spec.governance.unwrap();
        governance.deadline_cycles = crate::pool::MAX_DEADLINE_CYCLES;
        assert_eq!(governance.into_governance(1).unwrap().pending_proposals, 1);
        for bad in [0, crate::pool::MAX_DEADLINE_CYCLES + 1, u64::MAX] {
            governance.deadline_cycles = bad;
            assert_eq!(
                governance.into_governance(0).unwrap_err(),
                ComfiError::InvalidAutomationGovernance.into()
            );
        }
        let digest = spec.hash().unwrap();
        spec.validate(&pool, digest).unwrap();

        // Wrong digest rejected
        assert_eq!(
            spec.validate(&pool, [0u8; 32]).unwrap_err(),
            ComfiError::InvalidAutomationSpec.into()
        );

        // Oversized config rejected
        spec.config_bytes = vec![b'x'; MAX_AUTOMATION_CONFIG_LEN + 1];
        let bad_digest = spec.hash().unwrap();
        assert_eq!(
            spec.validate(&pool, bad_digest).unwrap_err(),
            ComfiError::InvalidAutomationSpec.into()
        );
    }
}
