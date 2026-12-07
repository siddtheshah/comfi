import { expect, test, type Page } from '@playwright/test'

import { createHash } from 'node:crypto'
import { Keypair, PublicKey, Transaction } from '@solana/web3.js'
import { memberBytes, programId, writer } from '../test/fixtures/governance'
import { toBase58 } from '../src/solana'
import { creator, poolAddress, poolBytes } from '../test/fixtures/pool'

async function showTestPool(page: Page, options: Parameters<typeof poolBytes>[0] = {}) {
  const data = poolBytes(options)
  data.writeUInt32LE(5001, 136)
  data.writeUInt32LE(6000, 215)
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [{
    address: poolAddress,
    data: data.toString('base64'),
    vaultBalanceAtomic: '100000000',
  }] } }))
}

test.beforeEach(async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [] } }))
  await page.route('http://127.0.0.1:8899/', route => {
    const { method, params, id } = route.request().postDataJSON()
    const result = method === 'getMultipleAccounts' ? { context: { slot: 1 }, value: params[0].map(() => null) }
      : method === 'getHealth' ? 'ok' : method === 'getBalance' ? { value: 0 } : method === 'getProgramAccounts' ? [] : { value: [] }
    return route.fulfill({ json: { jsonrpc: '2.0', id, result } })
  })
})

test('an empty network shows no default pools or demo filter', async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [] } }))
  await page.goto('/')
  await expect(page.getByTestId('pool-empty-state')).toContainText('No pools found on Localnet.')
  await expect(page.locator('.pool-card')).toHaveCount(0)
  await expect(page.locator('.side-pools button')).toHaveCount(0)
  await expect(page.getByText(/Maple Street Mutual Aid|Eastside Community Garden|Room 204 Family Fund/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Demo', exact: true })).toHaveCount(0)
  await expect(page.locator('.summary-grid article').first()).toContainText('$0.00')
})

test('localnet mock wallet exposes the selected test identity', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('localnet-wallet')).toContainText('Localnet mock wallet connected')
  await expect(page.getByTestId('wallet-status')).toContainText('Mock wallet')
})

test('mock wallet deploys a pool through the local development endpoint', async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/create-pool', async route => {
    await route.fulfill({ json: { pool: 'H3hTVqczBEqDXw4CPNVXnEdeFSNz1jgY7W2oqMVspm9M' } })
  })
  await page.goto('/')
  await page.getByTestId('create-pool').click()
  await expect(page.getByRole('status')).toContainText('Pool deployed on localnet: H3hT…pm9M.')
})

test('mock wallet can initialize the localnet deployer before pool creation', async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/initialize', async route => {
    await route.fulfill({ json: { global: 'BVVfYV2AD4KsGWTF3zge1wfH9sb54he1M83UBWazwrNX' } })
  })
  await page.goto('/')
  await page.getByTestId('initialize-localnet').click()
  await expect(page.getByRole('status')).toContainText('Localnet deployer initialized: BVVf…wrNX.')
})

test('pool displays live metrics and contains no fabricated activity or actions', async ({ page }) => {
  await showTestPool(page)
  await page.goto('/')
  const poolCard = page.getByTestId('pool-pool-0')
  await expect(poolCard).toContainText('$100.00')
  await expect(poolCard).toContainText('Locked · Cycle 9')
  await expect(poolCard).toContainText('5 proposals created')
  await poolCard.click()
  await expect(page.getByText('1 / 4 (25.00%)', { exact: true })).toBeVisible()
  await expect(page.getByText('Auto-close after 1 more consecutive locked cycles.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Activity', exact: true })).toHaveCount(0)
  await page.getByTestId('tab-rules').click()
  const rules = page.getByRole('region', { name: 'Pool rules' })
  await expect(rules.locator('.chain-spec').filter({ hasText: 'Voting threshold' })).toContainText('50.01%')
  await expect(rules.getByText('$10.00', { exact: true })).toBeVisible()
  await expect(rules.getByText('2 cycles funded in a row', { exact: true })).toBeVisible()
  await page.getByTestId('tab-treasury').click()
  const accounting = page.getByRole('region', { name: 'Financial accounting' })
  await expect(accounting.getByText('$9,007,199,254.74', { exact: true })).toBeVisible()
  await expect(page.getByText(/Yasmine|Maya|Jordan|August contribution/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: /View proposals|Request a payment|Add money/ })).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('pool-metrics-desktop.png'), fullPage: true })
})

