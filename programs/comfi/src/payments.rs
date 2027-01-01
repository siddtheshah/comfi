//! A liability is payable from acceptance onward, independently of the
//! proposal disposition cursor, member eligibility and pool lifecycle.
use crate::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

#[derive(Accounts)]
pub struct SettleWithdrawal<'info> {
    #[account(mut, seeds = [b"pool".as_ref(), &pool.id.to_le_bytes()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool, seeds = [Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, Control>>,
    #[account(mut, has_one = pool, seeds = [RolloverProgress::SEED, pool.key().as_ref()], bump)]
    pub progress: Box<Account<'info, RolloverProgress>>,
    #[account(mut, has_one = pool, seeds = [Budget::SEED, pool.key().as_ref(), &budget.transition.to_le_bytes()], bump = budget.bump)]
    pub budget: Box<Account<'info, Budget>>,
    #[account(mut, has_one = pool, has_one = request @ ComfiError::InvalidWithdrawalAccount,
        has_one = mint @ ComfiError::InvalidWithdrawalAccount, has_one = destination @ ComfiError::RecipientMismatch,
        seeds = [Liability::SEED, pool.key().as_ref(), &liability.index.to_le_bytes()], bump = liability.bump)]
    pub liability: Box<Account<'info, Liability>>,
    #[account(mut, has_one = pool, seeds = [b"request", pool.key().as_ref(), &request.id.to_le_bytes()], bump = request.bump)]
    pub request: Box<Account<'info, WithdrawalRequest>>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(mut, address = pool.vault @ ComfiError::InvalidVault, token::mint = mint, token::authority = pool)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = mint, constraint = destination.key() != pool.vault @ ComfiError::RecipientMismatch)]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub cranker: Signer<'info>,
}

pub(crate) fn settle(ctx: Context<SettleWithdrawal>) -> Result<()> {
    let a = ctx.accounts;
    require!(
        a.vault.amount >= a.pool.withdrawal_reserve,
        ComfiError::WithdrawalReserveProtected
    );
    a.liability.record(
        &mut a.request,
        &mut a.budget,
        &mut a.pool,
        &mut a.control,
        &mut a.progress,
    )?;
    // Anchor persists the journal only on success. Propagate any SPL error
    // so a frozen destination leaves every reserve and receipt untouched.
    transfer_from_pool_vault(
        &a.token_program,
        &a.vault,
        &a.destination,
        &a.pool,
        a.liability.amount,
    )
}

impl Liability {
    fn record(
        &mut self,
        r: &mut WithdrawalRequest,
        b: &mut Budget,
        pool: &mut Pool,
        c: &mut Control,
        p: &mut RolloverProgress,
    ) -> Result<()> {
        require!(
            self.schema == 1
                && b.schema == 1
                && c.schema == 1
                && !self.paid
                && self.amount > 0
                && self.amount == r.amount
                && self.destination == r.recipient
                && self.beneficiary == r.requester
                && r.requires_proposal
                && r.status == WithdrawalStatus::Outstanding
                && r.liability_index == Some(self.index)
                && r.last_due_cycle == Some(b.cycle)
                && self.transition == b.transition
                && b.transition > 0
                && b.transition <= c.transition
                && b.decision == BudgetDecision::Accepted
                && b.scanned == b.expected
                && (b.first..b.end).contains(&self.index)
                && b.end <= c.liability_tail
                && b.end.checked_sub(b.first) == Some(b.distinct),
            ComfiError::InvalidWithdrawalAccount
        );
        require!(
            b.paid.checked_add(b.reserved).map(u128::from) == Some(b.requested)
                && u128::from(b.reserved) <= c.outstanding
                && c.reserves_match(pool),
            ComfiError::WithdrawalReserveProtected
        );
        let remaining = b
            .reserved
            .checked_sub(self.amount)
            .ok_or(ComfiError::WithdrawalReserveProtected)?;
        let paid = b
            .paid
            .checked_add(self.amount)
            .ok_or(ComfiError::MathOverflow)?;
        let batch = c.batch.checked_add(1).ok_or(ComfiError::MathOverflow)?;
        // Earlier budgets have independent receipts. Never count their
        // payments toward the current attempt's gross commitments.
        let current = p.active && b.transition == c.transition;
        if current {
            require!(
                p.ending_cycle == b.cycle
                    && p.execution_transition == c.transition
                    && p.withdrawals_funded == Some(true)
                    && u128::from(p.withdrawal_reserve) == b.requested
                    && p.paid_amount == b.paid
                    && p.outstanding_amount == b.reserved
                    && p.paid_requests.checked_add(p.outstanding_requests) == Some(b.distinct)
                    && p.outstanding_requests > 0
                    && (p.outstanding_requests == 1) == (remaining == 0),
                ComfiError::InvalidRolloverProgress
            );
        }
        release(pool, c, p, self.amount)?;
        c.record_audited_payment(self)?;
        c.outstanding -= u128::from(self.amount);
        c.batch = batch;
        b.reserved = remaining;
        b.paid = paid;
        if current {
            p.outstanding_amount = remaining;
            p.paid_amount = paid;
            p.paid_requests += 1;
            p.outstanding_requests -= 1;
        }
        self.paid = true;
        r.status = WithdrawalStatus::Spent;
        Ok(())
    }
}

