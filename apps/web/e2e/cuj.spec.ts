import { encryptLegacy } from './wallet-password'
import { STORAGE_KEY_WALLET_SECRET } from '../src/in-browser-wallet'
import { expect, test, type Page } from '@playwright/test'

import { createHash } from 'node:crypto'
import { Keypair, PublicKey, Transaction } from '@solana/web3.js'
import { memberBytes, programId, proposalBytes, writer } from '../test/fixtures/governance'
import { toBase58 } from '../src/solana'
import { creator, poolAddress, poolBytes } from '../test/fixtures/pool'

async function showTestPool(page: Page, options: Parameters<typeof poolBytes>[0] = {}) {
  const data = poolBytes(options)
  data.writeUInt32LE(5001, 136)
  data.writeUInt32LE(6000, 199)
  await page.route('http://127.0.0.1:8899/', route => {
    const { method, params, id } = route.request().postDataJSON()
    const context = { slot: 1 }
    if (method === 'getBlockTime') return route.fulfill({ json: { jsonrpc: '2.0', id, result: 1790051252 } })
    if (method === 'getAccountInfo' && params[0] === poolAddress) {
      const value = { owner: programId, lamports: 1, rentEpoch: 0, executable: false, data: [data.toString('base64'), 'base64'] }
      return route.fulfill({ json: { jsonrpc: '2.0', id, result: { context, value } } })
    }
    if (method === 'getProgramAccounts' && params[1]?.withContext) {
      return route.fulfill({ json: { jsonrpc: '2.0', id, result: { context, value: [] } } })
    }
    return route.fallback()
  })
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
  await page.goto('/?dev=true')
  await expect(page.getByTestId('pool-empty-state')).toContainText('No pools found on Localnet.')
  await expect(page.locator('.pool-card')).toHaveCount(0)
  await expect(page.locator('.side-pools button')).toHaveCount(0)
  await expect(page.getByText(/Maple Street Mutual Aid|Eastside Community Garden|Room 204 Family Fund/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Demo', exact: true })).toHaveCount(0)
  await expect(page.locator('.summary-grid article').first()).toContainText('$0.00')
})

test('localnet mock wallet exposes the selected test identity', async ({ page }) => {
  await page.goto('/?dev=true')
  await expect(page.getByTestId('localnet-wallet')).toContainText('Localnet mock wallet connected')
  await expect(page.getByTestId('wallet-status')).toContainText('Mock wallet')
})

test('mock wallet deploys a pool through the local development endpoint', async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/create-pool', async route => {
    await route.fulfill({ json: { pool: 'H3hTVqczBEqDXw4CPNVXnEdeFSNz1jgY7W2oqMVspm9M' } })
  })
  await page.goto('/?dev=true')
  await page.getByTestId('create-pool').click()
  await expect(page.getByRole('status')).toContainText('Pool deployed on localnet: H3hT…pm9M.')
})

test('mock wallet can initialize the localnet deployer before pool creation', async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/initialize', async route => {
    await route.fulfill({ json: { global: 'BVVfYV2AD4KsGWTF3zge1wfH9sb54he1M83UBWazwrNX' } })
  })
  await page.goto('/?dev=true')
  await page.getByTestId('initialize-localnet').click()
  await expect(page.getByRole('status')).toContainText('Localnet deployer initialized: BVVf…wrNX.')
})

test('pool displays live metrics and contains no fabricated activity or actions', async ({ page }) => {
  await showTestPool(page)
  await page.goto('/?dev=true')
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
  await expect(rules.getByText('Sponsored actions')).toHaveCount(0)
  await expect(rules.locator('.chain-spec').filter({ hasText: 'Voting threshold' })).toContainText('50.01%')
  await expect(rules.getByText('$10.00', { exact: true })).toBeVisible()
  await expect(rules.getByText('2 cycles funded in a row', { exact: true })).toBeVisible()
  await page.getByTestId('tab-treasury').click()
  await expect(page.getByText('Loading treasury\u2026')).toHaveCount(0)
  await expect(page.getByText(/Unable to load treasury/)).toHaveCount(0)
  const accounting = page.getByRole('region', { name: 'Financial accounting' })
  await expect(accounting.getByText('$9,007,199,254.74', { exact: true })).toBeVisible()
  await expect(page.getByText(/Yasmine|Maya|Jordan|August contribution/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: /View proposals|Request a payment|Add money/ })).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('pool-metrics-desktop.png'), fullPage: true })
})

