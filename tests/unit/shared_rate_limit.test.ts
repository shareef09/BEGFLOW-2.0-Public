import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRateLimitKeyHash } from '../../server/middleware/security.ts';

describe('BEGFLOW shared rate-limit key privacy', () => {
  it('hashes client addresses and never returns the raw address', () => {
    const address = '203.0.113.42';
    const hash = createRateLimitKeyHash('auth-login', address);
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(hash.includes(address), false);
  });

  it('isolates namespaces and distinct client addresses', () => {
    const first = createRateLimitKeyHash('auth-login', '203.0.113.42');
    assert.notEqual(first, createRateLimitKeyHash('password-reset', '203.0.113.42'));
    assert.notEqual(first, createRateLimitKeyHash('auth-login', '203.0.113.43'));
    assert.equal(first, createRateLimitKeyHash('auth-login', '203.0.113.42'));
  });
});
