import assert from "node:assert/strict";
import test from "node:test";
import { canonicalQuote, createSponsorApi, HmacSha256QuoteSigner, InMemorySponsorPolicyRepository, SponsorQuoteService } from "../src/index.js";

const pool = "11111111111111111111111111111111";
const member = "SysvarRent111111111111111111111111111111111";
const treasury = "So11111111111111111111111111111111111111112";
function setup() {
  const policies = new InMemorySponsorPolicyRepository();
  policies.upsertPool({ pool, treasuryUsdcAccount: treasury, sponsoredEnrollmentSlots: 2, memberCap: 10, currentMemberCount: 3, minimumJoinDepositAtomic: "1000000" });
  const signer = new HmacSha256QuoteSigner("test-secret", "ComFiQuoteAuthority");
  const enrollmentPricing = { quoteCapacityIncrease: ({ additionalSponsoredSlots }: { additionalSponsoredSlots: number }) => String(additionalSponsoredSlots * 250000) };
  const service = new SponsorQuoteService({ programId: pool, signer, policies, enrollmentPricing, now: () => new Date("2026-07-26T12:00:00.000Z"), nextQuoteId: () => "quote-1" });
  return { service, signer, policies, enrollmentPricing };
}

test("issues a capacity-enrollment fee quote and rejects the retired action route", async () => {
  const { service, signer: serviceSigner } = setup();
  const quote = await service.issueEnrollmentQuote({ operation: "increase_member_cap", pool, requestedMemberCap: 14, additionalSponsoredSlots: 4 });
  assert.equal(quote.quote.operation, "increase_member_cap");
  if (quote.quote.operation !== "increase_member_cap") throw new Error("expected a capacity enrollment quote");
  assert.equal(quote.quote.enrollmentFeeAtomic, "1000000");
  assert.ok(await serviceSigner.verify(canonicalQuote(quote.quote), quote.signature));
  const api = createSponsorApi(service);
  const response = await api({ method: "POST", path: "/v1/quotes/actions", body: { pool, member, action: "set_alias", actionDigest: "a".repeat(64) } });
  assert.equal(response.status, 404);
});

test("invalid enrollment requests never reach pricing or signing", async (t) => {
  const { service, signer, enrollmentPricing } = setup();
  const price = t.mock.method(enrollmentPricing, "quoteCapacityIncrease");
  const sign = t.mock.method(signer, "sign");
  const api = createSponsorApi(service);
  const path = "/v1/quotes/enrollment";
  const capacity = { pool, requestedMemberCap: 12, additionalSponsoredSlots: 1 };
  const increase = { ...capacity, operation: "increase_member_cap" };
  const join = { operation: "join_pool", pool, member, proposedDepositAtomic: "1000000", createUsdcAta: false };
  for (const body of [
    null, undefined, [], "join_pool", {}, capacity, { ...capacity, operation: "unknown" },
    { ...increase, pool: [pool] }, { ...increase, requestedMemberCap: "12" },
    { ...increase, additionalSponsoredSlots: 0.5 }, { ...increase, additionalSponsoredSlots: 3 },
    { ...join, member: [member] }, { ...join, proposedDepositAtomic: 1000000 },
    { ...join, createUsdcAta: "false" }, { ...join, invitationId: 42 },
  ]) {
    await assert.rejects(service.issueEnrollmentQuote(body), { code: "INVALID_REQUEST" });
    const response = await api({ method: "POST", path, body });
    assert.equal(response.status, 422);
    assert.equal((response.body as { error: { code: string } }).error.code, "INVALID_REQUEST");
  }
  assert.equal(price.mock.callCount(), 0);
  assert.equal(sign.mock.callCount(), 0);
  for (const body of [join, increase]) {
    const response = await api({ method: "POST", path, body });
    assert.equal(response.status, 201);
    assert.equal((response.body as { quote: { operation: string } }).quote.operation, body.operation);
  }
  assert.equal(price.mock.callCount(), 1);
  assert.equal(sign.mock.callCount(), 2);
});
