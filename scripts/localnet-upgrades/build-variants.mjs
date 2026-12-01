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
    lastField: '    pub pending_proposal_execution_delay_cycles: Option<u64>,',
    allocation: 'pub const BASE_SPACE: usize = 8 + 567;',
    initFile: 'deployer.rs', init: '        pool.pending_proposal_execution_delay_cycles = None;',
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
  const entry = `pub mod ${program.name.replace('-', '_')} {\n    use super::*;\n`;
  await insert(lib, entry, entry + probe + migrate);
  await writeFile(lib, contexts, { flag: 'a' });
}
