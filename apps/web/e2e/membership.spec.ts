import { walletPassword } from './wallet-password'
import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { createHash } from 'node:crypto'
import { Keypair, PublicKey, Transaction } from '@solana/web3.js'
import { STORAGE_KEY_WALLET_SECRET } from '../src/in-browser-wallet'
import { TOKEN_PROGRAM, tokenAddress } from '../src/pool-setup'
import { toBase58 } from '../src/solana'
import { memberBytes, programId, writer } from '../test/fixtures/governance'
import { creator, poolAddress, poolBytes } from '../test/fixtures/pool'

for (const extension of ['Phantom', 'Backpack', 'ComFi']) {
  test(`${extension} signs join, deposit and rollover pause without swap calls`, async ({ page }, testInfo) => {
    await exerciseMembership(page, extension, testInfo)
  })
}

async function exerciseMembership(page: Page, extension: string, testInfo: TestInfo) {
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
  globalData.zeros(42)
  const mintData = Buffer.alloc(82)
  mintData[44] = 6
  mintData[45] = 1
  const tokenData = Buffer.alloc(165)
  mint.toBuffer().copy(tokenData)
  keypair.publicKey.toBuffer().copy(tokenData, 32)
  tokenData.writeBigUInt64LE(100_000_000n, 64)
  tokenData[108] = 1
  let memberData = memberBytes()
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
  let sol = extension === 'Backpack' ? 0 : 1_000_000_000
  let blockhashCounter = 0
  const blockhashes = [
    creator,
    Keypair.fromSeed(new Uint8Array(32).fill(11)).publicKey.toBase58(),
    Keypair.fromSeed(new Uint8Array(32).fill(12)).publicKey.toBase58(),
    Keypair.fromSeed(new Uint8Array(32).fill(13)).publicKey.toBase58(),
    Keypair.fromSeed(new Uint8Array(32).fill(14)).publicKey.toBase58(),
    Keypair.fromSeed(new Uint8Array(32).fill(15)).publicKey.toBase58(),
  ]
  let currentBlockhash = blockhashes[0]
  const unexpectedSwapRequests: string[] = []
  await page.route('**/test-reserve', route => {
    unexpectedSwapRequests.push(route.request().url())
    return route.abort()
  })
  page.on('request', req => {
    const parsed = new URL(req.url())
    const path = parsed.pathname.toLowerCase()
    if (path.includes('test-reserve') || path.includes('quote') || path.includes('swap') ||
        (req.method() === 'POST' && parsed.origin !== 'http://127.0.0.1:8899')) {
      unexpectedSwapRequests.push(`${req.method()} ${req.url()}`)
    }
  })

  // Keep the extension's private key outside the page.
  let prompts = 0
  await page.exposeFunction('requestSignature', (bytes: number[]) => {
    prompts++
    const tx = Transaction.from(Buffer.from(bytes))
    tx.partialSign(keypair)
    return Array.from(tx.signatures.find(s => s.publicKey.equals(keypair.publicKey))!.signature!)
  })
  await page.addInitScript(({ address, extension }) => {
    const provider = {
      connect: async () => ({ publicKey: { toBase58: () => address } }),
      disconnect: async () => {},
      on: () => {},
      removeListener: () => {},
      signTransaction: async (transaction: Transaction) => {
        const bytes = transaction.serialize({ requireAllSignatures: false })
        const { requestSignature, Buffer } = window as unknown as {
          requestSignature: (bytes: number[]) => Promise<number[]>
          Buffer: typeof import('buffer').Buffer
        }
        const signature = await requestSignature(Array.from(bytes))
        transaction.addSignature(transaction.signatures.find(s => s.publicKey.toBase58() === address)!.publicKey, Buffer.from(signature))
        return transaction
      },
    }
    Object.assign(window, extension === 'Phantom'
      ? { solana: { ...provider, isPhantom: true } }
      : { backpack: { solana: { ...provider, isBackpack: true } } })
  }, { address: wallet, extension })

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
              : params[0] === source.toBase58() ? account(tokenData, TOKEN_PROGRAM.toBase58())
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
        case 'getFeeForMessage': result = { context: { slot: 1 }, value: 5000 }; break
        case 'getBalance': result = { context: { slot: 1 }, value: sol }; break
        case 'getMinimumBalanceForRentExemption': result = (128 + params[0]) * 6960; break
        case 'getLatestBlockhash':
          currentBlockhash = blockhashes[Math.min(blockhashCounter++, blockhashes.length - 1)]
          result = context({ blockhash: currentBlockhash, lastValidBlockHeight: 1000 + blockhashCounter })
          break
        case 'sendTransaction': {
          const transaction = Transaction.from(Buffer.from(params[0], 'base64'))
          expect(transaction.verifySignatures()).toBe(true)
          expect(transaction.feePayer?.toBase58()).toBe(wallet)
          expect(transaction.recentBlockhash).toBe(currentBlockhash)
          expect(transaction.signatures).toHaveLength(1)
          expect(transaction.instructions).toHaveLength(1)
          const [instruction] = transaction.instructions
          expect(instruction.programId.toBase58()).toBe(programId)
          expect(instruction.keys[2].pubkey.toBase58()).toBe(poolAddress)
          expect(instruction.keys[0].pubkey.toBase58()).toBe(wallet)
          if (!joined) {
            expect(instruction.keys[3].pubkey.equals(source)).toBe(true)
            expect(instruction.data.subarray(0, 8)).toEqual(tag('global:join_pool'))
            expect(instruction.data.readBigUInt64LE(8)).toBe(10_000_000n)
            expect(instruction.keys[5].pubkey.toBase58()).toBe(member.toBase58())
            joined = true
            pool.writeUInt32LE(5, 116)
          } else if (transactions.size === 1) {
            expect(instruction.keys[4].pubkey.equals(source)).toBe(true)
            expect(instruction.data.subarray(0, 8)).toEqual(tag('global:deposit'))
            expect(instruction.data.readBigUInt64LE(8)).toBe(1_234_567n)
            expect(instruction.keys[3].pubkey.toBase58()).toBe(member.toBase58())
          } else {
            expect(instruction.data).toEqual(Buffer.concat([tag('global:set_paused'), Buffer.from([1])]))
            expect(instruction.keys[1].pubkey.equals(member)).toBe(true)
            memberData = memberBytes({ paused: true })
            keypair.publicKey.toBuffer().copy(memberData, 40)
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
                recentBlockhash: transaction.recentBlockhash ?? creator,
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

  const readSecret = () => page.evaluate(key => localStorage.getItem(key), STORAGE_KEY_WALLET_SECRET)
  await page.goto('/?dev=true')
  expect(await readSecret()).toBeNull()
  await page.getByRole('button', { name: '⚡ ComFi Wallet', exact: true }).click()
  if (extension === 'ComFi') {
    await page.getByRole('button', { name: /In-Browser Wallet/ }).click()
    expect(await readSecret()).toBeNull()
    await walletPassword(page)
    await page.getByLabel('Private key').fill(JSON.stringify(Array.from(keypair.secretKey)))
    await page.getByRole('button', { name: 'Import Key' }).click()
    await expect(page.locator('.wallet-pubkey-display')).toHaveText(keypair.publicKey.toBase58())
  } else {
    await page.getByRole('button', { name: extension === 'Phantom' ? 'Phantom' : '🎒 Backpack', exact: true }).click()
    await page.getByRole('button', { name: `Connect ${extension}`, exact: true }).click()
  }
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await page.getByTestId('pool-pool-0').click()
  await page.getByTestId('tab-people').click()
  await page.getByRole('button', { name: 'Join Pool', exact: true }).click()

  const join = page.getByLabel('Initial deposit (USDC)')
  await join.fill('10')
  await page.getByTestId('my-membership-section').screenshot({ path: testInfo.outputPath('membership-join.png') })
  await join.fill('9')
  await page.getByRole('button', { name: 'Join Pool', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('The initial deposit is below the pool minimum.')
  expect(transactions.size).toBe(0)
  expect(prompts).toBe(0)
  if (extension !== 'Backpack') tokenData.writeBigUInt64LE(2_000_000n, 64)
  await join.fill('10')
  await page.getByRole('button', { name: 'Join Pool', exact: true }).click()

  if (extension !== 'Backpack') {
    await expect(page.getByRole('alert')).toContainText('USDC shortfall: 8.00 USDC.')
    await page.getByRole('button', { name: 'Recheck USDC' }).click()
    await expect(page.getByRole('alert')).toContainText('USDC shortfall: 8.00 USDC.')
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(join).toHaveValue('10')
    await page.getByRole('button', { name: 'Join Pool', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('USDC shortfall: 8.00 USDC.')
    expect(transactions.size).toBe(0)
    expect(prompts).toBe(0)
    tokenData.writeBigUInt64LE(10_000_000n, 64)
    await page.getByRole('button', { name: 'Recheck USDC' }).click()
  }

  if (extension === 'Backpack') {
    // 1. Zero SOL: displays shortfall, fee/account creation estimates, no swap UI, supports cancellation
    const shortfallDialog = page.getByRole('dialog', { name: 'Add SOL to continue' })
    await expect(shortfallDialog).toContainText(wallet)
    await expect(shortfallDialog).toContainText('0.00 SOL')
    await expect(shortfallDialog).toContainText('0.000005 SOL')
    await expect(shortfallDialog).toContainText('0.0054984 SOL')
    await expect(shortfallDialog).toContainText('0.00089088 SOL')
    await expect(shortfallDialog).toContainText('0.00639428 SOL')
    await expect(shortfallDialog).toContainText('10.00 USDC')
    await expect(shortfallDialog.getByRole('button', { name: /Get quote|Approve swap|Approve action/ })).toHaveCount(0)
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(shortfallDialog.evaluate(node => node.scrollWidth <= node.clientWidth)).resolves.toBe(true)
    await shortfallDialog.screenshot({ path: testInfo.outputPath('reserve-shortfall-mobile.png') })
    await page.setViewportSize({ width: 1280, height: 900 })
    await shortfallDialog.screenshot({ path: testInfo.outputPath('reserve-shortfall-desktop.png') })
    await shortfallDialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('alert')).toContainText('Wallet review cancelled.')
    await expect(join).toHaveValue('10')
    expect(prompts).toBe(0)
    expect(transactions.size).toBe(0)

    // 2. Low SOL: retry preserves full contribution, recheck while still low stays blocked
    sol = 1_000_000
    await page.getByRole('button', { name: 'Join Pool', exact: true }).click()
    await expect(shortfallDialog).toContainText('0.001 SOL')
    await expect(shortfallDialog).toContainText('0.00539428 SOL')
    await expect(shortfallDialog).toContainText('10.00 USDC')

    sol = 2_000_000
    await shortfallDialog.getByRole('button', { name: 'Recheck balance' }).click()
    await expect(shortfallDialog).toContainText('Balance rechecked: still short by 0.00439428 SOL.')
    await expect(shortfallDialog).toContainText('0.002 SOL')
    await expect(shortfallDialog.getByRole('button', { name: 'Approve action' })).toHaveCount(0)
    expect(prompts).toBe(0)

    // 3. Fund wallet and recheck: refreshes estimate & blockhash, requires fresh approval, preserves full contribution
    sol = 10_000_000
    await shortfallDialog.getByRole('button', { name: 'Recheck balance' }).click()
    const readyDialog = page.getByRole('dialog', { name: 'Review transaction' })
    await expect(readyDialog).toContainText('0.01 SOL')
    await expect(readyDialog).toContainText('Balance rechecked. Sufficient SOL is available to approve this action.')
    await expect(readyDialog).toContainText('10.00 USDC')
    await expect(readyDialog.getByText('SOL shortfall')).toHaveCount(0)
    await readyDialog.screenshot({ path: testInfo.outputPath('reserve-rechecked-ready.png') })
    expect(prompts).toBe(0)
  }

  await page.getByRole('button', { name: 'Approve action' }).click()
  await expect(page.getByText('Confirmed transaction:')).toBeVisible()
  await expect(page.getByText('Your Membership Overview')).toBeVisible()

  await page.getByLabel('Amount (USDC)').fill('1.234567')
  await page.getByRole('button', { name: 'Deposit USDC', exact: true }).click()
  await page.getByRole('button', { name: 'Approve action' }).click()
  await expect(page.getByText('Confirmed transaction:')).toBeVisible()
  expect(transactions.size).toBe(2)
  const pause = page.getByTestId('toggle-pause-btn')
  await pause.click()
  await page.getByRole('button', { name: 'Approve action' }).click()
  await expect(pause).toContainText('Resume Rollover Participation')
  expect(transactions.size).toBe(3)
  expect(prompts).toBe(extension === 'ComFi' ? 0 : 3)
  expect(unexpectedSwapRequests).toEqual([])
  if (extension !== 'ComFi') expect(await readSecret()).toBeNull()
  await page.getByTestId('subnav-audit').click()
  await expect(page.getByTestId('deposit-event')).toHaveCount(2)
  await expect(page.getByTestId('deposit-event').nth(0)).toContainText('1.234567 USDC')
  await expect(page.getByTestId('deposit-event').nth(1)).toContainText('Joined with deposit')
  await expect(page.getByTestId('deposit-event').nth(1)).toContainText('10.00 USDC')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => page.locator('.sidebar').evaluate(sidebar => sidebar.getBoundingClientRect().right)).toBeLessThanOrEqual(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.getByTestId('people-audit-section').screenshot({ path: testInfo.outputPath('membership-history.png') })
}

test('wallet change during SOL shortfall review closes the modal without signing or swap calls', async ({ page }) => {
  const walletA = Keypair.fromSeed(new Uint8Array(32).fill(21))
  const walletB = Keypair.fromSeed(new Uint8Array(32).fill(22))
  const program = new PublicKey(programId)
  const mint = Keypair.fromSeed(new Uint8Array(32).fill(4)).publicKey
  const sourceA = tokenAddress(walletA.publicKey, mint)
  const sourceB = tokenAddress(walletB.publicKey, mint)
  const [global] = PublicKey.findProgramAddressSync([Buffer.from('global')], program)
  const globalData = writer('GlobalConfig')
  globalData.key(creator)
  globalData.key(mint.toBase58())
  globalData.zeros(42)
  const mintData = Buffer.alloc(82)
  mintData[44] = 6
  mintData[45] = 1
  const makeToken = (owner: PublicKey) => {
    const data = Buffer.alloc(165)
    mint.toBuffer().copy(data)
    owner.toBuffer().copy(data, 32)
    data.writeBigUInt64LE(100_000_000n, 64)
    data[108] = 1
    return data
  }
  const tokenA = makeToken(walletA.publicKey)
  const tokenB = makeToken(walletB.publicKey)
  const pool = poolBytes({ open: true, locked: false })
  pool.writeUInt32LE(5001, 136)
  const account = (data: Buffer, owner = programId) => ({
    data: [data.toString('base64'), 'base64'], owner, executable: false, lamports: 1, rentEpoch: 0,
  })
  const context = (value: unknown) => ({ context: { slot: 1 }, value })
  let prompts = 0
  let broadcasts = 0
  const unexpectedSwapRequests: string[] = []

  await page.route('**/test-reserve', route => {
    unexpectedSwapRequests.push(route.request().url())
    return route.abort()
  })
  page.on('request', req => {
    const parsed = new URL(req.url())
    const path = parsed.pathname.toLowerCase()
    if (path.includes('test-reserve') || path.includes('quote') || path.includes('swap') ||
        (req.method() === 'POST' && parsed.origin !== 'http://127.0.0.1:8899')) {
      unexpectedSwapRequests.push(`${req.method()} ${req.url()}`)
    }
  })
  await page.exposeFunction('recordSignPrompt', () => { prompts++ })
  await page.addInitScript(({ addressA }) => {
    const listeners: Record<string, Array<(arg: unknown) => void>> = { accountChanged: [], disconnect: [] }
    const provider = {
      isPhantom: true,
      connect: async () => ({ publicKey: { toBase58: () => addressA } }),
      disconnect: async () => {},
      on: (event: string, listener: (arg: unknown) => void) => {
        (listeners[event] ??= []).push(listener)
      },
      removeListener: (event: string, listener: (arg: unknown) => void) => {
        listeners[event] = (listeners[event] ?? []).filter(fn => fn !== listener)
      },
      signTransaction: async (tx: Transaction) => {
        await (window as unknown as { recordSignPrompt: () => Promise<void> }).recordSignPrompt()
        return tx
      },
    }
    Object.assign(window, {
      solana: provider,
      switchPhantomWallet: (nextAddress: string) => {
        for (const listener of listeners.accountChanged) listener({ toBase58: () => nextAddress })
      },
    })
  }, { addressA: walletA.publicKey.toBase58() })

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
              : params[0] === sourceA.toBase58() ? account(tokenA, TOKEN_PROGRAM.toBase58())
              : params[0] === sourceB.toBase58() ? account(tokenB, TOKEN_PROGRAM.toBase58())
              : params[0] === mint.toBase58() ? account(mintData, TOKEN_PROGRAM.toBase58()) : null)
          break
        case 'getMultipleAccounts': result = context(params[0].map(() => null)); break
        case 'getProgramAccounts': result = []; break
        case 'getTokenAccountBalance': result = context({ amount: '100000000', decimals: 6, uiAmount: 100 }); break
        case 'getTokenAccountsByOwner':
          result = context(params[0] === walletA.publicKey.toBase58()
            ? [{ pubkey: sourceA.toBase58(), account: account(tokenA, TOKEN_PROGRAM.toBase58()) }]
            : [{ pubkey: sourceB.toBase58(), account: account(tokenB, TOKEN_PROGRAM.toBase58()) }])
          break
        case 'getFeeForMessage': result = { context: { slot: 1 }, value: 5000 }; break
        case 'getBalance':
          result = { context: { slot: 1 }, value: params[0] === walletA.publicKey.toBase58() ? 0 : 1_000_000_000 }
          break
        case 'getMinimumBalanceForRentExemption': result = (128 + params[0]) * 6960; break
        case 'getLatestBlockhash': result = context({ blockhash: creator, lastValidBlockHeight: 1000 }); break
        case 'sendTransaction': broadcasts++; return { jsonrpc: '2.0', id, error: { code: -32000, message: 'Unexpected broadcast' } }
        default: return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unhandled test RPC: ${method}` } }
      }
      return { jsonrpc: '2.0', id, result }
    }
    const request = route.request().postDataJSON()
    return route.fulfill({ json: Array.isArray(request) ? request.map(rpc) : rpc(request) })
  })

  await page.goto('/?dev=true')
  await page.getByRole('button', { name: '⚡ ComFi Wallet', exact: true }).click()
  await page.getByRole('button', { name: 'Phantom', exact: true }).click()
  await page.getByRole('button', { name: 'Connect Phantom', exact: true }).click()
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await page.getByTestId('pool-pool-0').click()
  await page.getByTestId('tab-people').click()
  await page.getByRole('button', { name: 'Join Pool', exact: true }).click()
  await page.getByLabel('Initial deposit (USDC)').fill('10')
  await page.getByRole('button', { name: 'Join Pool', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: 'Add SOL to continue' })
  await expect(dialog).toContainText(walletA.publicKey.toBase58())
  await expect(dialog).toContainText('0.00639428 SOL')

  await page.evaluate(next => (window as unknown as { switchPhantomWallet: (addr: string) => void }).switchPhantomWallet(next), walletB.publicKey.toBase58())
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('my-membership-section')).toContainText(walletB.publicKey.toBase58())
  expect(prompts).toBe(0)
  expect(broadcasts).toBe(0)
  expect(unexpectedSwapRequests).toEqual([])
})
