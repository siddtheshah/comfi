import { testPassword, walletPassword } from './wallet-password'
import { expect, test } from '@playwright/test'
import { Keypair } from '@solana/web3.js'
import { STORAGE_KEY_WALLET_SECRET, toBase58 } from '../src/in-browser-wallet'

test('an unreadable stored wallet remains intact until an explicit recovery action', async ({ page }) => {
  const stored = '{"legacyKey":"unreadable"}'
  await page.addInitScript(({ key, value }) => {
    localStorage.setItem(key, value)
  }, { key: STORAGE_KEY_WALLET_SECRET, value: stored })
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [] } }))
  await page.route('http://127.0.0.1:8899/', route => {
    const { id, method } = route.request().postDataJSON()
    const result = method === 'getHealth' ? 'ok' : method === 'getBalance' ? { value: 0 } : { value: [] }
    return route.fulfill({ json: { jsonrpc: '2.0', id, result } })
  })

  await page.goto('/?dev=true')
  await expect(page.getByRole('alert')).toContainText('The in-browser wallet could not be opened')
  await page.getByRole('button', { name: 'Recover wallet' }).click()
  const modal = page.getByRole('dialog')
  await expect(modal.getByRole('alert')).toContainText('Existing key data is preserved')
  await expect(modal.getByRole('button', { name: /Download encrypted wallet/ })).toHaveCount(0)
  await expect(modal.getByRole('button', { name: 'Connect Wallet', exact: true })).toBeDisabled()

  await expect(modal.getByRole('button', { name: /Overwrite|New Keypair/ })).toHaveCount(0)
  const readStored = () => page.evaluate(key => localStorage.getItem(key), STORAGE_KEY_WALLET_SECRET)
  expect(await readStored()).toBe(stored)

  await modal.getByRole('button', { name: 'Import Key', exact: true }).click()
  await expect(modal.getByText(/Please enter a secret key/)).toBeVisible()
  expect(await readStored()).toBe(stored)

  await walletPassword(page)
  await modal.getByLabel('Confirm wallet password').fill('different wallet password')
  await modal.getByLabel('Private key').fill(JSON.stringify([...Keypair.generate().secretKey]))
  await modal.getByRole('button', { name: 'Import Key' }).click()
  await expect(modal.getByText('Wallet passwords do not match.')).toBeVisible()
  expect(await readStored()).toBe(stored)

  const restored = Keypair.generate()
  await walletPassword(page)
  await modal.getByLabel('Private key', { exact: true }).fill(JSON.stringify(Array.from(restored.secretKey)))
  await modal.getByRole('button', { name: 'Import Key', exact: true }).click()
  await expect(modal.getByText(restored.publicKey.toBase58(), { exact: true })).toBeVisible()
  await expect(modal.getByText('Wallet imported successfully!')).toBeVisible()
  await expect(modal.getByText('Existing key data is preserved', { exact: false })).toHaveCount(0)
  expect(await readStored()).not.toBe(stored)
})

test('a stale recovery tab cannot overwrite a key restored in another tab', async ({ page, context }) => {
  await context.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [] } }))
  await context.route('http://127.0.0.1:8899/', route => {
    const { id, method } = route.request().postDataJSON()
    const result = method === 'getHealth' ? 'ok' : method === 'getBalance' ? { value: 0 } : { value: [] }
    return route.fulfill({ json: { jsonrpc: '2.0', id, result } })
  })
  await page.goto('/?dev=true')
  await page.evaluate(key => localStorage.setItem(key, 'damaged'), STORAGE_KEY_WALLET_SECRET)
  const other = await context.newPage()
  await Promise.all([page, other].map(async tab => {
    await tab.goto('/?dev=true')
    await tab.getByRole('button', { name: 'Recover wallet' }).click()
    await walletPassword(tab)
    await tab.getByLabel('Private key').fill(JSON.stringify(Array.from(Keypair.generate().secretKey)))
  }))
  await page.getByRole('button', { name: 'Import Key' }).click()
  await expect(page.getByText('Wallet imported successfully!')).toBeVisible()
  const address = await page.locator('.wallet-pubkey-display').innerText()
  await expect(other.getByRole('button', { name: 'Import Key' })).toHaveCount(0)
  await walletPassword(other, false)
  await other.getByRole('button', { name: 'Unlock wallet' }).click()
  await expect(other.locator('.wallet-pubkey-display')).toHaveText(address)
})

test('idle lock requires a fresh unlock and keeps wallet secrets out of application outputs', async ({ page }) => {
  await page.clock.install()
  const outputs: string[] = []
  page.on('console', message => outputs.push(message.text()))
  page.on('pageerror', error => outputs.push(error.message))
  page.on('request', request => outputs.push(request.url(), request.postData() ?? ''))
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [] } }))
  await page.route('http://127.0.0.1:8899/', route => {
    const { id, method } = route.request().postDataJSON()
    const result = method === 'getHealth' ? 'ok' : method === 'getBalance' ? { value: 0 } : { value: [] }
    return route.fulfill({ json: { jsonrpc: '2.0', id, result } })
  })
  await page.goto('/?dev=true')
  await page.getByRole('button', { name: '⚡ ComFi Wallet', exact: true }).click()
  await page.getByRole('button', { name: /In-Browser Wallet/ }).click()
  const pair = Keypair.generate()
  const secret = JSON.stringify([...pair.secretKey])
  await page.getByLabel('Private key').fill(secret)
  await walletPassword(page)
  await page.getByRole('button', { name: 'Import Key' }).click()
  const address = page.locator('.wallet-pubkey-display')
  await expect(address).toHaveText(pair.publicKey.toBase58())
  await page.clock.fastForward(301_000)
  await expect(address).not.toHaveText(pair.publicKey.toBase58())
  const unlock = page.getByRole('button', { name: 'Unlock wallet' })
  await unlock.scrollIntoViewIfNeeded()
  await page.screenshot({ path: test.info().outputPath('wallet-locked.png') })
  await page.getByLabel('Wallet password', { exact: true }).fill('wrong password')
  await unlock.click()
  await expect(page.getByText('Invalid wallet backup or password.')).toBeVisible()
  await walletPassword(page, false)
  await unlock.click()
  await expect(address).toHaveText(pair.publicKey.toBase58())
  await page.getByRole('button', { name: 'Lock wallet', exact: true }).click()
  await expect(unlock).toBeVisible()
  outputs.push(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.body.innerText])))
  for (const sensitive of [secret, toBase58(pair.secretKey), Buffer.from(pair.secretKey).toString('base64'), testPassword]) {
    expect(outputs.some(value => value.includes(sensitive))).toBe(false)
  }
})
