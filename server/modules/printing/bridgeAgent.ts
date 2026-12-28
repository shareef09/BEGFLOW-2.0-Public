import type {
  BridgeHealthReportInput,
  ClaimedPrintJobDto,
  PrintJobAckInput,
} from '../../../shared/types/contracts.ts';
import { sanitizePrintErrorMessage } from './ticketFormatter.ts';

export interface LocalPrinterSink {
  send(job: ClaimedPrintJobDto, rawBytes: Uint8Array): Promise<{ driverStatus?: string }>;
}

export interface BridgeAgentConfig {
  /** Must use https:// in production; http:// is permitted ONLY for loopback (localhost / 127.0.0.1 / ::1). */
  apiBaseUrl: string;
  deviceToken: string;
  agentVersion?: string;
  maxOfflineQueueSize?: number;
  maxLocalRetries?: number;
  fetchImpl?: typeof fetch;
}

interface QueuedLocalJob {
  job: ClaimedPrintJobDto;
  localAttempts: number;
  nextAttemptAtMs: number;
  enqueuedAtMs: number;
}

export interface BridgeCycleResult {
  claimed: number;
  printed: number;
  failed: number;
  queuedOffline: number;
  ackedDuplicatesSkipped: number;
}

export function assertSafeBridgeApiUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Bridge API base URL must be a valid URL.');
  }
  const isLoopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Bridge API communication must use HTTPS (HTTP allowed only for loopback dev).');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Bridge API URL must not embed credentials.');
  }
  return rawUrl.replace(/\/+$/, '');
}

/**
 * Lightweight restaurant-side Local Print Bridge reference agent.
 *
 * Security design:
 *  - Pulls jobs outbound over HTTPS using a rotatable Bearer device token (ZERO open inbound printer ports).
 *  - Maintains a bounded in-memory offline queue with duplicate-print idempotency tracking.
 *  - Only acknowledges PRINTED after the configured LocalPrinterSink succeeds.
 *  - Supports live token rotation without reconstructing the queue.
 */
export class LocalPrintBridgeAgent {
  private readonly apiBaseUrl: string;
  private deviceToken: string;
  private readonly agentVersion: string;
  private readonly maxOfflineQueueSize: number;
  private readonly maxLocalRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly offlineQueue = new Map<string, QueuedLocalJob>();
  private readonly completedIdempotencyKeys = new Set<string>();
  private readonly pendingAcks = new Map<string, PrintJobAckInput>();

