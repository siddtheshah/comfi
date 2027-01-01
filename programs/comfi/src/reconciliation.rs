//! A sealed pool has immutable request and transition bounds. Check each
//! canonical budget (including absent ones), its indexed receipts, and the
//! corresponding earned rebate before retiring remaining request authority.
//! No inventory, proposal, provider or token destination is needed.
use crate::*;
use anchor_spl::token::TokenAccount;

#[derive(Accounts)]
pub struct ReconcileClosure<'info> {
    #[account(mut, has_one = vault, seeds = [b"pool".as_ref(), &pool.id.to_le_bytes()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool, seeds = [Control::SEED, pool.key().as_ref()], bump = control.bump)]
    pub control: Box<Account<'info, Control>>,
    #[account(token::authority = pool)]
    pub vault: Box<Account<'info, TokenAccount>>,
}

fn canonical(info: &AccountInfo, seed: &[u8], pool: Pubkey, id: u64) -> Result<u8> {
    let (key, bump) =
        Pubkey::find_program_address(&[seed, pool.as_ref(), &id.to_le_bytes()], &crate::ID);
    require_keys_eq!(info.key(), key, ComfiError::InvalidWithdrawalAccount);
    Ok(bump)
}

fn optional_record<T: AccountDeserialize>(info: &AccountInfo) -> Result<Option<T>> {
    if info.data_is_empty() {
        require_keys_eq!(
            *info.owner,
            anchor_lang::system_program::ID,
            ComfiError::InvalidWithdrawalAccount
        );
        return Ok(None);
    }
    require_keys_eq!(*info.owner, crate::ID, ComfiError::InvalidWithdrawalAccount);
    Ok(Some(T::try_deserialize(&mut &info.try_borrow_data()?[..])?))
}

pub(crate) fn reconcile<'info>(
    ctx: Context<'info, ReconcileClosure<'info>>,
    batch: u64,
) -> Result<()> {
    let a = ctx.accounts;
    let c = &mut a.control;
    let pool = &mut a.pool;
    pool.ensure_unlocked()?;
    require!(
        pool.is_closing && c.owner == TransitionOwner::Closure,
        ComfiError::PoolNotClosing
    );
    require!(
        c.schema == 1 && c.batch == batch && !c.journal_verified,
        ComfiError::InvalidRolloverProgress
    );
    require!(
        c.reserves_match(pool),
        ComfiError::WithdrawalReserveProtected
    );
    if c.audited_transition < c.transition {
        c.audit_transition(pool, a.vault.mint, ctx.remaining_accounts)?;
    } else {
        require!(
            ctx.remaining_accounts.len() <= 8
                && (!ctx.remaining_accounts.is_empty() || c.request_cursor == pool.next_request_id),
            ComfiError::InvalidWithdrawalAccount
        );
        for info in ctx.remaining_accounts {
            require!(
                c.request_cursor < pool.next_request_id,
                ComfiError::InvalidWithdrawalAccount
            );
            let bump = canonical(info, b"request", c.pool, c.request_cursor)?;
            let mut r = Account::<WithdrawalRequest>::try_from(info)?;
            require!(
                info.is_writable && r.bump == bump && r.pool == c.pool && r.id == c.request_cursor,
                ComfiError::InvalidWithdrawalAccount
            );
            c.audit_request(&mut r)?;
            r.exit(&crate::ID)?;
            c.request_cursor += 1;
        }
    }
    c.batch = batch.checked_add(1).ok_or(ComfiError::MathOverflow)?;
    if c.audited_transition == c.transition && c.request_cursor == pool.next_request_id {
        c.journal_verified = true;
        pool.pending_approvals = 0;
        c.require_journal(pool)?;
    }
    Ok(())
}

fn retire(request: &mut WithdrawalRequest) {
    request.status = WithdrawalStatus::PaymentFailed;
    request.failure = Some(WithdrawalFailure::PoolClosed);
    request.liability_index = None;
    request.retry_proposal = None;
    request.next_payment = None;
}

impl Control {
    // Each accepted entry was checked against a distinct, in-range request
    // and its reverse link. Count Spent and Outstanding together so payment
    // ordering cannot change this bijection. Pre-journal spends have no link.
    fn audit_request(&mut self, r: &mut WithdrawalRequest) -> Result<()> {
        if let Some(index) = r.liability_index {
            require!(
                index < self.liability_tail
                    && matches!(
                        r.status,
                        WithdrawalStatus::Spent | WithdrawalStatus::Outstanding
                    ),
                ComfiError::InvalidWithdrawalAccount
            );
            self.unmatched_receipts = self
                .unmatched_receipts
                .checked_sub(1)
                .ok_or(ComfiError::InvalidWithdrawalAccount)?;
        } else {
            require!(
                r.status != WithdrawalStatus::Outstanding,
                ComfiError::InvalidWithdrawalAccount
            );
        }
        // Includes delayed legacy approvals, requests never scanned, and
        // successors materialized before sealing. Preserve failure history.
        if r.status == WithdrawalStatus::Pending && r.requires_proposal {
            retire(r);
        }
        if r.status != WithdrawalStatus::Spent && r.status != WithdrawalStatus::Outstanding {
            r.retry_proposal = None;
            r.next_payment = None;
        }
        Ok(())
    }

