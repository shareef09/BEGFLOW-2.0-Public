import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRateLimitKeyHash } from '../../server/middleware/security.ts';

describe('BEGFLOW shared rate-limit key privacy', () => {
  it('hashes client addresses and never returns the raw address', () => {
    const address = '203.0.113.42';
    const hash = createRateLimitKeyHash('auth-login', address, 'unit-test-secret-with-32-bytes-minimum');
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(hash.includes(address), false);
  });

  it('isolates namespaces and distinct client addresses', () => {
    const secret = 'unit-test-secret-with-32-bytes-minimum';
    const first = createRateLimitKeyHash('auth-login', '203.0.113.42', secret);
    assert.notEqual(first, createRateLimitKeyHash('password-reset', '203.0.113.42', secret));
    assert.notEqual(first, createRateLimitKeyHash('auth-login', '203.0.113.43', secret));
    assert.notEqual(first, createRateLimitKeyHash('auth-login', '203.0.113.42', 'different-secret-also-32-bytes-long'));
    assert.equal(first, createRateLimitKeyHash('auth-login', '203.0.113.42', secret));
  });
});