/// Both kinds of payments reduce gross capital and the combined reserve
/// together, including in a later rollover's partially staged successor.
fn release(pool: &mut Pool, c: &Control, p: &mut RolloverProgress, amount: u64) -> Result<()> {
    require!(
        pool.total_conferred_capital >= pool.withdrawal_reserve,
        ComfiError::WithdrawalReserveProtected
    );
    if !p.staged_pool.is_empty() {
        require!(
            p.active && c.staged_version == c.transition && p.staged_pool.len() == Pool::SPACE,
            ComfiError::InvalidRolloverProgress
        );
        // Leave the fixed-offset closure and configuration extensions intact.
        let bytes = &mut p.staged_pool[..Pool::BASE_SPACE];
        let mut staged = Pool::try_deserialize(&mut &bytes[..])?;
        require!(
            staged.id == pool.id
                && staged.vault == pool.vault
                && staged.global == pool.global
                && staged.bump == pool.bump
                && staged.withdrawal_reserve == pool.withdrawal_reserve
                && staged.total_conferred_capital >= staged.withdrawal_reserve,
            ComfiError::InvalidRolloverProgress
        );
        staged.withdrawal_reserve -= amount;
        staged.total_conferred_capital -= amount;
        staged.try_serialize(&mut &mut bytes[..])?;
    }
    pool.total_conferred_capital -= amount;
    pool.withdrawal_reserve -= amount;
    Ok(())
}

#[account]
#[derive(InitSpace)]
pub struct Rebate {
    pub pool: Pubkey,
    pub transition: u64,
    pub cycle: u64,
    pub cranker: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub paid: bool,
}

impl Rebate {
    pub const SEED: &'static [u8] = b"rebate";

    pub(crate) fn create<'info>(
        &self,
        payer: &Signer<'info>,
        info: &AccountInfo<'info>,
    ) -> Result<()> {
        let seeds = &[
            Self::SEED,
            self.pool.as_ref(),
            &self.transition.to_le_bytes(),
        ];
        let (address, bump) = Pubkey::find_program_address(seeds, &crate::ID);
        require!(
            info.key() == address && info.is_writable && info.data_is_empty(),
            ComfiError::InvalidWithdrawalAccount
        );
        governance::allocate(
            payer,
            info,
            &[seeds[0], seeds[1], seeds[2], &[bump]],
            8 + Self::INIT_SPACE,
        )?;
        self.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])
    }

    fn record(
        &mut self,
        pool: &mut Pool,
        c: &mut Control,
        p: &mut RolloverProgress,
        owner: Pubkey,
        balance: u64,
    ) -> Result<()> {
        require_keys_eq!(owner, self.cranker, ComfiError::RecipientMismatch);
        require!(
            !self.paid
                && self.amount > 0
                && self.transition > 0
                && self.transition <= c.transition
                && self.cycle < pool.current_cycle
                && self.pool == p.pool
                && self.pool == c.pool
                && c.schema == 1,
            ComfiError::InvalidWithdrawalAccount
        );
        require!(
            c.reserves_match(pool)
                && balance >= pool.withdrawal_reserve
                && u128::from(self.amount) <= c.rebate_reserve,
            ComfiError::WithdrawalReserveProtected
        );
        let batch = c.batch.checked_add(1).ok_or(ComfiError::MathOverflow)?;
        release(pool, c, p, self.amount)?;
        if self.transition <= c.audited_transition {
            c.audited_rebates = c.audited_rebates.checked_sub(self.amount)
                .ok_or(ComfiError::WithdrawalReserveProtected)?;
        }
        c.rebate_reserve -= u128::from(self.amount);
        c.batch = batch;
        if p.last_completed_cycle == Some(self.cycle) {
            p.last_rebate_paid = self.amount;
        }
        self.paid = true;
        Ok(())
    }
}