    pub(crate) fn require_journal(&self, pool: &Pool) -> Result<()> {
        require!(
            self.schema == 1
                && self.owner == TransitionOwner::Closure
                && self.journal_verified
                && self.audited_transition == self.transition
                && self.request_cursor == pool.next_request_id
                && self.liability_cursor == self.liability_tail
                && self.unmatched_receipts == 0
                && pool.pending_approvals == 0,
            ComfiError::ClosureJournalIncomplete
        );
        require!(
            self.reserves_match(pool)
                && u128::from(self.audited_outstanding) == self.outstanding
                && u128::from(self.audited_rebates) == self.rebate_reserve,
            ComfiError::WithdrawalReserveProtected
        );
        Ok(())
    }

    // A concurrent payment updates precisely the prefix already inspected.
    // Later entries will be read in their new state when their cursor arrives.
    pub(crate) fn record_audited_payment(&mut self, l: &Liability) -> Result<()> {
        if l.index < self.liability_cursor {
            self.audited_outstanding = self
                .audited_outstanding
                .checked_sub(l.amount)
                .ok_or(ComfiError::WithdrawalReserveProtected)?;
            if l.transition > self.audited_transition {
                self.range_paid = self
                    .range_paid
                    .checked_add(l.amount)
                    .ok_or(ComfiError::MathOverflow)?;
            }
        }
        Ok(())
    }

