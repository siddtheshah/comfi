use anchor_lang::prelude::*;

pub mod automation;
pub mod deployer;
pub mod enrollment;
pub mod pool;

pub use automation::{
    AutomationAccountRoleSpec, AutomationCallSpec, AutomationDeployerHeader,
    AutomationGovernanceArgs, AutomationGovernanceConfig, AutomationHeader, AutomationInstallation,
    AutomationInstallationStatus, AutomationPolicyArgs, AutomationProposalSpec,
    AutomationProposalSpecArgs, AutomationSettlement, AutomationSolPolicy, AutomationSpecKind,
    AutomationVaultRecipientsArgs, CreateAutomationProposal, ExecuteConfigureAutomation,
    ExecuteConfigureAutomationVault, ExecuteInstallAutomation, ExecuteInvokeAutomation,
    ExecuteUninstallAutomation, FinalizeAutomationVaultClosure, FundAutomationVault,
    PoolAutomationVault, PrepareAutomationInstallation, PublishAutomationDeployer,
    PullAutomationSol, RegisteredAutomationDeployer, StageAutomationSpec,
};
pub(crate) use automation::{
    __client_accounts_create_automation_proposal, __client_accounts_execute_configure_automation,
    __client_accounts_execute_configure_automation_vault,
    __client_accounts_execute_install_automation, __client_accounts_execute_invoke_automation,
    __client_accounts_execute_uninstall_automation,
    __client_accounts_finalize_automation_vault_closure, __client_accounts_fund_automation_vault,
    __client_accounts_prepare_automation_installation,
    __client_accounts_publish_automation_deployer, __client_accounts_pull_automation_sol,
    __client_accounts_stage_automation_spec,
};
#[cfg(feature = "cpi")]
pub(crate) use automation::{
    __cpi_client_accounts_create_automation_proposal,
    __cpi_client_accounts_execute_configure_automation,
    __cpi_client_accounts_execute_configure_automation_vault,
    __cpi_client_accounts_execute_install_automation,
    __cpi_client_accounts_execute_invoke_automation,
    __cpi_client_accounts_execute_uninstall_automation,
    __cpi_client_accounts_finalize_automation_vault_closure,
    __cpi_client_accounts_fund_automation_vault,
    __cpi_client_accounts_prepare_automation_installation,
    __cpi_client_accounts_publish_automation_deployer, __cpi_client_accounts_pull_automation_sol,
    __cpi_client_accounts_stage_automation_spec,
};
pub use deployer::*;
pub use enrollment::*;
pub use pool::*;

// Localnet program ID derived from programs/comfi/localnet-keypair.json.
declare_id!("3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP");

#[program]
pub mod comfi {
    use super::*;

    pub fn initialize_global_config(
        ctx: Context<InitializeGlobalConfig>,
        quote_authority: Pubkey,
    ) -> Result<()> {
        deployer::deployer_handlers::initialize_global_config(ctx, quote_authority)
    }

    pub fn update_global_config(
        ctx: Context<UpdateGlobalConfig>,
        new_treasury_usdc: Pubkey,
        new_quote_authority: Pubkey,
    ) -> Result<()> {
        deployer::deployer_handlers::update_global_config(ctx, new_treasury_usdc, new_quote_authority)
    }

    pub fn pause_new_pool_creation(ctx: Context<UpdateGlobalConfig>, paused: bool) -> Result<()> {
        deployer::deployer_handlers::pause_new_pool_creation(ctx, paused)
    }

    pub fn create_pool(ctx: Context<CreatePool>, args: CreatePoolArgs) -> Result<()> {
        deployer::deployer_handlers::create_pool(ctx, args)
    }

    pub fn join_pool(ctx: Context<JoinPool>, args: JoinPoolArgs) -> Result<()> {
        pool::pool_handlers::join_pool(ctx, args)
    }

