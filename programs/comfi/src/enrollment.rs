use crate::pool::{complete_invitation, record_join, validate_invitation, validate_join};
use crate::{AdmissionMode, ComfiError, GlobalConfig, JoinPoolArgs, Member, Pool, Proposal};
use anchor_lang::{prelude::*, system_program};
use anchor_spl::{
    associated_token::{self, AssociatedToken},
    token::{self, Mint, Token, TokenAccount},
};

pub const ENROLLMENT_BUDGET_SEED: &[u8] = b"enrollment";
pub const SPONSORED_ENROLLMENT_SEED: &[u8] = b"sponsored_enrollment";

/// Optional USDC reward budget for one-time sponsored member enrollment,
/// held in a dedicated PDA-owned USDC token account so pool member capital,
/// surplus, and closure refunds are never touched.
#[account]
#[derive(InitSpace)]
pub struct EnrollmentBudget {
    pub pool: Pubkey,
    pub vault: Pubkey,
    pub slots: u32,
    pub reward_usdc: u64,
    pub bump: u8,
}

/// One-time association binding a new member wallet to its sponsoring pool.
/// Prevents any wallet from claiming a sponsored enrollment USDC reward more
/// than once across the same pool or any other pool.
#[account]
#[derive(InitSpace)]
pub struct SponsoredEnrollment {
    pub user: Pubkey,
    pub sponsoring_pool: Pubkey,
    pub member: Pubkey,
    pub reward_usdc: u64,
    pub enrolled_at: i64,
    pub bump: u8,
}

pub(crate) fn compute_enrollment_budget_usdc(
    slots: u32,
    remaining_capacity: u32,
    reward_usdc: u64,
) -> Result<u64> {
    require!(
        slots > 0 && slots <= remaining_capacity && reward_usdc > 0,
        ComfiError::InvalidEnrollmentBudget
    );
    reward_usdc
        .checked_mul(u64::from(slots))
        .ok_or_else(|| error!(ComfiError::MathOverflow))
}

#[derive(Accounts)]
pub struct FundEnrollment<'info> {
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
        init,
        payer = creator,
        space = 8 + EnrollmentBudget::INIT_SPACE,
        seeds = [ENROLLMENT_BUDGET_SEED, pool.key().as_ref()],
        bump
    )]
    pub budget: Box<Account<'info, EnrollmentBudget>>,
    #[account(
        init,
        payer = creator,
        associated_token::mint = mint,
        associated_token::authority = budget
    )]
    pub budget_vault: Box<Account<'info, TokenAccount>>,
    #[account(address = global.usdc_mint @ ComfiError::WrongMint)]
    pub mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn fund(ctx: Context<FundEnrollment>, slots: u32, reward_usdc: u64) -> Result<()> {
    let pool = &ctx.accounts.pool;
    pool.ensure_idle()?;
    pool.ensure_not_closing()?;
    let remaining_capacity = pool.member_cap.saturating_sub(pool.member_count);
    let total_usdc = compute_enrollment_budget_usdc(slots, remaining_capacity, reward_usdc)?;

    ctx.accounts.budget.set_inner(EnrollmentBudget {
        pool: pool.key(),
        vault: ctx.accounts.budget_vault.key(),
        slots,
        reward_usdc,
        bump: ctx.bumps.budget,
    });
    token::transfer(
        CpiContext::new(
            token::ID,
            token::Transfer {
                from: ctx.accounts.creator_usdc.to_account_info(),
                to: ctx.accounts.budget_vault.to_account_info(),
                authority: ctx.accounts.creator.to_account_info(),
            },
        ),
        total_usdc,
    )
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

#[derive(Accounts)]
pub struct SponsoredJoinPool<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [b"global"], bump = global.bump)]
    pub global: Box<Account<'info, GlobalConfig>>,
    #[account(mut, has_one = global)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: The associated token program checks the canonical address, owner and mint.
    #[account(mut)]
    pub user_usdc: UncheckedAccount<'info>,
    #[account(mut, address = pool.vault @ ComfiError::InvalidVault,
        constraint = vault.mint == global.usdc_mint @ ComfiError::WrongMint)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [b"member", pool.key().as_ref(), user.key().as_ref()], bump)]
    pub member: SystemAccount<'info>,
    #[account(
        init,
        payer = user,
        space = 8 + SponsoredEnrollment::INIT_SPACE,
        seeds = [SPONSORED_ENROLLMENT_SEED, user.key().as_ref()],
        bump
    )]
    pub sponsored_enrollment: Box<Account<'info, SponsoredEnrollment>>,
    #[account(
        mut,
        has_one = pool,
        seeds = [ENROLLMENT_BUDGET_SEED, pool.key().as_ref()],
        bump = budget.bump
    )]
    pub budget: Box<Account<'info, EnrollmentBudget>>,
    #[account(
        mut,
        address = budget.vault @ ComfiError::InvalidVault,
        constraint = budget_vault.mint == global.usdc_mint @ ComfiError::WrongMint
    )]
    pub budget_vault: Box<Account<'info, TokenAccount>>,
    #[account(address = global.usdc_mint @ ComfiError::WrongMint)]
    pub mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    #[account(mut, has_one = pool)]
    pub proposal: Option<Box<Account<'info, Proposal>>>,
    #[account(mut, has_one = pool)]
    pub inviter: Option<Box<Account<'info, Member>>>,
}

