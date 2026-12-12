import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519";
import {
  Ed25519Program, PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, SystemProgram, Transaction, TransactionInstruction,
} from "@solana/web3.js";
import { canonicalQuote, quoteIdBytes } from "./canonical.js";
import type { SponsoredActionQuoteResponse } from "./types.js";

const tokenProgram = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const discriminator = createHash("sha256").update("global:run_sponsored_set_alias").digest().subarray(0, 8);

export function aliasActionDigest(aliasHash: Uint8Array, encryptionPublicKey: Uint8Array): string {
  if (!(aliasHash instanceof Uint8Array) || !(encryptionPublicKey instanceof Uint8Array)
    || aliasHash.length !== 32 || encryptionPublicKey.length !== 32) throw new Error("Expected two 32-byte alias arguments");
  return createHash("sha256").update(aliasHash).update(encryptionPublicKey).digest("hex");
}

/** Supply trusted program and GlobalConfig values independently of the HTTP response. */
export function buildSponsoredAliasTransaction(
  quote: SponsoredActionQuoteResponse,
  accounts: { programId: PublicKey; quoteAuthority: PublicKey; memberWallet: PublicKey; vault: PublicKey },
  aliasHash: Uint8Array,
  encryptionPublicKey: Uint8Array,
): Transaction {
  const { programId, quoteAuthority, memberWallet, vault } = accounts;
  if (quote.type !== "sponsored_action") throw new Error("Expected a sponsored action");
  if (quote.programId !== programId.toBase58() || quote.signer !== quoteAuthority.toBase58()) {
    throw new Error("Unexpected quote program or authority");
  }
  if (aliasActionDigest(aliasHash, encryptionPublicKey) !== quote.actionDigest) throw new Error("Alias digest mismatch");
  const message = canonicalQuote(quote);
  const signature = Buffer.from(quote.signature, "base64url");
  const publicKey = quoteAuthority.toBytes();
  if (signature.length !== 64 || !ed25519.verify(signature, message, publicKey)) throw new Error("Invalid Ed25519 quote");
  const pool = new PublicKey(quote.pool);
  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];
  const member = pda(Buffer.from("member"), pool.toBuffer(), memberWallet.toBuffer());
  if (quote.member !== member.toBase58()) throw new Error("Unexpected quote member");
  const receipt = pda(Buffer.from("quote"), pool.toBuffer(), quoteIdBytes(quote.quoteId));
  const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
  return new Transaction().add(
    Ed25519Program.createInstructionWithPublicKey({ publicKey, message, signature }),
    new TransactionInstruction({
      programId,
      keys: [
        meta(memberWallet, true, true), meta(pda(Buffer.from("global"))), meta(pool, true), meta(member, true),
        meta(vault, true), meta(new PublicKey(quote.treasuryUsdcAccount), true), meta(SYSVAR_INSTRUCTIONS_PUBKEY),
        meta(receipt, true), meta(tokenProgram), meta(SystemProgram.programId),
      ],
      data: Buffer.concat([discriminator, message, aliasHash, encryptionPublicKey]),
    }),
  );
}
