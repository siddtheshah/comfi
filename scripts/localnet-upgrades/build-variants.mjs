// Generate upgrade-only instructions in a disposable source copy.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [workspace, phase] = process.argv.slice(2);
assert(workspace && ['instruction', 'field'].includes(phase), 'Expected a copied workspace and an upgrade phase');
const addsField = phase === 'field';
const programs = [
  {
    name: 'comfi', type: 'Pool', file: 'pool.rs', baseline: 'id', space: 'Pool::SPACE',
    lastField: '    pub closure_timing: crate::ClosureTiming,',
    allocation: 'pub const BASE_SPACE: usize = 8 + 600 + 64;',
    initFile: 'deployer.rs', init: '        pool.closure_timing = timing;',
    record: 'pool',
  },
  {
    name: 'user-account', type: 'UserAccount', file: 'lib.rs', baseline: 'next_sequence',
    space: '8 + UserAccount::INIT_SPACE',
    lastField: '    pub profile_reference: [u8; 32],\n    pub bump: u8,',
    initFile: 'lib.rs', init: '        user.bump = ctx.bumps.user;',
    record: 'user',
  },
];

async function insert(path, existing, replacement) {
  const source = await readFile(path, 'utf8');
  assert.equal(source.split(existing).length, 2, `Update the upgrade fixture for ${path}: expected one occurrence of ${existing}`);
  await writeFile(path, source.replace(existing, replacement));
}

for (const program of programs) {
  const { type, space } = program;
  const dir = join(workspace, 'programs', program.name, 'src');
  const lib = join(dir, 'lib.rs');
  if (addsField) {
    await insert(join(dir, program.file), program.lastField, program.lastField + '\n    pub upgrade_marker: u64,');
    if (program.allocation) {
      await insert(join(dir, program.file), program.allocation, program.allocation.replace(';', ' + 8;'));
    }
    await insert(join(dir, program.initFile), program.init, program.init + `\n        ${program.record}.upgrade_marker = 42;`);
  }

  const probe = `
    pub fn upgrade_probe(ctx: Context<UpgradeProbe>) -> Result<u64> {${addsField ? `
        require_eq!(ctx.accounts.state.to_account_info().data_len(), ${space}, UpgradeFixtureError::AccountSize);
        Ok(ctx.accounts.state.upgrade_marker)` : `
        Ok(ctx.accounts.state.${program.baseline})`}
    }
`;
  const migrate = addsField ? `
    pub fn migrate_upgrade_fixture(ctx: Context<MigrateUpgradeFixture>) -> Result<()> {
        let size = ${space};
        let account = ctx.accounts.state.to_account_info();
        let original_size = account.data_len();
        if original_size == size {
            ${type}::try_deserialize(&mut &account.try_borrow_data()?[..])?;
            return Ok(());
        }
        require_eq!(original_size, size - 8, UpgradeFixtureError::AccountSize);
        {
            // Validate the discriminator and deserialize a padded copy. The new
            // u64 accepts any bit pattern and is replaced before serialization.
            let mut padded = account.try_borrow_data()?.to_vec();
            padded.resize(size, 0);
            let mut state = ${type}::try_deserialize(&mut padded.as_slice())?;
            state.upgrade_marker = 42;
            let required = Rent::get()?.minimum_balance(size).saturating_sub(account.lamports());
            if required > 0 {
                anchor_lang::system_program::transfer(
                    CpiContext::new(anchor_lang::system_program::ID, anchor_lang::system_program::Transfer {
                        from: ctx.accounts.payer.to_account_info(),
                        to: account.clone(),
                    }),
                    required,
                )?;
            }
            account.resize(size)?;
${program.name === 'comfi' ? `
            // The closure tally and edit history live outside the Borsh prefix.
            let mut bytes = account.try_borrow_mut_data()?;
            bytes.copy_within(Pool::BASE_SPACE - 8..original_size, Pool::BASE_SPACE);
            bytes[Pool::BASE_SPACE - 8..Pool::BASE_SPACE].fill(0);
            drop(bytes);` : ''}
            state.try_serialize(&mut &mut account.try_borrow_mut_data()?[..])?;
        }
        Ok(())
    }
` : '';
  const contexts = `
#[derive(Accounts)]
pub struct UpgradeProbe<'info> {
    pub state: Box<Account<'info, ${type}>>,
}
` + (addsField ? `
#[derive(Accounts)]
pub struct MigrateUpgradeFixture<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: Ownership is checked here. The handler validates the discriminator and layout.
    #[account(mut, owner = crate::ID)]
    pub state: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[error_code]
pub enum UpgradeFixtureError {
    #[msg("Unexpected upgrade fixture account size")]
    AccountSize,
}
` : '');
  // Only the disposable instruction variant can seed historical records.
  const seed = program.name === 'comfi' && !addsField;
  const entry = `pub mod ${program.name.replace('-', '_')} {\n    use super::*;\n`;
  await insert(lib, entry, entry + probe + migrate + (seed ? seedInstruction() : ''));
  await writeFile(lib, contexts + (seed ? seedAccounts() : ''), { flag: 'a' });
}