test('closing pool shows closure accounting and pending admission rules', async ({ page }) => {
  await showTestPool(page, { closing: true, locked: false, pending: true })
  await page.goto('/')
  await page.getByTestId('pool-pool-0').click()
  await expect(page.getByText(/Pool closing. New deposits/)).toBeVisible()
  await expect(page.getByText(/Auto-close after/)).toHaveCount(0)
  await page.getByTestId('tab-treasury').click()
  await expect(page.getByText('Closure vault basis', { exact: true })).toBeVisible()
  await page.getByTestId('tab-rules').click()
  await expect(page.getByText('Pending: Open', { exact: true })).toBeVisible()
  await expect(page.getByText('Pending: 3 cycles funded in a row')).toBeVisible()
  await expect(page.getByText('Pending: 60.00%').first()).toBeVisible()
})

test('legacy pool metrics stay unavailable', async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [{
    address: poolAddress, data: poolBytes().subarray(0, 289).toString('base64'), vaultBalanceAtomic: '100000000',
  }] } }))
  await page.goto('/')
  await page.getByTestId('pool-pool-0').click()
  await expect(page.getByText(/This pool uses a legacy account layout/)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Financial accounting' })).toHaveCount(0)
})

test('malformed account data surfaces a load error', async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [{
    address: poolAddress, data: poolBytes().subarray(0, 300).toString('base64'), vaultBalanceAtomic: '100000000',
  }] } }))
  await page.goto('/')
  await expect(page.locator('.pool-error')).toContainText('Truncated pool metrics')
  await expect(page.locator('.pool-card')).toHaveCount(0)
})

test('pool metrics fit a mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await showTestPool(page)
  await page.goto('/')
  await page.getByTestId('pool-pool-0').click()
  await expect(page.getByRole('heading', { name: 'Quorum health' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: '/tmp/comfi-metrics-mobile.png', fullPage: true })
})

test('Copilot uses decoded metrics and has no fabricated proposals or execution claims', async ({ page }) => {
  await showTestPool(page)
  await page.goto('/')
  await page.getByTestId('pool-pool-0').click()
  await page.getByTestId('copilot-toggle-btn').click()
  await page.getByRole('button', { name: /Pool Insights/ }).click()
  await expect(page.getByText('Duration: 2592000 seconds')).toBeVisible()
  await expect(page.getByText('Proposal lifecycle integration is pending.')).toBeVisible()
  await expect(page.getByText('Authorize cycle budget')).toHaveCount(0)
  await page.getByRole('button', { name: /Assistant/, exact: false }).click()
  const input = page.getByPlaceholder('Ask Copilot about quorum, proposals, cycle renewals…')
  await input.fill('What is our quorum status?')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText(/Funded participation: 1 \/ 4 \(25.00%\)/)).toBeVisible()
  await input.fill('Execute passed proposals')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText(/No transaction has been submitted/)).toBeVisible()
  for (const query of ['What is pending?', 'Crank', 'Run']) {
    await input.fill(query)
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.getByText('Proposals, member refunds, and transaction signing are not connected yet. No transaction has been submitted.', { exact: true }).last()).toBeVisible()
  }
  await expect(page.getByText(/There are currently no active or pending proposals|No executable proposals found/)).toHaveCount(0)
  await expect(page.locator('.copilot-action-exec-btn')).toHaveCount(0)
  await page.getByRole('button', { name: /Autonomy & Risk/ }).click()
  await page.getByText('Tier 3: Autonomous Delegation', { exact: true }).click()
  await expect(page.getByText('Automation is unavailable until transaction signing is connected.')).toBeVisible()
  await expect(page.locator('.copilot-tier-card.selected')).toContainText('Tier 1: Advisory Mode')
})