test('closing pool shows closure accounting and pending admission rules', async ({ page }) => {
  await showTestPool(page, { closing: true, locked: false, pending: true })
  await page.goto('/?dev=true')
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

test('malformed account data surfaces a load error', async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [{
    address: poolAddress, data: poolBytes().subarray(0, 300).toString('base64'), vaultBalanceAtomic: '100000000',
  }] } }))
  await page.goto('/?dev=true')
  await expect(page.locator('.pool-error')).toContainText('Invalid pool account data length')
  await expect(page.locator('.pool-card')).toHaveCount(0)
})

test('pool metrics fit a mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await showTestPool(page)
  await page.goto('/?dev=true')
  await page.getByTestId('pool-pool-0').click()
  await expect(page.getByRole('heading', { name: 'Quorum health' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: '/tmp/comfi-metrics-mobile.png', fullPage: true })
})

test('Copilot uses decoded metrics and has no fabricated proposals or execution claims', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('comfi_copilot_audit_v1', JSON.stringify([{
      id: 'previous-roll',
      timestamp: 1_789_000_000_000,
      tier: 'supervised',
      actionType: 'roll_cycle',
      title: 'Auto-Rolled Overdue Cycle #1',
      rationale: 'The automation advanced the cycle.',
      confidenceScore: 98,
      status: 'executed',
    }]))
  })
  await showTestPool(page)
  const [control, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from('control'), new PublicKey(poolAddress).toBytes()], new PublicKey(programId))
  const bytes = Buffer.alloc(512)
  createHash('sha256').update('account:Control').digest().copy(bytes, 0, 0, 8)
  bytes[8] = 1
  bytes[9] = bump
  bytes.set(new PublicKey(poolAddress).toBytes(), 10)
  bytes.writeBigUInt64LE(42n, 44)
  let available = true
  await page.route('http://127.0.0.1:8899/', route => {
    const { method, params, id } = route.request().postDataJSON()
    const answer = (result: unknown) => route.fulfill({ json: { jsonrpc: '2.0', id, result } })
    if (method === 'getSlot') return answer(1)
    if (method === 'getTokenAccountBalance') return answer({ context: { slot: 1 }, value: { amount: '100000000' } })
    if (method === 'getAccountInfo' && params[0] !== poolAddress) return answer({ context: { slot: 1 }, value: null })
    if (method === 'getProgramAccounts' && params[1].filters?.[0]?.memcmp?.offset === 10) {
      return answer(available ? [{ pubkey: control.toBase58(), account: { owner: programId,
        lamports: 1, rentEpoch: 0, executable: false, data: [bytes.toString('base64'), 'base64'] } }] : [])
    }
    return route.fallback()
  })
  await page.goto('/?dev=true')
  await page.getByTestId('pool-pool-0').click()
  await page.getByTestId('copilot-toggle-btn').click()
  await page.getByRole('button', { name: /Pool Insights/ }).click()
  await expect(page.getByText('Duration: 2592000 seconds')).toBeVisible()
  await expect(page.getByText('Run Audit to refresh proposals, payments and closure status.')).toBeVisible()
  await expect(page.getByText('Authorize cycle budget')).toHaveCount(0)
  await page.getByRole('button', { name: /Assistant/, exact: false }).click()
  const input = page.getByPlaceholder('Ask Copilot about quorum or cycle deadlines…')
  await input.fill('What is our quorum status?')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText(/Funded participation: 1 \/ 4 \(25.00%\)/)).toBeVisible()
  await input.fill('Execute passed proposals')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText(/No transaction has been submitted/)).toBeVisible()
  await expect(page.getByText(/Transition #42, Open/)).toBeVisible()
  available = false
  for (const [i, query] of ['What is pending?', 'Crank', 'Run'].entries()) {
    await input.fill(query)
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.getByText(/Unable to refresh governance.*No transaction has been submitted/s)).toHaveCount(i + 1)
  }
  await expect(page.getByText(/There are currently no active or pending proposals|No executable proposals found/)).toHaveCount(0)
  await expect(page.locator('.copilot-action-exec-btn')).toHaveCount(0)
  await page.getByRole('button', { name: /Autonomy & Risk/ }).click()
  await expect(page.getByRole('heading', { name: 'Advisory mode' })).toBeVisible()
  await expect(page.getByText(/Supervised and autonomous modes are planned for the browser extension/)).toBeVisible()
  await page.getByRole('button', { name: /Audit Log/ }).click()
  await expect(page.getByText('UNVERIFIED', { exact: true })).toBeVisible()
  await expect(page.getByText('This record has no on-chain confirmation.')).toBeVisible()
  await expect(page.getByText('Auto-Rolled Overdue Cycle #1')).toHaveCount(0)
})

