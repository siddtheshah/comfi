import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { Keypair, PublicKey, Transaction } from '@solana/web3.js'
import { TOKEN_PROGRAM, tokenAddress } from '../src/pool-setup'
import { toBase58 } from '../src/solana'
import { memberBytes, programId, writer } from '../test/fixtures/governance'
import { creator, poolAddress, poolBytes } from '../test/fixtures/pool'

test('a signing wallet can join an open pool, deposit USDC, and see both confirmed amounts in member history', async ({ page }) => {
  const keypair = Keypair.fromSeed(new Uint8Array(32).fill(7))
  const wallet = keypair.publicKey.toBase58()
  const program = new PublicKey(programId)
  const mint = Keypair.fromSeed(new Uint8Array(32).fill(4)).publicKey
  const source = tokenAddress(keypair.publicKey, mint)
  const [global] = PublicKey.findProgramAddressSync([Buffer.from('global')], program)
  const [member] = PublicKey.findProgramAddressSync([Buffer.from('member'), new PublicKey(poolAddress).toBuffer(), keypair.publicKey.toBuffer()], program)
  const globalData = writer('GlobalConfig')
  globalData.key(creator)
  globalData.key(mint.toBase58())
  globalData.zeros(74)
  const mintData = Buffer.alloc(82)
  mintData[44] = 6
  mintData[45] = 1
  const tokenData = Buffer.alloc(165)
  mint.toBuffer().copy(tokenData)
  keypair.publicKey.toBuffer().copy(tokenData, 32)
  tokenData.writeBigUInt64LE(100_000_000n, 64)
  tokenData[108] = 1
  const memberData = memberBytes()
  keypair.publicKey.toBuffer().copy(memberData, 40)
  const pool = poolBytes({ open: true, locked: false })
  pool.writeUInt32LE(5001, 136)
  const account = (data: Buffer, owner = programId) => ({
    data: [data.toString('base64'), 'base64'], owner, executable: false, lamports: 1, rentEpoch: 0,
  })
  const context = (value: unknown) => ({ context: { slot: 1 }, value })
  const tag = (name: string) => createHash('sha256').update(name).digest().subarray(0, 8)
  const transactions = new Map<string, Transaction>()
  let joined = false

  await page.addInitScript(({ address, secret }) => {
    Object.assign(window, {
      solana: {
        isPhantom: true,
        connect: async () => ({ publicKey: { toBase58: () => address } }),
        disconnect: async () => {},
        on: () => {},
        removeListener: () => {},
        signTransaction: async (transaction: Transaction) => {
          transaction.partialSign({ publicKey: transaction.feePayer!, secretKey: new Uint8Array(secret) })
          return transaction
        },
      },
    })
  }, { address: wallet, secret: Array.from(keypair.secretKey) })

  await page.route('**/__comfi/mock-wallet/pools', route => route.fulfill({
    json: { pools: [{ address: poolAddress, data: pool.toString('base64'), vaultBalanceAtomic: '100000000' }] },
  }))
  await page.route('http://127.0.0.1:8899/', route => {
    const rpc = ({ method, params, id }: { method: string; params: any[]; id: string }) => {
      let result: unknown
      switch (method) {
        case 'getHealth': result = 'ok'; break
        case 'getSlot': result = 1; break
        case 'getBlockTime': result = 1790051252; break
        case 'getAccountInfo':
          result = context(params[0] === poolAddress ? account(pool)
            : params[0] === global.toBase58() ? account(globalData.result())
              : params[0] === mint.toBase58() ? account(mintData, TOKEN_PROGRAM.toBase58()) : null)
          break
        case 'getMultipleAccounts':
          result = context(params[0].map((address: string) => joined && address === member.toBase58() ? account(memberData) : null))
          break
        case 'getProgramAccounts':
          result = joined && params[1].filters[0].memcmp?.bytes === toBase58(tag('account:Member'))
            ? [{ pubkey: member.toBase58(), account: account(memberData) }] : []
          break
        case 'getTokenAccountBalance':
          result = context({ amount: '100000000', decimals: 6, uiAmount: 100 })
          break
        case 'getTokenAccountsByOwner':
          expect(params[0]).toBe(wallet)
          expect(params[1]).toEqual({ mint: mint.toBase58() })
          result = context([{ pubkey: source.toBase58(), account: account(tokenData, TOKEN_PROGRAM.toBase58()) }])
          break
        case 'getLatestBlockhash':
          result = context({ blockhash: creator, lastValidBlockHeight: 1000 })
          break
        case 'sendTransaction': {
          const transaction = Transaction.from(Buffer.from(params[0], 'base64'))
          expect(transaction.verifySignatures()).toBe(true)
          expect(transaction.instructions).toHaveLength(1)
          const [instruction] = transaction.instructions
          expect(instruction.programId.toBase58()).toBe(programId)
          expect(instruction.keys[2].pubkey.toBase58()).toBe(poolAddress)
          if (!joined) {
            expect(instruction.data.subarray(0, 8)).toEqual(tag('global:join_pool'))
            expect(instruction.data.readBigUInt64LE(8)).toBe(10_000_000n)
            expect(instruction.keys[5].pubkey.toBase58()).toBe(member.toBase58())
            joined = true
            pool.writeUInt32LE(5, 116)
          } else {
            expect(instruction.data.subarray(0, 8)).toEqual(tag('global:deposit'))
            expect(instruction.data.readBigUInt64LE(8)).toBe(1_234_567n)
            expect(instruction.keys[3].pubkey.toBase58()).toBe(member.toBase58())
          }
          const signature = toBase58(transaction.signature!)
          transactions.set(signature, transaction)
          result = signature
          break
        }
        case 'getSignatureStatuses':
          result = context(params[0].map((signature: string) =>
            transactions.has(signature) ? { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' } : null))
          break
        case 'getSignaturesForAddress':
          expect(params[0]).toBe(poolAddress)
          result = [...transactions.keys()].reverse().map(signature => ({ signature, slot: 1, err: null, memo: null }))
          break
        case 'getTransaction': {
          const transaction = transactions.get(params[0])!
          result = {
            slot: 1,
            blockTime: 1790051252,
            meta: { err: null, fee: 5000, preBalances: [], postBalances: [] },
            transaction: {
              signatures: [params[0]],
              message: {
                accountKeys: [],
                recentBlockhash: creator,
                instructions: transaction.instructions.map(ix => ({
                  programId: ix.programId.toBase58(),
                  accounts: ix.keys.map(key => key.pubkey.toBase58()),
                  data: toBase58(ix.data),
                })),
              },
            },
          }
          break
        }
        default: return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unhandled test RPC: ${method}` } }
      }
      return { jsonrpc: '2.0', id, result }
    }
    const request = route.request().postDataJSON()
    return route.fulfill({ json: Array.isArray(request) ? request.map(rpc) : rpc(request) })
  })

  await page.goto('/')
  await page.getByRole('button', { name: '⚡ ComFi Wallet', exact: true }).click()
  await page.getByRole('button', { name: 'Phantom', exact: true }).click()
  await page.getByRole('button', { name: 'Connect Phantom', exact: true }).click()
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await page.getByTestId('pool-pool-0').click()
  await page.getByTestId('tab-people').click()
  await page.getByRole('button', { name: 'Join Pool', exact: true }).click()

  const join = page.getByLabel('Initial deposit (USDC)')
  await join.fill('10')
  await page.getByTestId('my-membership-section').screenshot({ path: '/tmp/comfi-membership-join.png' })
  await join.fill('9')
  await page.getByRole('button', { name: 'Join Pool', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('The initial deposit is below the pool minimum.')
  expect(transactions.size).toBe(0)
  await join.fill('10')
  await page.getByRole('button', { name: 'Join Pool', exact: true }).click()
  await expect(page.getByText('Confirmed transaction:')).toBeVisible()
  await expect(page.getByText('Your Membership Overview')).toBeVisible()

  await page.getByLabel('Amount (USDC)').fill('1.234567')
  await page.getByRole('button', { name: 'Deposit USDC', exact: true }).click()
  await expect(page.getByText('Confirmed transaction:')).toBeVisible()
  expect(transactions.size).toBe(2)
  await page.getByTestId('subnav-audit').click()
  await expect(page.getByTestId('deposit-event')).toHaveCount(2)
  await expect(page.getByTestId('deposit-event').nth(0)).toContainText('1.234567 USDC')
  await expect(page.getByTestId('deposit-event').nth(1)).toContainText('Joined with deposit')
  await expect(page.getByTestId('deposit-event').nth(1)).toContainText('10.00 USDC')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => page.locator('.sidebar').evaluate(sidebar => sidebar.getBoundingClientRect().right)).toBeLessThanOrEqual(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.getByTestId('people-audit-section').screenshot({ path: '/tmp/comfi-membership-history.png' })
})
