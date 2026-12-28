import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import {
  computeOrderPricing,
  paiseToRupeesString,
  rupeesToPaise,
} from '../../shared/money.ts';
import {
  canCreateKitchenTicket,
  canTransitionOrderStatus,
  hasPermission,
} from '../../shared/constants/domain.ts';
import {
  signTableQrToken,
  verifyCashfreeWebhookSignature,
  verifyTableQrToken,
} from '../../server/modules/security/crypto.ts';
import { validateCsrfRequest } from '../../server/middleware/csrf.ts';

describe('BEGFLOW Phase 1 — Integer Paise & GST Math', () => {
  it('converts INR rupee strings to exact integer paise without floating drift', () => {
    assert.equal(rupeesToPaise('249.50'), 24950);
    assert.equal(rupeesToPaise('0.1'), 10);
    assert.equal(rupeesToPaise('1000'), 100000);
    assert.equal(paiseToRupeesString(24950), '249.50');
    assert.equal(paiseToRupeesString(5), '0.05');
    assert.throws(() => rupeesToPaise('-10.00'));
    assert.throws(() => rupeesToPaise('10.999'));
  });

  it('computes GST using half-up integer rounding with exact CGST + SGST sum', () => {
    const pricing = computeOrderPricing([
      { unitPricePaise: 19900, quantity: 2, taxRateBps: 500 },
      { unitPricePaise: 4950, quantity: 1, taxRateBps: 500 },
    ]);
    assert.equal(pricing.subtotalPaise, 44750);
    assert.equal(pricing.cgstPaise + pricing.sgstPaise, pricing.totalTaxPaise);
    assert.equal(pricing.subtotalPaise + pricing.totalTaxPaise, pricing.totalPaise);
    // Odd tax paisa split check: 101 paise @ 5% = 5.05 -> 5 paise -> CGST 2 + SGST 3 = 5
    const odd = computeOrderPricing([{ unitPricePaise: 101, quantity: 1, taxRateBps: 500 }]);
    assert.equal(odd.totalTaxPaise, 5);
    assert.equal(odd.cgstPaise, 2);
    assert.equal(odd.sgstPaise, 3);
  });
});

describe('BEGFLOW Phase 1 — Prepaid Order State Machine & RBAC', () => {
  it('allows kitchen tickets ONLY after verified PAID status', () => {
    assert.equal(canCreateKitchenTicket('DRAFT'), false);
    assert.equal(canCreateKitchenTicket('PAYMENT_PENDING'), false);
    assert.equal(canCreateKitchenTicket('PAYMENT_FAILED'), false);
    assert.equal(canCreateKitchenTicket('PAID'), true);
    assert.equal(canTransitionOrderStatus('PAYMENT_PENDING', 'PAID'), true);
    assert.equal(canTransitionOrderStatus('PAYMENT_PENDING', 'PREPARING'), false);
    assert.equal(canTransitionOrderStatus('CANCELLED', 'PAID'), false);
  });

  it('enforces strict role-permission boundaries', () => {
    assert.equal(hasPermission('OWNER', 'tables:qr:rotate'), true);
    assert.equal(hasPermission('OWNER', 'platform:ai_doctor:run'), false);
    assert.equal(hasPermission('SUPER_ADMIN', 'platform:ai_doctor:run'), true);
    assert.equal(hasPermission('SUPER_ADMIN', 'payments:refund'), false);
    assert.equal(hasPermission('WAITER', 'payments:refund'), false);
    assert.equal(hasPermission('KITCHEN_STAFF', 'kitchen:update'), true);
    assert.equal(hasPermission('KITCHEN_STAFF', 'staff:manage'), false);
  });
});

describe('BEGFLOW Phase 1 — Signed Table QR Tokens', () => {
  const secret = crypto.randomBytes(32).toString('base64url');
  const wrongSecret = crypto.randomBytes(32).toString('base64url');
  const payload = {
    kid: 'v1',
    tenantId: '11111111-1111-4111-8111-111111111111',
    tableId: '22222222-2222-4222-8222-222222222222',
    qrVersion: 3,
    issuedAt: 1_760_000_000,
  };

  it('signs and verifies an intact table QR token', () => {
    const token = signTableQrToken(payload, secret);
    const verified = verifyTableQrToken(token, secret);
    assert.equal(verified.valid, true);
    if (verified.valid) {
      assert.equal(verified.payload.tenantId, payload.tenantId);
      assert.equal(verified.payload.qrVersion, 3);
    }
  });

  it('rejects tampered payloads, altered signatures, and wrong keys', () => {
    const token = signTableQrToken(payload, secret);
    const [encoded, sig] = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...payload, tenantId: '99999999-9999-4999-8999-999999999999' }),
      'utf8',
    ).toString('base64url');

    assert.equal(verifyTableQrToken(`${forgedPayload}.${sig}`, secret).valid, false);
    assert.equal(verifyTableQrToken(`${encoded}.${sig}x`, secret).valid, false);
    assert.equal(verifyTableQrToken(token, wrongSecret).valid, false);
    assert.equal(verifyTableQrToken('not-a-valid-token', secret).valid, false);
  });
});

