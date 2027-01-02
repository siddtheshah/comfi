use anchor_lang::prelude::*;

pub mod automation;
pub mod deployer;
mod enrollment;
pub mod pool;
pub mod rollover;
mod voting;
pub use voting::*;
mod ballot;
pub use ballot::*;
mod control;
pub use control::*;
mod settlement;
mod budget;
mod payments;
mod reconciliation;
pub use reconciliation::*;
pub use payments::*;
pub use budget::*;
mod execution;
pub use execution::*;
mod publication;
pub mod governance;
mod terms;
pub use terms::{ExecutionPolicy, MergeGroup, ProposalTerms};
pub use rollover::*;

pub use automation::{
    AutomationAccountRoleSpec, AutomationCallSpec, AutomationDeployerHeader,
    AutomationGovernanceArgs, AutomationGovernanceConfig, AutomationHeader, AutomationInstallation,
    AutomationInstallationStatus, AutomationProposalSpec, AutomationProposalSpecArgs,
    AutomationSpecKind, CreateAutomationProposal, ExecuteConfigureAutomation,
    ExecuteInstallAutomation, ExecuteInvokeAutomation, ExecuteUninstallAutomation,
    PrepareAutomationInstallation, PublishAutomationDeployer, RegisteredAutomationDeployer,
    StageAutomationSpec,
};
pub(crate) use automation::{
    __client_accounts_create_automation_proposal, __client_accounts_execute_configure_automation,
    __client_accounts_execute_install_automation, __client_accounts_execute_invoke_automation,
    __client_accounts_execute_uninstall_automation,
    __client_accounts_prepare_automation_installation,
    __client_accounts_publish_automation_deployer, __client_accounts_stage_automation_spec,
};
#[cfg(feature = "cpi")]
pub(crate) use automation::{
    __cpi_client_accounts_create_automation_proposal,
    __cpi_client_accounts_execute_configure_automation,
    __cpi_client_accounts_execute_install_automation,
    __cpi_client_accounts_execute_invoke_automation,
    __cpi_client_accounts_execute_uninstall_automation,
    __cpi_client_accounts_prepare_automation_installation,
    __cpi_client_accounts_publish_automation_deployer, __cpi_client_accounts_stage_automation_spec,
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
    ) -> Result<()> {
        deployer::deployer_handlers::initialize_global_config(ctx)
    }

    pub fn update_global_config(
        ctx: Context<UpdateGlobalConfig>,
        new_treasury_usdc: Pubkey,
    ) -> Result<()> {
        deployer::deployer_handlers::update_global_config(ctx, new_treasury_usdc)
    }

    pub fn pause_new_pool_creation(ctx: Context<UpdateGlobalConfig>, paused: bool) -> Result<()> {
        deployer::deployer_handlers::pause_new_pool_creation(ctx, paused)
    }

    pub fn create_pool(ctx: Context<CreatePool>, args: CreatePoolArgs) -> Result<()> {
        deployer::deployer_handlers::create_pool(ctx, args)
    }

    pub fn open_closure_ballot(ctx: Context<OpenClosureBallot>, sequence: u64) -> Result<()> {
        ballot::open(ctx, sequence)
    }

    pub fn vote_closure(ctx: Context<VoteClosure>, approve: bool) -> Result<()> {
        ballot::vote(ctx, approve, 0)
    }

    pub fn revise_closure(ctx: Context<VoteClosure>, approve: bool, revision: u64) -> Result<()> {
        require!(revision > 0, ComfiError::DuplicateClosureVote);
        ballot::vote(ctx, approve, revision)
    }

    pub fn finalize_closure_ballot(ctx: Context<FinalizeClosureBallot>) -> Result<()> {
        ballot::finalize(ctx)
    }

    pub fn recover_closure<'info>(ctx: Context<'info, RecoverClosure<'info>>, expected: Checkpoint) -> Result<()> {
        control::recover(ctx, expected)
    }

    pub fn join_pool(ctx: Context<JoinPool>, args: JoinPoolArgs) -> Result<()> {
        pool::pool_handlers::join_pool(ctx, args)
    }

    pub fn cancel_enrollment(ctx: Context<CancelEnrollment>) -> Result<()> {
        enrollment::cancel(ctx)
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

    /// Execute a single registered effect or settle its elapsed window.
    pub fn attempt_automation<'info>(ctx: Context<'info, AttemptAutomation<'info>>, expected: Checkpoint) -> Result<()> {
        execution::attempt(ctx, expected)
    }

    pub fn materialize_successor(ctx: Context<MaterializeSuccessor>) -> Result<()> {
        execution::materialize(ctx)
    }

    pub fn index_rollover_proposals(ctx: Context<IndexRolloverProposals>, page: u64) -> Result<()> {
        rollover::index_batch(ctx, page)
    }

    /// Scan the next indexed proposal prefix before member rollover. Supply
    /// the earlier output page when compacting across pages, then writable
    /// proposals with their governed installations or withdrawal requests.
    /// Include the canonical receipt after each eligible budget item.
    pub fn scan_rollover_withdrawals<'info>(ctx: Context<'info,ScanRolloverWithdrawals<'info>>, page: u64, cursor: u64, expected: Checkpoint) -> Result<()> {
        rollover::scan_batch(ctx, page, cursor, expected, false)
    }

    /// Supply the indexed proposal followed by up to eight member/receipt pairs.
    pub fn tally_proposal_cycle<'info>(ctx: Context<'info,ScanRolloverWithdrawals<'info>>, page: u64, cursor: u64, expected: Checkpoint) -> Result<()> {
        rollover::scan_batch(ctx, page, cursor, expected, true)
    }

    /// Anyone may pay an earned rebate to the completing cranker.
    pub fn collect_rebate(ctx: Context<CollectRebate>) -> Result<()> {
        payments::collect(ctx)
    }

    /// Anyone may pay an accepted request, including while locked or closing.
    pub fn settle_withdrawal(ctx: Context<SettleWithdrawal>) -> Result<()> {
        payments::settle(ctx)
    }

    pub fn record_withdrawal_failure(ctx: Context<RecordWithdrawalFailure>, expected: Checkpoint) -> Result<()> {
        rollover::record_failure(ctx, expected)
    }

    /// Budget passes use the inventory page, proposal, and writable budget.
    /// For a frozen edit add its receipt, then in Budget pass the limit
    /// target and N+1 cycle or request, liability, destination, requester
    /// and provider deployment evidence. BudgetResults takes only accepted
    /// limit member (if any) and cycle, or a non-accepted payment request.
    pub fn roll_cycle<'info>(ctx: Context<'info, RollCycle<'info>>, expected: crate::Checkpoint) -> Result<()> {
        pool::pool_handlers::roll_cycle(ctx, expected)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn test_roll_cycle<'info>(ctx: Context<'info, RollCycle<'info>>, expected: crate::Checkpoint) -> Result<()> {
        pool::pool_handlers::test_roll_cycle(ctx, expected)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn test_advance_cycles<'info>(ctx: Context<'info, RollCycle<'info>>, count: u64, expected: crate::Checkpoint) -> Result<()> {
        pool::pool_handlers::test_advance_cycles(ctx, count, expected)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn test_set_cycle(ctx: Context<TestPoolOnly>, cycle: u64) -> Result<()> {
        pool::pool_handlers::test_set_cycle(ctx, cycle)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn test_finalize_proposal(ctx: Context<TestFinalizeProposal>) -> Result<()> {
        pool::pool_handlers::test_finalize_proposal(ctx)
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

    pub fn create_proposal_with_terms(
        ctx: Context<CreateProposal>,
        action: ProposalAction,
        policy: ExecutionPolicy,
    ) -> Result<()> {
        pool::pool_handlers::create_proposal_with_terms(ctx, action, policy)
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

    pub fn create_automation_proposal_with_terms(
        ctx: Context<CreateAutomationProposal>,
        action: ProposalAction,
        policy: ExecutionPolicy,
    ) -> Result<()> {
        automation::create_automation_proposal_with_terms(ctx, action, policy)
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

    pub fn reconcile_closure<'info>(ctx: Context<'info, ReconcileClosure<'info>>, batch: u64) -> Result<()> {
        reconciliation::reconcile(ctx, batch)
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
    #[msg("Automation governance settings are invalid.")]
    InvalidAutomationGovernance,
    #[msg("Automation pending proposal limit has been reached.")]
    AutomationProposalLimitReached,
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
    #[msg("Rollover proposal account does not match its program, pool or proposal ID.")]
    InvalidRolloverProposal = 66, // Keep retired error codes 6064 and 6065 unused.
    #[msg("Rollover progress or inventory page does not match the expected pool and cursor.")]
    InvalidRolloverProgress,
    #[msg("Index all new proposals before starting member rollover.")]
    IncompleteRolloverInventory,
    #[msg("Finish scanning indexed proposals and withdrawals before processing members or automatic closure.")]
    IncompleteWithdrawalScan,
    #[msg("Expected the exact request account referenced by the withdrawal approval.")]
    InvalidWithdrawalAccount,
    #[msg("Timelock must be nonnegative and leave room for the rollover timestamp.")]
    InvalidTimelock,
    #[msg("An approved withdrawal must pass the collective rollover funding check first.")]
    WithdrawalNotReserved,
    #[msg("This operation would consume funds reserved for approved withdrawals.")]
    WithdrawalReserveProtected,
    #[msg("Only rollover may settle an approved withdrawal.")]
    RolloverPaymentRequired,
    #[msg("Invalid proposal policy, window or empty change.")]
    InvalidExecutionPolicy,
    #[msg("Budget edits require collective rollover settlement.")]
    CollectiveBudgetRequired,
    #[msg("This pool needs its version history initialized.")]
    MissingEditHistory,
    #[msg("Supply the earlier unresolved proposal prefix or wait for ordered rollover.")]
    EarlierProposalRequired,
    #[msg("The target version changed or the merged configuration is invalid.")]
    StaleProposalTarget,
    #[msg("Supply the registered receipt for this proposal and transition.")]
    InvalidExecutionReceipt,
    #[msg("Resolve the outstanding effect before publication.")]
    UnresolvedEffect,
    #[msg("No eligible successor vote is due.")]
    SuccessorNotDue,
    #[msg("Invalid closure vote duration, notice or clock.")]
    InvalidClosureTiming,
    #[msg("Use the current independent closure ballot.")]
    InvalidClosureBallot,
    #[msg("The current closure ballot has not expired.")]
    ClosureBallotLive,
    #[msg("Duplicate choice or stale closure revision.")]
    DuplicateClosureVote,
    #[msg("A winning closure ballot has priority.")]
    ClosurePending,
    #[msg("The owed rollover has expired. Recover the committed checkpoint.")]
    RolloverRecoveryDue,
    #[msg("Finalize a legacy closure with execute_close_pool and its control account.")]
    LegacyClosureRequired,
    #[msg("The owed rollover has not reached its recovery deadline.")]
    ClosureRecoveryNotDue,
    #[msg("Wait until the pinned closure notice has elapsed.")]
    ClosureNoticePending,
    #[msg("Reconcile the sealed liability journal before distributing closure claims.")]
    ClosureJournalIncomplete,
    #[msg("A different wallet must nominate closure before this wallet can nominate again.")]
    RepeatClosureNominator,
    #[msg("Closure nomination requires positive unrealized benefit.")]
    NoUnrealizedBenefit,
    #[msg("This choice is already standing on the proposal.")]
    DuplicateProposalVote,
}
