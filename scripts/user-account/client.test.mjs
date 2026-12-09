import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { createPasskeyMock, clientData, sha256 } from './passkey-mock.mjs';
import { addresses, bootstrapUserId, creationPayload, prepareCreation, passkeyInstruction, requireLocalnet, requireTestRpc, createInstruction } from './client.mjs';

const fixture = () => ({ nonce: randomBytes(32), wallet: Keypair.generate().publicKey, payer: Keypair.generate().publicKey, mock: createPasskeyMock(), expiresAt: 1800000000 });

test('mock generates valid WebAuthn ES256 proof and rejects tampered bytes', () => {
  const mock = createPasskeyMock();
  const proof = mock.assert(sha256(Buffer.from('test')));
  assert.equal(mock.registrationAuthenticatorData.length, 164);
  assert.equal(mock.verify(proof.message, proof.signature), true);
  const changed = Buffer.from(proof.message); changed[0] ^= 1;
  assert.equal(mock.verify(changed, proof.signature), false);
  assert.equal(JSON.parse(proof.clientDataJson).crossOrigin, false);
});
test('canonical bootstrap binds wallet, sponsor, identity, key, credential and expiry', () => {
  const input = fixture();
  const original = creationPayload(input);
  for (const change of [{ wallet: Keypair.generate().publicKey }, { payer: Keypair.generate().publicKey }, { nonce: randomBytes(32) }, { mock: createPasskeyMock() }, { expiresAt: input.expiresAt + 1 }]) {
    assert.notDeepEqual(creationPayload({ ...input, ...change }), original);
  }
  const prepared = prepareCreation(input);
  assert.equal(input.mock.verify(prepared.assertion.message, prepared.assertion.signature), true);
  const instruction = passkeyInstruction(input.mock.publicKey, prepared.assertion);
  assert.equal(instruction.data.length, 182);
  assert.equal(instruction.data.readUInt16LE(4), 0xffff);
  assert.deepEqual(instruction.data.subarray(113), prepared.assertion.message);
});
test('creation binds the wallet and authenticator while stored IDs survive link changes', () => {
  const input = fixture();
  const nextWallet = Keypair.generate().publicKey;
  const nextMock = createPasskeyMock();
  const { user, userId } = prepareCreation(input);
  assert(!user.equals(prepareCreation({ ...input, wallet: nextWallet }).user));
  assert(!user.equals(prepareCreation({ ...input, mock: nextMock }).user));
  assert(user.equals(prepareCreation({ ...input, payer: nextWallet }).user));
  assert(user.equals(addresses(userId, nextWallet, nextMock.credentialId).user));
});
test('reject unsupported RPCs and malformed proof inputs explicitly', async () => {
  for (const url of ['https://api.devnet.solana.com', 'http://localhost.evil.com', 'http://user:secret@localhost:8899', 'file:///tmp/rpc']) {
    assert.throws(() => requireLocalnet(url), /loopback localnet/);
  }
  assert.throws(() => requireLocalnet('invalid'), /Invalid URL/);
  assert.equal(requireLocalnet('http://127.0.0.1:8899'), 'http://127.0.0.1:8899/');
  assert.throws(() => requireTestRpc('https://api.devnet.solana.com'), /loopback localnet/);
  assert.equal(requireTestRpc('https://api.devnet.solana.com', { allowDevnet: true }), 'https://api.devnet.solana.com/');
  assert.equal(requireTestRpc('http://127.0.0.1:8899', { allowDevnet: true }), 'http://127.0.0.1:8899/');
  for (const url of ['https://api.mainnet-beta.solana.com', 'http://api.devnet.solana.com', 'https://user:pass@api.devnet.solana.com', 'https://evil.example']) {
    assert.throws(() => requireTestRpc(url, { allowDevnet: true }), /Devnet-enabled scripts|embedded credentials/);
  }
  assert.throws(() => addresses(Buffer.alloc(31), fixture().wallet, Buffer.alloc(32)), /User ID must be 32 bytes/);
  assert.throws(() => addresses(Buffer.alloc(32), fixture().wallet, Buffer.alloc(31)), /Credential ID must be 32 bytes/);
  assert.throws(() => creationPayload({ ...fixture(), expiresAt: NaN }), /Expiry must/);
  assert.throws(() => bootstrapUserId({ ...fixture(), nonce: Buffer.alloc(31) }), /Creation nonce must be 32 bytes/);
  assert.throws(() => bootstrapUserId({ ...fixture(), mock: { registrationAuthenticatorData: Buffer.alloc(163) } }), /Registration authenticator data must be 164 bytes/);
  assert.throws(() => clientData('invalid', Buffer.alloc(32)), /Unsupported WebAuthn type/);
  assert.throws(() => clientData('webauthn.get', Buffer.alloc(0)), /Challenge must/);
  assert.throws(() => passkeyInstruction(Buffer.alloc(33), {}), /compressed P-256/);
  const mock = createPasskeyMock();
  assert.throws(() => passkeyInstruction(mock.publicKey, { signature: Buffer.alloc(63), message: Buffer.alloc(69) }), /64-byte signature/);
  await assert.rejects(() => createInstruction({ programId: Keypair.generate().publicKey }, {}, fixture().payer, fixture().wallet), /Unexpected UserAccount program ID/);
});

test('canonical payload matches Rust vector', () => {
  const input = { nonce: Buffer.alloc(32, 5), wallet: new PublicKey(Buffer.alloc(32, 3)), payer: new PublicKey(Buffer.alloc(32, 4)), mock: { credentialId: Buffer.alloc(32, 7), publicKey: Buffer.alloc(33, 6), registrationAuthenticatorData: Buffer.alloc(164, 8) }, expiresAt: 1800000000 };
  assert.equal(bootstrapUserId(input).toString('hex'), 'c74f212f2d4c8ae7a62d3cd3d5705754c3e655475abc0d54f1c40e2dd09c0994');
  assert.equal(sha256(creationPayload(input)).toString('hex'), '8bee05f476da113bf558345cbd7d4ea8ff65ae45ac69b67987bd08d63d65e03f');
});
