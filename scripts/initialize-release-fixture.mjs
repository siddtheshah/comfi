// Isolated testing program only. The ephemeral admin can freeze SPL destinations.
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import anchor from '@coral-xyz/anchor'
import { Connection, Keypair, PublicKey } from '@solana/web3.js'
import { createMint, createAssociatedTokenAccount } from '@solana/spl-token'
import { requireLocalnet } from './user-account/client.mjs'

const rpc = new Connection(requireLocalnet(process.env.COMFI_LOCALNET_RPC), 'confirmed')
const admin = Keypair.generate()
await writeFile(resolve(process.env.COMFI_LOCALNET_STATE_DIR, 'administrator.json'),
  JSON.stringify([...admin.secretKey]), { mode: 0o600, flag: 'wx' })
await rpc.confirmTransaction(await rpc.requestAirdrop(admin.publicKey, 10_000_000_000), 'confirmed')
const usdcMint = await createMint(rpc, admin, admin.publicKey, admin.publicKey, 6)
const treasuryUsdc = await createAssociatedTokenAccount(rpc, admin, usdcMint, admin.publicKey)
const idl = JSON.parse(await readFile('target/idl/comfi.json', 'utf8'))
const program = new anchor.Program(idl, new anchor.AnchorProvider(rpc, new anchor.Wallet(admin), {
  commitment: 'confirmed', preflightCommitment: 'confirmed',
}))
const [global] = PublicKey.findProgramAddressSync([Buffer.from('global')], program.programId)
await program.methods.initializeGlobalConfig().accounts({
  global, administrator: admin.publicKey, usdcMint, treasuryUsdc, programData: null,
}).rpc()
