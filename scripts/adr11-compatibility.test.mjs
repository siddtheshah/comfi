// Both clients read the same on-chain bytes. Run after the MCP workspace builds.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeMember, decodePoolSummary, decodeProposal as mcpProposal } from '../extensions/comfi-mcp/dist/src/comfi-client.js'
import { decodePoolAccountData } from '../apps/web/src/solana.ts'
import { decodeVotingMember, decodeProposal } from '../apps/web/src/governance.ts'

const records = JSON.parse(readFileSync(new URL('../fixtures/adr11/accounts.json', import.meta.url), 'utf8'))
const data = r => Buffer.from(r.data, 'base64')
const json = v => JSON.parse(JSON.stringify(v, (_, field) => typeof field === 'bigint' ? String(field) : field))

test('web and MCP agree on localnet publication, voting and committed proposal evidence', () => {
  const [pool] = records.Pool
  const web = decodePoolAccountData(pool.address, data(pool))
  const mcp = decodePoolSummary(pool.address, data(pool), 50_000_000n)
  assert.equal(web.currentCycle, 3n)
  assert.equal(String(web.currentCycle), mcp.currentCycle)
  assert.deepEqual(json(web.metrics.ballot), mcp.metrics.ballot)
  assert.equal(web.metrics.withdrawalReserve, 30_000_000n)
  assert.equal(String(web.metrics.withdrawalReserve), mcp.metrics.withdrawalReserveAtomic)
  for (const member of records.Member) {
    for (const cycle of [3n, 4n]) {
      const current = decodeVotingMember(member.address, data(member), cycle)
      const other = decodeMember(member.address, data(member), cycle)
      assert.equal(current.fundedCycle, cycle)
      assert.equal(other.fundedCycle, String(cycle))
      assert.equal(current.wallet, other.wallet)
    }
  }
  for (const proposal of records.Proposal) {
    const current = decodeProposal(proposal.address, data(proposal))
    const other = mcpProposal(proposal.address, data(proposal))
    assert.equal(current.state, 'Executed')
    assert.equal(other.state, current.state)
    assert.equal(current.terms.group, 'Budget')
    assert.equal(current.terms.policy.blocking, false)
    assert.equal(current.terms.runtime.transition, 3n)
    assert.deepEqual(json(current.terms), other.terms)
  }
})

test('both clients reject pre-upgrade account sizes without guessing missing evidence', () => {
  const legacy = (name, size) => {
    const [r] = records[name]
    return [r.address, data(r).subarray(0, size)]
  }
  for (const decode of [decodePoolAccountData, decodePoolSummary]) {
    assert.throws(() => decode(...legacy('Pool', 665), 0n), /length/)
  }
  for (const decode of [decodeVotingMember, decodeMember]) {
    assert.throws(() => decode(...legacy('Member', 317), 3n), /Member/)
  }
  for (const decode of [decodeProposal, mcpProposal]) {
    assert.throws(() => decode(...legacy('Proposal', 234)), /Proposal|governance/)
  }
})
