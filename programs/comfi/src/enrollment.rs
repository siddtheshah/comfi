use crate::pool::{complete_invitation, record_join, validate_invitation, validate_join};
use crate::{AdmissionMode, ComfiError, GlobalConfig, JoinPoolArgs, Member, Pool, Proposal};
use anchor_lang::{prelude::*, system_program};
use anchor_spl::{
    associated_token::{self, AssociatedToken},
    token::{self, Mint, Token, TokenAccount},
};

/// Optional SOL budget, independent of pool USDC and routine action allowances.
#[account]
#[derive(InitSpace)]
pub struct EnrollmentBudget {
    pub payer: Pubkey,
    pub slots: u32,
    pub max_lamports: u64,
    pub fee_lamports: u64,
}

#[derive(Accounts)]
pub struct FundEnrollment<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(has_one = creator)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(init, payer = creator, space = 8 + EnrollmentBudget::INIT_SPACE,
        seeds = [b"enrollment", pool.key().as_ref()], bump)]
    pub budget: Account<'info, EnrollmentBudget>,
    pub system_program: Program<'info, System>,
}

pub fn fund(
    ctx: Context<FundEnrollment>,
    payer: Pubkey,
    slots: u32,
    max_lamports: u64,
    fee_lamports: u64,
) -> Result<()> {
    let pool = &ctx.accounts.pool;
    pool.ensure_not_closing()?;
    require!(
        payer != Pubkey::default()
            && slots > 0
            && slots <= pool.member_cap.saturating_sub(pool.member_count)
            && fee_lamports < max_lamports,
        ComfiError::InvalidEnrollmentBudget
    );
    let amount = max_lamports
        .checked_mul(u64::from(slots))
        .ok_or(ComfiError::MathOverflow)?;
    ctx.accounts.budget.set_inner(EnrollmentBudget {
        payer,
        slots,
        max_lamports,
        fee_lamports,
    });
    system_program::transfer(
        CpiContext::new(
            system_program::ID,
            system_program::Transfer {
                from: ctx.accounts.creator.to_account_info(),
                to: ctx.accounts.budget.to_account_info(),
            },
        ),
        amount,
    )
}

#[derive(Accounts)]
pub struct CancelEnrollment<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(has_one = creator)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, close = creator, seeds = [b"enrollment", pool.key().as_ref()], bump)]
    pub budget: Account<'info, EnrollmentBudget>,
}

#[derive(Accounts)]
pub struct SponsoredJoinPool<'info> {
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
    #[account(mut, constraint = payer.key() != user.key() @ ComfiError::Unauthorized)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [b"enrollment", pool.key().as_ref()], bump,
        has_one = payer @ ComfiError::Unauthorized)]
    pub budget: Account<'info, EnrollmentBudget>,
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
    require!(a.budget.slots > 0, ComfiError::EnrollmentExhausted);

    // Measure only creation CPIs. A prefunded PDA or existing ATA costs less.
    let payer = a.payer.to_account_info();
    let before = payer.lamports();
    let member = a.member.to_account_info();
    let pool = a.pool.key();
    let user = a.user.key();
    let invitation = match (a.pool.admission_mode, &mut a.proposal, &mut a.inviter) {
        (AdmissionMode::Open, None, None) => None,
        (AdmissionMode::InviteVouched, Some(proposal), Some(inviter)) => {
            let candidate = validate_invitation(&a.pool, proposal, inviter)?;
            require_keys_eq!(candidate, user, ComfiError::InvalidCandidate);
            Some((proposal, inviter))
        }
        _ => return err!(ComfiError::AdmissionGated),
    };
    create_member_account(payer.clone(), member.clone(), pool, user, ctx.bumps.member)?;
    associated_token::create_idempotent(CpiContext::new(
        associated_token::ID,
        associated_token::Create {
            payer: payer.clone(),
            associated_token: a.user_usdc.to_account_info(),
            authority: a.user.to_account_info(),
            mint: a.mint.to_account_info(),
            system_program: a.system_program.to_account_info(),
            token_program: a.token_program.to_account_info(),
        },
    ))?;

    // Network fees are deducted before execution. Only the agreed fixed
    // allowance is covered, regardless of priority fees or extra instructions.
    let cost = before
        .checked_sub(payer.lamports())
        .and_then(|rent| rent.checked_add(a.budget.fee_lamports))
        .ok_or(ComfiError::MathOverflow)?;
    require!(
        cost <= a.budget.max_lamports,
        ComfiError::EnrollmentCostExceeded
    );
    if args.initial_deposit > 0 {
        token::transfer(
            CpiContext::new(
                token::ID,
                token::Transfer {
                    from: a.user_usdc.to_account_info(),
                    to: a.vault.to_account_info(),
                    authority: a.user.to_account_info(),
                },
            ),
            args.initial_deposit,
        )?;
    }
    let mut record = record_join(&mut a.pool, member.key(), user, ctx.bumps.member, args)?;
    if let Some((proposal, inviter)) = invitation {
        complete_invitation(proposal, inviter, &mut record)?;
    }
    record.try_serialize(&mut &mut member.try_borrow_mut_data()?[..])?;
    a.budget.slots -= 1;
    a.budget.sub_lamports(cost)?;
    a.payer.add_lamports(cost)?;
    Ok(())
}
