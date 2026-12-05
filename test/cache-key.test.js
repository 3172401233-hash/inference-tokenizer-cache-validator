import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeExpectedCacheKey,
  classifyCacheKey,
  legacyModelCacheKey,
  stableCanonical,
} from '../src/cache-key.js';
import { TOKENIZER_PRESETS } from '../src/presets.js';

const baseRequest = {
  tokenizerVersion: '2.0.0',
  model: 'demo-llm',
  tenantId: 'acme',
  text: 'Hello<|eot|>',
  normalization: TOKENIZER_PRESETS['2.0.0'].normalization,
  specialTokens: TOKENIZER_PRESETS['2.0.0'].specialTokens,
  stopTokens: ['<|eot|>'],
  truncation: TOKENIZER_PRESETS['2.0.0'].truncation,
};

test('fingerprint key is stable and uses the tokcache prefix', () => {
  const key = computeExpectedCacheKey(baseRequest);
  assert.match(key, /^tokcache:v1:demo-llm:acme:[0-9a-f]{20}$/);
  assert.equal(computeExpectedCacheKey({ ...baseRequest }), key);
});

test('key changes when any tokenizer-affecting dimension changes', () => {
  const baseline = computeExpectedCacheKey(baseRequest);
  const variants = [
    { tokenizerVersion: '2.1.0' },
    { model: 'other-model' },
    { tenantId: 'globex' },
    { text: 'Different text' },
    { normalization: { ...baseRequest.normalization, lowercase: false } },
    { specialTokens: { ...baseRequest.specialTokens, '<|eot|>': 999 } },
    { stopTokens: ['<|bos|>'] },
    { truncation: { maxLength: 8, strategy: 'right' } },
  ];
  for (const patch of variants) {
    assert.notEqual(computeExpectedCacheKey({ ...baseRequest, ...patch }), baseline, `key should change for ${JSON.stringify(patch)}`);
  }
});

test('special-token map ordering does not affect the fingerprint', () => {
  const reordered = {
    ...baseRequest,
    specialTokens: { '<|eot|>': 201, '<|bos|>': 100, '<|sep|>': 202 },
  };
  const original = {
    ...baseRequest,
    specialTokens: { '<|bos|>': 100, '<|eot|>': 201, '<|sep|>': 202 },
  };
  assert.equal(stableCanonical(original.specialTokens), stableCanonical(reordered.specialTokens));
  assert.equal(computeExpectedCacheKey(original), computeExpectedCacheKey(reordered));
});

test('classifies legacy model-only and stale fingerprint keys', () => {
  const expected = computeExpectedCacheKey(baseRequest);
  assert.equal(classifyCacheKey(expected, baseRequest.model, expected).kind, 'fingerprint');
  assert.equal(classifyCacheKey(legacyModelCacheKey(baseRequest), baseRequest.model, expected).kind, 'legacy-model');
  assert.equal(classifyCacheKey('demo-llm', baseRequest.model, expected).kind, 'legacy-model');
  assert.equal(classifyCacheKey('tokcache:v1:demo-llm:acme:deadbeef', baseRequest.model, expected).kind, 'stale-fingerprint');
  assert.equal(classifyCacheKey('something-else', baseRequest.model, expected).kind, 'unknown');
});
