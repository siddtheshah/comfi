import { createHash } from 'node:crypto'
import { PublicKey } from '@solana/web3.js'
import { creator, poolAddress } from './pool.ts'

export const programId = '3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP'
export const memberAddress = PublicKey.findProgramAddressSync([Buffer.from('member'), new PublicKey(poolAddress).toBuffer(), new PublicKey(creator).toBuffer()], new PublicKey(programId))[0].toBase58()
export const proposalAddress = PublicKey.findProgramAddressSync([Buffer.from('proposal'), new PublicKey(poolAddress).toBuffer(), Buffer.alloc(8)], new PublicKey(programId))[0].toBase58()
export function writer(name: string) {
  const parts: Buffer[] = [createHash('sha256').update(`account:${name}`).digest().subarray(0,8)]
  return { byte(v: number) { parts.push(Buffer.from([v])) }, u32(v: number) { const b=Buffer.alloc(4);b.writeUInt32LE(v);parts.push(b) }, u64(v: bigint) { const b=Buffer.alloc(8);b.writeBigUInt64LE(v);parts.push(b) }, key(v: string) { parts.push(new PublicKey(v).toBuffer()) }, zeros(n:number) { parts.push(Buffer.alloc(n)) }, result() { return Buffer.concat(parts) } }
}
export function proposalBytes(kind = 3, state = 0, mode = 0, targetIsVoter?: boolean, vtc = false) {
  const w=writer('Proposal');w.key(poolAddress);w.u64(0n);w.key(memberAddress);w.byte(kind)
  switch(kind) {
    case 0: w.key(memberAddress);w.u64(9_007_199_254_740_993n);break
    case 1: w.key(proposalAddress);break
    case 2: w.u32(7000); for(const v of [60n,25_000_000n,1n,2n,3n])w.u64(v);w.byte(0);w.byte(1);w.byte(0);w.u64(250_000n);w.u64(3_000_000n);break
    case 4: w.key(memberAddress);break
    case 5: w.key(poolAddress);w.key(creator);break
    case 6:
    case 7:
    case 8:
      w.key(proposalAddress); for (let i = 0; i < 32; i++) w.byte(0xab); break
    case 9:
      w.key(proposalAddress); break
    case 10:
      for (let i = 0; i < 32; i++) w.byte(0xcd); break
  }
  w.u32(2);w.u32(0);for(const v of [9n,10n,11n,2_000_000_000n,1_790_000_000n])w.u64(v)
  w.byte(state);w.byte(255);w.byte(mode);w.u32(5001)
  w.byte(targetIsVoter ? 1 : 0); w.byte(0)
  w.byte(kind === 0 || kind === 1 ? 1 : kind === 3 ? 2 : 0)
  w.zeros(3); w.u64(8n); w.u64(0n); w.zeros(2)
  if (vtc) {
    w.zeros(22) // empty execution record
    w.u64(3n); w.byte(2); w.byte(0); w.byte(0); w.byte(112); w.byte(23)
  }
  return Buffer.concat([w.result()], vtc ? 359 : 314)
}
export function memberBytes({ next = false, vouch = false, lastBenefitIndex = 0n, cumulativeBenefitReceived = 0n, depositedTotal = 25_000_000n, paused = false, status = 0 } = {}) {
  const w=writer('Member');w.key(poolAddress);w.key(creator);w.byte(2);w.byte(1);w.u64(depositedTotal)
  w.zeros(32+32);w.u32(1);w.byte(255)
  w.u64(2_000_000n);w.u64(0n);w.byte(0);w.u64(BigInt.asUintN(64, lastBenefitIndex));w.u64(lastBenefitIndex >> 64n);w.u64(cumulativeBenefitReceived);w.u64(27_000_000n);w.u64(9n);w.u64(9n);w.byte(+paused)
  w.byte(+next);if(next)w.key(proposalAddress);w.byte(status);w.u64(0n);w.byte(+vouch);if(vouch)w.key(memberAddress)
  w.u32(1);w.u32(0);w.u64(2n);w.u64(3n);w.byte(1)
  return Buffer.concat([w.result()], 662)
}
export function withdrawalBytes({ id = 0n, amount = 5_000_000n, recipient = creator, justification = 0, requiresProposal = true, status = 0 } = {}) {
  const w = writer('WithdrawalRequest')
  w.key(poolAddress); w.u64(id); w.key(memberAddress); w.key(recipient); w.u64(amount)
  for (let i = 0; i < 32; i++) w.byte(justification)
  w.byte(+requiresProposal); w.byte(status); w.byte(255); w.zeros(6)
  return Buffer.concat([w.result()], 226)
}

export function spenderCycleBytes({ cycle = 9n, cap = 4_250_000n, spent = 2_000_001n } = {}) {
  const w = writer('SpenderCycle')
  w.key(poolAddress); w.key(memberAddress); w.u64(cycle); w.u64(cap); w.u64(spent); w.byte(255)
  return w.result()
}
