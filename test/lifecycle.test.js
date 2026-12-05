import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runLifecycle } from '../src/lifecycle.js';

test('lifecycle: upgrade causes stale hit, cleanup removes legacy prefix, rebuilt fingerprint cache is valid', () => {
  const result = runLifecycle();

  assert.equal(result.firstWriteKey, 'model:demo-llm');
  assert.equal(result.staleHitKey, 'model:demo-llm');

  assert.equal(result.before.summary.totalHits, 1);
  assert.equal(result.before.summary.invalidHits, 1);
  assert.equal(result.before.hits[0].verdict, 'STALE_VALUE');
  assert.equal(result.before.hits[0].comparison.wrongTokens.length, 3);
  assert.ok(result.before.cleanupScope.evictExactKeys.includes('model:demo-llm'));

  assert.equal(result.removedLegacyPrefixEntries, 1);
  assert.ok(result.cleanupActions.some((action) => action.includes('evict prefix model:')));

  assert.equal(result.after.summary.invalidHits, 0);
  assert.equal(result.after.summary.validHits, 1);
  assert.equal(result.after.hits[0].verdict, 'VALID');
  assert.equal(result.after.hits[0].keyAnalysis.kind, 'fingerprint');
  assert.match(result.safeCacheKeys[0], /^tokcache:v1:demo-llm:acme:[0-9a-f]{20}$/);
});