test('user can open ComFi in-browser wallet manager, switch modes, and manage keys', async ({ page }) => {
  await page.addInitScript(() => {
    let attempts = 0
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        async writeText() {
          if (++attempts === 1) throw new DOMException('Clipboard permission denied', 'NotAllowedError')
        },
      },
    })
  })
  await page.addInitScript(({ key, secret }) => localStorage.setItem(key, secret), {
    key: STORAGE_KEY_WALLET_SECRET, secret: JSON.stringify(Array.from(Keypair.generate().secretKey)),
  })
  await page.goto('/?dev=true')

  // Open wallet modal via quick button
  await page.getByRole('button', { name: /ComFi Wallet/i }).click()
  await expect(page.getByRole('heading', { name: 'ComFi Wallet Manager' })).toBeVisible()

  // Switch to in-browser wallet tab
  await page.getByRole('button', { name: /In-Browser Wallet/i }).click()
  await encryptLegacy(page)
  await expect(page.getByText('Active Wallet Address')).toBeVisible()
  await expect(page.getByText('SOL Balance')).toBeVisible()
  await expect(page.getByText('USDC Balance')).toBeVisible()

  const walletModal = page.getByRole('dialog')
  const copyAddress = walletModal.getByRole('button', { name: /Copy Address/i })
  await copyAddress.click()
  await expect(walletModal.getByText('Could not copy to the clipboard.')).toBeVisible()
  await expect(walletModal.getByRole('button', { name: /Copied/i })).toHaveCount(0)
  await copyAddress.click()
  await expect(walletModal.getByRole('button', { name: /Copied/i })).toBeVisible()
  await expect(walletModal.getByText('Could not copy to the clipboard.')).toHaveCount(0)

  const downloaded = page.waitForEvent('download')
  await walletModal.getByRole('button', { name: 'Download encrypted wallet' }).click()
  expect((await downloaded).suggestedFilename()).toBe('comfi-wallet-encrypted.json')
  await expect(walletModal.locator('.export-secret-code')).toHaveCount(0)
  await expect(walletModal.getByRole('button', { name: /Overwrite|New Keypair|Import Key/ })).toHaveCount(0)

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
  await page.goto('/?dev=true')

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
  // The pool's unresolved range starts at zero. RPC order need not match execution order.
  const history = Array.from({ length: 5 }, (_, index) => {
    const bytes = proposalBytes(0, 3)
    bytes.writeBigUInt64LE(BigInt(index), 40)
    const [address] = PublicKey.findProgramAddressSync(
      [Buffer.from('proposal'), poolKey.toBuffer(), bytes.subarray(40, 48)], program,
    )
    return { pubkey: address.toBase58(), account: account(bytes) }
  })
  const rpcHistory = [...history].reverse()
  const proposal = () => {
    const data = writer('Proposal')
    data.key(poolAddress); data.u64(5n); data.key(memberPda); data.byte(5)
    data.key(candidateAddress); data.key(inviterAddress)
    data.u32(1); data.u32(0)
    data.u64(10n); data.u64(10n); data.u64(9n); data.u64(1_800_000_000n); data.u64(1_789_999_999n)
    data.byte(proposalState!); data.byte(255); data.byte(1); data.u32(5001)
    return { pubkey: proposalKey, account: account(Buffer.concat([data.result()], 314)) }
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
      case 'getFeeForMessage': result = { context: { slot: 1 }, value: 5000 }; break
      case 'getBalance': result = { context: { slot: 1 }, value: 1000000000 }; break
      case 'getMinimumBalanceForRentExemption': result = (128 + params[0]) * 6960; break
      case 'getLatestBlockhash': result = { context: { slot: 1 }, value: { blockhash: creator, lastValidBlockHeight: 1000 } }; break
      case 'getBlockHeight': result = 1; break
      case 'getSignatureStatuses': result = { context: { slot: 1 }, value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] }; break
      case 'getProgramAccounts': {
        const filter = params[1].filters[0].memcmp?.bytes
        if (filter === toBase58(tag('account:Member'))) result = [{ pubkey: memberPda, account: account(member) }]
        else if (filter === toBase58(tag('account:Proposal'))) {
          result = proposalState === undefined ? rpcHistory : [proposal(), ...rpcHistory]
        }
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
          expect(instruction.keys.slice(7).map(key => key.pubkey.toBase58())).toEqual(history.map(item => item.pubkey))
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

  await page.goto('/?dev=true')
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

  await page.getByRole('button', { name: 'Approve action' }).click()
  await expect(tracking.getByText('Proposal queued')).toBeVisible({ timeout: 25_000 })
  await expect(tracking.getByTestId('execute-admit-btn')).toHaveCount(0)
  expect(broadcasts).toEqual(['create'])
  proposalState = 2
  await expect(tracking.getByTestId('execute-admit-btn')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText('An admission proposal was approved.')).toBeVisible()
  await page.screenshot({ path: '/tmp/comfi-invite-tracking.png' })
  await tracking.getByTestId('execute-admit-btn').click()
  await page.getByRole('button', { name: 'Approve action' }).click()
  await expect(tracking.getByText('Admitted', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText('An invitee’s admission was confirmed on Solana.')).toBeVisible()
  expect(admitted).toBe(true)
  expect(broadcasts).toEqual(['create', 'execute'])
})

