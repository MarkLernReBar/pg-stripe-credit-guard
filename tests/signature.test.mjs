import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SIGNATURE_TOLERANCE_SEC,
  signStripeWebhookPayload,
  verifyStripeWebhookSignature,
} from "../dist/index.js";

const PRIMARY_SECRET = "whsec_test_primary_secret_0001";
const SECONDARY_SECRET = "whsec_test_secondary_secret_0002";
const NOW = 1_750_000_000;
const PAYLOAD = JSON.stringify({
  id: "evt_sig_001",
  type: "invoice.paid",
  created: NOW,
});

describe("Stripe-Signature HMAC-SHA256 verification", () => {
  it("accepts a valid signed payload within the replay window", () => {
    const header = signStripeWebhookPayload({
      rawBody: PAYLOAD,
      secret: PRIMARY_SECRET,
      timestampSec: NOW - 10,
    });
    const res = verifyStripeWebhookSignature({
      rawBody: PAYLOAD,
      signatureHeader: header,
      webhookSecret: PRIMARY_SECRET,
      nowSec: NOW,
    });
    assert.deepEqual(res, {
      ok: true,
      timestampSec: NOW - 10,
      matchedSecretIndex: 0,
    });
  });

  it("accepts a Uint8Array raw body identically to UTF-8 string", () => {
    const bytes = new TextEncoder().encode(PAYLOAD);
    const header = signStripeWebhookPayload({
      rawBody: bytes,
      secret: PRIMARY_SECRET,
      timestampSec: NOW,
    });
    const res = verifyStripeWebhookSignature({
      rawBody: bytes,
      signatureHeader: header,
      webhookSecret: PRIMARY_SECRET,
      nowSec: NOW,
    });
    assert.equal(res.ok, true);
  });

  it("rejects tampered payload bytes with signature_mismatch", () => {
    const header = signStripeWebhookPayload({
      rawBody: PAYLOAD,
      secret: PRIMARY_SECRET,
      timestampSec: NOW,
    });
    const tampered = PAYLOAD.replace("invoice.paid", "invoice.void");
    const res = verifyStripeWebhookSignature({
      rawBody: tampered,
      signatureHeader: header,
      webhookSecret: PRIMARY_SECRET,
      nowSec: NOW,
    });
    assert.deepEqual(res, { ok: false, reason: "signature_mismatch" });
  });

  it("rejects tampered header timestamp with signature_mismatch", () => {
    const header = signStripeWebhookPayload({
      rawBody: PAYLOAD,
      secret: PRIMARY_SECRET,
      timestampSec: NOW - 5,
    });
    const modified = header.replace(`t=${NOW - 5}`, `t=${NOW}`);
    const res = verifyStripeWebhookSignature({
      rawBody: PAYLOAD,
      signatureHeader: modified,
      webhookSecret: PRIMARY_SECRET,
      nowSec: NOW,
    });
    assert.deepEqual(res, { ok: false, reason: "signature_mismatch" });
  });

  it("rejects expired timestamps outside the replay tolerance window", () => {
    const expiredTs = NOW - DEFAULT_SIGNATURE_TOLERANCE_SEC - 1;
    const header = signStripeWebhookPayload({
      rawBody: PAYLOAD,
      secret: PRIMARY_SECRET,
      timestampSec: expiredTs,
    });
    const res = verifyStripeWebhookSignature({
      rawBody: PAYLOAD,
      signatureHeader: header,
      webhookSecret: PRIMARY_SECRET,
      nowSec: NOW,
    });
    assert.deepEqual(res, { ok: false, reason: "timestamp_out_of_tolerance" });
  });

  it("rejects future timestamps outside the replay tolerance window", () => {
    const futureTs = NOW + DEFAULT_SIGNATURE_TOLERANCE_SEC + 5;
    const header = signStripeWebhookPayload({
      rawBody: PAYLOAD,
      secret: PRIMARY_SECRET,
      timestampSec: futureTs,
    });
    const res = verifyStripeWebhookSignature({
      rawBody: PAYLOAD,
      signatureHeader: header,
      webhookSecret: PRIMARY_SECRET,
      nowSec: NOW,
    });
    assert.deepEqual(res, { ok: false, reason: "timestamp_out_of_tolerance" });
  });

  it("accepts timestamps exactly on the tolerance boundary", () => {
    const boundaryTs = NOW - DEFAULT_SIGNATURE_TOLERANCE_SEC;
    const header = signStripeWebhookPayload({
      rawBody: PAYLOAD,
      secret: PRIMARY_SECRET,
      timestampSec: boundaryTs,
    });
    const res = verifyStripeWebhookSignature({
      rawBody: PAYLOAD,
      signatureHeader: header,
      webhookSecret: PRIMARY_SECRET,
      nowSec: NOW,
    });
    assert.equal(res.ok, true);
  });

  it("supports zero-downtime multi-secret rotation and reports matchedSecretIndex", () => {
    const header = signStripeWebhookPayload({
      rawBody: PAYLOAD,
      secret: SECONDARY_SECRET,
      timestampSec: NOW,
    });
    const res = verifyStripeWebhookSignature({
      rawBody: PAYLOAD,
      signatureHeader: header,
      webhookSecret: [PRIMARY_SECRET, SECONDARY_SECRET],
      nowSec: NOW,
    });
    assert.deepEqual(res, {
      ok: true,
      timestampSec: NOW,
      matchedSecretIndex: 1,
    });
  });

  it("accepts headers containing multiple v1 signatures when one matches", () => {
    const valid = signStripeWebhookPayload({
      rawBody: PAYLOAD,
      secret: PRIMARY_SECRET,
      timestampSec: NOW,
    });
    const v1Hex = valid.split("v1=")[1];
    const multiHeader = `t=${NOW},v1=${"0".repeat(64)},v1=${v1Hex}`;
    const res = verifyStripeWebhookSignature({
      rawBody: PAYLOAD,
      signatureHeader: multiHeader,
      webhookSecret: PRIMARY_SECRET,
      nowSec: NOW,
    });
    assert.equal(res.ok, true);
  });

  it("rejects missing header, missing secret, and malformed header cleanly", () => {
    assert.deepEqual(
      verifyStripeWebhookSignature({
        rawBody: PAYLOAD,
        signatureHeader: null,
        webhookSecret: PRIMARY_SECRET,
        nowSec: NOW,
      }),
      { ok: false, reason: "missing_header" },
    );

    assert.deepEqual(
      verifyStripeWebhookSignature({
        rawBody: PAYLOAD,
        signatureHeader: `t=${NOW},v1=${"a".repeat(64)}`,
        webhookSecret: ["", "   "],
        nowSec: NOW,
      }),
      { ok: false, reason: "missing_secret" },
    );

    assert.deepEqual(
      verifyStripeWebhookSignature({
        rawBody: PAYLOAD,
        signatureHeader: `t=${NOW},v0=${"a".repeat(64)}`,
        webhookSecret: PRIMARY_SECRET,
        nowSec: NOW,
      }),
      { ok: false, reason: "malformed_header" },
    );
  });

  it("rejects non-numeric timestamps with invalid_timestamp", () => {
    const res = verifyStripeWebhookSignature({
      rawBody: PAYLOAD,
      signatureHeader: `t=not_a_ts,v1=${"a".repeat(64)}`,
      webhookSecret: PRIMARY_SECRET,
      nowSec: NOW,
    });
    assert.deepEqual(res, { ok: false, reason: "invalid_timestamp" });
  });

  it("rejects non-hex or short v1 digests without throwing RangeError", () => {
    const res = verifyStripeWebhookSignature({
      rawBody: PAYLOAD,
      signatureHeader: `t=${NOW},v1=short_not_hex`,
      webhookSecret: PRIMARY_SECRET,
      nowSec: NOW,
    });
    assert.deepEqual(res, { ok: false, reason: "signature_mismatch" });
  });
});
