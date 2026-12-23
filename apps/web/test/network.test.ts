import assert from 'node:assert/strict'
import test from 'node:test'
import { checkRpcHealth, initialNetwork, validateNetwork, validateRpcEndpoint } from '../src/network.ts'
import { getDeployment, localnetTestDeployment, readAppDeployment, resolveAppDeployment } from '../src/deployment.ts'

const localnetProgramId = '3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP'
const devnetProgramId = '7FHwv2r8R8avPiqq7ZaAUx3XYozt36F1zFfoNMHZeJ57'

test('network configuration selects known clusters and requires a label for custom RPCs', () => {
  assert.equal(initialNetwork('http://127.0.0.1:8899'), 'localnet')
  assert.equal(initialNetwork('http://[::1]:8899'), 'localnet')
  assert.equal(initialNetwork('https://api.devnet.solana.com'), 'devnet')
  assert.equal(initialNetwork('https://api.testnet.solana.com'), 'testnet')
  assert.equal(initialNetwork('https://custom.example/rpc', 'testnet'), 'testnet')
  assert.throws(() => initialNetwork('https://devnet.example'), { message: /Set VITE_SOLANA_NETWORK/ })
  assert.equal(initialNetwork('https://api.mainnet-beta.solana.com'), 'mainnet')
  assert.throws(() => validateNetwork(''), { message: /Unsupported Solana network/ })
})

test('RPC configuration rejects malformed URLs, unsupported protocols and embedded credentials', () => {
  assert.equal(validateRpcEndpoint(' https://rpc.example/path '), 'https://rpc.example/path')
  assert.throws(() => validateRpcEndpoint(''), { message: /Enter an HTTP or HTTPS/ })
  assert.throws(() => validateRpcEndpoint('not-a-url'), { code: 'ERR_INVALID_URL' })
  assert.throws(() => validateRpcEndpoint('file:///tmp/test'), { message: /HTTP or HTTPS RPC URL/ })
  assert.throws(() => validateRpcEndpoint('https://user:password@rpc.example'), { message: /without embedded credentials/ })
})

test('Mainnet requires dedicated configuration and cannot select a development network', () => {
  const env = { VITE_SOLANA_RPC: 'http://localhost:8890', VITE_PROGRAM_ID: localnetProgramId, VITE_MOCK_WALLET_PUBLIC_KEY: devnetProgramId }
  for (const search of ['', '?dev=false', '?dev=1', '?dev=True']) {
    assert.throws(() => resolveAppDeployment(search, env), {
      message: 'Configure VITE_MAINNET_RPC and VITE_MAINNET_PROGRAM_ID when building the app.',
    })
  }
  const failedStartup = readAppDeployment('', env)
  assert.equal(failedStartup.deployment, undefined)
  assert.equal(failedStartup.error?.message, 'Configure VITE_MAINNET_RPC and VITE_MAINNET_PROGRAM_ID when building the app.')
  const mainnetEnv = { ...env, VITE_MAINNET_RPC: 'https://mainnet.example/rpc', VITE_MAINNET_PROGRAM_ID: devnetProgramId }
  const config = resolveAppDeployment('', mainnetEnv)
  assert.equal(config.initialNetwork, 'mainnet')
  assert.equal(config.mockPublicKey, undefined)
  assert.equal(localnetTestDeployment(config), undefined)
  assert.deepEqual(getDeployment(config, 'mainnet'), { endpoint: mainnetEnv.VITE_MAINNET_RPC, programId: devnetProgramId })
  assert.throws(() => getDeployment(config, 'localnet'), { message: 'The localnet network is unavailable in this view.' })
  assert.throws(() => resolveAppDeployment('', { ...mainnetEnv, VITE_MAINNET_RPC: 'ftp://example.com' }), {
    message: 'Enter an HTTP or HTTPS RPC URL without embedded credentials.',
  })
})

