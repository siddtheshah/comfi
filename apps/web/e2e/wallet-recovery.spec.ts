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

  await modal.getByRole('button', { name: /1-Click New Keypair/ }).click()
  await expect(modal.getByRole('button', { name: /Confirm Overwrite/ })).toBeVisible()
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