function seedInstruction() {
  return `
    pub fn seed_upgrade_fixture(ctx: Context<SeedUpgradeFixture>) -> Result<()> {
        let a = ctx.accounts;
        let pool = &mut a.pool;
        pool.next_proposal_id = 2;
        let proposal = &mut a.proposal;
        proposal.pool = pool.key();
        proposal.bump = ctx.bumps.proposal;
        proposal.proposer = a.member.key();
        proposal.action = ProposalAction::ClosePool;
        proposal.state = ProposalState::Executable;
        proposal.terms.group = MergeGroup::Closure;
        proposal.executable_cycle = 1;
        proposal.vote_threshold = pool.vote_threshold;
        proposal.yes_votes = 1;
        proposal.deadline = Clock::get()?.unix_timestamp;
        proposal.executable_after = proposal.deadline;
        a.legacy_vote.proposal = proposal.key();
        a.legacy_vote.bump = ctx.bumps.legacy_vote;
        a.legacy_vote.voter = a.member.key();
        a.legacy_vote.approve = true;

        let executed = &mut a.executed;
        executed.pool = pool.key();
        executed.id = 1;
        executed.bump = ctx.bumps.executed;
        executed.proposer = a.member.key();
        executed.action = ProposalAction::SetSpenderLimit { member: a.member.key(), cap: 1 };
        executed.state = ProposalState::Executed;
        executed.terms.group = MergeGroup::Budget;
        executed.terms.runtime.transition = 1;
        executed.terms.runtime.disposition = Disposition::Executed;
        ExecutionReceipt::allocate(&a.payer, &a.receipt.to_account_info(), executed, 0, a.member.key(), 0)?;

        // Pending closure claims and edit versions must both survive relocation.
        let info = pool.to_account_info();
        let mut bytes = info.try_borrow_mut_data()?;
        bytes[Pool::BASE_SPACE + 1..Pool::BASE_SPACE + 17].copy_from_slice(&19u128.to_le_bytes());
        bytes[Pool::HISTORY_OFFSET..Pool::HISTORY_OFFSET + 8].copy_from_slice(&7u64.to_le_bytes());
        Ok(())
    }
`;
}

function seedAccounts() {
  return `
#[derive(Accounts)]
pub struct SeedUpgradeFixture<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(has_one = pool)]
    pub member: Box<Account<'info, Member>>,
    #[account(init, payer = payer, space = Proposal::SPACE,
        seeds = [b"proposal", pool.key().as_ref(), &0u64.to_le_bytes()], bump)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(init, payer = payer, space = VoteReceipt::SPACE,
        seeds = [b"vote", proposal.key().as_ref(), member.key().as_ref()], bump)]
    pub legacy_vote: Box<Account<'info, VoteReceipt>>,
    #[account(init, payer = payer, space = Proposal::SPACE,
        seeds = [b"proposal", pool.key().as_ref(), &1u64.to_le_bytes()], bump)]
    pub executed: Box<Account<'info, Proposal>>,
    /// CHECK: ExecutionReceipt::allocate checks the PDA and owner.
    #[account(mut)]
    pub receipt: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}
`;
}