test('user can open ComFi in-browser wallet manager, switch modes, and manage keys', async ({ page }) => {
  await page.goto('/')

  // Open wallet modal via quick button
  await page.getByRole('button', { name: /ComFi Wallet/i }).click()
  await expect(page.getByRole('heading', { name: 'ComFi Wallet Manager' })).toBeVisible()

  // Switch to in-browser wallet tab
  await page.getByRole('button', { name: /In-Browser Wallet/i }).click()
  await expect(page.getByText('Active Wallet Address')).toBeVisible()
  await expect(page.getByText('SOL Balance')).toBeVisible()
  await expect(page.getByText('USDC Balance')).toBeVisible()

  // Test copy address
  await page.getByRole('button', { name: /Copy Address/i }).click()
  await expect(page.getByRole('button', { name: /Copied/i })).toBeVisible()

  // Test export secret key
  await page.getByRole('button', { name: /Export Secret Key/i }).click()
  await expect(page.getByText('Base58 Private Key')).toBeVisible()
  await expect(page.getByText('JSON Array Format')).toBeVisible()

  // Test generate new keypair
  await page.getByRole('button', { name: /1-Click New Keypair/i }).click()
  await expect(page.getByRole('button', { name: /Confirm Overwrite/i })).toBeVisible()
  await page.getByRole('button', { name: /Confirm Overwrite/i }).click()
  await expect(page.getByText('New in-browser wallet generated successfully!')).toBeVisible()

  // Close modal
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('heading', { name: 'ComFi Wallet Manager' })).not.toBeVisible()

  // Verify banner reflects in-browser wallet
  await expect(page.getByTestId('localnet-wallet')).toContainText('ComFi In-Browser wallet connected')
})

test('user can open Create Pool modal and configure admission mode, obligation, and quorum parameters', async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/create-pool', async route => {
    await route.fulfill({ json: { pool: 'H3hTVqczBEqDXw4CPNVXnEdeFSNz1jgY7W2oqMVspm9M' } })
  })
  await page.goto('/')

  // Click customize pool button
  await page.getByTestId('open-create-pool').click()
  await expect(page.getByRole('heading', { name: 'Create a Community Pool' })).toBeVisible()

  // Verify admission mode toggles
  await expect(page.getByTestId('mode-invite-vouched')).toBeVisible()
  await expect(page.getByTestId('mode-open')).toBeVisible()
  await page.getByTestId('mode-open').click()
  await expect(page.getByTestId('mode-open')).toHaveClass(/selected/)

  // Switch back to InviteVouched
  await page.getByTestId('mode-invite-vouched').click()
  await expect(page.getByTestId('mode-invite-vouched')).toHaveClass(/selected/)

  // Change parameters
  await page.getByTestId('create-pool-obligation-input').fill('25')
  await page.getByTestId('create-pool-min-deposit-input').fill('50')
  await page.getByTestId('create-pool-duration-select').selectOption('14')
  await page.getByTestId('create-pool-cap-input').fill('36')
  await page.getByTestId('create-pool-threshold-select').selectOption('6000')
  await page.getByTestId('create-pool-min-members-input').fill('3')

  // Submit modal
  await page.getByTestId('create-pool-modal-submit').click()
  await expect(page.getByRole('status')).toContainText('Pool deployed on localnet: H3hT…pm9M.')
  await expect(page.getByRole('heading', { name: 'Create a Community Pool' })).not.toBeVisible()
})

