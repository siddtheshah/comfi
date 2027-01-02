import { expect, type Page } from '@playwright/test'

export const testPassword = 'test-only wallet password'

export async function walletPassword(page: Page, confirm = true) {
  await page.getByLabel('Wallet password', { exact: true }).fill(testPassword)
  if (confirm) await page.getByLabel('Confirm wallet password').fill(testPassword)
}

export async function encryptLegacy(page: Page) {
  await walletPassword(page)
  await page.getByRole('button', { name: 'Encrypt wallet' }).click()
  await expect(page.getByRole('button', { name: 'Lock wallet', exact: true })).toBeVisible()
}