describe('BEGFLOW Phase 1 — Cashfree Raw-Body Webhook HMAC Verification', () => {
  const secretKey = 'cf_test_unit_only_secret_not_real';
  const nowMs = 1_760_000_000_000;
  const timestamp = String(nowMs);
  const rawBody = '{"type": "PAYMENT_SUCCESS_WEBHOOK", "data": {"order_id": "bf_101"}}';
  const validSig = crypto
    .createHmac('sha256', secretKey)
    .update(`${timestamp}${rawBody}`, 'utf8')
    .digest('base64');

  it('accepts an exact raw-body signature within the replay window', () => {
    const res = verifyCashfreeWebhookSignature({
      rawBody,
      timestampHeader: timestamp,
      signatureHeader: validSig,
      secretKey,
      nowMs: nowMs + 30_000,
    });
    assert.deepEqual(res, { valid: true });
  });

  it('rejects re-serialized JSON whitespace drift, wrong signatures, and stale timestamps', () => {
    const reserialized = JSON.stringify(JSON.parse(rawBody));
    assert.notEqual(reserialized, rawBody);

    assert.deepEqual(
      verifyCashfreeWebhookSignature({
        rawBody: reserialized,
        timestampHeader: timestamp,
        signatureHeader: validSig,
        secretKey,
        nowMs,
      }),
      { valid: false, reason: 'invalid_signature' },
    );

    assert.deepEqual(
      verifyCashfreeWebhookSignature({
        rawBody,
        timestampHeader: timestamp,
        signatureHeader: validSig,
        secretKey,
        nowMs: nowMs + 6 * 60 * 1000,
      }),
      { valid: false, reason: 'stale_timestamp' },
    );

    assert.deepEqual(
      verifyCashfreeWebhookSignature({
        rawBody,
        timestampHeader: undefined,
        signatureHeader: validSig,
        secretKey,
        nowMs,
      }),
      { valid: false, reason: 'missing_headers' },
    );
  });
});

describe('BEGFLOW Phase 1 — CSRF Protection Validator', () => {
  const allowedOrigins = new Set(['https://app.begflow.example']);

  it('allows safe GET requests without CSRF headers', () => {
    const res = validateCsrfRequest({
      method: 'GET',
      allowedOrigins,
    });
    assert.deepEqual(res, { ok: true });
  });

  it('allows matching Origin and double-submit CSRF token on POST', () => {
    const res = validateCsrfRequest({
      method: 'POST',
      originHeader: 'https://app.begflow.example',
      hostHeader: 'app.begflow.example',
      csrfCookie: 'token_abc_123',
      csrfHeader: 'token_abc_123',
      allowedOrigins,
    });
    assert.deepEqual(res, { ok: true });
  });

  it('rejects untrusted Origins, missing tokens, and mismatched tokens', () => {
    assert.deepEqual(
      validateCsrfRequest({
        method: 'POST',
        originHeader: 'https://evil.example',
        hostHeader: 'app.begflow.example',
        csrfCookie: 'token_abc_123',
        csrfHeader: 'token_abc_123',
        allowedOrigins,
      }),
      { ok: false, reason: 'invalid_origin' },
    );

    assert.deepEqual(
      validateCsrfRequest({
        method: 'DELETE',
        originHeader: 'https://app.begflow.example',
        hostHeader: 'app.begflow.example',
        csrfCookie: 'token_abc_123',
        csrfHeader: undefined,
        allowedOrigins,
      }),
      { ok: false, reason: 'missing_csrf' },
    );

    assert.deepEqual(
      validateCsrfRequest({
        method: 'PATCH',
        originHeader: 'https://app.begflow.example',
        hostHeader: 'app.begflow.example',
        csrfCookie: 'token_abc_123',
        csrfHeader: 'token_wrong_99',
        allowedOrigins,
      }),
      { ok: false, reason: 'csrf_mismatch' },
    );
  });
});
