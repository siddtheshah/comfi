import BN from 'bn.js'
import { PublicKey, type Keypair, type AccountMeta } from '@solana/web3.js'

type Progress = { nextUnindexed: BN, unresolvedCount: BN }
type InventoryProgram = {
  programId: PublicKey
  account: { rolloverProgress: { fetchNullable(key: PublicKey, commitment: 'confirmed'): Promise<Progress | null> } }
  methods: {
    indexRolloverProposals(page: BN): {
      accounts(keys: Record<string, PublicKey>): {
        remainingAccounts(metas: AccountMeta[]): {
          signers(keys: Keypair[]): { rpc(options: { commitment: 'confirmed' }): Promise<string> }
        }
      }
    }
  }
}

export function rolloverProgressAddress(programId: PublicKey, pool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('rollover'), pool.toBuffer()], programId)[0]
}

function checkedId(value: BN) {
  if (!BN.isBN(value) || value.isNeg() || value.bitLength() > 64) {
    throw new RangeError('Inventory counters must be unsigned 64-bit integers')
  }
  return value
}

// Bound work to the observed pool counter. A concurrent proposal forces the
// on-chain rollover guard to reject the stale plan, never to skip an ID.
export async function indexNewProposals(
  program: InventoryProgram, pool: PublicKey, upperBound: BN, cranker: Keypair,
): Promise<string[]> {
  const signatures: string[] = []
  if (checkedId(upperBound).isZero()) return signatures
  const progress = rolloverProgressAddress(program.programId, pool)
  const derive = (seed: string, id: BN) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), pool.toBuffer(), id.toArrayLike(Buffer, 'le', 8)], program.programId,
  )[0]
  let previous: BN | undefined
  for (;;) {
    const state = await program.account.rolloverProgress.fetchNullable(progress, 'confirmed')
    const next = state ? checkedId(state.nextUnindexed) : new BN(0)
    const unresolved = state ? checkedId(state.unresolvedCount) : new BN(0)
    if (unresolved.gt(next) || next.gt(upperBound)) throw new Error('Inconsistent rollover inventory')
    if (previous && next.lte(previous)) throw new Error('Rollover inventory did not advance')
    if (next.eq(upperBound)) return signatures

    // A batch must fit even if every proposal is still unresolved.
    const page = unresolved.divn(64)
    const limit = Math.min(20, 64 - unresolved.modn(64))
    const accounts: AccountMeta[] = []
    for (let id = next; id.lt(upperBound) && accounts.length < limit; id = id.addn(1)) {
      accounts.push({ pubkey: derive('proposal', id), isSigner: false, isWritable: false })
    }
    signatures.push(await program.methods.indexRolloverProposals(page)
      .accounts({ pool, progress, inventory: derive('rollover-inventory', page), cranker: cranker.publicKey })
      .remainingAccounts(accounts).signers([cranker]).rpc({ commitment: 'confirmed' }))
    previous = next
  }
}
