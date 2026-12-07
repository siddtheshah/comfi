use anchor_lang::prelude::*;

use crate::{assert_executable, ComfiError, Pool, Proposal, ProposalAction, ProposalState};

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct AutomationManifestArgs {
    pub listed: bool,
    pub type_id: String,
    pub title: String,
    pub description: String,
    pub config_json: String,
}

impl AutomationManifestArgs {
    fn validate(&self, seed: [u8; 32]) -> Result<()> {
        let valid_text = |value: &str, max| {
            !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
        };
        require!(
            valid_type_id(&self.type_id)
                && valid_text(&self.title, 80)
                && valid_text(&self.description, 160)
                && valid_text(&self.config_json, 384),
            ComfiError::InvalidAutomationManifest
        );
        require!(
            serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&self.config_json)
                .is_ok(),
            ComfiError::InvalidAutomationManifest
        );
        require!(
            self.seed()? == seed,
            ComfiError::InvalidAutomationManifestSeed
        );
        Ok(())
    }

    fn seed(&self) -> Result<[u8; 32]> {
        let mut serialized = Vec::new();
        self.serialize(&mut serialized)?;
        Ok(solana_sha256_hasher::hash(&serialized).to_bytes())
    }
}

fn valid_type_id(value: &str) -> bool {
    fn slug(value: &str) -> bool {
        let last = value.as_bytes().last();
        value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && last.is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
            && value
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    }
    if value.len() > 64 {
        return false;
    }
    let Some((name, version)) = value.split_once('@') else {
        return false;
    };
    let Some((provider, kind)) = name.split_once('/') else {
        return false;
    };
    slug(provider)
        && slug(kind)
        && version
            .as_bytes()
            .first()
            .is_some_and(|byte| (b'1'..=b'9').contains(byte))
        && version.bytes().all(|byte| byte.is_ascii_digit())
}

#[account]
pub struct AutomationManifest {
    pub listed: bool,
    pub publisher: Pubkey,
    pub type_id: String,
    pub title: String,
    pub description: String,
    pub config_json: String,
}

impl AutomationManifest {
    const SPACE: usize = 8 + 1 + 32 + 4 * 4 + 64 + 80 + 160 + 384;
}

#[account]
pub struct AutomationAttachment {
    pub pool: Pubkey,
    pub manifest: Pubkey,
    pub proposal: Pubkey,
}

impl AutomationAttachment {
    const SPACE: usize = 8 + 32 * 3;
}

#[derive(Accounts)]
#[instruction(seed: [u8; 32])]
pub struct PublishAutomation<'info> {
    #[account(mut)]
    pub publisher: Signer<'info>,
    #[account(init, payer = publisher, space = AutomationManifest::SPACE,
        seeds = [b"automation", publisher.key().as_ref(), &seed], bump)]
    pub manifest: Account<'info, AutomationManifest>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteAttachAutomation<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub proposal: Account<'info, Proposal>,
    pub manifest: Account<'info, AutomationManifest>,
    #[account(init_if_needed, payer = executor, space = AutomationAttachment::SPACE,
        seeds = [b"automation_attachment", pool.key().as_ref(), manifest.key().as_ref()], bump)]
    pub attachment: Account<'info, AutomationAttachment>,
    pub system_program: Program<'info, System>,
}

pub fn publish(
    ctx: Context<PublishAutomation>,
    seed: [u8; 32],
    args: AutomationManifestArgs,
) -> Result<()> {
    args.validate(seed)?;
    ctx.accounts.manifest.set_inner(AutomationManifest {
        listed: args.listed,
        publisher: ctx.accounts.publisher.key(),
        type_id: args.type_id,
        title: args.title,
        description: args.description,
        config_json: args.config_json,
    });
    Ok(())
}

pub(crate) fn validate_manifest_account(target: Pubkey, accounts: &[AccountInfo]) -> Result<()> {
    let account = accounts
        .first()
        .ok_or(ComfiError::InvalidAutomationManifest)?;
    require_keys_eq!(target, *account.key, ComfiError::ProposalTargetMismatch);
    require_keys_eq!(
        *account.owner,
        crate::ID,
        ComfiError::InvalidAutomationManifest
    );
    AutomationManifest::try_deserialize(&mut &account.try_borrow_data()?[..])?;
    Ok(())
}

pub fn execute_attach(ctx: Context<ExecuteAttachAutomation>) -> Result<()> {
    let pool = &ctx.accounts.pool;
    require!(!pool.is_closing, ComfiError::PoolIsClosing);
    pool.ensure_not_locked()?;
    pool.ensure_cycle_current()?;
    let proposal = &mut ctx.accounts.proposal;
    assert_executable(proposal, pool)?;
    let ProposalAction::AttachAutomation { manifest } = proposal.action else {
        return err!(ComfiError::WrongProposalAction);
    };
    require_keys_eq!(
        manifest,
        ctx.accounts.manifest.key(),
        ComfiError::ProposalTargetMismatch
    );
    // A concurrent approved proposal can execute without replacing the approval
    // that originally created the pool-to-manifest link.
    if ctx.accounts.attachment.pool == Pubkey::default() {
        ctx.accounts.attachment.set_inner(AutomationAttachment {
            pool: pool.key(),
            manifest,
            proposal: proposal.key(),
        });
    }
    proposal.state = ProposalState::Executed;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_rejects_invalid_type_or_oversized_utf8() {
        let mut args = AutomationManifestArgs {
            listed: true,
            type_id: "example/booking@1".into(),
            title: "Weekly booking".into(),
            description: "Court reservation".into(),
            config_json: "{}".into(),
        };
        let seed = args.seed().unwrap();
        assert!(args.validate(seed).is_ok());
        assert_eq!(
            args.validate([0; 32]).unwrap_err(),
            ComfiError::InvalidAutomationManifestSeed.into()
        );
        args.title = "é".repeat(41);
        assert_eq!(
            args.validate(seed).unwrap_err(),
            ComfiError::InvalidAutomationManifest.into()
        );
        args.title = "Weekly booking".into();
        args.type_id = "example/booking@01".into();
        assert_eq!(
            args.validate(seed).unwrap_err(),
            ComfiError::InvalidAutomationManifest.into()
        );
        args.type_id = "example/booking@1".into();
        for invalid in ["{", "[]", "true", "null"] {
            args.config_json = invalid.into();
            assert_eq!(
                args.validate(args.seed().unwrap()).unwrap_err(),
                ComfiError::InvalidAutomationManifest.into()
            );
        }
    }
}