    pub fn fund_enrollment(
        ctx: Context<FundEnrollment>,
        payer: Pubkey,
        slots: u32,
        max_lamports: u64,
        fee_lamports: u64,
    ) -> Result<()> {
        enrollment::fund(ctx, payer, slots, max_lamports, fee_lamports)
    }

    pub fn cancel_enrollment(_ctx: Context<CancelEnrollment>) -> Result<()> {
        Ok(())
    }

    pub fn sponsored_join_pool(ctx: Context<SponsoredJoinPool>, args: JoinPoolArgs) -> Result<()> {
        enrollment::join(ctx, args)
    }

    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        pool::pool_handlers::deposit(ctx, amount)
    }

    pub fn set_alias(
        ctx: Context<MemberOnly>,
        alias_hash: [u8; 32],
        encryption_public_key: [u8; 32],
    ) -> Result<()> {
        pool::pool_handlers::set_alias(ctx, alias_hash, encryption_public_key)
    }

    pub fn set_paused(ctx: Context<MemberOnly>, paused: bool) -> Result<()> {
        pool::pool_handlers::set_paused(ctx, paused)
    }

    pub fn run_sponsored_set_alias(
        ctx: Context<RunSponsoredSetAlias>,
        quote: SponsorQuote,
        alias_hash: [u8; 32],
        encryption_public_key: [u8; 32],
    ) -> Result<()> {
        pool::pool_handlers::run_sponsored_set_alias(ctx, quote, alias_hash, encryption_public_key)
    }

    pub fn roll_cycle(ctx: Context<RollCycle>) -> Result<()> {
        pool::pool_handlers::roll_cycle(ctx)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn test_roll_cycle(ctx: Context<RollCycle>) -> Result<()> {
        pool::pool_handlers::test_roll_cycle(ctx)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn test_advance_cycles(ctx: Context<RollCycle>, count: u64) -> Result<()> {
        pool::pool_handlers::test_advance_cycles(ctx, count)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn test_set_cycle(ctx: Context<TestPoolOnly>, cycle: u64) -> Result<()> {
        pool::pool_handlers::test_set_cycle(ctx, cycle)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn test_finalize_proposal(ctx: Context<TestFinalizeProposal>) -> Result<()> {
        pool::pool_handlers::test_finalize_proposal(ctx)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn test_reset_member_allowance(ctx: Context<TestMemberOnly>) -> Result<()> {
        pool::pool_handlers::test_reset_member_allowance(ctx)
    }

    pub fn request_withdrawal(ctx: Context<RequestWithdrawal>, args: WithdrawalArgs) -> Result<()> {
        pool::pool_handlers::request_withdrawal(ctx, args)
    }

    pub fn request_automation_withdrawal(
        ctx: Context<RequestAutomationWithdrawal>,
        args: WithdrawalArgs,
    ) -> Result<()> {
        pool::pool_handlers::request_automation_withdrawal(ctx, args)
    }

    pub fn execute_automation_spender_limit(ctx: Context<ExecuteAutomationSpenderLimit>) -> Result<()> {
        pool::pool_handlers::execute_automation_spender_limit(ctx)
    }

    pub fn spend_automation(ctx: Context<SpendAutomation>) -> Result<()> {
        pool::pool_handlers::spend_automation(ctx)
    }

    pub fn create_proposal(ctx: Context<CreateProposal>, action: ProposalAction) -> Result<()> {
        pool::pool_handlers::create_proposal(ctx, action)
    }

    pub fn publish_automation_deployer(
        ctx: Context<PublishAutomationDeployer>,
        listed: bool,
    ) -> Result<()> {
        automation::publish_deployer(ctx, listed)
    }

    pub fn prepare_automation_installation(
        ctx: Context<PrepareAutomationInstallation>,
    ) -> Result<()> {
        automation::prepare_installation(ctx)
    }

    pub fn stage_automation_spec(
        ctx: Context<StageAutomationSpec>,
        spec_hash: [u8; 32],
        args: AutomationProposalSpecArgs,
    ) -> Result<()> {
        automation::stage_spec(ctx, spec_hash, args)
    }

    pub fn create_automation_proposal(
        ctx: Context<CreateAutomationProposal>,
        action: ProposalAction,
    ) -> Result<()> {
        automation::create_automation_proposal(ctx, action)
    }

    pub fn execute_configure_automation_vault(
        ctx: Context<ExecuteConfigureAutomationVault>,
    ) -> Result<()> {
        automation::execute_configure_vault(ctx)
    }

    pub fn fund_automation_vault(
        ctx: Context<FundAutomationVault>,
        amount_lamports: u64,
    ) -> Result<()> {
        automation::fund_vault(ctx, amount_lamports)
    }

    pub fn execute_install_automation<'info>(
        ctx: Context<'info, ExecuteInstallAutomation<'info>>,
    ) -> Result<()> {
        automation::execute_install(ctx)
    }

    pub fn execute_configure_automation<'info>(
        ctx: Context<'info, ExecuteConfigureAutomation<'info>>,
    ) -> Result<()> {
        automation::execute_configure(ctx)
    }

    pub fn execute_invoke_automation<'info>(
        ctx: Context<'info, ExecuteInvokeAutomation<'info>>,
    ) -> Result<()> {
        automation::execute_invoke(ctx)
    }

    pub fn execute_uninstall_automation<'info>(
        ctx: Context<'info, ExecuteUninstallAutomation<'info>>,
        invoke_provider_hook: bool,
    ) -> Result<()> {
        automation::execute_uninstall(ctx, invoke_provider_hook)
    }

    pub fn pull_automation_sol(
        ctx: Context<PullAutomationSol>,
        max_lamports: Option<u64>,
        min_lamports: u64,
        request_id: [u8; 32],
    ) -> Result<u64> {
        automation::pull_sol(ctx, max_lamports, min_lamports, request_id)
    }

    pub fn finalize_automation_vault_closure(
        ctx: Context<FinalizeAutomationVaultClosure>,
    ) -> Result<()> {
        automation::finalize_vault_closure(ctx)
    }

    pub fn vote(ctx: Context<Vote>, approve: bool) -> Result<()> {
        pool::pool_handlers::vote(ctx, approve)
    }

    pub fn finalize_proposal(ctx: Context<FinalizeProposal>) -> Result<()> {
        pool::pool_handlers::finalize_proposal(ctx)
    }

    pub fn execute_spender_limit(ctx: Context<ExecuteSpenderLimit>) -> Result<()> {
        pool::pool_handlers::execute_spender_limit(ctx)
    }

    pub fn execute_configuration_modification(
        ctx: Context<ExecuteConfigurationModification>,
    ) -> Result<()> {
        pool::pool_handlers::execute_configuration_modification(ctx)
    }

    pub fn execute_close_pool(ctx: Context<ExecuteClosePool>) -> Result<()> {
        pool::pool_handlers::execute_close_pool(ctx)
    }

    pub fn spend(ctx: Context<Spend>) -> Result<()> {
        pool::pool_handlers::spend(ctx)
    }

    pub fn claim_closure_refund(ctx: Context<ClaimClosureRefund>) -> Result<()> {
        pool::pool_handlers::claim_closure_refund(ctx)
    }

    pub fn tally_closure_claims(ctx: Context<TallyClosureClaims>) -> Result<()> {
        pool::pool_handlers::tally_closure_claims(ctx)
    }

    pub fn migrate_closure_claims(ctx: Context<MigrateClosureClaims>, exited_claims: u128) -> Result<()> {
        pool::pool_handlers::migrate_closure_claims(ctx, exited_claims)
    }

    pub fn leave_pool(ctx: Context<LeavePool>) -> Result<()> {
        pool::pool_handlers::leave_pool(ctx)
    }

    pub fn execute_evict_member(ctx: Context<ExecuteEvictMember>) -> Result<()> {
        pool::pool_handlers::execute_evict_member(ctx)
    }

    pub fn claim_eviction_refund(ctx: Context<ClaimEvictionRefund>) -> Result<()> {
        pool::pool_handlers::claim_eviction_refund(ctx)
    }

    pub fn execute_admit_member(ctx: Context<ExecuteAdmitMember>) -> Result<()> {
        pool::pool_handlers::execute_admit_member(ctx)
    }
}