test('provider deploys and publishes an AutomationDeployer and pool tab proposes a configured installation', async ({ page }) => {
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
  const providerProgram = new PublicKey('H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK')
  const bpfLoaderV2 = 'BPFLoader2111111111111111111111111111111111'
  const encodeCatalogEntry = (deployer: PublicKey, typeId: string, title: string) => {
    const strings = [typeId, title, 'A published automation deployer.'].flatMap(value => {
      const length = Buffer.alloc(4)
      length.writeUInt32LE(Buffer.byteLength(value))
      return [length, Buffer.from(value)]
    })
    const verAndSlot = Buffer.alloc(10)
    verAndSlot.writeUInt16LE(1, 0)
    verAndSlot.writeBigUInt64LE(42n, 2)
    return Buffer.concat([
      tag('account:RegisteredAutomationDeployer'),
      Buffer.from([1]),
      deployer.toBuffer(),
      providerProgram.toBuffer(),
      providerProgram.toBuffer(),
      signer.publicKey.toBuffer(),
      verAndSlot,
      ...strings,
      Buffer.from([254]),
    ])
  }
  const published = [
    {
      catalog: Keypair.generate().publicKey,
      deployer: Keypair.generate().publicKey,
      title: 'Court booking',
      typeId: 'comfi/weekly-booking@1',
    },
    {
      catalog: Keypair.generate().publicKey,
      deployer: Keypair.generate().publicKey,
      title: 'Studio access',
      typeId: 'venue/access@2',
    },
  ].map(item => ({
    pubkey: item.catalog.toBase58(),
    deployer: item.deployer.toBase58(),
    account: account(encodeCatalogEntry(item.deployer, item.typeId, item.title)),
  }))
  const installations = new Map<string, ReturnType<typeof account>>()
  const specs = new Map<string, ReturnType<typeof account>>()
  let publishingTransactions = 0
  let proposedInstallation = ''
  let proposedSpecHash = Buffer.alloc(32)
  let proposalKey = ''
  let hideSpec = false
  const proposal = () => {
    const data = writer('Proposal')
    data.key(poolAddress); data.u64(5n); data.key(memberPda); data.byte(6); data.key(proposedInstallation)
    for (const byte of proposedSpecHash) data.byte(byte)
    data.u32(0); data.u32(0)
    for (const value of [9n, 9n, 0n, 1_800_000_000n, 0n]) data.u64(value)
    data.byte(1); data.byte(255); data.byte(0); data.u32(5001); data.byte(0)
    return { pubkey: proposalKey, account: account(Buffer.concat([data.result()], 314)) }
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
  await page.route('http://127.0.0.1:8899/', route => {
    const { method, params, id } = route.request().postDataJSON()
    const context = { slot: 1 }
    if (method === 'getBlockTime') return route.fulfill({ json: { jsonrpc: '2.0', id, result: 1790051252 } })
    let result: unknown
    switch (method) {
      case 'getHealth': result = 'ok'; break
      case 'getGenesisHash': result = creator; break
      case 'getAccountInfo': {
        const target = params[0] as string
        if (target === poolAddress) result = { context, value: account(pool) }
        else if (target === providerProgram.toBase58()) result = { context, value: { data: ['', 'base64'], executable: true, lamports: 1_000_000, owner: bpfLoaderV2, rentEpoch: 0 } }
        else if (installations.has(target)) result = { context, value: installations.get(target)! }
        else if (specs.has(target)) result = { context, value: hideSpec ? null : specs.get(target)! }
        else result = { context, value: published.find(item => item.pubkey === target)?.account ?? null }
        break
      }
      case 'getMultipleAccounts': result = { context, value: params[0].map((address: string) => address === memberPda ? account(member) : null) }; break
      case 'getTokenAccountBalance': result = { context, value: { amount: '100000000', decimals: 6, uiAmount: 100 } }; break
      case 'getSlot': result = 1; break
      case 'getBlockTime': result = 1_790_000_000; break
      case 'getFeeForMessage': result = { context: { slot: 1 }, value: 5000 }; break
      case 'getBalance': result = { context: { slot: 1 }, value: 1000000000 }; break
      case 'getMinimumBalanceForRentExemption': result = (128 + params[0]) * 6960; break
      case 'getLatestBlockhash': result = { context, value: { blockhash: creator, lastValidBlockHeight: 1000 } }; break
      case 'getSignatureStatuses': result = { context, value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] }; break
      case 'getProgramAccounts': {
        const filter = params[1].filters[0].memcmp?.bytes
        if (filter === toBase58(tag('account:Member'))) result = [{ pubkey: memberPda, account: account(member) }]
        else if (filter === toBase58(Buffer.concat([tag('account:RegisteredAutomationDeployer'), Buffer.from([1])]))) result = published.map(({ pubkey, account }) => ({ pubkey, account }))
        else if (filter === toBase58(tag('account:AutomationInstallation'))) result = [...installations.entries()].map(([pubkey, acc]) => ({ pubkey, account: acc }))
        else if (filter === toBase58(tag('account:AutomationProposalSpec'))) result = hideSpec ? [] : [...specs.entries()].map(([pubkey, acc]) => ({ pubkey, account: acc }))
        else if (filter === toBase58(tag('account:Proposal')) && proposalKey) result = [proposal()]
        else result = []
        break
      }
      case 'sendTransaction': {
        const tx = Transaction.from(Buffer.from(params[0], 'base64'))
        expect(tx.verifySignatures()).toBe(true)
        const publishIx = tx.instructions.find(ix => ix.data.subarray(0, 8).equals(tag('global:publish_automation_deployer')))
        if (publishIx) {
          expect(publishIx.data.length).toBe(9)
          expect(publishIx.data[8]).toBe(1)
          const createDeployerIx = tx.instructions[0]
          expect(createDeployerIx.programId.toBase58()).toBe(providerProgram.toBase58())
          expect(createDeployerIx.data.subarray(0, 8)).toEqual(tag('global:create_deployer'))
          let offset = 40
          const readStr = () => {
            const len = createDeployerIx.data.readUInt32LE(offset)
            offset += 4
            const val = createDeployerIx.data.subarray(offset, offset + len).toString('utf8')
            offset += len
            return val
          }
          const dType = readStr(), dTitle = readStr(), dDesc = readStr()
          const verAndSlot = Buffer.alloc(10)
          verAndSlot.writeUInt16LE(1, 0)
          published.push({
            pubkey: publishIx.keys[5].pubkey.toBase58(),
            deployer: publishIx.keys[1].pubkey.toBase58(),
            account: account(Buffer.concat([
              tag('account:RegisteredAutomationDeployer'),
              Buffer.from([1]),
              publishIx.keys[1].pubkey.toBuffer(),
              providerProgram.toBuffer(),
              providerProgram.toBuffer(),
              signer.publicKey.toBuffer(),
              verAndSlot,
              ...[dType, dTitle, dDesc].flatMap(s => { const l = Buffer.alloc(4); l.writeUInt32LE(Buffer.byteLength(s)); return [l, Buffer.from(s)] }),
              Buffer.from([254]),
            ])),
          })
          publishingTransactions++
          result = toBase58(tx.signature!)
          break
        }
        const createPropIx = tx.instructions[tx.instructions.length - 1]
        expect(createPropIx.data.subarray(0, 8)).toEqual(tag('global:create_proposal'))
        expect(createPropIx.data[8]).toBe(6)
        const prepIx = tx.instructions.find(ix => ix.data.subarray(0, 8).equals(tag('global:prepare_automation_installation')))!
        const stageIx = tx.instructions.find(ix => ix.data.subarray(0, 8).equals(tag('global:stage_automation_spec')))!
        const instKey = prepIx.keys[7].pubkey
        const deployerKey = prepIx.keys[2].pubkey
        const instanceKey = prepIx.keys[6].pubkey
        const [instanceAuth] = PublicKey.findProgramAddressSync([Buffer.from('automation_authority'), instanceKey.toBuffer()], providerProgram)
        const instWriter = writer('AutomationInstallation')
        instWriter.key(poolAddress)
        instWriter.key(deployerKey.toBase58())
        instWriter.key(providerProgram.toBase58())
        instWriter.key(providerProgram.toBase58())
        instWriter.key(instanceKey.toBase58())
        instWriter.key(instanceAuth.toBase58())
        instWriter.byte(254) // dispatch bump
        instWriter.byte(0) // Prepared
        instWriter.u64(0n) // slot
        instWriter.byte(0) // None upgrade auth
        instWriter.u64(0n) // gen
        instWriter.u64(0n) // config rev
        instWriter.zeros(32)
        instWriter.u32(6667); instWriter.u64(60n); instWriter.u64(1n); instWriter.byte(0); instWriter.byte(2); instWriter.byte(0); instWriter.byte(0); instWriter.byte(0); instWriter.key(signer.publicKey.toBase58())
        instWriter.zeros(32); instWriter.byte(253)
        installations.set(instKey.toBase58(), account(Buffer.concat([instWriter.result()], 413)))

        const specPda = stageIx.keys[2].pubkey
        specs.set(specPda.toBase58(), account(Buffer.concat([
          tag('account:AutomationProposalSpec'),
          new PublicKey(poolAddress).toBuffer(),
          stageIx.data.subarray(8),
          Buffer.from([252]),
        ])))

        proposalKey = createPropIx.keys[3].pubkey.toBase58()
        proposedInstallation = new PublicKey(createPropIx.data.subarray(9, 41)).toBase58()
        proposedSpecHash = Buffer.from(createPropIx.data.subarray(41, 73))
        expect(createPropIx.keys[5].pubkey.toBase58()).toBe(proposedInstallation)
        expect(createPropIx.keys[6].pubkey.toBase58()).toBe(specPda.toBase58())
        result = toBase58(tx.signature!)
        break
      }
      default: return route.fulfill({ json: { jsonrpc: '2.0', id, error: { code: -32601, message: `Unhandled test RPC: ${method}` } } })
    }
    return route.fulfill({ json: { jsonrpc: '2.0', id, result } })
  })
  await page.goto('/?dev=true')
  await page.getByRole('button', { name: '⚡ ComFi Wallet', exact: true }).click()
  await page.getByRole('button', { name: 'Phantom', exact: true }).click()
  await page.getByRole('button', { name: 'Connect Phantom', exact: true }).click()
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await page.getByRole('navigation').getByRole('button', { name: 'Automations', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Automation deployers' })).toBeVisible()
  await page.getByRole('button', { name: /Use sample · Charity Receipt Rewards Deployer/ }).click()
  await page.getByLabel('Deployer title').fill('Gift receipts deployer')
  await page.getByLabel('Deployer description').fill('Deploys verified charity gift receipt reward automations.')
  await page.getByRole('button', { name: 'Validate deployer' }).click()
  await expect(page.locator('.automation-deployer').getByText('Receipt reward', { exact: true })).toBeVisible()
  await expect(page.getByText(/Deploys per-pool charity receipt reward automation instances/)).toBeVisible()
  await page.getByRole('button', { name: 'Deploy & publish to catalog' }).click()
  await page.getByRole('button', { name: 'Approve action' }).click()
  await expect(page.getByText(/Published automation deployer/)).toBeVisible()
  expect(publishingTransactions).toBe(1)
  expect(proposedInstallation).toBe('')
  await page.getByRole('navigation').getByRole('button', { name: 'My pools' }).click()
  await page.getByTestId('pool-pool-0').click()
  await page.getByTestId('tab-automations').click()
  await expect(page.getByRole('button', { name: 'Deploy & publish to catalog' })).toHaveCount(0)
  await expect(page.getByLabel('Choose an automation').getByRole('option', { name: /Gift receipts deployer/ })).toHaveCount(1)
  await page.getByLabel('Choose an automation').selectOption(published[0].pubkey)
  await expect(page.getByRole('heading', { name: 'Deployer details' })).toBeVisible()
  await expect(page.getByText('Weekly booking', { exact: true })).toBeVisible()
  await expect(page.locator('.automation-deployer').getByText('ComFi Reference Venue Provider', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Instance configuration (JSON)')).toHaveValue(/Riverside Tennis/)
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
  await expect(page.getByText(/Deployer adapter metadata is unavailable in this app build/)).toBeVisible()
  await page.getByLabel('Instance configuration (JSON)').fill('{"limit":4}')
  await expect(page.getByLabel('Include a separate SOL allowance')).toHaveCount(0)
  await expect(page.getByLabel('SOL lifetime cap (lamports)')).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('automation-catalog.png'), fullPage: true })
  await page.getByRole('button', { name: 'Propose installation' }).click()
  await page.getByRole('button', { name: 'Approve action' }).click()
  await expect(page.getByText(/Automation installation proposal submitted/)).toBeVisible()
  expect(proposedInstallation).not.toBe('')
  hideSpec = true
  await page.getByRole('button', { name: 'View proposals' }).click()
  await expect(page.getByRole('region', { name: 'Member proposals' })).toContainText('InstallAutomation')
  await expect(page.getByRole('region', { name: 'Automation proposals' }).getByRole('article')).toHaveCount(0)
  await page.getByRole('button', { name: 'Vote', exact: true }).click()
  const vote = page.getByRole('dialog', { name: /Vote on #5/ })
  await expect(vote.getByRole('alert')).toHaveText('Automation proposal specification is missing from the selected network.')
  await expect(vote.getByRole('button', { name: 'Vote YES' })).toBeDisabled()
  await expect(vote.getByRole('button', { name: 'Vote NO' })).toBeEnabled()
  await vote.getByRole('button', { name: 'Cancel' }).click()
  hideSpec = false
  await page.getByRole('button', { name: 'Vote', exact: true }).click()
  await expect(vote.getByText('{"limit":4}', { exact: true })).toBeVisible()
  await expect(vote.getByRole('button', { name: 'Vote YES' })).toBeEnabled()
  await vote.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'Create Proposal' }).click()
  const dialog = page.getByRole('dialog', { name: 'Create Proposal' })
  await expect(dialog.getByLabel('Target spender').getByRole('option', { name: /Automation/ })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel' }).click()

  // Refresh with the installation active. Only the spending selector can target it.
  const bytes = Buffer.from(installations.get(proposedInstallation)!.data[0], 'base64')
  bytes[8 + 6 * 32 + 1] = 1
  installations.set(proposedInstallation, account(bytes))
  await page.getByTestId('tab-automations').click()
  await page.getByTestId('tab-proposals').click()
  await page.getByRole('button', { name: 'Create Proposal' }).click()
  await dialog.getByLabel('Target spender').selectOption({ label: 'Automation · ' + proposedInstallation.slice(0, 6) + '…' + proposedInstallation.slice(-6) })
  await dialog.getByLabel('USDC limit per cycle').fill('3')
  await expect(dialog.getByText(/grants no voting rights/)).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('automation-usdc-limit.png') })
  await dialog.getByLabel('Proposal type').selectOption('EvictMember')
  await expect(dialog.getByLabel('Target member').getByRole('option', { name: /Automation/ })).toHaveCount(0)
})
