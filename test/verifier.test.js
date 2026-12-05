import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { verifyHit, verifyRecords } from '../src/verifier.js';
import { encodeTokens } from '../src/tokenizer.js';
import { computeExpectedCacheKey, legacyModelCacheKey } from '../src/cache-key.js';
import { TOKENIZER_PRESETS, withTenantSpecials } from '../src/presets.js';

const here = dirname(fileURLToPath(import.meta.url));
const v1 = TOKENIZER_PRESETS['1.0.0'];
const v2 = TOKENIZER_PRESETS['2.0.0'];

function snapshot(encoded, extra = {}) {
  return {
    tokenIds: encoded.tokenIds,
    tokens: encoded.tokens,
    length: encoded.length,
    truncated: encoded.truncated,
    originalLength: encoded.originalLength,
    stopTokenIds: encoded.stopTokenIds,
    stopTokenPositions: encoded.stopTokenPositions,
    ...extra,
  };
}

function upgradeHit(overrides = {}) {
  const text = 'Ｈｅｌｌｏ   Ｗｏｒｌｄ<|eot|>';
  const current = {
    id: 'test-upgrade',
    tenantId: 'acme',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text,
    normalization: v2.normalization,
    specialTokens: withTenantSpecials(v2, 'acme').specialTokens,
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
  };
  const oldEncoded = encodeTokens({
    text,
    normalization: v1.normalization,
    specialTokens: v1.specialTokens,
    stopTokens: v1.stopTokens,
    truncation: v1.truncation,
  });
  return verifyHit({
    ...current,
    ...overrides,
    cacheKey: overrides.cacheKey ?? legacyModelCacheKey({ model: current.model }),
    cached: overrides.cached ?? snapshot(oldEncoded, { tokenizerVersion: '1.0.0', tenantId: 'acme' }),
  });
}

test('tokenizer upgrade: model-only key returns old sequence -> invalid with wrong tokens and stop error', () => {
  const hit = upgradeHit();
  assert.equal(hit.verdict, 'STALE_VALUE');
  assert.equal(hit.valid, false);
  assert.equal(hit.cacheEntryValid, false);
  assert.equal(hit.keyAnalysis.kind, 'legacy-model');

  const codes = hit.reasons.map((reason) => reason.code);
  assert.ok(codes.includes('LEGACY_MODEL_ONLY_KEY'));
  assert.ok(codes.includes('TOKEN_SEQUENCE_MISMATCH'));
  // Full-width -> ASCII normalization keeps the same piece count here, so the
  // context length matches while every token id (and the stop id) is wrong.
  assert.ok(!codes.includes('CONTEXT_LENGTH_MISMATCH'));
  assert.ok(codes.includes('STOP_TOKEN_ID_MISMATCH'));

  assert.equal(hit.comparison.wrongTokens.length, 3);
  const stopMismatch = hit.comparison.wrongTokens.find((token) => token.position === 2);
  assert.equal(stopMismatch.cached.token, '<|eot|>');
  assert.equal(stopMismatch.cached.id, 101);
  assert.equal(stopMismatch.expected.id, 201);
  assert.equal(hit.expected.tokens[0], 'hello');
  assert.equal(hit.cached.tokens[0], 'Ｈｅｌｌｏ');
  assert.deepEqual(hit.comparison.stopToken.cachedIds, [101]);
  assert.deepEqual(hit.comparison.stopToken.expectedIds, [201]);
});

test('matching fingerprint key with fresh result is fully valid', () => {
  const request = {
    id: 'test-valid',
    tenantId: 'acme',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text: 'Cached correctly<|eot|>',
    normalization: v2.normalization,
    specialTokens: withTenantSpecials(v2, 'acme').specialTokens,
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
  };
  const encoded = encodeTokens(request);
  const hit = verifyHit({
    ...request,
    cacheKey: computeExpectedCacheKey(request),
    cached: snapshot(encoded, { tokenizerVersion: '2.0.0', tenantId: 'acme' }),
  });
  assert.equal(hit.verdict, 'VALID');
  assert.equal(hit.valid, true);
  assert.equal(hit.cacheEntryValid, true);
  assert.deepEqual(hit.reasons, []);
  assert.equal(hit.comparison.wrongTokens.length, 0);
});

