import crypto from 'node:crypto';
import { qrTokenPayloadSchema, type QrTokenPayload } from '../../../shared/validation/schemas.ts';

/**
 * Constant-time string equality check using UTF-8 byte buffers.
 */
export function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * SHA-256 hex hash for storing session tokens, refresh tokens, and print-bridge device tokens.
 * Raw tokens are NEVER persisted in PostgreSQL.
 */
export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Generates an HMAC-SHA256 signed QR token bound to tenant_id, table_id, and qr_version.
 * Format: base64url(jsonPayload).base64url(hmacSignature)
 */
export function signTableQrToken(payload: QrTokenPayload, secret: string): string {
  const validated = qrTokenPayloadSchema.parse(payload);
  const encodedPayload = Buffer.from(JSON.stringify(validated), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', secret)
    .update(encodedPayload, 'utf8')
    .digest('base64url');
  return `${encodedPayload}.${signature}`;
}

export type QrVerifyResult =
  | { valid: true; payload: QrTokenPayload }
  | { valid: false; reason: 'malformed_token' | 'invalid_signature' | 'invalid_payload' };

export function verifyTableQrToken(token: string, secret: string): QrVerifyResult {
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'malformed_token' };
  }

  const [encodedPayload, providedSignature] = parts;
  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(encodedPayload, 'utf8')
    .digest('base64url');

  if (!safeEqualStrings(providedSignature, expectedSignature)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  try {
    const decoded = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    const parsed = qrTokenPayloadSchema.safeParse(decoded);
    if (!parsed.success) {
      return { valid: false, reason: 'invalid_payload' };
    }
    return { valid: true, payload: parsed.data };
  } catch {
    return { valid: false, reason: 'invalid_payload' };
  }
}

/**
 * Cashfree PG webhook signature verification (HMAC-SHA256 over timestamp + rawBody, Base64).
 * Includes replay-window check (default 5 minutes).
 * NEVER call with JSON.stringify(req.body) — always pass the exact captured raw HTTP body string.
 */
export interface CashfreeVerifyParams {
  rawBody: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  secretKey: string;
  nowMs?: number;
  maxAgeMs?: number;
}

export type CashfreeVerifyResult =
  | { valid: true }
  | {
      valid: false;
      reason: 'missing_headers' | 'invalid_timestamp' | 'stale_timestamp' | 'invalid_signature';
    };

export function verifyCashfreeWebhookSignature(params: CashfreeVerifyParams): CashfreeVerifyResult {
  const {
    rawBody,
    timestampHeader,
    signatureHeader,
    secretKey,
    nowMs = Date.now(),
    maxAgeMs = 5 * 60 * 1000,
  } = params;

  if (!timestampHeader || !signatureHeader || !secretKey) {
    return { valid: false, reason: 'missing_headers' };
  }

  const webhookMs = Number(timestampHeader);
  if (!Number.isFinite(webhookMs) || webhookMs <= 0) {
    return { valid: false, reason: 'invalid_timestamp' };
  }

  if (Math.abs(nowMs - webhookMs) > maxAgeMs) {
    return { valid: false, reason: 'stale_timestamp' };
  }

  const signedPayload = `${timestampHeader}${rawBody}`;
  const computedSignature = crypto
    .createHmac('sha256', secretKey)
    .update(signedPayload, 'utf8')
    .digest('base64');

  if (!safeEqualStrings(signatureHeader, computedSignature)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  return { valid: true };
}
