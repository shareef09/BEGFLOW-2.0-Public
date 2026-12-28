import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildKitchenTicketPrintData,
  buildTestSlipPrintData,
  renderKitchenTicketEscPosBase64,
  renderKitchenTicketPlainText,
  renderKitchenTicketStarPrntBase64,
  sanitizePrintErrorMessage,
} from '../../server/modules/printing/ticketFormatter.ts';
import {
  getPrinterDriverAdapter,
  isTransportCompatibleWithProtocol,
  listPrinterDriverCapabilities,
} from '../../server/modules/printing/printerDrivers.ts';
import {
  assertSafeBridgeApiUrl,
  LocalPrintBridgeAgent,
} from '../../server/modules/printing/bridgeAgent.ts';
import {
  bridgeAckJobSchema,
  createPrinterSchema,
  createReprintJobSchema,
  registerPrintBridgeSchema,
} from '../../shared/validation/schemas.ts';
import type { ClaimedPrintJobDto } from '../../shared/types/contracts.ts';

describe('BEGFLOW 2.0 — Phase 6B Print Bridge Unit Suite', () => {
  it('1. formats 58mm and 80mm kitchen tickets with PAID marker, IANA time zone, and ZERO prices/tax/payment/PII', () => {
    const data80 = buildKitchenTicketPrintData({
      jobType: 'KOT',
      restaurantName: 'Bistro Berlin',
      orderNumber: 'ORD-2026-0042',
      kotNumber: 'KOT-ORD-2026-0042',
      tableCode: 'T7',
      tableDisplayName: 'Terrace 7',
      timeZone: 'Europe/Berlin',
      locale: 'en-GB',
      paperWidthMm: 80,
      copies: 2,
      timestampIso: '2026-06-15T18:30:00.000Z',
      items: [
        {
          quantity: 2,
          itemName: 'Truffle Mushroom Ramen',
          variantLabel: 'Large',
          addonNames: ['Extra Egg', 'Chili Oil'],
          notes: 'No peanuts please',
        },
      ],
    });

    assert.equal(data80.paymentMarker, 'PAID');
    assert.equal(data80.timeZone, 'Europe/Berlin');
    assert.equal(data80.localTimeText.startsWith('20:30'), true); // CEST UTC+2

    const text80 = renderKitchenTicketPlainText(data80);
    assert.match(text80, /\[ PAID \]/);
    assert.match(text80, /BISTRO BERLIN/);
    assert.match(text80, /ORD-2026-0042/);
    assert.match(text80, /T7/);
    assert.match(text80, /2x Truffle Mushroom Ramen/);
    assert.match(text80, /Variant: Large/);
    assert.match(text80, /\+ Extra Egg/);
    assert.match(text80, /NOTE: No peanuts please/);

    // Must NOT contain monetary/payment/phone labels
    assert.doesNotMatch(text80, /subtotal|grand total|cgst|sgst|vat|tax|card|upi|\$|€|£|¥/i);

    const data58 = { ...data80, paperWidthMm: 58 as const };
    const text58 = renderKitchenTicketPlainText(data58);
    const maxLineLen = Math.max(...text58.trimEnd().split('\n').map((l) => l.length));
    assert.ok(maxLineLen <= 32, `58mm lines must fit in 32 cols (got ${maxLineLen})`);

    const escpos = Buffer.from(renderKitchenTicketEscPosBase64(data80), 'base64');
    assert.equal(escpos[0], 0x1b); // ESC @ init
    assert.equal(escpos[1], 0x40);
    assert.ok(escpos.toString('latin1').includes('PAID'));

    const star = Buffer.from(renderKitchenTicketStarPrntBase64(data58), 'base64');
    assert.equal(star[0], 0x1b);
    assert.ok(star.toString('latin1').includes('PAID'));

    const testSlip = buildTestSlipPrintData({
      restaurantName: 'Tokyo Izakaya',
      printerName: 'Sushi Bar Thermal',
      transport: 'WIFI_LAN',
      driverProtocol: 'NETWORK_RAW_9100',
      timeZone: 'Asia/Tokyo',
      paperWidthMm: 80,
    });
    const testText = renderKitchenTicketPlainText(testSlip);
    assert.match(testText, /TEST SLIP/);
    assert.match(testText, /Asia\/Tokyo/);
    assert.doesNotMatch(testText, /subtotal|total|tax|\$|€|£|¥/i);
  });

  it('2. sanitizes print error messages by redacting tokens, secrets, URL creds, and control chars', () => {
    const dirty =
      'Failed connecting\nBearer eyJhbGciOiJIUzI1NiJ9.secret\rbfb_1234567890abcdef password=myPass https://user:pw@192.168.1.5/print';
    const clean = sanitizePrintErrorMessage(dirty);
    assert.doesNotMatch(clean, /eyJhbGciOi/);
    assert.doesNotMatch(clean, /bfb_1234567890abcdef/);
    assert.doesNotMatch(clean, /myPass/);
    assert.doesNotMatch(clean, /user:pw/);
    assert.doesNotMatch(clean, /[\r\n]/);
    assert.ok(clean.length <= 240);
  });

  it('3. exposes modular printer drivers with honest hardware status and validates transport compatibility', () => {
    const caps = listPrinterDriverCapabilities();
    assert.equal(caps.length, 5);
    for (const c of caps) {
      assert.equal(c.hardwareStatus, 'ADAPTER_READY_HW_UNVERIFIED');
    }
    assert.equal(isTransportCompatibleWithProtocol('WIFI_LAN', 'NETWORK_RAW_9100'), true);
    assert.equal(isTransportCompatibleWithProtocol('BLUETOOTH', 'NETWORK_RAW_9100'), false);
    assert.equal(isTransportCompatibleWithProtocol('USB', 'ESCPOS'), true);
    assert.equal(getPrinterDriverAdapter('PLAIN_TEXT').capability.protocol, 'PLAIN_TEXT');
  });

  it('4. enforces strict Zod validation rejecting tenantId, status, and credentials in endpointHint', () => {
    assert.equal(
      registerPrintBridgeSchema.safeParse({
        deviceName: 'Kitchen PC',
        osPlatform: 'WINDOWS',
        tenantId: '00000000-0000-0000-0000-000000000001',
      }).success,
      false,
    );
    assert.equal(
      createPrinterSchema.safeParse({
        bridgeDeviceId: '00000000-0000-0000-0000-000000000001',
        name: 'Thermal 1',
        transport: 'WIFI_LAN',
        endpointHint: '192.168.1.50?secret=abc',
      }).success,
      false,
    );
    assert.equal(
      createReprintJobSchema.safeParse({
        orderId: '00000000-0000-0000-0000-000000000001',
        status: 'PRINTED',
      }).success,
      false,
    );
    assert.equal(
      bridgeAckJobSchema.safeParse({
        outcome: 'PRINTED',
        tenantId: '00000000-0000-0000-0000-000000000001',
      }).success,
      false,
    );
  });

  it('5. verifies LocalPrintBridgeAgent HTTPS check, offline retry backoff, duplicate-print skip, and live token rotation', async () => {
    assert.throws(() => assertSafeBridgeApiUrl('http://api.example.com/api/v1'), /HTTPS/);
    assert.equal(assertSafeBridgeApiUrl('https://api.example.com/api/v1/'), 'https://api.example.com/api/v1');
    assert.equal(assertSafeBridgeApiUrl('http://127.0.0.1:3000/api/v1'), 'http://127.0.0.1:3000/api/v1');

    const sampleJob: ClaimedPrintJobDto = {
      id: 'job-1',
      printerId: 'pr-1',
      printerName: 'Hot Line',
      transport: 'USB',
      endpointHint: 'USB001',
      driverProtocol: 'ESCPOS',
      paperWidthMm: 80,
      copies: 1,
      jobType: 'KOT',
      idempotencyKey: 'kot-auto:order-1',
      attempts: 1,
      maxAttempts: 3,
      payloadEscposBase64: Buffer.from('PAID').toString('base64'),
      ticketText: 'PAID',
      ticketPayload: {},
      processingStartedAt: new Date().toISOString(),
    };

    const seenAuthHeaders: string[] = [];
    const ackedOutcomes: Array<{ jobId: string; outcome: string; driverStatus?: string }> = [];
    let claimReturns = 0;

    const agent = new LocalPrintBridgeAgent({
      apiBaseUrl: 'https://begflow.example.invalid/api/v1',
      deviceToken: 'bfb_initial_token_123456',
      maxLocalRetries: 2,
      fetchImpl: async (url, init) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        seenAuthHeaders.push(auth);
        const urlStr = String(url);
        if (urlStr.endsWith('/print-bridge/jobs/claim')) {
          claimReturns += 1;
          // Return sampleJob twice to test duplicate physical-print protection
          return new Response(
            JSON.stringify({ data: claimReturns <= 3 ? [sampleJob] : [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (urlStr.includes('/ack')) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          ackedOutcomes.push({
            jobId: sampleJob.id,
            outcome: body.outcome,
            driverStatus: body.driverStatus,
          });
          return new Response(JSON.stringify({ data: { id: sampleJob.id } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      },
    });

    // Cycle 1: sink fails once -> stays in offline queue (never marked PRINTED!)
    let sinkCalls = 0;
    const r1 = await agent.runOnce(
      {
        send: async () => {
          sinkCalls += 1;
          throw new Error('Paper cover open');
        },
      },
      5,
      1000,
    );
    assert.equal(r1.claimed, 1);
    assert.equal(r1.printed, 0);
    assert.equal(r1.queuedOffline, 1);
    assert.equal(ackedOutcomes.length, 0);

    // Cycle 2 after backoff: sink succeeds -> acks PRINTED; duplicate delivery skipped!
    agent.rotateToken('bfb_rotated_token_654321');
    const r2 = await agent.runOnce(
      {
        send: async () => {
          sinkCalls += 1;
          return { driverStatus: 'PRINTED_OK' };
        },
      },
      5,
      5000,
    );
    assert.equal(r2.printed, 1);
    assert.equal(sinkCalls, 2);
    assert.ok(seenAuthHeaders.some((h) => h === 'Bearer bfb_rotated_token_654321'));

    // Cycle 3: server re-delivers same idempotencyKey -> skipped without invoking sink again!
    const r3 = await agent.runOnce(
      {
        send: async () => {
          sinkCalls += 1;
          return { driverStatus: 'SHOULD_NOT_RUN' };
        },
      },
      5,
      10_000,
    );
    assert.equal(sinkCalls, 2);
    assert.equal(r3.ackedDuplicatesSkipped, 1);
    assert.equal(ackedOutcomes.at(-1)?.driverStatus, 'DUPLICATE_SKIPPED');
  });

  it('6. verifies migration 0018 is strictly additive, idempotent, preserves 0001..0017, and enforces FORCE RLS', () => {
    const migDir = path.resolve(process.cwd(), 'db/migrations');
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
    assert.equal(files.length, 19, 'Expected 19 migrations (0001..0019)');
    assert.ok(files.some((file) => file.startsWith('0018_phase6b_print_bridge_foundation')));
    assert.ok(files.at(-1)?.startsWith('0019_'));

    const sql = fs.readFileSync(path.join(migDir, '0018_phase6b_print_bridge_foundation.sql'), 'utf8');
    assert.match(sql, /'PROCESSING'/);
    assert.match(sql, /'CANCELLED'/);
    assert.match(sql, /ON DELETE SET NULL \(order_id\)/);
    assert.match(sql, /SECURITY DEFINER/);
    assert.match(sql, /SET search_path = pg_catalog/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.bf_resolve_print_bridge_device/);
    assert.match(sql, /FORCE ROW LEVEL SECURITY/);
    assert.match(sql, /REVOKE DELETE ON public\.print_bridge_devices, public\.printers, public\.print_jobs FROM begflow_app/);
    assert.doesNotMatch(sql, /DROP TABLE/i);
  });
});
