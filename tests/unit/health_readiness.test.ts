import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateDatabaseReadiness } from '../../server/modules/health/readiness.ts';

describe('BEGFLOW readiness database probe', () => {
  it('reports not configured without attempting a database connection', async () => {
    let called = false;
    const result = await evaluateDatabaseReadiness(false, async () => {
      called = true;
    });
    assert.deepEqual(result, {
      configured: false,
      reachable: false,
      mode: 'not_configured',
    });
    assert.equal(called, false);
  });

  it('reports PostgreSQL reachable only after a successful probe', async () => {
    const result = await evaluateDatabaseReadiness(true, async () => ({ rows: [{ '?column?': 1 }] }));
    assert.deepEqual(result, {
      configured: true,
      reachable: true,
      mode: 'postgresql',
    });
  });

  it('reports configured but unreachable when the probe fails', async () => {
    const result = await evaluateDatabaseReadiness(true, async () => {
      throw new Error('connection refused');
    });
    assert.deepEqual(result, {
      configured: true,
      reachable: false,
      mode: 'postgresql',
    });
  });
});
