import { readFile } from 'node:fs/promises'
import { testPassword, walletPassword } from '../e2e/wallet-password'
import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js'
import { authenticator, accountAddresses, credentialStorageKey, newCredential, openCredential, sealCredential, USER_ACCOUNT_PROGRAM } from '../src/user-account'

test('create, reload, and update a passcode-authenticated UserAccount on the real localnet', async ({ page, browser }, testInfo) => {
  await page.goto('/?dev=true')
  await page.getByRole('button', { name: 'User account', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Connect a base wallet')
  await page.screenshot({ path: testInfo.outputPath('create-wallet.png'), fullPage: true })
  await walletPassword(page)
  await page.getByRole('button', { name: 'Create ComFi wallet' }).click()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download wallet key' }).click()
  const backup = await readFile(await (await download).path(), 'utf8')
  await expect(page.getByRole('button', { name: 'Create UserAccount', exact: true })).toBeEnabled()

  // Only test SOL is provided externally; creation/signing/confirmation/readback
  // all run through the app and the deployed program without mocked endpoints.
  const address = (await page.locator('.account-base code').textContent())!.trim()
  const connection = new Connection('http://127.0.0.1:18899', 'confirmed')
  const funding = await connection.requestAirdrop(new PublicKey(address), 2_000_000_000)
  await expect.poll(async () => (await connection.getSignatureStatuses([funding])).value[0]?.confirmationStatus).toMatch(/confirmed|finalized/)

  const passcode = 'localnet account test passcode'
  await page.getByLabel('Browser passcode', { exact: true }).fill(passcode)
  await page.getByLabel('Confirm passcode', { exact: true }).fill('another passcode')
  await expect(page.getByLabel('Browser passcode', { exact: true })).toHaveValue(passcode)
  await expect(page.getByLabel('Confirm passcode', { exact: true })).toHaveValue('another passcode')
  await page.getByRole('button', { name: 'Create UserAccount', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Passcodes do not match')
  await page.getByLabel('Browser passcode', { exact: true }).fill(passcode)
  await page.getByLabel('Confirm passcode', { exact: true }).fill(passcode)
  await page.getByRole('button', { name: 'Create UserAccount', exact: true }).click()
  await page.getByRole('button', { name: 'Approve profile link' }).click()
  await expect(page.getByRole('status')).toContainText('UserAccount created and verified', { timeout: 30_000 })
  const user = await page.getByTestId('user-account-address').innerText()
  await expect(page.getByTestId('user-account-sequence')).toHaveText('1')
  await expect(page.getByLabel('Browser passcode', { exact: true })).toHaveValue('')
  const saved = await page.evaluate(() => Object.entries(localStorage).find(([key]) => key.startsWith('comfi:user-account:v1:')))
  expect(saved).toBeDefined()
  expect(saved![1]).not.toContain(passcode)
  expect(saved![1]).not.toContain('privateKey')
  const profile = await openCredential(JSON.parse(saved![1]), passcode, saved![0])
  expect(Object.keys(profile).sort()).toEqual(['creationNonce', 'credentialId', 'privateKey', 'userId'])
  expect(profile.privateKey.crv).toBe('P-256')
  expect(JSON.stringify(profile)).not.toContain(testPassword)

  // A portable backup must work after the original wallet has completed setup.
  const fresh = await browser.newPage()
  await fresh.goto(page.url())
  await fresh.getByRole('button', { name: '⚡ ComFi Wallet', exact: true }).click()
  await fresh.getByRole('button', { name: /In-Browser Wallet/ }).click()
  await fresh.getByLabel('Private key').fill(backup)
  await walletPassword(fresh)
  await fresh.getByRole('button', { name: 'Import Key' }).click()
  await expect(fresh.locator('.wallet-pubkey-display')).toHaveText(address)
  await fresh.close()

  // Log out of the loaded UserAccount and verify state resets
  await expect(page.getByRole('button', { name: 'Log out', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Log out', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Logged out of UserAccount')
  await expect(page.getByTestId('user-account-address')).toBeHidden()
  await expect(page.getByRole('button', { name: 'Load account', exact: true })).toBeVisible()

  // Attempt loading with a wrong passcode while logged out
  await page.getByLabel('Browser passcode', { exact: true }).fill('wrong account passcode')
  await page.getByRole('button', { name: 'Load account', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Incorrect passcode')
  expect(await page.evaluate(key => localStorage.getItem(key), saved![0])).toBe(saved![1])

  // Log back in with the correct passcode
  await page.getByLabel('Browser passcode', { exact: true }).fill(passcode)
  await page.getByRole('button', { name: 'Load account', exact: true }).click()
  await expect(page.getByTestId('user-account-address')).toHaveText(user)
  await expect(page.getByRole('button', { name: 'Log out', exact: true })).toBeVisible()

  await page.reload()
  await page.getByRole('button', { name: 'User account', exact: true }).click()
  await walletPassword(page, false)
  await page.getByRole('button', { name: 'Unlock ComFi wallet' }).click()
  await page.getByLabel('Browser passcode', { exact: true }).fill(passcode)
  await page.getByRole('button', { name: 'Load account', exact: true }).click()
  await expect(page.getByTestId('user-account-address')).toHaveText(user)

  const label = 'My first ComFi profile'
  await page.getByLabel('Profile label', { exact: true }).fill(label)
  await page.getByLabel('Browser passcode', { exact: true }).fill(passcode)
  await page.getByRole('button', { name: 'Send test update', exact: true }).click()
  await page.getByRole('button', { name: 'Approve action' }).click()
  await expect(page.getByRole('status')).toContainText('Profile reference updated and verified', { timeout: 30_000 })
  const hash = createHash('sha256').update(label).digest('hex')
  await expect(page.getByTestId('user-account-profile')).toHaveText(hash)
  await expect(page.getByTestId('user-account-sequence')).toHaveText('2')
  const onChain = await connection.getAccountInfo(new PublicKey(user))
  expect(onChain!.data.subarray(69, 101).toString('hex')).toBe(hash)
  await page.screenshot({ path: '/tmp/comfi-user-account-ui.png', fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => page.locator('.sidebar').evaluate(element => element.getBoundingClientRect().right)).toBeLessThanOrEqual(0)
  await page.screenshot({ path: '/tmp/comfi-user-account-mobile.png', fullPage: true })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  // Recovery preserves the stable identity and checks the wallet/chain binding.
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.evaluate(key => localStorage.removeItem(key), saved![0])
  await page.getByRole('button', { name: 'My pools', exact: true }).click()
  await page.getByRole('button', { name: 'User account', exact: true }).click()
  const restore = page.getByLabel('Restore encrypted backup', { exact: true })
  await restore.setInputFiles({ name: 'wrong-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ storageKey: 'other-wallet', credential: JSON.parse(saved![1]) })) })
  await expect(page.getByRole('alert')).toContainText('different base wallet or localnet')
  expect(await page.evaluate(key => localStorage.getItem(key), saved![0])).toBeNull()
  await restore.setInputFiles({ name: 'account-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ storageKey: saved![0], credential: JSON.parse(saved![1]) })) })
  await expect(page.getByRole('status')).toContainText('Encrypted backup restored')
  await page.getByLabel('Browser passcode', { exact: true }).fill(passcode)
  await page.getByRole('button', { name: 'Load account', exact: true }).click()
  await expect(page.getByTestId('user-account-address')).toHaveText(user)
  await expect(page.getByTestId('user-account-sequence')).toHaveText('2')
  await expect(page.getByTestId('user-account-profile')).toHaveText(hash)
})

test('a legacy creation conflict can be recovered with the original encrypted key', async ({ page }) => {
  await page.goto('/?dev=true')
  await page.getByRole('button', { name: 'User account', exact: true }).click()
  await walletPassword(page)
  await page.getByRole('button', { name: 'Create ComFi wallet' }).click()
  await page.getByRole('button', { name: 'Download wallet key' }).click()
  await expect(page.getByRole('button', { name: 'Create UserAccount', exact: true })).toBeEnabled()

  const wallet = new PublicKey((await page.locator('.account-base code').innerText()).trim())
  const rpcUrl = 'http://127.0.0.1:18899'
  const connection = new Connection(rpcUrl, 'confirmed')
  const funding = await connection.requestAirdrop(wallet, 2_000_000_000)
  await expect.poll(async () => (await connection.getSignatureStatuses([funding])).value[0]?.confirmationStatus).toMatch(/confirmed|finalized/)

  const { creationNonce, ...legacyCredential } = await newCredential(wallet)
  legacyCredential.userId = creationNonce!
  const oldAuth = await authenticator(legacyCredential)
  const old = await accountAddresses(oldAuth, wallet)
  const storageKey = credentialStorageKey(await connection.getGenesisHash(), wallet)
  const passcode = 'localnet recovery passcode'
  const legacy = await sealCredential(legacyCredential, passcode, storageKey)
  const oldData = Buffer.alloc(102)
  createHash('sha256').update('account:UserAccount').digest().copy(oldData, 0, 0, 8)
  oldData[8] = 1
  Buffer.from(oldAuth.userId).copy(oldData, 9)
  // Supply an occupied legacy account fixture with no matching links. The bound
  // account's transaction and readback still use the deployed validator.
  await page.route(`${rpcUrl}/`, async route => {
    const request = route.request().postDataJSON()
    if (request?.method !== 'getMultipleAccounts' || request.params[0][0] !== old.user.toBase58()) return route.continue()
    await route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { jsonrpc: '2.0', id: request.id, result: { context: { slot: 1 }, value: [
        { data: [oldData.toString('base64'), 'base64'], executable: false, lamports: 2_000_000, owner: USER_ACCOUNT_PROGRAM.toBase58(), rentEpoch: 0 },
        null, null,
      ] } },
    })
  })

  await page.getByLabel('Restore encrypted backup').setInputFiles({
    name: 'legacy-account.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ storageKey, credential: legacy })),
  })
  const passcodeField = page.getByLabel('Browser passcode', { exact: true })
  await passcodeField.fill(passcode)
  await page.getByRole('button', { name: 'Load account', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('The old UserAccount ID is occupied')
  const readRecord = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)!), storageKey)
  expect(await readRecord()).toEqual(legacy)
  await page.screenshot({ path: '/tmp/comfi-user-account-recovery.png', fullPage: true })

  await passcodeField.fill(passcode)
  await page.getByRole('button', { name: 'Recover with saved key', exact: true }).click()
  await page.getByRole('button', { name: 'Approve profile link' }).click()
  await expect(page.getByRole('status')).toContainText('UserAccount created and verified', { timeout: 30_000 })
  const recovered = await readRecord()
  expect(recovered.legacy).toEqual(legacy)
  const unlocked = await openCredential(recovered, passcode, storageKey)
  expect(unlocked.privateKey).toEqual(legacyCredential.privateKey)
  expect(unlocked.credentialId).toBe(legacyCredential.credentialId)
  const { user } = await accountAddresses(await authenticator(unlocked), wallet)
  expect(user.equals(old.user)).toBe(false)
  await expect(page.getByTestId('user-account-address')).toHaveText(user.toBase58())
})

test('external consent and interrupted app wallet linking preserve both signers and the intended profile', async ({ page }, testInfo) => {
  const rpc = 'http://127.0.0.1:18899'
  const connection = new Connection(rpc, 'confirmed')
  const extension = Keypair.generate()
  const address = extension.publicKey.toBase58()
  const signed: Transaction[] = []
  await page.exposeFunction('approveFixture', (bytes: number[]) => {
    const tx = Transaction.from(Buffer.from(bytes))
    expect(tx.feePayer?.toBase58()).toBe(address)
    expect(tx.instructions).toHaveLength(2)
    expect(tx.instructions[1].programId.equals(USER_ACCOUNT_PROGRAM)).toBe(true)
    tx.partialSign(extension)
    expect(tx.verifySignatures()).toBe(true)
    signed.push(tx)
    return Array.from(tx.signature!)
  })
  await page.addInitScript(address => {
    const publicKey = { toBase58: () => address }
    Object.assign(window, { solana: {
      isPhantom: true, publicKey, connect: async () => ({ publicKey }),
      disconnect: async () => {}, on: () => {}, removeListener: () => {},
      signTransaction: async (tx: Transaction) => {
        const fixture = window as unknown as { approveFixture: (bytes: number[]) => Promise<number[]>; Buffer: typeof Buffer }
        const signature = await fixture.approveFixture(Array.from(tx.serialize({ requireAllSignatures: false })))
        tx.addSignature(tx.feePayer!, fixture.Buffer.from(signature))
        return tx
      },
    } })
  }, address)

  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const connect = async () => {
    await click('⚡ ComFi Wallet')
    await click('Phantom')
    await click('Connect Phantom')
    await click('Set up or load profile')
    await expect(page.locator('.account-base').first()).toContainText(address)
  }
  const pass = 'profile fixture passcode'
  const unlock = () => page.getByLabel('Browser passcode', { exact: true }).fill(pass)
  await page.goto('/?dev=true')
  await connect()
  expect(signed).toHaveLength(0)
  await unlock()
  await page.getByLabel('Confirm passcode').fill(pass)
  await click('Create UserAccount')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('SOL shortfall')
  await expect(dialog).toContainText(address)
  await click('Cancel')
  await expect(page.getByRole('alert')).toContainText('Wallet review cancelled.')
  expect(signed).toHaveLength(0)
  const funding = await connection.requestAirdrop(extension.publicKey, 1_000_000_000)
  await expect.poll(async () => (await connection.getSignatureStatuses([funding])).value[0]?.confirmationStatus).toMatch(/confirmed|finalized/)
  await unlock()
  await click('Create or recover account')
  await click('Approve profile link')
  await expect(page.getByTestId('user-account-sequence')).toHaveText('1')
  const profile = await page.getByTestId('user-account-address').innerText()
  expect(signed).toHaveLength(1)

  await walletPassword(page)
  await click('Create ComFi wallet')
  await expect(page.getByRole('button', { name: 'Review wallet link' })).toBeDisabled()
  const target = await page.locator('.account-base').last().locator('code').innerText()
  await page.screenshot({ path: testInfo.outputPath('backup.png'), fullPage: true })
  const review = async () => {
    await click('Download wallet key')
    await unlock()
    await click('Review wallet link')
  }
  await review()
  await expect(dialog).toContainText(profile)
  await expect(dialog).toContainText(target)
  await expect(dialog).toContainText(address)
  await dialog.screenshot({ path: testInfo.outputPath('link.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => page.locator('.sidebar').evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(0)
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('link-mobile.png') })
  await page.setViewportSize({ width: 1280, height: 900 })
  // Interrupt confirmation only. The transaction still reaches the actual validator.
  await page.route(rpc, async route => {
    const request = route.request().postDataJSON()
    if (request.method !== 'getSignatureStatuses') return route.continue()
    return route.fulfill({ json: { jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Fixture confirmation interrupted' } } })
  })
  await click('Approve profile link')
  await expect(page.locator('.account-error')).toContainText('Fixture confirmation interrupted')
  expect(signed).toHaveLength(2)
  expect(signed[1].signatures.map(s => s.publicKey.toBase58())).toEqual([address, target])
  const link = signed[1].instructions[1].keys[6].pubkey
  await expect.poll(async () => (await connection.getAccountInfo(link))?.data[72]).toBe(1)
  await page.unroute(rpc)
  await page.reload()
  await connect()
  await unlock()
  await click('Load account')
  await expect(page.getByTestId('user-account-address')).toHaveText(profile)
  await walletPassword(page, false)
  await click('Unlock ComFi wallet')
  await expect(page.locator('.account-base').last()).toContainText(target)
  await review()
  await expect(page.getByRole('status')).toContainText('Wallet link verified')
  await expect(page.getByTestId('user-account-sequence')).toHaveText('2')
  expect(signed).toHaveLength(2)
  expect(await connection.getBalance(new PublicKey(target))).toBe(0)
  await click('⚡ ComFi Wallet')
  await click('⚡ In-Browser Wallet')
  await expect(page.locator('.wallet-pubkey-display')).toHaveText(target)
  await click('Done')
  await unlock()
  await click('Load account')
  await expect(page.getByTestId('user-account-address')).toHaveText(profile)
  await expect(page.getByTestId('user-account-sequence')).toHaveText('2')
  expect(signed).toHaveLength(2)
})

test('simultaneous starts in two tabs create only one recoverable app wallet', async ({ page, context }) => {
  const other = await context.newPage()
  const tabs = [page, other]
  await Promise.all(tabs.map(async tab => {
    await tab.goto('/?dev=true')
    await tab.getByRole('button', { name: 'User account', exact: true }).click()
    await walletPassword(tab)
    await expect(tab.getByRole('button', { name: 'Create ComFi wallet' })).toBeEnabled()
  }))

  // Queue both tabs behind a held lock so neither can win before both have started.
  await page.evaluate(() => new Promise<void>(ready => {
    void navigator.locks.request('comfi:wallet-storage', () => new Promise<void>(release => {
      window.addEventListener('release-wallet-lock', () => release(), { once: true })
      ready()
    }))
  }))
  await Promise.all(tabs.map(tab => tab.getByRole('button', { name: 'Create ComFi wallet' }).click()))
  await expect.poll(() => page.evaluate(async () =>
    (await navigator.locks.query()).pending?.filter(lock => lock.name === 'comfi:wallet-storage').length
  )).toBe(2)
  await page.evaluate(() => window.dispatchEvent(new Event('release-wallet-lock')))
  const backupVisible = () => Promise.all(tabs.map(tab => tab.getByRole('button', { name: 'Download wallet key' }).isVisible()))
  await expect.poll(async () => (await backupVisible()).filter(Boolean).length).toBe(1)
  const winner = (await backupVisible()).indexOf(true)
  const address = await tabs[winner].locator('.account-base code').innerText()
  const loser = tabs[1 - winner]
  await expect(loser.locator('.account-error')).toHaveText('A wallet is already saved. Reopen it to continue.')
  await loser.reload()
  await loser.getByRole('button', { name: 'User account', exact: true }).click()
  await walletPassword(loser, false)
  await loser.getByRole('button', { name: 'Unlock ComFi wallet' }).click()
  await expect(loser.locator('.account-base code')).toHaveText(address)
  await expect(loser.getByTestId('start-pool')).toBeDisabled()
})