test('truncation drift: shorter maxLength drops tail stop and changes context length', () => {
  const text = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega<|eot|>';
  const current = {
    id: 'test-truncation',
    tenantId: 'acme',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text,
    normalization: v2.normalization,
    specialTokens: v2.specialTokens,
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
  };
  const oldEncoded = encodeTokens({ text, normalization: v1.normalization, specialTokens: v1.specialTokens, stopTokens: v1.stopTokens, truncation: v1.truncation });
  const hit = verifyHit({
    ...current,
    cacheKey: legacyModelCacheKey({ model: 'demo-llm' }),
    cached: snapshot(oldEncoded, { tokenizerVersion: '1.0.0' }),
  });
  const codes = hit.reasons.map((reason) => reason.code);
  assert.ok(codes.includes('CONTEXT_LENGTH_MISMATCH'));
  assert.ok(codes.includes('TRUNCATION_DRIFT'));
  assert.ok(codes.includes('STOP_TOKEN_OUTSIDE_TRUNCATION'));
  assert.equal(hit.expected.length, 16);
  assert.equal(hit.cached.length, 25);
  assert.equal(hit.comparison.wrongTokens.length, 9);
});

test('multi-tenant: same surface custom token with different ids leaks across shared model key', () => {
  const text = 'Use <shared-tag> now<|eot|>';
  const acmeRequest = {
    id: 'test-tenant-acme',
    tenantId: 'acme',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text,
    normalization: v2.normalization,
    specialTokens: { ...v2.specialTokens, '<shared-tag>': 9101 },
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
  };
  const globexEncoded = encodeTokens({
    text,
    normalization: v2.normalization,
    specialTokens: { ...v2.specialTokens, '<shared-tag>': 9102 },
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
  });
  const tenantRecord = {
    ...acmeRequest,
    cacheKey: legacyModelCacheKey({ model: 'demo-llm' }),
    cached: snapshot(globexEncoded, { tokenizerVersion: '2.0.0', tenantId: 'globex' }),
  };
  const hit = verifyHit(tenantRecord);
  assert.equal(hit.verdict, 'STALE_VALUE');
  assert.ok(hit.reasons.some((reason) => reason.code === 'CROSS_TENANT_CACHE_ENTRY'));
  assert.equal(hit.comparison.wrongTokens.length, 1);
  assert.equal(hit.comparison.wrongTokens[0].position, 1);
  assert.equal(hit.comparison.wrongTokens[0].cached.id, 9102);
  assert.equal(hit.comparison.wrongTokens[0].expected.id, 9101);

  // Batch aggregation groups the shared key across tenants and scopes cleanup.
  const validRequest = { ...acmeRequest, id: 'test-tenant-valid', tenantId: 'acme' };
  const validEncoded = encodeTokens(validRequest);
  const report = verifyRecords([
    tenantRecord,
    {
      ...validRequest,
      cacheKey: computeExpectedCacheKey(validRequest),
      cached: snapshot(validEncoded, { tenantId: 'acme' }),
    },
  ]);
  const sharedGroup = report.pollution.find((group) => group.cacheKey === 'model:demo-llm');
  assert.ok(sharedGroup);
  assert.equal(sharedGroup.crossTenant, true);
  assert.deepEqual(sharedGroup.tenants, ['acme']);
  assert.equal(sharedGroup.crossTenantEvidence[0].cachedTenantId, 'globex');
  assert.ok(report.cleanupScope.evictExactKeys.includes('model:demo-llm'));
  assert.ok(report.cleanupScope.evictKeyPrefixes.some((prefix) => prefix.prefix === 'model:'));
  const acmeScope = report.cleanupScope.byTenant.find((item) => item.tenantId === 'acme');
  assert.ok(acmeScope.crossTenant);
  assert.ok(report.cleanupScope.retainKeys.some((key) => key.startsWith('tokcache:v1:demo-llm:acme:')));
});

