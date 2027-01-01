import { Buffer } from 'buffer'
import { PublicKey, SystemProgram, Transaction, TransactionInstruction, type AccountMeta, type Connection } from '@solana/web3.js'
import type { GovernanceSnapshot, VotingMember } from './governance.ts'
import type { OnChainPool } from './solana.ts'
import { fetchDeploymentUsdcMint } from './in-browser-wallet.ts'
import { TOKEN_PROGRAM, tokenAddress, usdcAmount } from './pool-setup.ts'

export const depositDiscriminator = [242, 35, 198, 137, 82, 225, 242, 182]
export const joinPoolDiscriminator = [14, 65, 62, 16, 116, 17, 195, 107]

export class UsdcShortfall extends Error {}

type FundingAction = 'deposit' | 'join'

function depositCapacity(pool: OnChainPool, member: VotingMember): bigint {
  const metrics = pool.metrics
  const obligation = pool.memberObligationAmountAtomic
  let surplus = member.surplusAmount
  // The program restores a legacy founder's unassigned surplus before synchronizing it.
  if (member.wallet === pool.creator && pool.memberCount === 1 && metrics?.headMember === member.address && !member.nextMember) {
    const unescrowed = metrics.totalNonConferredCapital - metrics.totalEscrowedSurplus
    if (unescrowed > surplus && unescrowed <= member.totalContributions) surplus = unescrowed
  }
  if (pool.currentCycle > member.surplusCycle && !member.isPaused && obligation > 0n && surplus >= obligation) {
    surplus -= obligation
  }
  return obligation > surplus ? obligation - surplus : 0n
}

export function fundingPoolBlocker({ pool, now }: Pick<GovernanceSnapshot, 'pool' | 'now'>, action: FundingAction): string | null {
  if (action !== 'deposit' && action !== 'join') throw new Error('Invalid membership funding action.')
  if (!pool.metrics) return 'Membership funding requires the current pool account layout.'
  if (pool.metrics.scanningWithdrawals || pool.metrics.rolloverCursor) return 'Finish cycle rollover before funding the pool.'
  if (pool.metrics.isClosing) return 'This pool is closing.'
  if (pool.metrics.ballot.winningDeadline > 0n && now >= pool.metrics.ballot.winningDeadline) return 'Closure has priority over membership funding.'
  if (!pool.testingEnabled && now >= pool.cycleStartedAt + pool.cycleDurationSeconds) {
    return 'Wait for the overdue cycle to roll before funding the pool.'
  }
  if (action === 'join') {
    if (pool.metrics.admissionMode !== 'Open') return 'This pool requires a vouched invitation.'
    if (pool.metrics.isLocked) return 'This pool is locked.'
    if (pool.memberCount >= pool.memberCap) return 'This pool has reached its member capacity.'
  }
  return null
}

export async function buildMembershipFundingTransaction(
  connection: Connection,
  programId: string,
  walletAddress: string,
  snapshot: GovernanceSnapshot,
  action: FundingAction,
  amountUsdc: string,
): Promise<Transaction> {
  const amount = usdcAmount(amountUsdc)
  if (action === 'deposit' && amount === 0n) throw new Error('Enter an amount greater than zero.')
  const blocker = fundingPoolBlocker(snapshot, action)
  if (blocker) throw new Error(blocker)
  const { pool } = snapshot

  const programIdKey = new PublicKey(programId)
  const signer = new PublicKey(walletAddress)
  const poolKey = new PublicKey(pool.address)
  const [global] = PublicKey.findProgramAddressSync([Buffer.from('global')], programIdKey)
  const [member] = PublicKey.findProgramAddressSync([Buffer.from('member'), poolKey.toBuffer(), signer.toBuffer()], programIdKey)
  const own = snapshot.members.find(record => record.address === member.toBase58())
  const obligation = pool.memberObligationAmountAtomic
  if (action === 'join') {
    if (own) throw new Error('This wallet already has a membership record in this pool.')
    if (amount < pool.minimumDepositAtomic) throw new Error('The initial deposit is below the pool minimum.')
    if (amount > 2n * obligation) throw new Error('The initial deposit cannot exceed twice the cycle contribution.')
  } else {
    if (own?.status !== 'Active') throw new Error('An active pool membership is required to deposit.')
    const capacity = depositCapacity(pool, own)
    if (amount > capacity) throw new Error(`You can deposit up to ${formatFundingAmount(capacity)} before reaching the surplus cap.`)
  }

  const mint = new PublicKey(await fetchDeploymentUsdcMint(connection, programId))
  const accounts = await connection.getTokenAccountsByOwner(signer, { mint }, 'confirmed')
  let available = 0n
  const associated = tokenAddress(signer, mint)
  let destination: PublicKey | undefined
  const eligible = accounts.value.filter(({ account, pubkey }) => {
    const { data, owner } = account
    if (!owner.equals(TOKEN_PROGRAM) || data.length !== 165 || data[108] !== 1 ||
        !new PublicKey(data.subarray(0, 32)).equals(mint) ||
        !new PublicKey(data.subarray(32, 64)).equals(signer)) return false
    const balance = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(64, true)
    if (!destination || balance > available) { available = balance; destination = pubkey }
    return balance >= amount
  })
  const source = eligible.find(({ pubkey }) => pubkey.equals(associated)) ?? eligible[0]
  if (!source) {
    if (amount === 0n) throw new Error('Create a USDC account for this wallet before joining.')
    const detail = destination
      ? `Account ${destination.toBase58()} has ${formatFundingAmount(available)} available.`
      : 'This wallet has no usable USDC account on this network.'
    throw new UsdcShortfall(`USDC shortfall: ${formatFundingAmount(amount - available)}. Fund one account on this network with the full ${formatFundingAmount(amount)}. ${detail}`)
  }

  const account = (pubkey: PublicKey, isWritable = false, isSigner = false): AccountMeta => ({ pubkey, isWritable, isSigner })
  const common = [account(signer, true, true), account(global), account(poolKey, true)]
  const vault = account(new PublicKey(pool.vault), true)
  const keys = action === 'join'
    ? [...common, account(source.pubkey, true), vault, account(member, true), account(TOKEN_PROGRAM), account(SystemProgram.programId)]
    : [...common, account(member, true), account(source.pubkey, true), vault, account(TOKEN_PROGRAM)]
  const data = Buffer.alloc(action === 'join' ? 80 : 16)
  data.set(action === 'join' ? joinPoolDiscriminator : depositDiscriminator)
  new DataView(data.buffer, data.byteOffset, data.byteLength).setBigUint64(8, amount, true)
  // Direct joins leave the optional alias and encryption profile unset.
  return new Transaction().add(new TransactionInstruction({ programId: programIdKey, keys, data }))
}

export function formatFundingAmount(amount: bigint): string {
  if (typeof amount !== 'bigint' || amount < 0n) throw new Error('Invalid deposit amount.')
  const whole = (amount / 1_000_000n).toLocaleString('en-US')
  const fraction = (amount % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '').padEnd(2, '0')
  return `${whole}.${fraction} USDC`
}