    #[inline(never)]
    fn audit_transition<'info>(
        &mut self,
        pool: &Pool,
        mint: Pubkey,
        accounts: &'info [AccountInfo<'info>],
    ) -> Result<()> {
        let [budget, rebate, entries @ ..] = accounts else {
            return err!(ComfiError::InvalidWithdrawalAccount);
        };
        let id = self.audited_transition + 1;
        let bump = canonical(budget, Budget::SEED, self.pool, id)?;
        canonical(rebate, Rebate::SEED, self.pool, id)?;
        if let Some(b) = optional_record::<Budget>(budget)? {
            let staging = b.decision == BudgetDecision::Staging;
            require!(
                b.bump == bump
                    && b.pool == self.pool
                    && b.schema == 1
                    && b.transition == id
                    && b.expected > 0
                    && b.scanned <= b.expected
                    && b.distinct <= b.scanned
                    && b.end.checked_sub(b.first) == Some(b.distinct)
                    && (b.first..=b.end).contains(&self.liability_cursor)
                    && (self.range_amount != 0 || self.liability_cursor == b.first)
                    && if staging {
                        id == self.transition
                            && b.cycle == pool.current_cycle
                            && b.first == self.liability_tail
                    } else {
                        b.scanned == b.expected && b.end <= self.liability_tail
                    },
                ComfiError::InvalidWithdrawalAccount
            );
            require!(
                entries.len() <= 8
                    && entries.len() % 2 == 0
                    && (!entries.is_empty() || self.liability_cursor == b.end),
                ComfiError::InvalidWithdrawalAccount
            );
            for pair in entries.chunks_exact(2) {
                self.audit_entry(&b, pool.next_request_id, mint, &pair[0], &pair[1])?;
            }
            if self.liability_cursor < b.end {
                return Ok(());
            }
            self.finish_range(&b)?;
            // Interrupted staging allocated receipts outside the decided tail.
            // Seal the retired range as historical evidence only.
            if staging {
                self.liability_tail = b.end;
            }
        } else {
            require!(
                entries.is_empty() && self.range_amount == 0,
                ComfiError::InvalidWithdrawalAccount
            );
        }
        if let Some(r) = optional_record::<Rebate>(rebate)? {
            require!(
                r.pool == self.pool
                    && r.transition == id
                    && r.cycle < pool.current_cycle
                    && r.amount > 0
                    && r.mint == mint,
                ComfiError::InvalidWithdrawalAccount
            );
            if !r.paid {
                self.audited_rebates = self
                    .audited_rebates
                    .checked_add(r.amount)
                    .ok_or(ComfiError::MathOverflow)?;
            }
        }
        self.audited_transition = id;
        Ok(())
    }

    fn finish_range(&mut self, b: &Budget) -> Result<()> {
        require!(
            self.range_amount == b.requested
                && self.range_paid == b.paid
                && if b.decision == BudgetDecision::Accepted {
                    b.paid.checked_add(b.reserved).map(u128::from) == Some(b.requested)
                } else {
                    b.paid == 0 && b.reserved == 0
                },
            ComfiError::WithdrawalReserveProtected
        );
        self.range_paid = 0;
        self.range_amount = 0;
        Ok(())
    }

    #[inline(never)]
    fn audit_entry<'info, 'req>(
        &mut self,
        b: &Budget,
        request_bound: u64,
        mint: Pubkey,
        info: &'info AccountInfo<'info>,
        request: &'req AccountInfo<'req>,
    ) -> Result<()> {
        let bump = canonical(info, Liability::SEED, self.pool, self.liability_cursor)?;
        let l = Account::<Liability>::try_from(info)?;
        let mut r = Account::<WithdrawalRequest>::try_from(request)?;
        require!(
            self.liability_cursor < b.end
                && l.index == self.liability_cursor
                && l.bump == bump
                && l.schema == 1
                && l.pool == self.pool
                && l.transition == b.transition
                && l.amount > 0
                && l.charge == l.amount
                && l.mint == mint
                && l.request == request.key()
                && request.is_writable
                && r.bump == canonical(request, b"request", self.pool, r.id)?
                && r.id < request_bound
                && r.pool == self.pool
                && r.amount == l.amount
                && r.requires_proposal
                && r.requester == l.beneficiary
                && r.recipient == l.destination,
            ComfiError::InvalidWithdrawalAccount
        );
        self.range_amount = self
            .range_amount
            .checked_add(u128::from(l.amount))
            .ok_or(ComfiError::MathOverflow)?;
        if b.decision == BudgetDecision::Accepted {
            require!(
                r.last_due_cycle == Some(b.cycle)
                    && r.liability_index == Some(l.index)
                    && r.status
                        == if l.paid {
                            WithdrawalStatus::Spent
                        } else {
                            WithdrawalStatus::Outstanding
                        },
                ComfiError::InvalidWithdrawalAccount
            );
            self.unmatched_receipts = self
                .unmatched_receipts
                .checked_add(1)
                .ok_or(ComfiError::MathOverflow)?;
            if l.paid {
                self.range_paid = self
                    .range_paid
                    .checked_add(l.amount)
                    .ok_or(ComfiError::MathOverflow)?;
            } else {
                self.audited_outstanding = self
                    .audited_outstanding
                    .checked_add(l.amount)
                    .ok_or(ComfiError::MathOverflow)?;
            }
        } else {
            require!(!l.paid, ComfiError::InvalidWithdrawalAccount);
            // A later retry may already have accepted this same request.
            if r.liability_index == Some(l.index) {
                require!(
                    r.status == WithdrawalStatus::Outstanding && r.last_due_cycle == Some(b.cycle),
                    ComfiError::InvalidWithdrawalAccount
                );
                retire(&mut r);
                r.exit(&crate::ID)?;
            }
        }
        self.liability_cursor += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepted_range_checks_each_side_even_when_gross_matches() -> Result<()> {
        let mut c = Control {
            range_paid: 11,
            range_amount: 30,
            ..Default::default()
        };
        let mut b = Budget {
            decision: BudgetDecision::Accepted,
            requested: 30,
            paid: 10,
            reserved: 20,
            ..Default::default()
        };
        assert_eq!(
            c.finish_range(&b).unwrap_err(),
            ComfiError::WithdrawalReserveProtected.into()
        );
        c.range_paid = 10;
        b.reserved = 19;
        assert_eq!(
            c.finish_range(&b).unwrap_err(),
            ComfiError::WithdrawalReserveProtected.into()
        );
        b.reserved = 20;
        c.finish_range(&b)?;
        assert_eq!((c.range_amount, c.range_paid), (0, 0));
        Ok(())
    }

    #[test]
    fn missing_budget_or_orphan_request_cannot_pass_the_sweep() -> Result<()> {
        let mut c = Control {
            liability_tail: 1,
            ..Default::default()
        };
        let mut r =
            WithdrawalRequest::try_deserialize_unchecked(&mut &[0; WithdrawalRequest::SPACE][..])?;
        r.status = WithdrawalStatus::Outstanding;
        assert_eq!(
            c.audit_request(&mut r).unwrap_err(),
            ComfiError::InvalidWithdrawalAccount.into()
        );
        r.liability_index = Some(0);
        assert_eq!(
            c.audit_request(&mut r).unwrap_err(),
            ComfiError::InvalidWithdrawalAccount.into()
        );
        c.unmatched_receipts = 1;
        r.status = WithdrawalStatus::Spent;
        c.audit_request(&mut r)?;
        assert_eq!(r.liability_index, Some(0));
        assert_eq!(c.unmatched_receipts, 0);
        r.liability_index = None;
        c.audit_request(&mut r)?;
        assert_eq!(r.status, WithdrawalStatus::Spent);
        r.status = WithdrawalStatus::Pending;
        r.requires_proposal = true;
        r.retry_proposal = Some(2);
        c.audit_request(&mut r)?;
        assert_eq!(r.status, WithdrawalStatus::PaymentFailed);
        assert_eq!(r.failure, Some(WithdrawalFailure::PoolClosed));
        assert_eq!(r.retry_proposal, None);
        Ok(())
    }

    #[test]
    fn failed_range_cannot_retire_a_later_paid_retry() -> Result<()> {
        let pool = Pubkey::new_unique();
        let mint = Pubkey::new_unique();
        let (key, bump) = Pubkey::find_program_address(
            &[b"request", pool.as_ref(), &0u64.to_le_bytes()],
            &crate::ID,
        );
        let mut r =
            WithdrawalRequest::try_deserialize_unchecked(&mut &[0; WithdrawalRequest::SPACE][..])?;
        r.pool = pool;
        r.bump = bump;
        r.requires_proposal = true;
        r.status = WithdrawalStatus::Spent;
        r.last_due_cycle = Some(6);
        r.liability_index = Some(1);
        r.amount = 25;
        let mut bytes = [0; WithdrawalRequest::SPACE];
        r.try_serialize(&mut &mut bytes[..])?;
        let mut rent = 1;
        let request = AccountInfo::new(&key, false, true, &mut rent, &mut bytes, &crate::ID, false);
        let mut c = Control {
            pool,
            liability_tail: 2,
            ..Default::default()
        };
        for index in 0..2u64 {
            let paid = index == 1;
            let b = Budget {
                transition: index + 1,
                cycle: 5 + index,
                first: index,
                end: index + 1,
                requested: 25,
                paid: if paid { 25 } else { 0 },
                decision: if paid {
                    BudgetDecision::Accepted
                } else {
                    BudgetDecision::Deferred
                },
                ..Default::default()
            };
            let (addr, bump) = Pubkey::find_program_address(
                &[b"liability", pool.as_ref(), &index.to_le_bytes()],
                &crate::ID,
            );
            let receipt = Liability {
                schema: 1,
                bump,
                pool,
                index,
                transition: b.transition,
                amount: 25,
                charge: 25,
                request: key,
                beneficiary: r.requester,
                destination: r.recipient,
                mint,
                paid,
            };
            let mut data = [0; Liability::SPACE];
            receipt.try_serialize(&mut &mut data[..])?;
            let mut balance = 1;
            let info = AccountInfo::new(
                &addr,
                false,
                false,
                &mut balance,
                &mut data,
                &crate::ID,
                false,
            );
            c.audit_entry(&b, 1, mint, &info, &request)?;
            c.finish_range(&b)?;
        }
        assert_eq!(c.unmatched_receipts, 1);
        assert_eq!(c.audited_outstanding, 0);
        let mut saved = WithdrawalRequest::try_deserialize(&mut &request.try_borrow_data()?[..])?;
        c.audit_request(&mut saved)?;
        assert_eq!(saved.status, WithdrawalStatus::Spent);
        assert_eq!(saved.liability_index, Some(1));
        assert_eq!(c.unmatched_receipts, 0);
        Ok(())
    }

    #[test]
    fn independently_reconciled_reserves_cannot_offset_each_other() -> Result<()> {
        let mut pool = crate::pool::tests::create_test_pool();
        pool.withdrawal_reserve = 30;
        let mut c = Control {
            schema: 1,
            owner: TransitionOwner::Closure,
            outstanding: 25,
            rebate_reserve: 5,
            audited_outstanding: 24,
            audited_rebates: 6,
            ..Default::default()
        };
        assert_eq!(
            c.require_journal(&pool).unwrap_err(),
            ComfiError::ClosureJournalIncomplete.into()
        );
        c.journal_verified = true;
        assert_eq!(
            c.require_journal(&pool).unwrap_err(),
            ComfiError::WithdrawalReserveProtected.into()
        );
        c.audited_outstanding = 25;
        c.audited_rebates = 5;
        c.require_journal(&pool)?;
        pool.withdrawal_reserve -= 1;
        assert_eq!(
            c.require_journal(&pool).unwrap_err(),
            ComfiError::WithdrawalReserveProtected.into()
        );
        Ok(())
    }
}
