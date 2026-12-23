import { expect, test } from '@playwright/test'
import { PublicKey } from '@solana/web3.js'

const program = new PublicKey('3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP')
const [global] = PublicKey.findProgramAddressSync([Buffer.from('global')], program)
const systemProgram = '11111111111111111111111111111111'
const account = (owner: string, executable = false) => ({
  owner, executable, lamports: 1250, data: ['AQI=', 'base64'], rentEpoch: 0,
})

test('inspects the deployment and account addresses on the selected network', async ({ page }) => {
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [] } }))
  for (const [endpoint, slot] of [['http://127.0.0.1:8899/', 123], ['https://api.devnet.solana.com/', 456]] as const) {
    await page.route(endpoint, route => {
      const { id, method, params } = route.request().postDataJSON()
      let result: unknown
      switch (method) {
        case 'getMultipleAccounts':
          expect(params[0]).toEqual([program.toBase58(), global.toBase58()])
          result = { context: { slot }, value: slot === 123 ? [account(systemProgram, true), account(program.toBase58())] : [null, null] }
          break
        case 'getAccountInfo':
          result = { context: { slot }, value: params[0] === global.toBase58() ? account(program.toBase58()) : null }
          break
        case 'getProgramAccounts':
          result = []
          break
        default:
          expect(method).toBe('getHealth')
          result = 'ok'
      }
      return route.fulfill({ json: { jsonrpc: '2.0', id, result } })
    })
  }
  await page.goto('/?dev=true')
  await page.getByRole('button', { name: 'Chain inspector' }).click()
  const deployment = page.getByRole('region', { name: 'Deployment' })
  await expect(deployment).toContainText('Confirmed slot123')
  await expect(deployment.getByText('Executable', { exact: true })).toBeVisible()
  await deployment.getByRole('button', { name: 'Inspect global config' }).click()
  const lookup = page.getByRole('region', { name: 'Look up on-chain data' })
  await expect(lookup).toContainText('1,250 lamports')
  await expect(lookup).toContainText('0102')
  await lookup.getByRole('textbox', { name: 'Account address', exact: true }).fill(systemProgram)
  await lookup.getByRole('button', { name: 'Inspect', exact: true }).click()
  await expect(lookup.getByRole('alert')).toHaveText('Account not found on the selected network.')
  await lookup.getByRole('textbox', { name: 'Account address', exact: true }).fill('123')
  await lookup.getByRole('button', { name: 'Inspect', exact: true }).click()
  await expect(lookup.getByRole('alert')).toContainText('Invalid public key input')

  await page.getByLabel('Solana network', { exact: true }).selectOption('devnet')
  await expect(page.getByRole('heading', { name: 'Chain inspector' })).toBeVisible()
  await expect(deployment).toContainText('Confirmed slot456')
  await expect(deployment.getByText('Account missing', { exact: true })).toHaveCount(2)
  await expect(lookup.getByLabel('Account address')).toHaveValue('')
  await expect(lookup.getByRole('alert')).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test('rejects malformed signatures before looking up a transaction', async ({ page }) => {
  let transactionRequests = 0
  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({ json: { pools: [] } }))
  await page.route('http://127.0.0.1:8899/', route => {
    const { id, method } = route.request().postDataJSON()
    if (method === 'getTransaction') transactionRequests++
    const result = method === 'getMultipleAccounts' ? { context: { slot: 10 }, value: [null, null] }
      : method === 'getTransaction' ? null : 'ok'
    return route.fulfill({ json: { jsonrpc: '2.0', id, result } })
  })
  await page.goto('/?dev=true')
  await page.getByRole('button', { name: 'Chain inspector' }).click()
  const lookup = page.getByRole('region', { name: 'Look up on-chain data' })
  await lookup.getByLabel('Lookup type').selectOption('transaction')
  await lookup.getByLabel('Transaction signature').fill('123')
  await lookup.getByRole('button', { name: 'Inspect', exact: true }).click()
  await expect(lookup.getByRole('alert')).toHaveText('Enter a 64-byte Solana transaction signature in Base58.')
  expect(transactionRequests).toBe(0)

  await lookup.getByLabel('Transaction signature').fill('1'.repeat(64))
  await lookup.getByRole('button', { name: 'Inspect', exact: true }).click()
  await expect(lookup.getByRole('alert')).toHaveText('Transaction not found on the selected network.')
  expect(transactionRequests).toBe(1)
})