test('special token conflicts force CONFLICT verdict and appear in cleanup', () => {
  const record = {
    id: 'test-conflict',
    tenantId: 'cfg',
    tokenizerVersion: '2.1.0',
    model: 'conflict-llm',
    text: 'Hi<|eot|>',
    normalization: v2.normalization,
    specialTokens: [
      { token: '<|eot|>', id: 201 },
      { token: '<|eot|>', id: 301 },
      { token: '<|sep|>', id: 201 },
    ],
    stopTokens: ['<|eot|>'],
    truncation: { maxLength: 32 },
    cacheKey: legacyModelCacheKey({ model: 'conflict-llm' }),
    cached: { tokenIds: [100, 201], tokens: ['Hi', '<|eot|>'], length: 2 },
  };
  const hit = verifyHit(record);
  assert.equal(hit.verdict, 'SPECIAL_CONFLICT');
  assert.equal(hit.valid, false);
  assert.ok(hit.conflicts.length >= 2);
  assert.ok(hit.reasons.some((reason) => reason.code === 'SPECIAL_TOKEN_CONFLICT'));
  const report = verifyRecords([record]);
  assert.ok(report.cleanupScope.evictExactKeys.includes('model:conflict-llm'));
  assert.equal(report.summary.conflictHits, 1);
});

test('stale fingerprint key from old config is classified and scheduled for eviction', () => {
  const current = {
    id: 'test-stale-fp',
    tenantId: 'acme',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text: 'Upgrade me<|eot|>',
    normalization: v2.normalization,
    specialTokens: v2.specialTokens,
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
  };
  const oldKey = computeExpectedCacheKey({ ...current, tokenizerVersion: '1.0.0', normalization: v1.normalization, specialTokens: v1.specialTokens, truncation: v1.truncation });
  const oldEncoded = encodeTokens({ text: current.text, normalization: v1.normalization, specialTokens: v1.specialTokens, stopTokens: v1.stopTokens, truncation: v1.truncation });
  const hit = verifyHit({ ...current, cacheKey: oldKey, cached: snapshot(oldEncoded, { tokenizerVersion: '1.0.0' }) });
  assert.equal(hit.keyAnalysis.kind, 'stale-fingerprint');
  assert.ok(hit.reasons.some((reason) => reason.code === 'STALE_FINGERPRINT_KEY'));
  const report = verifyRecords([{ ...current, cacheKey: oldKey, cached: snapshot(oldEncoded, { tokenizerVersion: '1.0.0' }) }]);
  assert.ok(report.cleanupScope.evictExactKeys.includes(oldKey));
  assert.ok(report.cleanupScope.staleFingerprintKeys.includes(oldKey));
});

test('shipped examples/cache-hits.json verifies with the expected aggregate result', () => {
  const fixturePath = join(here, '..', 'examples', 'cache-hits.json');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
  const report = verifyRecords(fixture.records);
  assert.equal(report.summary.totalHits, 8);
  assert.equal(report.summary.validHits, 1);
  assert.equal(report.summary.invalidHits, 7);
  assert.equal(report.summary.staleValueHits, 5);
  assert.equal(report.summary.conflictHits, 2);
  assert.equal(report.summary.pollutedCacheKeys, 4);
  assert.equal(report.summary.totalWrongTokenPositions, 24);
  assert.equal(report.cleanupScope.evictExactKeys.length, 4);

  const shared = report.pollution.find((group) => group.cacheKey === 'model:demo-llm');
  assert.equal(shared.status, 'polluted');
  assert.equal(shared.hitIds.length, 4);
  assert.equal(shared.crossTenant, true);
  assert.deepEqual(shared.tenants, ['acme', 'globex']);

  const validHit = report.hits.find((hit) => hit.id === 'r05-valid-fingerprint-hit');
  assert.equal(validHit.verdict, 'VALID');
  assert.ok(report.cleanupScope.retainKeys.includes(validHit.cacheKey));
});