#[derive(Accounts)]
pub struct CollectRebate<'info> {
    #[account(mut, seeds = [b"pool".as_ref(), &pool.id.to_le_bytes()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool, seeds = [Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, Control>>,
    #[account(mut, has_one = pool, seeds = [RolloverProgress::SEED, pool.key().as_ref()], bump)]
    pub progress: Box<Account<'info, RolloverProgress>>,
    #[account(mut, has_one = pool, has_one = mint,
        seeds = [Rebate::SEED, pool.key().as_ref(), &rebate.transition.to_le_bytes()], bump)]
    pub rebate: Box<Account<'info, Rebate>>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(mut, address = pool.vault @ ComfiError::InvalidVault, token::mint = mint, token::authority = pool)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = mint, constraint = destination.key() != pool.vault @ ComfiError::RecipientMismatch)]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

pub(crate) fn collect(ctx: Context<CollectRebate>) -> Result<()> {
    let a = ctx.accounts;
    a.rebate.record(
        &mut a.pool,
        &mut a.control,
        &mut a.progress,
        a.destination.owner,
        a.vault.amount,
    )?;
    transfer_from_pool_vault(
        &a.token_program,
        &a.vault,
        &a.destination,
        &a.pool,
        a.rebate.amount,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Claim {
        pool: Pool,
        c: Control,
        p: RolloverProgress,
        b: Budget,
        l: Liability,
        r: WithdrawalRequest,
    }

    impl Claim {
        fn new() -> Result<Self> {
            let mut pool = Pool::try_deserialize_unchecked(&mut &[0; Pool::SPACE][..])?;
            pool.total_conferred_capital = 100;
            pool.withdrawal_reserve = 40;
            pool.cumulative_benefit_per_member = 77;
            let c = Control {
                schema: 1,
                transition: 2,
                staged_version: 2,
                liability_tail: 4,
                outstanding: 40,
                owner: TransitionOwner::Rollover,
                benefits: 77,
                ..Default::default()
            };
            let mut p = RolloverProgress {
                active: true,
                ending_cycle: 9,
                execution_transition: 2,
                withdrawals_funded: Some(true),
                withdrawal_reserve: 30,
                outstanding_amount: 30,
                outstanding_requests: 2,
                staged_pool: vec![42; Pool::SPACE],
                ..Default::default()
            };
            let mut staged = pool.clone();
            staged.total_conferred_capital += 5;
            staged.try_serialize(&mut &mut p.staged_pool[..Pool::BASE_SPACE])?;
            let b = Budget {
                schema: 1,
                transition: 2,
                cycle: 9,
                expected: 2,
                scanned: 2,
                first: 2,
                end: 4,
                distinct: 2,
                requested: 30,
                reserved: 30,
                decision: BudgetDecision::Accepted,
                ..Default::default()
            };
            let mut l = Liability::try_deserialize_unchecked(&mut &[0; Liability::SPACE][..])?;
            l.schema = 1;
            l.transition = 2;
            l.index = 3;
            l.amount = 20;
            let mut r = WithdrawalRequest::try_deserialize_unchecked(
                &mut &[0; WithdrawalRequest::SPACE][..],
            )?;
            r.requires_proposal = true;
            r.status = WithdrawalStatus::Outstanding;
            r.last_due_cycle = Some(9);
            r.liability_index = Some(3);
            r.amount = 20;
            Ok(Self {
                pool,
                c,
                p,
                b,
                l,
                r,
            })
        }

        fn record(&mut self) -> Result<()> {
            self.l.record(
                &mut self.r,
                &mut self.b,
                &mut self.pool,
                &mut self.c,
                &mut self.p,
            )
        }
    }

    #[test]
    fn rebate_and_withdrawal_can_settle_in_either_order_during_a_later_rollover() -> Result<()> {
        for first in [false, true] {
            let mut x = Claim::new()?;
            x.pool.current_cycle = 9;
            x.c.outstanding = 30;
            x.c.rebate_reserve = 10;
            x.p.last_completed_cycle = Some(8);
            x.p.pending_operations = 3;
            let owner = Pubkey::new_unique();
            let mut r = Rebate {
                pool: x.c.pool,
                transition: 1,
                cycle: 8,
                cranker: owner,
                mint: Pubkey::new_unique(),
                amount: 10,
                paid: false,
            };
            if !first {
                x.record()?;
            }
            assert_eq!(
                r.record(&mut x.pool, &mut x.c, &mut x.p, Pubkey::new_unique(), 100)
                    .unwrap_err(),
                ComfiError::RecipientMismatch.into()
            );
            assert_eq!(
                r.record(&mut x.pool, &mut x.c, &mut x.p, owner, 19)
                    .unwrap_err(),
                ComfiError::WithdrawalReserveProtected.into()
            );
            assert!(!r.paid && x.c.rebate_reserve == 10 && x.p.last_rebate_paid == 0);
            r.record(&mut x.pool, &mut x.c, &mut x.p, owner, 100)?;
            if first {
                x.record()?;
            }
            assert_eq!(
                r.record(&mut x.pool, &mut x.c, &mut x.p, owner, 100)
                    .unwrap_err(),
                ComfiError::InvalidWithdrawalAccount.into()
            );
            assert_eq!(
                (
                    x.c.rebate_reserve,
                    x.c.outstanding,
                    x.pool.withdrawal_reserve
                ),
                (0, 10, 10)
            );
            assert_eq!(
                (x.p.pending_operations, x.p.last_rebate_paid, x.c.benefits),
                (3, 10, 77)
            );
            let staged = Pool::try_deserialize(&mut &x.p.staged_pool[..])?;
            assert_eq!(
                (staged.total_conferred_capital, staged.withdrawal_reserve),
                (75, 10)
            );
            // Simulate recovery by dropping the working image and sealing the root.
            x.pool.enter_closure();
            x.pool.snapshot_closure_vault(70);
            assert_eq!(
                (
                    x.pool.closing_vault_basis,
                    x.pool.closing_conferred_pool_capital
                ),
                (60, 60)
            );
        }
        Ok(())
    }

    #[test]
    fn recovery_at_budget_results_preserves_accepted_payments_and_earned_rebates() -> Result<()> {
        for pay_first in [false, true] {
            let mut x = Claim::new()?;
            x.pool.current_cycle = 9;
            x.pool.scanning_withdrawals = true;
            x.pool.ballot.winning_deadline = 100;
            x.c.outstanding = 30;
            x.c.rebate_reserve = 10;
            x.c.ending_cycle = 9;
            x.c.phase = RolloverPhase::BudgetResults;
            x.p.phase = x.c.phase;
            x.p.last_completed_cycle = Some(8);
            let mut checkpoint = Checkpoint {
                owner: x.c.owner,
                phase: x.c.phase,
                transition: 2,
                cycle: 9,
                batch: 0,
            };
            let mut vault = 100;
            if pay_first {
                x.record()?;
                vault -= 20;
                assert_eq!(
                    x.c.recover(&mut x.pool, Some(&mut x.p), checkpoint, 14500).unwrap_err(),
                    ComfiError::InvalidRolloverProgress.into()
                );
                checkpoint.batch = x.c.batch;
            }
            x.c.recover(&mut x.pool, Some(&mut x.p), checkpoint, 14500)?;
            x.pool.snapshot_closure_vault(vault);
            assert_eq!(x.pool.closing_vault_basis, 60);
            if !pay_first {
                x.record()?;
                vault -= 20;
            }
            let mut rebate = Rebate {
                pool: x.c.pool,
                transition: 1,
                cycle: 8,
                cranker: Pubkey::new_unique(),
                mint: Pubkey::new_unique(),
                amount: 10,
                paid: false,
            };
            rebate.record(&mut x.pool, &mut x.c, &mut x.p, rebate.cranker, vault)?;
            vault -= 10;
            assert_eq!(x.b.paid + x.b.reserved, 30);
            assert_eq!((x.c.outstanding, x.c.rebate_reserve), (10, 0));
            assert_eq!(vault - x.pool.withdrawal_reserve, x.pool.closing_vault_basis);
            assert_eq!(x.pool.closing_conferred_pool_capital, 60);
            assert_eq!((x.c.benefits, x.pool.cumulative_benefit_per_member), (77, 77));
            assert_eq!(x.record().unwrap_err(), ComfiError::InvalidWithdrawalAccount.into());
        }
        Ok(())
    }

    #[test]
    fn payment_survives_staging_without_another_charge() -> Result<()> {
        let mut x = Claim::new()?;
        x.record()?;
        assert_eq!(
            (x.b.paid, x.b.reserved, x.c.outstanding, x.c.batch),
            (20, 10, 20, 1)
        );
        assert_eq!((x.p.paid_requests, x.p.outstanding_requests), (1, 1));
        assert_eq!(
            x.p.paid_amount + x.p.outstanding_amount,
            x.p.withdrawal_reserve
        );
        assert_eq!(
            (x.pool.total_conferred_capital, x.pool.withdrawal_reserve),
            (80, 20)
        );
        let staged = Pool::try_deserialize(&mut &x.p.staged_pool[..])?;
        assert_eq!(
            (staged.total_conferred_capital, staged.withdrawal_reserve),
            (85, 20)
        );
        assert!(x.p.staged_pool[Pool::BASE_SPACE..].iter().all(|v| *v == 42));
        assert_eq!(
            (
                x.pool.cumulative_benefit_per_member,
                staged.cumulative_benefit_per_member,
                x.c.benefits
            ),
            (77, 77, 77)
        );
        assert!(x.l.paid && x.r.status == WithdrawalStatus::Spent);
        assert_eq!(x.record(), err!(ComfiError::InvalidWithdrawalAccount));
        assert_eq!((x.b.paid, x.c.batch), (20, 1));
        Ok(())
    }

    #[test]
    fn prior_claim_preserves_new_cycle_and_sealed_refund_basis() -> Result<()> {
        for owner in [
            TransitionOwner::Open,
            TransitionOwner::Closure,
            TransitionOwner::Rollover,
        ] {
            let mut x = Claim::new()?;
            x.c.owner = owner;
            x.pool.is_closing = owner == TransitionOwner::Closure;
            x.pool.closing_vault_basis = 60;
            x.p.active = owner == TransitionOwner::Rollover;
            if x.p.active {
                x.c.transition += 1;
                x.c.staged_version += 1;
                x.p.execution_transition += 1;
            } else {
                x.p.staged_pool.clear();
                x.c.staged_version = 0;
            }
            x.record()?;
            assert_eq!((x.p.paid_amount, x.p.outstanding_amount), (0, 30));
            assert_eq!(x.b.paid + x.b.reserved, 30);
            assert_eq!(
                x.pool.total_conferred_capital - x.pool.withdrawal_reserve,
                x.pool.closing_vault_basis
            );
        }
        Ok(())
    }

    #[test]
    fn rejected_claims_leave_journal_untouched() -> Result<()> {
        for case in 0..11 {
            let mut x = Claim::new()?;
            match case {
                0 => x.b.decision = BudgetDecision::Staging,
                1 => x.b.decision = BudgetDecision::Shortfall,
                2 => x.r.amount += 1,
                3 => x.r.recipient = Pubkey::new_unique(),
                4 => x.r.liability_index = None,
                5 => x.l.transition += 1,
                6 => x.l.paid = true,
                7 => x.b.requested += 1,
                8 => x.c.outstanding -= 1,
                9 => x.p.outstanding_amount -= 1,
                _ => x.c.batch = u64::MAX,
            }
            assert_eq!(
                x.record(),
                match case {
                    7 | 8 => err!(ComfiError::WithdrawalReserveProtected),
                    9 => err!(ComfiError::InvalidRolloverProgress),
                    10 => err!(ComfiError::MathOverflow),
                    _ => err!(ComfiError::InvalidWithdrawalAccount),
                }
            );
            assert_eq!(
                (x.b.paid, x.b.reserved, x.pool.withdrawal_reserve),
                (0, 30, 40)
            );
        }
        Ok(())
    }
}