pub(crate) fn create_member_account<'info>(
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

pub fn join(ctx: Context<SponsoredJoinPool>, args: JoinPoolArgs) -> Result<()> {
    let a = ctx.accounts;
    validate_join(&a.pool, &args)?;
    require!(
        a.budget.slots > 0 && a.budget_vault.amount >= a.budget.reward_usdc,
        ComfiError::EnrollmentExhausted
    );

    let user_info = a.user.to_account_info();
    let member = a.member.to_account_info();
    let pool = a.pool.key();
    let user = a.user.key();
    let invitation = match (a.pool.admission_mode, &mut a.proposal, &mut a.inviter) {
        (AdmissionMode::Open, None, None) => None,
        (AdmissionMode::InviteVouched, Some(proposal), Some(inviter)) => {
            Member::select(inviter, a.pool.current_cycle, true)?;
            let candidate = validate_invitation(&a.pool, proposal, inviter)?;
            require_keys_eq!(candidate, user, ComfiError::InvalidCandidate);
            Some((proposal, inviter))
        }
        _ => return err!(ComfiError::AdmissionGated),
    };

    // The joining member fronts SOL for their Member PDA, one-time SponsoredEnrollment
    // association PDA, and USDC ATA (if not yet created).
    create_member_account(user_info.clone(), member.clone(), pool, user, ctx.bumps.member)?;
    associated_token::create_idempotent(CpiContext::new(
        associated_token::ID,
        associated_token::Create {
            payer: user_info.clone(),
            associated_token: a.user_usdc.to_account_info(),
            authority: user_info.clone(),
            mint: a.mint.to_account_info(),
            system_program: a.system_program.to_account_info(),
            token_program: a.token_program.to_account_info(),
        },
    ))?;

    if args.initial_deposit > 0 {
        token::transfer(
            CpiContext::new(
                token::ID,
                token::Transfer {
                    from: a.user_usdc.to_account_info(),
                    to: a.vault.to_account_info(),
                    authority: user_info.clone(),
                },
            ),
            args.initial_deposit,
        )?;
    }

    let mut record = record_join(&mut a.pool, member.key(), user, ctx.bumps.member, args)?;
    if let Some((proposal, inviter)) = invitation {
        complete_invitation(proposal, inviter, &mut record)?;
    }
    a.pool.change_voter(&member, None, &record)?;
    record.try_serialize(&mut &mut member.try_borrow_mut_data()?[..])?;

    let reward_usdc = a.budget.reward_usdc;
    a.budget.slots -= 1;

    let budget_seeds: &[&[u8]] = &[ENROLLMENT_BUDGET_SEED, pool.as_ref(), &[a.budget.bump]];
    token::transfer(
        CpiContext::new_with_signer(
            token::ID,
            token::Transfer {
                from: a.budget_vault.to_account_info(),
                to: a.user_usdc.to_account_info(),
                authority: a.budget.to_account_info(),
            },
            &[budget_seeds],
        ),
        reward_usdc,
    )?;

    a.sponsored_enrollment.set_inner(SponsoredEnrollment {
        user,
        sponsoring_pool: pool,
        member: member.key(),
        reward_usdc,
        enrolled_at: Clock::get()?.unix_timestamp,
        bump: ctx.bumps.sponsored_enrollment,
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_usdc_enrollment_budget_and_rejects_invalid_or_overflowing_inputs() {
        assert_eq!(compute_enrollment_budget_usdc(3, 5, 500_000).unwrap(), 1_500_000);
        assert_eq!(
            compute_enrollment_budget_usdc(0, 5, 500_000).unwrap_err(),
            ComfiError::InvalidEnrollmentBudget.into()
        );
        assert_eq!(
            compute_enrollment_budget_usdc(6, 5, 500_000).unwrap_err(),
            ComfiError::InvalidEnrollmentBudget.into()
        );
        assert_eq!(
            compute_enrollment_budget_usdc(2, 5, 0).unwrap_err(),
            ComfiError::InvalidEnrollmentBudget.into()
        );
        assert_eq!(
            compute_enrollment_budget_usdc(2, 5, u64::MAX).unwrap_err(),
            ComfiError::MathOverflow.into()
        );
    }
}