  constructor(config: BridgeAgentConfig) {
    this.apiBaseUrl = assertSafeBridgeApiUrl(config.apiBaseUrl);
    if (!config.deviceToken || config.deviceToken.trim().length < 16) {
      throw new Error('Bridge device token is required.');
    }
    this.deviceToken = config.deviceToken.trim();
    this.agentVersion = config.agentVersion ?? '1.0.0-ref';
    this.maxOfflineQueueSize = Math.min(Math.max(config.maxOfflineQueueSize ?? 100, 1), 1000);
    this.maxLocalRetries = Math.min(Math.max(config.maxLocalRetries ?? 3, 1), 10);
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  rotateToken(nextDeviceToken: string): void {
    if (!nextDeviceToken || nextDeviceToken.trim().length < 16) {
      throw new Error('Replacement bridge device token is invalid.');
    }
    this.deviceToken = nextDeviceToken.trim();
  }

  getQueueSnapshot(): { queuedCount: number; pendingAckCount: number; completedCount: number } {
    return {
      queuedCount: this.offlineQueue.size,
      pendingAckCount: this.pendingAcks.size,
      completedCount: this.completedIdempotencyKeys.size,
    };
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.deviceToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  async reportHealth(report: BridgeHealthReportInput): Promise<void> {
    const res = await this.fetchImpl(`${this.apiBaseUrl}/print-bridge/health`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        agentVersion: report.agentVersion ?? this.agentVersion,
        status: report.status,
        ...(report.details ? { details: report.details } : {}),
        ...(report.printers ? { printers: report.printers } : {}),
      }),
    });
    if (!res.ok) {
      throw new Error(`Bridge health report failed with HTTP ${res.status}.`);
    }
  }

  private async sendAck(jobId: string, ack: PrintJobAckInput): Promise<boolean> {
    try {
      const res = await this.fetchImpl(
        `${this.apiBaseUrl}/print-bridge/jobs/${encodeURIComponent(jobId)}/ack`,
        {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(ack),
        },
      );
      if (res.ok || res.status === 409) {
        this.pendingAcks.delete(jobId);
        return true;
      }
      this.pendingAcks.set(jobId, ack);
      return false;
    } catch {
      this.pendingAcks.set(jobId, ack);
      return false;
    }
  }

  async flushPendingAcks(): Promise<number> {
    let flushed = 0;
    for (const [jobId, ack] of [...this.pendingAcks.entries()]) {
      if (await this.sendAck(jobId, ack)) flushed += 1;
    }
    return flushed;
  }

  async runOnce(sink: LocalPrinterSink, maxJobs = 5, nowMs = Date.now()): Promise<BridgeCycleResult> {
    const result: BridgeCycleResult = {
      claimed: 0,
      printed: 0,
      failed: 0,
      queuedOffline: 0,
      ackedDuplicatesSkipped: 0,
    };

    // 1. Flush any deferred acknowledgements from transient WAN hiccups.
    await this.flushPendingAcks();

    // 2. Claim new jobs if queue capacity permits.
    const availableSlots = Math.max(0, this.maxOfflineQueueSize - this.offlineQueue.size);
    const toClaim = Math.min(Math.max(maxJobs, 1), 10, availableSlots);
    if (toClaim > 0) {
      try {
        const res = await this.fetchImpl(`${this.apiBaseUrl}/print-bridge/jobs/claim`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify({ maxJobs: toClaim }),
        });
        if (res.ok) {
          const payload = (await res.json()) as { data?: ClaimedPrintJobDto[] };
          const jobs = Array.isArray(payload.data) ? payload.data : [];
          result.claimed = jobs.length;
          for (const job of jobs) {
            if (this.completedIdempotencyKeys.has(job.idempotencyKey)) {
              // Duplicate delivery protection: never physically reprint an already-printed key.
              await this.sendAck(job.id, { outcome: 'PRINTED', driverStatus: 'DUPLICATE_SKIPPED' });
              result.ackedDuplicatesSkipped += 1;
              continue;
            }
            if (!this.offlineQueue.has(job.id)) {
              this.offlineQueue.set(job.id, {
                job,
                localAttempts: 0,
                nextAttemptAtMs: nowMs,
                enqueuedAtMs: nowMs,
              });
            }
          }
        }
      } catch {
        // Offline tolerance: keep processing already queued jobs locally.
      }
    }

    // 3. Process due queued jobs through the configured printer sink.
    for (const [jobId, entry] of [...this.offlineQueue.entries()]) {
      if (entry.nextAttemptAtMs > nowMs) {
        result.queuedOffline += 1;
        continue;
      }

      if (this.completedIdempotencyKeys.has(entry.job.idempotencyKey)) {
        this.offlineQueue.delete(jobId);
        await this.sendAck(jobId, { outcome: 'PRINTED', driverStatus: 'DUPLICATE_SKIPPED' });
        result.ackedDuplicatesSkipped += 1;
        continue;
      }

      entry.localAttempts += 1;
      try {
        const rawBytes = Uint8Array.from(Buffer.from(entry.job.payloadEscposBase64, 'base64'));
        const copies = Math.min(Math.max(entry.job.copies || 1, 1), 5);
        let lastDriverStatus = 'SENT_OK';
        for (let c = 0; c < copies; c += 1) {
          const sendRes = await sink.send(entry.job, rawBytes);
          if (sendRes?.driverStatus) lastDriverStatus = sendRes.driverStatus;
        }
        // Only mark PRINTED after sink returns success.
        this.completedIdempotencyKeys.add(entry.job.idempotencyKey);
        if (this.completedIdempotencyKeys.size > 2000) {
          const oldest = this.completedIdempotencyKeys.values().next().value;
          if (oldest) this.completedIdempotencyKeys.delete(oldest);
        }
        this.offlineQueue.delete(jobId);
        await this.sendAck(jobId, { outcome: 'PRINTED', driverStatus: lastDriverStatus });
        result.printed += 1;
      } catch (err) {
        const msg = sanitizePrintErrorMessage(err instanceof Error ? err.message : String(err));
        if (entry.localAttempts < this.maxLocalRetries) {
          const backoffMs = Math.min(60_000, 1_000 * 2 ** (entry.localAttempts - 1));
          entry.nextAttemptAtMs = nowMs + backoffMs;
          result.queuedOffline += 1;
        } else {
          this.offlineQueue.delete(jobId);
          await this.sendAck(jobId, { outcome: 'FAILED', errorMessage: msg, retryable: true });
          result.failed += 1;
        }
      }
    }

    return result;
  }
}
