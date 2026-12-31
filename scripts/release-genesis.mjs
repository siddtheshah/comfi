// Copy isolated localnet accounts into a later test window without waiting
// hours. Only the test's explicit edits touch account bytes.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requireLocalnet } from './user-account/client.mjs'

export async function saveGenesis(program, keys, edits = [], stage = Number(process.env.COMFI_RELEASE_STAGE) + 1) {
  const rpc = program.provider.connection
  requireLocalnet(rpc.rpcEndpoint)
  assert(Number.isInteger(stage) && stage >= 1 && stage <= 16, 'Invalid release stage')
  const dir = join(process.env.COMFI_LOCALNET_STATE_DIR, 'seed-' + stage)
  await mkdir(dir)
  const accounts = new Map((await rpc.getProgramAccounts(program.programId, 'confirmed'))
    .map(({ pubkey, account }) => [pubkey.toBase58(), account]))
  for (let offset = 0; offset < keys.length; offset += 100) {
    const batch = keys.slice(offset, offset + 100)
    const data = await rpc.getMultipleAccountsInfo(batch, 'confirmed')
    data.forEach((info, i) => {
      const address = batch[i].toBase58()
      assert(info, 'Missing snapshot account ' + address)
      accounts.set(address, info)
    })
  }
  for (const [key, type, edit] of edits) {
    const info = accounts.get(key.toBase58())
    assert(info?.owner.equals(program.programId), 'Expected a ComFi account')
    const coder = program.coder.accounts
    const decoded = coder.decode(type, info.data)
    edit(decoded)
    coder.accountLayouts.get(type).layout.encode(decoded, info.data, 8)
  }
  for (const [pubkey, account] of accounts) {
    const data = [account.data.toString('base64'), 'base64']
    await writeFile(join(dir, pubkey + '.json'), JSON.stringify({
      pubkey, account: { ...account, owner: account.owner.toBase58(), data, rentEpoch: 0 },
    }))
  }
}
