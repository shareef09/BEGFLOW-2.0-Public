import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { apiRouter } from '../../server/routes/api.ts';
import { errorHandlerMiddleware } from '../../server/middleware/errorHandler.ts';
import { requestIdMiddleware } from '../../server/middleware/security.ts';

describe('BEGFLOW 2.0 — Step 3C Global Pricing Preview API Integration Tests', () => {
  let server: http.Server;
  let baseUrl = '';

  before(async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.use(cookieParser());
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    app.use(errorHandlerMiddleware);

    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  async function postPricing(body: unknown) {
    const res = await fetch(`${baseUrl}/foundation/pricing-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { data?: Record<string, any>; error?: Record<string, any> };
    return { status: res.status, json };
  }

  it('preserves exact backward compatibility for legacy Phase 1 INR/GST payloads', async () => {
    const { status, json } = await postPricing({
      items: [
        { unitPricePaise: 25000, quantity: 2, taxRateBps: 500 },
        { unitPricePaise: 10000, quantity: 1, taxRateBps: 1800 },
      ],
    });
    assert.equal(status, 200);
    assert.ok(json.data);
    assert.equal(json.data.subtotalPaise, 60000);
    assert.equal(json.data.totalTaxPaise, 4300); // 2500 + 1800
    assert.equal(json.data.cgstPaise, 2150);
    assert.equal(json.data.sgstPaise, 2150);
    assert.equal(json.data.totalPaise, 64300);
    assert.equal(json.data.netSubtotalMinor, 60000);
    assert.equal(json.data.totalMinor, 64300);
    assert.equal(json.data.taxInclusive, false);
    assert.equal(json.data.lines[0].unitPricePaise, 25000);
    assert.equal(json.data.lines[0].lineTaxPaise, 2500);
  });

  it('computes US 8.63% tax-exclusive USD pricing unsplit by default', async () => {
    const { status, json } = await postPricing({
      currencyCode: 'USD',
      taxInclusive: false,
      items: [{ unitPriceMinor: 1250, quantity: 2, taxRateBps: 863 }],
    });
    assert.equal(status, 200);
    assert.ok(json.data);
    assert.equal(json.data.currencyCode, 'USD');
    assert.equal(json.data.taxInclusive, false);
    assert.equal(json.data.netSubtotalMinor, 2500);
    assert.equal(json.data.totalTaxMinor, 216); // round half-up(2500 * 863 / 10000 = 215.75)
    assert.equal(json.data.primaryTaxMinor, 216);
    assert.equal(json.data.secondaryTaxMinor, 0);
    assert.equal(json.data.totalMinor, 2716);
  });

  it('computes UK 20% tax-inclusive GBP pricing cleanly', async () => {
    const { status, json } = await postPricing({
      currencyCode: 'GBP',
      taxInclusive: true,
      items: [{ unitPriceMinor: 1200, quantity: 1, taxRateBps: 2000 }],
    });
    assert.equal(status, 200);
    assert.ok(json.data);
    assert.equal(json.data.currencyCode, 'GBP');
    assert.equal(json.data.taxInclusive, true);
    assert.equal(json.data.totalMinor, 1200);
    assert.equal(json.data.totalTaxMinor, 200);
    assert.equal(json.data.netSubtotalMinor, 1000);
    assert.equal(json.data.primaryTaxMinor, 200);
    assert.equal(json.data.secondaryTaxMinor, 0);
  });

  it('computes 0-decimal JPY 10% tax-inclusive pricing without rounding drift', async () => {
    const { status, json } = await postPricing({
      currencyCode: 'JPY',
      taxInclusive: true,
      items: [{ unitPriceMinor: 1100, quantity: 3, taxRateBps: 1000 }],
    });
    assert.equal(status, 200);
    assert.ok(json.data);
    assert.equal(json.data.currencyCode, 'JPY');
    assert.equal(json.data.totalMinor, 3300);
    assert.equal(json.data.totalTaxMinor, 300);
    assert.equal(json.data.netSubtotalMinor, 3000);
  });

  it('supports high local tax rates above the former 28% India cap (e.g. 30%)', async () => {
    const { status, json } = await postPricing({
      currencyCode: 'EUR',
      taxInclusive: false,
      items: [{ unitPriceMinor: 1000, quantity: 1, taxRateBps: 3000 }],
    });
    assert.equal(status, 200);
    assert.ok(json.data);
    assert.equal(json.data.netSubtotalMinor, 1000);
    assert.equal(json.data.totalTaxMinor, 300);
    assert.equal(json.data.totalMinor, 1300);
  });

  it('rejects unsupported currency codes, taxRateBps > 10000, and items missing unit price', async () => {
    const badCurrency = await postPricing({
      currencyCode: 'ZZZ',
      items: [{ unitPriceMinor: 1000, quantity: 1, taxRateBps: 500 }],
    });
    assert.equal(badCurrency.status, 400);

    const badTax = await postPricing({
      currencyCode: 'USD',
      items: [{ unitPriceMinor: 1000, quantity: 1, taxRateBps: 10001 }],
    });
    assert.equal(badTax.status, 400);

    const missingPrice = await postPricing({
      currencyCode: 'USD',
      items: [{ quantity: 1, taxRateBps: 500 }],
    });
    assert.equal(missingPrice.status, 400);
  });
});