test('development mode uses one RPC and program address per network', () => {
  const env = {
    VITE_SOLANA_RPC: 'http://localhost:8890',
    VITE_LOCALNET_RPC: 'http://localhost:8899',
    VITE_DEVNET_RPC: 'https://custom.example',
    VITE_PROGRAM_ID: localnetProgramId,
    VITE_DEVNET_PROGRAM_ID: devnetProgramId,
  }
  const config = resolveAppDeployment('?invite=token&dev=true', env)
  assert.equal(config.initialNetwork, 'localnet')
  assert.deepEqual(getDeployment(config, 'localnet'), { endpoint: env.VITE_SOLANA_RPC, programId: localnetProgramId })
  assert.deepEqual(localnetTestDeployment(config), getDeployment(config, 'localnet'))
  assert.deepEqual(getDeployment(config, 'devnet'), { endpoint: env.VITE_DEVNET_RPC, programId: devnetProgramId })
  assert.throws(() => getDeployment(config, 'testnet'), { message: 'The testnet network is unavailable in this view.' })
  assert.throws(() => getDeployment(config, 'mainnet'), { message: 'The mainnet network is unavailable in this view.' })
  assert.throws(() => resolveAppDeployment('?dev=true', { ...env, VITE_SOLANA_NETWORK: 'testnet' }), {
    message: 'Development mode supports Localnet and Devnet. Set VITE_SOLANA_NETWORK accordingly.',
  })
  assert.throws(() => resolveAppDeployment('?dev=true', { ...env, VITE_PROGRAM_ID: '' }), {
    message: 'Set VITE_LOCALNET_PROGRAM_ID or VITE_PROGRAM_ID to the deployed ComFi program address.',
  })
  const devnetFirst = resolveAppDeployment('?dev=true', {
    ...env, VITE_SOLANA_RPC: 'https://custom.example/startup', VITE_SOLANA_NETWORK: 'devnet',
  })
  assert.equal(devnetFirst.initialNetwork, 'devnet')
  assert.equal(getDeployment(devnetFirst, 'devnet').endpoint, 'https://custom.example/startup')
  assert.equal(localnetTestDeployment(devnetFirst)?.endpoint, env.VITE_LOCALNET_RPC)
})

test('RPC health checks report node health and explicitly reject failures', async t => {
  let response = new Response(JSON.stringify({ result: 'ok' }))
  let failure: Error | undefined
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    assert.equal(JSON.parse(options.body as string).method, 'getHealth')
    assert.ok(options.signal)
    if (failure) throw failure
    return response
  })
  await checkRpcHealth('https://rpc.example')
  response = new Response('', { status: 503 })
  await assert.rejects(() => checkRpcHealth('https://rpc.example'), { message: 'RPC returned HTTP 503.' })
  response = new Response(JSON.stringify({ error: { message: 'Node is behind' } }))
  await assert.rejects(() => checkRpcHealth('https://rpc.example'), { message: 'RPC health error: Node is behind' })
  response = new Response('{}')
  await assert.rejects(() => checkRpcHealth('https://rpc.example'), { message: 'RPC did not report a healthy node.' })
  failure = new Error('Network failed')
  await assert.rejects(() => checkRpcHealth('https://rpc.example'), { message: 'Network failed' })
  failure = new DOMException('Timed out', 'TimeoutError')
  await assert.rejects(() => checkRpcHealth('https://rpc.example'), { name: 'TimeoutError', message: 'Timed out' })
  await assert.rejects(() => checkRpcHealth(''), { message: /Enter an HTTP or HTTPS/ })
})

test('RPC health checks forward cancellation instead of treating an aborted request as healthy', async t => {
  const controller = new AbortController()
  controller.abort()
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    options.signal!.throwIfAborted()
    return new Response(JSON.stringify({ result: 'ok' }))
  })
  await assert.rejects(() => checkRpcHealth('https://rpc.example', controller.signal), { name: 'AbortError' })
})
