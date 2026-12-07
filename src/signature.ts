import { createHmac, timingSafeEqual } from "node:crypto";

export const DEFAULT_SIGNATURE_TOLERANCE_SEC = 300;

export type SignatureRejectionReason =
  | "missing_header"
  | "missing_secret"
  | "malformed_header"
  | "invalid_timestamp"
  | "timestamp_out_of_tolerance"
  | "signature_mismatch";

export type VerifySignatureResult =
  | {
      readonly ok: true;
      readonly timestampSec: number;
      readonly matchedSecretIndex: number;
    }
  | {
      readonly ok: false;
      readonly reason: SignatureRejectionReason;
    };

export interface VerifyStripeSignatureOptions {
  readonly rawBody: string | Uint8Array;
  readonly signatureHeader: string | null | undefined;
  readonly webhookSecret: string | readonly string[];
  readonly toleranceSec?: number;
  readonly nowSec?: number;
}

export interface SignStripeWebhookOptions {
  readonly rawBody: string | Uint8Array;
  readonly secret: string;
  readonly timestampSec?: number;
}

const HEX_64_REGEX = /^[0-9a-f]{64}$/i;

function normalizeSecrets(input: string | readonly string[]): string[] {
  const rawList = typeof input === "string" ? [input] : input;
  const cleaned: string[] = [];
  for (const item of rawList) {
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      cleaned.push(trimmed);
    }
  }
  return cleaned;
}

function parseSignatureHeader(header: string): {
  readonly timestampRaw: string | null;
  readonly v1Signatures: readonly string[];
} {
  let timestampRaw: string | null = null;
  const v1Signatures: string[] = [];

  for (const segment of header.split(",")) {
    const eqIndex = segment.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = segment.slice(0, eqIndex).trim();
    const value = segment.slice(eqIndex + 1).trim();
    if (!value) continue;
    if (key === "t" && timestampRaw === null) {
      timestampRaw = value;
    } else if (key === "v1") {
      v1Signatures.push(value);
    }
  }

  return { timestampRaw, v1Signatures };
}

function computeStripeHmacHex(
  secret: string,
  timestampRaw: string,
  rawBody: string | Uint8Array,
): string {
  const hmac = createHmac("sha256", secret);
  hmac.update(`${timestampRaw}.`);
  hmac.update(rawBody);
  return hmac.digest("hex");
}

function constantTimeHexEqual(candidateHex: string, expectedHex: string): boolean {
  if (!HEX_64_REGEX.test(candidateHex) || !HEX_64_REGEX.test(expectedHex)) {
    return false;
  }
  const candidateBytes = Buffer.from(candidateHex.toLowerCase(), "hex");
  const expectedBytes = Buffer.from(expectedHex.toLowerCase(), "hex");
  if (candidateBytes.length !== expectedBytes.length) {
    return false;
  }
  return timingSafeEqual(candidateBytes, expectedBytes);
}

/**
 * Generates a Stripe-compatible `Stripe-Signature` header (`t=<sec>,v1=<hmac_hex>`).
 */
export function signStripeWebhookPayload(opts: SignStripeWebhookOptions): string {
  const secret = opts.secret.trim();
  if (secret.length === 0) {
    throw new Error("Stripe webhook signing secret must be non-empty");
  }
  const timestampSec = opts.timestampSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0) {
    throw new Error("timestampSec must be a non-negative safe integer");
  }
  const signatureHex = computeStripeHmacHex(secret, String(timestampSec), opts.rawBody);
  return `t=${timestampSec},v1=${signatureHex}`;
}

/**
 * Verifies a Stripe `Stripe-Signature` header with constant-time HMAC-SHA256 comparison,
 * symmetric replay-window protection, and multi-secret rotation support.
 */
export function verifyStripeWebhookSignature(
  opts: VerifyStripeSignatureOptions,
): VerifySignatureResult {
  const header = opts.signatureHeader?.trim();
  if (!header) {
    return { ok: false, reason: "missing_header" };
  }

  const secrets = normalizeSecrets(opts.webhookSecret);
  if (secrets.length === 0) {
    return { ok: false, reason: "missing_secret" };
  }

  const parsed = parseSignatureHeader(header);
  if (parsed.timestampRaw === null || parsed.v1Signatures.length === 0) {
    return { ok: false, reason: "malformed_header" };
  }

  if (!/^\d+$/.test(parsed.timestampRaw)) {
    return { ok: false, reason: "invalid_timestamp" };
  }
  const timestampSec = Number(parsed.timestampRaw);
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0) {
    return { ok: false, reason: "invalid_timestamp" };
  }

  const toleranceSec = opts.toleranceSec ?? DEFAULT_SIGNATURE_TOLERANCE_SEC;
  if (!Number.isFinite(toleranceSec) || toleranceSec < 0) {
    return { ok: false, reason: "timestamp_out_of_tolerance" };
  }

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestampSec) > toleranceSec) {
    return { ok: false, reason: "timestamp_out_of_tolerance" };
  }

  for (let secretIndex = 0; secretIndex < secrets.length; secretIndex += 1) {
    const secret = secrets[secretIndex];
    if (!secret) continue;
    const expectedHex = computeStripeHmacHex(secret, parsed.timestampRaw, opts.rawBody);
    for (const candidate of parsed.v1Signatures) {
      if (constantTimeHexEqual(candidate, expectedHex)) {
        return { ok: true, timestampSec, matchedSecretIndex: secretIndex };
      }
    }
  }

  return { ok: false, reason: "signature_mismatch" };
}
