import assert from "node:assert/strict";
import test from "node:test";
import { Ed25519Program, Keypair, PublicKey } from "@solana/web3.js";
import {
  aliasActionDigest, buildSponsoredAliasTransaction, canonicalQuote, Ed25519QuoteSigner, quoteIdBytes,
  type SponsoredActionQuote,
} from "../src/index.js";

const alias = Buffer.alloc(32, 1);
const encryption = Buffer.alloc(32, 2);
const signer = new Ed25519QuoteSigner(Buffer.alloc(32, 3));
const programId = Keypair.generate().publicKey;
const pool = Keypair.generate().publicKey;
const memberWallet = Keypair.generate().publicKey;
const [member] = PublicKey.findProgramAddressSync([Buffer.from("member"), pool.toBuffer(), memberWallet.toBuffer()], programId);
const accounts = { programId, memberWallet, quoteAuthority: new PublicKey(signer.publicKey), vault: Keypair.generate().publicKey };
const quote: SponsoredActionQuote = {
  type: "sponsored_action", action: "set_alias", version: 1, chain: "solana",
  programId: programId.toBase58(), quoteId: "quote-1", signer: signer.publicKey,
  pool: pool.toBase58(), member: member.toBase58(), treasuryUsdcAccount: Keypair.generate().publicKey.toBase58(),
  issuedAt: "2026-07-26T12:00:00.000Z", expiresAt: "2026-07-26T12:01:30.999Z",
  chargeUsdc: "9007199254740993", actionDigest: aliasActionDigest(alias, encryption),
};

test("Borsh v1 preserves the entire u64 charge and floors Unix expiry", async () => {
  const bytes = canonicalQuote(quote);
  assert.equal(bytes.length, 210);
  assert.equal(bytes[0], 1);
  assert.deepEqual(bytes.subarray(1, 33), programId.toBuffer());
  assert.equal(bytes.subarray(33, 65).toString("hex"), "d213c5383d59bc060266adae2f78f8a54a4c50583c442beb888893df13746e9f");
  assert.deepEqual(bytes.subarray(65, 97), pool.toBuffer());
  assert.deepEqual(bytes.subarray(97, 129), member.toBuffer());
  assert.equal(bytes[129], 0);
  assert.equal(bytes.subarray(130, 162).toString("hex"), "f818afd37a6dc3bc92fb44731011277006db4efa6e9023cd7468c02335d22a4d");
  assert.equal(bytes.readBigUInt64LE(162), 9007199254740993n);
  assert.equal(bytes.readBigInt64LE(170), 1785067290n);
  assert.deepEqual(bytes.subarray(178), new PublicKey(quote.treasuryUsdcAccount).toBuffer());
  const signed = { ...quote, signature: await signer.sign(bytes) };
  const [verify, update] = buildSponsoredAliasTransaction(signed, accounts, alias, encryption).instructions;
  assert(verify.programId.equals(Ed25519Program.programId));
  assert.deepEqual(verify.data.subarray(verify.data.readUInt16LE(10)), bytes);
  assert(update.programId.equals(programId));
  assert.deepEqual(update.data.subarray(8), Buffer.concat([bytes, alias, encryption]));
  assert.throws(() => buildSponsoredAliasTransaction({ ...signed, chargeUsdc: "1" }, accounts, alias, encryption), /Invalid Ed25519 quote/);
  assert.throws(() => buildSponsoredAliasTransaction(signed, accounts, alias, alias), /Alias digest mismatch/);
  assert.throws(() => buildSponsoredAliasTransaction(signed, { ...accounts, programId: pool }, alias, encryption), /Unexpected quote program or authority/);
  assert.throws(() => buildSponsoredAliasTransaction(signed, { ...accounts, memberWallet: pool }, alias, encryption), /Unexpected quote member/);
});

test("rejects malformed sponsor inputs before signing", () => {
  assert.throws(() => new Ed25519QuoteSigner("x".repeat(32) as unknown as Uint8Array), /Expected a 32-byte Ed25519 seed/);
  assert.throws(() => aliasActionDigest("x".repeat(32) as unknown as Uint8Array, encryption), /Expected two 32-byte alias arguments/);
  assert.throws(() => new Ed25519QuoteSigner(Buffer.alloc(31)), /Expected a 32-byte Ed25519 seed/);
  assert.throws(() => quoteIdBytes(""), /missing quote ID/);
  assert.throws(() => aliasActionDigest(alias, Buffer.alloc(31)), /Expected two 32-byte alias arguments/);
  assert.throws(() => canonicalQuote({ ...quote, chargeUsdc: "18446744073709551616" }), /charge must fit u64/);
  assert.throws(() => canonicalQuote({ ...quote, expiresAt: "invalid" }), /invalid quote expiry/);
  assert.throws(() => canonicalQuote({ ...quote, actionDigest: "a" }), /invalid action digest/);
  assert.throws(() => canonicalQuote({ ...quote, version: 2 } as unknown as SponsoredActionQuote), /unsupported sponsor quote/);
});
