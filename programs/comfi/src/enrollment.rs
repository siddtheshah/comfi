use crate::{ComfiError, GlobalConfig, Pool};
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount};

const ENROLLMENT_BUDGET_SEED: &[u8] = b"enrollment";

/// Preserve the original layout for creator recovery on unreconciled ledgers.
#[account]
#[derive(InitSpace)]
pub struct EnrollmentBudget {
    pub pool: Pubkey,
    pub vault: Pubkey,
    pub slots: u32,
    pub reward_usdc: u64,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct CancelEnrollment<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(has_one = creator, has_one = global)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut,
        constraint = creator_usdc.owner == creator.key() @ ComfiError::Unauthorized,
        constraint = creator_usdc.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub creator_usdc: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        close = creator,
        has_one = pool,
        seeds = [ENROLLMENT_BUDGET_SEED, pool.key().as_ref()],
        bump = budget.bump
    )]
    pub budget: Box<Account<'info, EnrollmentBudget>>,
    #[account(
        mut,
        address = budget.vault @ ComfiError::InvalidVault,
        constraint = budget_vault.owner == budget.key() @ ComfiError::InvalidVault,
        constraint = budget_vault.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub budget_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

pub fn cancel(ctx: Context<CancelEnrollment>) -> Result<()> {
    // The winning deadline stays pinned after handoff. Once the pool mirrors
    // closure ownership, the separate creator vault owes no member notice.
    let pool = &ctx.accounts.pool;
    if pool.is_closing {
        pool.ensure_unlocked()?;
    } else {
        pool.ensure_idle()?;
    }
    let pool_key = ctx.accounts.pool.key();
    let seeds: &[&[u8]] = &[
        ENROLLMENT_BUDGET_SEED,
        pool_key.as_ref(),
        &[ctx.accounts.budget.bump],
    ];
    let remaining_usdc = ctx.accounts.budget_vault.amount;
    if remaining_usdc > 0 {
        token::transfer(
            CpiContext::new_with_signer(
                token::ID,
                token::Transfer {
                    from: ctx.accounts.budget_vault.to_account_info(),
                    to: ctx.accounts.creator_usdc.to_account_info(),
                    authority: ctx.accounts.budget.to_account_info(),
                },
                &[seeds],
            ),
            remaining_usdc,
        )?;
    }
    token::close_account(CpiContext::new_with_signer(
        token::ID,
        token::CloseAccount {
            account: ctx.accounts.budget_vault.to_account_info(),
            destination: ctx.accounts.creator.to_account_info(),
            authority: ctx.accounts.budget.to_account_info(),
        },
        &[seeds],
    ))
}