test('an invitation crosses browsers and tracks the signed on-chain admission lifecycle', async ({ page, browser }) => {
  test.setTimeout(70_000)
  const inviter = Keypair.fromSeed(new Uint8Array(32).fill(7))
  const inviterAddress = inviter.publicKey.toBase58()
  const candidateAddress = 'BVVfYV2AD4KsGWTF3zge1wfH9sb54he1M83UBWazwrNX'
  const program = new PublicKey(programId)
  const poolKey = new PublicKey(poolAddress)
  const memberPda = PublicKey.findProgramAddressSync([Buffer.from('member'), poolKey.toBuffer(), inviter.publicKey.toBuffer()], program)[0].toBase58()
  const pool = poolBytes({ locked: false })
  pool.writeUInt32LE(5001, 136)
  const member = memberBytes()
  inviter.publicKey.toBuffer().copy(member, 40)
  const account = (data: Buffer) => ({
    data: [data.toString('base64'), 'base64'], executable: false, lamports: 10_000_000, owner: programId, rentEpoch: 0,
  })
  const tag = (name: string) => createHash('sha256').update(name).digest().subarray(0, 8)
  let proposalState: number | undefined
  let proposalKey = ''
  let admitted = false
  const broadcasts: string[] = []
  const proposal = () => {
    const data = writer('Proposal')
    data.key(poolAddress); data.u64(5n); data.key(memberPda); data.byte(5)
    data.key(candidateAddress); data.key(inviterAddress)
    data.u32(1); data.u32(0)
    data.u64(10n); data.u64(10n); data.u64(9n); data.u64(1_800_000_000n); data.u64(1_789_999_999n)
    data.byte(proposalState!); data.byte(255); data.byte(1); data.u32(5001)
    return { pubkey: proposalKey, account: account(data.result()) }
  }

  await page.addInitScript(({ address, secret }) => {
    Object.assign(window, {
      solana: {
        isPhantom: true,
        connect: async () => ({ publicKey: { toBase58: () => address } }),
        disconnect: async () => {},
        on: () => {},
        removeListener: () => {},
        signTransaction: async (tx: Transaction) => {
          tx.partialSign({ publicKey: tx.feePayer!, secretKey: Uint8Array.from(secret) })
          return tx
        },
      },
    })
  }, { address: inviterAddress, secret: [...inviter.secretKey] })
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: {
    pools: [{ address: poolAddress, data: pool.toString('base64'), vaultBalanceAtomic: '100000000' }],
  } }))
  await page.route('http://127.0.0.1:8899/', route => {
    const { method, params, id } = route.request().postDataJSON()
    let result: unknown
    switch (method) {
      case 'getHealth': result = 'ok'; break
      case 'getGenesisHash': result = creator; break
      case 'getAccountInfo': result = { context: { slot: 1 }, value: account(pool) }; break
      case 'getMultipleAccounts': result = { context: { slot: 1 }, value: params[0].map((address: string) => address === memberPda ? account(member) : null) }; break
      case 'getTokenAccountBalance': result = { context: { slot: 1 }, value: { amount: '100000000', decimals: 6, uiAmount: 100 } }; break
      case 'getSlot': result = 1; break
      case 'getBlockTime': result = 1_790_000_000; break
      case 'getLatestBlockhash': result = { context: { slot: 1 }, value: { blockhash: creator, lastValidBlockHeight: 1000 } }; break
      case 'getBlockHeight': result = 1; break
      case 'getSignatureStatuses': result = { context: { slot: 1 }, value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] }; break
      case 'getProgramAccounts': {
        const filter = params[1].filters[0].memcmp.bytes
        if (filter === toBase58(tag('account:Member'))) result = [{ pubkey: memberPda, account: account(member) }]
        else if (filter === toBase58(tag('account:Proposal'))) result = proposalState === undefined ? [] : [proposal()]
        else result = []
        break
      }
      case 'sendTransaction': {
        const tx = Transaction.from(Buffer.from(params[0], 'base64'))
        const [instruction] = tx.instructions
        expect(tx.verifySignatures()).toBe(true)
        expect(tx.feePayer?.toBase58()).toBe(inviterAddress)
        expect(instruction.programId.toBase58()).toBe(programId)
        if (instruction.data.subarray(0, 8).equals(tag('global:create_proposal'))) {
          expect(instruction.keys[2].pubkey.toBase58()).toBe(memberPda)
          expect(instruction.data[8]).toBe(5)
          expect(new PublicKey(instruction.data.subarray(9, 41)).toBase58()).toBe(candidateAddress)
          expect(new PublicKey(instruction.data.subarray(41, 73)).toBase58()).toBe(inviterAddress)
          proposalKey = instruction.keys[3].pubkey.toBase58()
          proposalState = 0
          broadcasts.push('create')
        } else {
          expect(instruction.data.subarray(0, 8)).toEqual(tag('global:execute_admit_member'))
          expect(instruction.keys[3].pubkey.toBase58()).toBe(proposalKey)
          proposalState = 3
          admitted = true
          broadcasts.push('execute')
        }
        result = toBase58(tx.signature!)
        break
      }
      default: return route.fulfill({ json: { jsonrpc: '2.0', id, error: { code: -32601, message: `Unhandled test RPC: ${method}` } } })
    }
    return route.fulfill({ json: { jsonrpc: '2.0', id, result } })
  })

  await page.goto('/')
  await page.getByRole('button', { name: '⚡ ComFi Wallet', exact: true }).click()
  await page.getByRole('button', { name: 'Phantom', exact: true }).click()
  await page.getByRole('button', { name: 'Connect Phantom', exact: true }).click()
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await page.getByTestId('pool-pool-0').click()
  await page.getByTestId('tab-invites').click()
  await page.getByTestId('open-invite-modal-btn').click()
  await page.getByTestId('invitee-name-field').fill('Maya S.')
  await page.getByTestId('generate-invite-submit').click()
  const share = page.getByTestId('share-url-input')
  await expect(share).toBeVisible()
  const shareUrl = await share.inputValue()
  await expect(page.getByTestId('email-message-textarea')).toContainText('AdmitMember governance proposal')
  await page.getByTestId('invite-done-btn').click()
  const tracking = page.getByTestId('invite-tracking-card')
  await expect(tracking.getByText('Pending recipient')).toBeVisible()
  expect(broadcasts).toEqual([])

  const recipient = await browser.newContext({ viewport: { width: 390, height: 844 } })
  try {
    const acceptance = await recipient.newPage()
    await acceptance.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [] } }))
    await acceptance.goto(shareUrl)
    await acceptance.getByTestId('recipient-wallet-input').fill(candidateAddress)
    await acceptance.getByTestId('accept-invite-submit').click()
    await expect(acceptance.getByRole('heading', { name: 'Wallet submitted' })).toBeVisible()
    const card = acceptance.getByTestId('submission-success-card')
    await expect(card.getByRole('button', { name: 'Open pool' })).toBeVisible()
    expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await acceptance.screenshot({ path: '/tmp/comfi-invite-acceptance.png' })
  } finally {
    await recipient.close()
  }

  await expect(tracking.getByText('Proposal queued')).toBeVisible({ timeout: 25_000 })
  await expect(tracking.getByTestId('execute-admit-btn')).toHaveCount(0)
  expect(broadcasts).toEqual(['create'])
  proposalState = 2
  await expect(tracking.getByTestId('execute-admit-btn')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText('An admission proposal was approved.')).toBeVisible()
  await page.screenshot({ path: '/tmp/comfi-invite-tracking.png' })
  await tracking.getByTestId('execute-admit-btn').click()
  await expect(tracking.getByText('Admitted', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText('An invitee’s admission was confirmed on Solana.')).toBeVisible()
  expect(admitted).toBe(true)
  expect(broadcasts).toEqual(['create', 'execute'])
})

