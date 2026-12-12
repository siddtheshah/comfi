import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519";
import { PublicKey } from "@solana/web3.js";
import { SponsorError, type Quote, type QuoteSigner } from "./types.js";

/** Stable JSON for off-chain enrollment quotes only. */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
    .join(",")}}`;
}

export function quoteIdBytes(id: string): Buffer {
  if (typeof id !== "string" || !id.length) throw new SponsorError("INVALID_REQUEST", "missing quote ID");
  return createHash("sha256").update(id, "utf8").digest();
}

/** Borsh SponsorQuote v1. issuedAt is display metadata. The Ed25519 key identifies the signer. */
export function canonicalQuote(quote: Quote): Buffer {
  if (quote.type === "enrollment") return Buffer.from(canonicalize(quote));
  if (quote.type !== "sponsored_action" || quote.chain !== "solana" || quote.version !== 1 || quote.action !== "set_alias") {
    throw new SponsorError("INVALID_REQUEST", "unsupported sponsor quote");
  }
  if (typeof quote.actionDigest !== "string" || !/^[a-f0-9]{64}$/.test(quote.actionDigest)) {
    throw new SponsorError("INVALID_REQUEST", "invalid action digest");
  }
  if (typeof quote.chargeUsdc !== "string" || !/^(0|[1-9]\d{0,19})$/.test(quote.chargeUsdc) || BigInt(quote.chargeUsdc) > 0xffffffffffffffffn) {
    throw new SponsorError("INVALID_REQUEST", "charge must fit u64");
  }
  const expiry = Date.parse(quote.expiresAt);
  if (!Number.isFinite(expiry) || new Date(expiry).toISOString() !== quote.expiresAt) {
    throw new SponsorError("INVALID_REQUEST", "invalid quote expiry");
  }
  const amounts = Buffer.alloc(16);
  amounts.writeBigUInt64LE(BigInt(quote.chargeUsdc));
  amounts.writeBigInt64LE(BigInt(Math.floor(expiry / 1000)), 8);
  return Buffer.concat([
    Buffer.from([quote.version]), new PublicKey(quote.programId).toBuffer(), quoteIdBytes(quote.quoteId),
    new PublicKey(quote.pool).toBuffer(), new PublicKey(quote.member).toBuffer(), Buffer.from([0]),
    Buffer.from(quote.actionDigest, "hex"), amounts, new PublicKey(quote.treasuryUsdcAccount).toBuffer(),
  ]);
}

export class Ed25519QuoteSigner implements QuoteSigner {
  readonly publicKey: string;
  readonly #seed: Uint8Array;
  constructor(seed: Uint8Array) {
    if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("Expected a 32-byte Ed25519 seed");
    this.#seed = Uint8Array.from(seed);
    this.publicKey = new PublicKey(ed25519.getPublicKey(this.#seed)).toBase58();
  }
  async sign(payload: Uint8Array): Promise<string> {
    return Buffer.from(ed25519.sign(payload, this.#seed)).toString("base64url");
  }
}

/** Development-only adapter. Production must use the key type checked by the Anchor program. */
export class HmacSha256QuoteSigner implements QuoteSigner {
  constructor(
    private readonly secret: string,
    public readonly publicKey: string = "comfi-dev-hmac-authority",
  ) {}

  async sign(canonicalPayload: Uint8Array): Promise<string> {
    return createHmac("sha256", this.secret).update(canonicalPayload).digest("base64url");
  }

  async verify(canonicalPayload: Uint8Array, signature: string): Promise<boolean> {
    const expected = await this.sign(canonicalPayload);
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