#[error_code]
pub enum ComfiError {
    #[msg("Only the pool's pinned USDC mint is accepted.")]
    WrongMint,
    #[msg("The supplied treasury does not match global configuration.")]
    InvalidTreasury,
    #[msg("New pool creation is paused.")]
    NewPoolsPaused,
    #[msg("The member cap is invalid.")]
    InvalidMemberCap,
    #[msg("The voting threshold is invalid.")]
    InvalidVoteThreshold,
    #[msg("Pool membership is full.")]
    MemberCapReached,
    #[msg("Deposit is below the pool minimum.")]
    DepositBelowMinimum,
    #[msg("Amount must be positive.")]
    InvalidAmount,
    #[msg("Arithmetic overflow.")]
    MathOverflow,
    #[msg("Caller is not authorized for this action.")]
    Unauthorized,
    #[msg("Invalid pool vault.")]
    InvalidVault,
    #[msg("Member is not a funded voting member.")]
    MemberNotFunded,
    #[msg("Member is not an approved spender.")]
    NotSpender,
    #[msg("Proposal is not open.")]
    ProposalNotOpen,
    #[msg("Voting has not started yet.")]
    VotingNotStarted,
    #[msg("Voting has closed.")]
    VotingClosed,
    #[msg("Voting deadline has not passed.")]
    VotingStillOpen,
    #[msg("Proposal is not executable.")]
    ProposalNotExecutable,
    #[msg("Proposal timelock is still active.")]
    TimelockActive,
    #[msg("Proposal action does not match this instruction.")]
    WrongProposalAction,
    #[msg("Proposal target does not match supplied account.")]
    ProposalTargetMismatch,
    #[msg("Withdrawal request is not pending.")]
    RequestNotPending,
    #[msg("A passed proposal is required for this request.")]
    ProposalRequired,
    #[msg("Recipient token account differs from the request.")]
    RecipientMismatch,
    #[msg("Spend would exceed the approved cycle limit.")]
    SpendLimitExceeded,
    #[msg("Spend cycle does not match the pool cycle.")]
    WrongCycle,
    #[msg("Invalid spender cycle.")]
    InvalidSpendCycle,
    #[msg("Funding cycle duration must be between 1 second and 366 days.")]
    InvalidCycleDuration,
    #[msg("The current funding cycle has not ended.")]
    CycleNotReady,
    #[msg("Sponsor quote action is not permitted by this instruction.")]
    WrongSponsoredAction,
    #[msg("Sponsor quote is for a different pool.")]
    QuotePoolMismatch,
    #[msg("Sponsor quote is for a different member.")]
    QuoteMemberMismatch,
    #[msg("Sponsor quote has expired.")]
    QuoteExpired,
    #[msg("Sponsor charge exceeds this pool's action limit.")]
    SponsorChargeTooHigh,
    #[msg("Sponsor charge would exceed the member's cycle allowance.")]
    ActionAllowanceExceeded,
    #[msg("Missing the required preceding Ed25519 quote verification.")]
    MissingQuoteVerification,
    #[msg("Sponsor quote signature or signed message is invalid.")]
    InvalidQuoteSignature,
    #[msg("This pool is not enabled for testing.")]
    TestingNotEnabled,
    #[msg("Proposal deadline must be between 1 and 366 cycles.")]
    InvalidProposalDeadline,
    #[msg("Overfunding cap exceeded.")]
    OverfundingCapExceeded,
    #[msg("Pool is in the process of closing.")]
    PoolIsClosing,
    #[msg("Pool is not closing.")]
    PoolNotClosing,
    #[msg("Insufficient vault balance to satisfy priority surplus.")]
    InsufficientVaultForSurplus,
    #[msg("Closure refund has already been claimed.")]
    ClosureRefundAlreadyClaimed,
    #[msg("No refund is owed to this member.")]
    NoRefundOwed,
    #[msg("The cycle period has passed. A roll_cycle operation must be triggered before any other operations can be done.")]
    CycleRollRequired,
    #[msg("All pool members must be provided to roll_cycle to update member funded statuses.")]
    IncompleteMemberList,
    #[msg("The pool is currently locked due to low participation quorum.")]
    PoolLocked,
    #[msg("The configured quorum threshold is invalid.")]
    InvalidQuorumConfig,
    #[msg("This operation is not permitted while the pool is in a locked state.")]
    LockedOperationForbidden,
    #[msg("Member is not active in the pool.")]
    MemberNotActive,
    #[msg("The target of an eviction proposal cannot vote on it.")]
    TargetCannotVoteOnEviction,
    #[msg("Proposal cycle execution delay has not elapsed.")]
    ExecutionCycleNotReached,
    #[msg("Member has not met the voting maturation cycle requirements.")]
    MemberNotMatured,
    #[msg("Direct pool admission is gated under current admission mode.")]
    AdmissionGated,
    #[msg("Candidate wallet is invalid.")]
    InvalidCandidate,
    #[msg("Candidate member is already enrolled in the pool.")]
    MemberAlreadyExists,
    #[msg("Automation deployer account or header is invalid.")]
    InvalidAutomationDeployer,
    #[msg("Automation implementation or deployer program is invalid.")]
    InvalidAutomationProgram,
    #[msg("Automation instance account, parent binding, or authority derivation is invalid.")]
    InvalidAutomationInstance,
    #[msg("Automation interface version is unsupported.")]
    InvalidAutomationInterfaceVersion,
    #[msg("Automation installation state is invalid for this operation.")]
    InvalidAutomationInstallation,
    #[msg("Automation proposal specification or digest is invalid.")]
    InvalidAutomationSpec,
    #[msg("Automation proposal deployment or configuration revision is stale.")]
    StaleAutomationProposal,
    #[msg("Automation program deployment changed and requires governance approval.")]
    AutomationDeploymentSuspended,
    #[msg("Automation SOL spending policy is invalid.")]
    InvalidAutomationPolicy,
    #[msg("Automation governance settings are invalid.")]
    InvalidAutomationGovernance,
    #[msg("Automation pending proposal limit has been reached.")]
    AutomationProposalLimitReached,
    #[msg("Pool automation SOL vault closure recipients are not configured.")]
    AutomationVaultNotConfigured,
    #[msg("Requested SOL draw exceeds available vault balance or active policy limits.")]
    AutomationAllowanceInsufficient,
    #[msg("Automation call batch has expired.")]
    AutomationProposalExpired,
    #[msg("Pass the canonical voting electorate account for the proposal's deadline cycle.")]
    InvalidCycleElectorate,
    #[msg("The pool must be migrated before tracking closure claims.")]
    ClosureClaimsMigrationRequired,
    #[msg("Closure claim tracking is already initialized.")]
    ClosureClaimsAlreadyInitialized,
    #[msg("Finish tallying positive closure claims before claiming a refund.")]
    ClosureClaimsNotTallied,
    #[msg("Invalid enrollment budget or slot count.")]
    InvalidEnrollmentBudget,
    #[msg("No sponsored enrollment slots remain.")]
    EnrollmentExhausted,
    #[msg("Enrollment exceeds the approved per-join cost.")]
    EnrollmentCostExceeded,
}
