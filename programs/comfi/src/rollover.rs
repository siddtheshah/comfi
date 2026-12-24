use crate::{ComfiError, Pool, Proposal, ProposalState};
use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace, Default)]
pub struct RolloverProgress {
    pub pool: Pubkey,
    pub active: bool,
    pub ending_cycle: u64,
    pub cutoff: i64,
    pub funded_members: u32,
    pub upper_bound: u64,
    pub spendable: u64,
    pub timelock_seconds: i64,
    pub execution_delay: u64,
    pub next_unindexed: u64,
    pub unresolved_count: u64,
    pub last_completed_cycle: Option<u64>,
    pub last_rebate_paid: u64,
    pub rebate_rate: u64,
    pub rebate_cap: u64,
    /// Committed work in the active rollover. Cleared on completion.
    pub pending_operations: u64,
    /// Paired with last_completed_cycle, preserved while the next cycle rolls.
    pub last_completed_operations: u64,
}

impl RolloverProgress {
    pub const SEED: &'static [u8] = b"rollover";

    /// Gross atomic USDC before funding checks. This never authorizes a transfer.
    pub fn capped_rebate(&self, operations: u64) -> Result<u64> {
        let gross = u128::from(self.rebate_rate)
            .checked_mul(u128::from(operations))
            .ok_or(ComfiError::MathOverflow)?;
        u64::try_from(gross.min(u128::from(self.rebate_cap)))
            .map_err(|_| error!(ComfiError::MathOverflow))
    }

    fn bind(&mut self, pool: Pubkey) -> Result<()> {
        if self.pool == Pubkey::default() {
            self.pool = pool;
        }
        require_keys_eq!(self.pool, pool, ComfiError::InvalidRolloverProgress);
        Ok(())
    }

    pub(crate) fn begin_or_resume(
        &mut self,
        key: Pubkey,
        pool: &Pool,
        vault_balance: u64,
        cutoff: i64,
    ) -> Result<()> {
        self.bind(key)?;
        if pool.rollover_cursor.is_some() {
            require!(
                self.active && self.ending_cycle.checked_add(1) == Some(pool.current_cycle),
                ComfiError::InvalidRolloverProgress
            );
            return Ok(());
        }
        require!(
            !self.active
                && self
                    .last_completed_cycle
                    .is_none_or(|last| last < pool.current_cycle),
            ComfiError::InvalidRolloverProgress
        );
        require!(
            self.next_unindexed == pool.next_proposal_id,
            ComfiError::IncompleteRolloverInventory
        );
        self.active = true;
        self.ending_cycle = pool.current_cycle;
        self.cutoff = cutoff;
        self.rebate_rate = pool.rebate_rate;
        self.rebate_cap = pool.rebate_cap;
        self.funded_members = pool.funded_member_count;
        self.upper_bound = pool.next_proposal_id;
        self.timelock_seconds = pool.timelock_seconds;
        self.execution_delay = pool.proposal_execution_delay_cycles;
        // Escrow is already part of non-conferred capital. No additional fixed
        // liabilities currently sit inside the open pool's conferred balance.
        self.spendable = if self.funded_members == 0 {
            0
        } else {
            vault_balance
                .saturating_sub(pool.total_non_conferred_capital)
                .min(pool.total_conferred_capital)
        };
        Ok(())
    }

    pub(crate) fn finish_member_batch(
        &mut self,
        pool: &Pool,
        members: u64,
        finalized: u64,
    ) -> Result<()> {
        require!(self.active, ComfiError::InvalidRolloverProgress);
        let operations = self.pending_operations
            .checked_add(members)
            .and_then(|total| total.checked_add(finalized))
            .ok_or(ComfiError::MathOverflow)?;
        if pool.rollover_cursor.is_none() {
            // Advancing the cycle earns one unit only when the final batch commits.
            self.last_completed_operations = operations
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
            self.pending_operations = 0;
            self.active = false;
            // Only the current member rollover is complete. Inventory coverage
            // must gate settlement before a nonzero rebate can be enabled.
            self.last_completed_cycle = Some(self.ending_cycle);
            self.last_rebate_paid = 0;
        } else {
            self.pending_operations = operations;
        }
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct RolloverInventory {
    pub pool: Pubkey,
    pub page: u64,
    #[max_len(64)]
    pub ids: Vec<u64>,
}

impl RolloverInventory {
    pub const CAPACITY: u64 = 64;
}

#[derive(Accounts)]
#[instruction(page: u64)]
pub struct IndexRolloverProposals<'info> {
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub cranker: Signer<'info>,
    #[account(
        init_if_needed, payer = cranker,
        space = 8 + RolloverProgress::INIT_SPACE,
        seeds = [RolloverProgress::SEED, pool.key().as_ref()], bump
    )]
    pub progress: Box<Account<'info, RolloverProgress>>,
    #[account(
        init_if_needed, payer = cranker,
        space = 8 + RolloverInventory::INIT_SPACE,
        seeds = [b"rollover-inventory", pool.key().as_ref(), &page.to_le_bytes()], bump
    )]
    pub inventory: Box<Account<'info, RolloverInventory>>,
    pub system_program: Program<'info, System>,
}

// Permissionless discovery never changes a proposal or authorizes a payment.
// Revisit the stored IDs against live proposal state before settlement.
pub(crate) fn index_batch(ctx: Context<IndexRolloverProposals>, page: u64) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    let progress = &mut ctx.accounts.progress;
    progress.bind(pool.key())?;
    let bound = if progress.active {
        progress.upper_bound
    } else {
        pool.next_proposal_id
    };
    let inventory = &mut ctx.accounts.inventory;
    let capacity = RolloverInventory::CAPACITY;
    require!(
        !ctx.remaining_accounts.is_empty()
            && page == progress.unresolved_count / capacity
            && inventory.ids.len() as u64 == progress.unresolved_count % capacity,
        ComfiError::InvalidRolloverProgress
    );
    if inventory.pool == Pubkey::default() {
        inventory.pool = pool.key();
        inventory.page = page;
    }
    require!(
        inventory.pool == pool.key() && inventory.page == page,
        ComfiError::InvalidRolloverProgress
    );
    for info in ctx.remaining_accounts {
        require_keys_eq!(*info.owner, crate::ID, ComfiError::InvalidRolloverProposal);
        let proposal = Proposal::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        require!(
            proposal.pool == pool.key()
                && proposal.id == progress.next_unindexed
                && proposal.id < bound,
            ComfiError::InvalidRolloverProposal
        );
        proposal.verify_address(info.key)?;
        if !matches!(
            proposal.state,
            ProposalState::Executed | ProposalState::Rejected
        ) {
            require!(
                inventory.ids.len() < capacity as usize,
                ComfiError::InvalidRolloverProgress
            );
            inventory.ids.push(proposal.id);
            progress.unresolved_count = progress
                .unresolved_count
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
        }
        progress.next_unindexed = proposal.id + 1; // id < bound
    }
    Ok(())
}

#[test]
fn rebate_caps_the_widened_product_once() {
    for (rebate_rate, rebate_cap, operations, expected) in [
        (0, 100, 8, 0),
        (5, 0, 8, 0),
        (5, 40, 0, 0),
        (5, 41, 8, 40),
        (5, 40, 8, 40),
        (5, 39, 8, 39),
        (u64::MAX, u64::MAX, u64::MAX, u64::MAX),
        (1 << 63, 123, 2, 123),
    ] {
        let progress = RolloverProgress {
            rebate_rate,
            rebate_cap,
            ..Default::default()
        };
        assert_eq!(progress.capped_rebate(operations).unwrap(), expected);
    }
}
