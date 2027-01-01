import { expect, test } from '@playwright/test'
import { Keypair } from '@solana/web3.js'
import { STORAGE_KEY_WALLET_SECRET } from '../src/in-browser-wallet'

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
  await expect(modal.getByRole('button', { name: /Export Secret Key/ })).toBeDisabled()
  await expect(modal.getByRole('button', { name: 'Connect Wallet', exact: true })).toBeDisabled()

  await expect(modal.getByRole('button', { name: /Overwrite|New Keypair/ })).toHaveCount(0)
  const readStored = () => page.evaluate(key => localStorage.getItem(key), STORAGE_KEY_WALLET_SECRET)
  expect(await readStored()).toBe(stored)

  await modal.getByRole('button', { name: 'Import Key', exact: true }).click()
  await expect(modal.getByText(/Please enter a secret key/)).toBeVisible()
  expect(await readStored()).toBe(stored)

  const restored = Keypair.generate()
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
    await tab.getByLabel('Private key').fill(JSON.stringify(Array.from(Keypair.generate().secretKey)))
  }))
  await page.getByRole('button', { name: 'Import Key' }).click()
  await expect(page.getByText('Wallet imported successfully!')).toBeVisible()
  const address = await page.locator('.wallet-pubkey-display').innerText()
  await other.getByRole('button', { name: 'Import Key' }).click()
  await expect(other.getByText(/A wallet is already saved/)).toBeVisible()
  await other.reload()
  await other.getByRole('button', { name: '⚡ ComFi Wallet', exact: true }).click()
  await other.getByRole('button', { name: /In-Browser Wallet/ }).click()
  await expect(other.locator('.wallet-pubkey-display')).toHaveText(address)
})