test('left-menu authoring publishes a manifest and the pool tab proposes published attachments', async ({ page }) => {
  test.setTimeout(60_000)
  const signer = Keypair.fromSeed(new Uint8Array(32).fill(7))
  const program = new PublicKey(programId)
  const memberPda = PublicKey.findProgramAddressSync([Buffer.from('member'), new PublicKey(poolAddress).toBuffer(), signer.publicKey.toBuffer()], program)[0].toBase58()
  const pool = poolBytes({ locked: false })
  const member = memberBytes()
  signer.publicKey.toBuffer().copy(member, 40)
  const tag = (name: string) => createHash('sha256').update(name).digest().subarray(0, 8)
  const account = (data: Buffer) => ({
    data: [data.toString('base64'), 'base64'], executable: false, lamports: 10_000_000, owner: programId, rentEpoch: 0,
  })
  const published = [
    { address: Keypair.generate().publicKey, title: 'Court booking', typeId: 'comfi/weekly-booking@1' },
    { address: Keypair.generate().publicKey, title: 'Studio access', typeId: 'venue/access@2' },
  ].map(item => {
    const fields = [item.typeId, item.title, 'A published automation.', '{}'].flatMap(value => {
      const length = Buffer.alloc(4)
      length.writeUInt32LE(Buffer.byteLength(value))
      return [length, Buffer.from(value)]
    })
    return { pubkey: item.address.toBase58(), account: account(Buffer.concat([
      tag('account:AutomationManifest'), Buffer.from([1]), signer.publicKey.toBuffer(), ...fields,
    ])) }
  })
  let publishingTransactions = 0
  let proposed = ''
  let proposalKey = ''
  let hideManifest = false
  const proposal = () => {
    const data = writer('Proposal')
    data.key(poolAddress); data.u64(5n); data.key(memberPda); data.byte(6); data.key(proposed)
    data.u32(0); data.u32(0)
    for (const value of [9n, 9n, 0n, 1_800_000_000n, 0n]) data.u64(value)
    data.byte(1); data.byte(255); data.byte(0); data.u32(5001); data.byte(0)
    return { pubkey: proposalKey, account: account(data.result()) }
  }
  await page.addInitScript(({ address, secret }) => {
    Object.assign(window, {
      solana: {
        isPhantom: true,
        connect: async () => ({ publicKey: { toBase58: () => address } }),
        disconnect: async () => {},
        on: () => {},
        removeListener: () => {},
        signTransaction: async (tx: Transaction) => {
          tx.partialSign({ publicKey: tx.feePayer!, secretKey: Uint8Array.from(secret) })
          return tx
        },
      },
    })
  }, { address: signer.publicKey.toBase58(), secret: [...signer.secretKey] })
  await showTestPool(page, { locked: false })
  await page.route('**/api/automations/draft', async route => {
    expect(route.request().postDataJSON()).toEqual({ typeId: 'comfi/weekly-booking@1', prompt: 'Book one court every Tuesday.' })
    await route.fulfill({ json: { draft: {
      typeId: 'comfi/weekly-booking@1', title: 'AI court booking', description: 'A weekly court reservation.',
      config: { venue: 'Riverside', weekday: 'Tuesday', startUtc: '22:00', durationMinutes: 60, priceLamports: 10_000_000 },
    } } })
  })
  await page.route('http://127.0.0.1:8899/', route => {
    const { method, params, id } = route.request().postDataJSON()
    const context = { slot: 1 }
    let result: unknown
    switch (method) {
      case 'getHealth': result = 'ok'; break
      case 'getGenesisHash': result = creator; break
      case 'getAccountInfo': result = { context, value: params[0] === poolAddress ? account(pool) : hideManifest ? null : published.find(item => item.pubkey === params[0])?.account ?? null }; break
      case 'getMultipleAccounts': result = { context, value: params[0].map((address: string) => address === memberPda ? account(member) : null) }; break
      case 'getTokenAccountBalance': result = { context, value: { amount: '100000000', decimals: 6, uiAmount: 100 } }; break
      case 'getSlot': result = 1; break
      case 'getBlockTime': result = 1_790_000_000; break
      case 'getLatestBlockhash': result = { context, value: { blockhash: creator, lastValidBlockHeight: 1000 } }; break
      case 'getSignatureStatuses': result = { context, value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] }; break
      case 'getProgramAccounts': {
        const filter = params[1].filters[0].memcmp.bytes
        if (filter === toBase58(tag('account:Member'))) result = [{ pubkey: memberPda, account: account(member) }]
        else if (filter === toBase58(Buffer.concat([tag('account:AutomationManifest'), Buffer.from([1])]))) result = published
        else if (filter === toBase58(tag('account:Proposal')) && proposalKey) result = [proposal()]
        else result = []
        break
      }
      case 'sendTransaction': {
        const tx = Transaction.from(Buffer.from(params[0], 'base64'))
        expect(tx.verifySignatures()).toBe(true)
        expect(tx.instructions).toHaveLength(1)
        const [instruction] = tx.instructions
        if (instruction.data.subarray(0, 8).equals(tag('global:publish_automation'))) {
          expect(instruction.data[40]).toBe(1)
          published.push({
            pubkey: instruction.keys[1].pubkey.toBase58(),
            account: account(Buffer.concat([
              tag('account:AutomationManifest'), Buffer.from([1]), signer.publicKey.toBuffer(), instruction.data.subarray(41),
            ])),
          })
          publishingTransactions++
          result = toBase58(tx.signature!)
          break
        }
        expect(instruction.data.subarray(0, 8)).toEqual(tag('global:create_proposal'))
        expect(instruction.data[8]).toBe(6)
        proposalKey = instruction.keys[3].pubkey.toBase58()
        proposed = new PublicKey(instruction.data.subarray(9, 41)).toBase58()
        expect(instruction.keys[5].pubkey.toBase58()).toBe(proposed)
        result = toBase58(tx.signature!)
        break
      }
      default: return route.fulfill({ json: { jsonrpc: '2.0', id, error: { code: -32601, message: `Unhandled test RPC: ${method}` } } })
    }
    return route.fulfill({ json: { jsonrpc: '2.0', id, result } })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '⚡ ComFi Wallet', exact: true }).click()
  await page.getByRole('button', { name: 'Phantom', exact: true }).click()
  await page.getByRole('button', { name: 'Connect Phantom', exact: true }).click()
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await page.getByRole('navigation').getByRole('button', { name: 'Automations', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Write automations' })).toBeVisible()
  await page.getByLabel('Describe the automation').fill('Book one court every Tuesday.')
  await page.getByRole('button', { name: 'Write with AI' }).click()
  await expect(page.getByLabel('Manifest JSON')).toHaveValue(/AI court booking/)
  expect(proposed).toBe('')
  const sampleFile = { typeId: 'comfi/receipt-reward@1', title: 'Gift receipts', description: 'Review and reward receipts.', config: {
    category: 'Gifts', reviewInstructions: 'Review an itemized receipt.', rewardLamports: 100, minimumReceiptLamports: 1000,
  } }
  await page.getByLabel('Import a JSON manifest').setInputFiles({ name: 'manifest.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(sampleFile)) })
  await expect(page.getByLabel('Manifest JSON')).toHaveValue(/Gift receipts/)
  await expect(page.locator('.automation-deployer').getByText('Receipt reward', { exact: true })).toBeVisible()
  await expect(page.getByText(/Configures a fixed reward for approved receipts/)).toBeVisible()
  await page.getByRole('button', { name: 'Publish to catalog' }).click()
  await expect(page.getByText(/Published automation at/)).toBeVisible()
  expect(publishingTransactions).toBe(1)
  expect(proposed).toBe('')
  await page.getByRole('navigation').getByRole('button', { name: 'My pools' }).click()
  await page.getByTestId('pool-pool-0').click()
  await page.getByTestId('tab-automations').click()
  await expect(page.getByLabel('Manifest JSON')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Publish to catalog' })).toHaveCount(0)
  await expect(page.getByLabel('Choose an automation').getByRole('option', { name: /Gift receipts/ })).toHaveCount(1)
  await page.getByLabel('Choose an automation').selectOption(published[0].pubkey)
  await expect(page.getByRole('heading', { name: 'Deployer details' })).toBeVisible()
  await expect(page.getByText('Weekly booking', { exact: true })).toBeVisible()
  await expect(page.locator('.automation-deployer').getByText('ComFi', { exact: true })).toBeVisible()
  await expect(page.getByText('Draft validated.', { exact: false })).toHaveCount(0)
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: test.info().outputPath('automation-deployer.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => page.locator('.sidebar').evaluate(sidebar => sidebar.getBoundingClientRect().right)).toBeLessThanOrEqual(0)
  await expect(page.getByRole('heading', { name: 'Deployer details' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: test.info().outputPath('automation-deployer-mobile.png'), fullPage: true })
  await page.getByLabel('Search published automations').fill('studio venue')
  await expect(page.getByLabel('Choose an automation').locator('option')).toHaveCount(2)
  await page.getByLabel('Choose an automation').selectOption(published[1].pubkey)
  await expect(page.getByText('Studio access', { exact: true })).toBeVisible()
  await expect(page.getByText('Deployer metadata is unavailable for this type.')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('automation-catalog.png'), fullPage: true })
  await page.getByRole('button', { name: 'Propose attachment' }).click()
  await expect(page.getByText(/Automation attachment proposal submitted/)).toBeVisible()
  expect(proposed).toBe(published[1].pubkey)
  hideManifest = true
  await page.getByRole('button', { name: 'View proposals' }).click()
  await expect(page.getByRole('region', { name: 'Member proposals' })).toContainText('AttachAutomation')
  await expect(page.getByRole('region', { name: 'Automation proposals' }).getByRole('article')).toHaveCount(0)
  await page.getByRole('button', { name: 'Vote', exact: true }).click()
  const vote = page.getByRole('dialog', { name: /Vote on #5/ })
  await expect(vote.getByRole('alert')).toHaveText('Manifest is missing from the selected network.')
  await expect(vote.getByRole('button', { name: 'Vote YES' })).toBeDisabled()
  await expect(vote.getByRole('button', { name: 'Vote NO' })).toBeEnabled()
  await vote.getByRole('button', { name: 'Cancel' }).click()
  hideManifest = false
  await page.getByRole('button', { name: 'Vote', exact: true }).click()
  await expect(vote.getByText('Studio access', { exact: true })).toBeVisible()
  await expect(vote.getByRole('button', { name: 'Vote YES' })).toBeEnabled()
})
