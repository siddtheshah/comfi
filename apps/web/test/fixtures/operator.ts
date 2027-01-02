import { PublicKey } from '@solana/web3.js'
import { writer, memberAddress, proposalAddress, programId, withdrawalBytes } from './governance.ts'
import { poolAddress, creator, poolBytes } from './pool.ts'

export function operatorRecords(won = false, vtc = false) {
  const now = 1790000000n
  const deadline = now + (won ? -14400n : 3600n)
  const program = new PublicKey(programId)
  const records: { pubkey: string; bytes: Buffer }[] = []
  const index = (value: number) => Buffer.from([value, 0, 0, 0, 0, 0, 0, 0])
  function make(name: string, seed: string, size: number, n: number | null, fill: (w: ReturnType<typeof writer>) => void) {
    const [address, bump] = PublicKey.findProgramAddressSync([Buffer.from(seed), new PublicKey(poolAddress).toBuffer(), ...(n === null ? [] : [index(n)])], program)
    const w = writer(name)
    if (name !== 'Rebate' && name !== 'RolloverProgress') { w.byte(1); w.byte(bump) }
    w.key(poolAddress)
    fill(w)
    records.push({ pubkey: address.toBase58(), bytes: Buffer.concat([w.result()], size) })
  }
  make('Control', 'control', 512, null, w => {
    w.byte(1); w.byte(3)
    for (const n of [3,9,1789900000,1789900010,5,5,3,2,0,7,3,2,0,0,4,1,0,2,3,0,1,3,0,250000]) w.u64(BigInt(n))
    w.zeros(48); w.u64(5000000n); w.zeros(24); w.u64(250000n); w.zeros(8); w.u64(4n)
  })
  make('ClosureBallot', 'ballot', 256, 2, w => {
    for (const n of [2n,7n,3n,won ? 2n : 1n,0n,deadline,3600n]) w.u64(n)
    w.byte(vtc ? 232 : 137); w.byte(vtc ? 3 : 19); w.byte(0); w.byte(0); w.u64(deadline - 86400n)
    if (vtc) { w.key(creator); w.u64(3n) }
  })
  make('Budget', 'budget', 256, 3, w => {
    for (const n of [3,9,1,1,1,0,1,5000000,0,5000000,0,0,0]) w.u64(BigInt(n))
    w.byte(1)
  })
  make('Liability', 'liability', 256, 0, w => {
    for (const n of [0,3,5000000,0]) w.u64(BigInt(n))
    for (const key of [proposalAddress, memberAddress, creator, programId]) w.key(key)
    w.byte(0)
  })
  make('Rebate', 'rebate', 129, 2, w => {
    w.u64(2n); w.u64(8n); w.key(creator); w.key(programId); w.u64(250000n); w.byte(0)
  })
  make('RolloverProgress', 'rollover', 1452, null, w => {
    w.byte(1); w.byte(3); w.zeros(41); w.u64(9n); w.zeros(61)
    w.u64(250000n); w.u64(3000000n); w.u64(4n); w.zeros(127)
    w.u32(825); w.zeros(825)
  })
  const progress = records.pop()!
  poolBytes({ locked: false, pending: true }).copy(progress.bytes, 307)
  const rebate = records.pop()!
  const pool = poolBytes({ locked: false, winningDeadline: won || vtc ? deadline : 0n, scanning: true, vtc })
  const request = withdrawalBytes({status: 5})
  request[155] = 1; request.writeBigUInt64LE(9n, 156); request[168] = 1
  return { records, progress, rebate, pool, request, now }
}
