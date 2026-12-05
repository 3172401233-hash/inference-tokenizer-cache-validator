import { TokenizerCache } from './cache.js';
import { encodeTokens } from './tokenizer.js';
import { verifyRecords } from './verifier.js';
import { TOKENIZER_PRESETS, withTenantSpecials } from './presets.js';

// Runs the full incident lifecycle in memory:
//  1. tokenizer 1.0.0 encodes a request under the legacy model-only key;
//  2. tokenizer upgrades to 2.0.0 (normalization + special ids + truncation);
//  3. the new request hits the stale legacy entry and the verifier flags it;
//  4. cleanup evicts the legacy namespace;
//  5. a fingerprint-key cache rebuilds and the re-verification is clean.
export function runLifecycle() {
  const v1 = TOKENIZER_PRESETS['1.0.0'];
  const v2 = TOKENIZER_PRESETS['2.0.0'];
  const model = 'demo-llm';
  const tenantId = 'acme';
  const text = 'Ｈｅｌｌｏ   Ｗｏｒｌｄ<|eot|>';

  const buildRequest = (version, config) => ({
    id: `lifecycle-${version}`,
    tenantId,
    model,
    tokenizerVersion: version,
    text,
    ...config,
    specialTokens: withTenantSpecials(config, tenantId).specialTokens,
  });

  const legacyCache = new TokenizerCache({ strategy: 'legacy-model' });
  const v1Request = buildRequest('1.0.0', v1);
  const firstWrite = legacyCache.getOrEncode(v1Request, encodeTokens);

  const v2Request = buildRequest('2.0.0', v2);
  const staleHit = legacyCache.getOrEncode(v2Request, encodeTokens);

  const staleRecord = {
    ...v2Request,
    cacheKey: staleHit.key,
    cached: {
      tokenIds: staleHit.value.tokenIds,
      tokens: staleHit.value.tokens,
      length: staleHit.value.length,
      truncated: staleHit.value.truncated,
      tokenizerVersion: '1.0.0',
      tenantId,
    },
  };
  const before = verifyRecords([staleRecord]);

  const cleanupActions = [
    `planned exact eviction keys: ${before.cleanupScope.evictExactKeys.join(', ')}`,
  ];
  // The legacy namespace is exactly `model:<model>`; flushing the prefix covers
  // every polluted model-only key at once.
  const removedLegacyPrefixEntries = legacyCache.deleteByPrefix('model:');
  cleanupActions.push(`evict prefix model: (${removedLegacyPrefixEntries} legacy cache entries removed)`);
  if (legacyCache.size() !== 0) {
    throw new Error('Legacy cache was not fully cleaned by the model: prefix eviction');
  }

  const fingerprintCache = new TokenizerCache({ strategy: 'fingerprint' });
  const rebuilt = fingerprintCache.getOrEncode(v2Request, encodeTokens);
  const cleanRecord = {
    ...v2Request,
    cacheKey: rebuilt.key,
    cached: {
      tokenIds: rebuilt.value.tokenIds,
      tokens: rebuilt.value.tokens,
      length: rebuilt.value.length,
      truncated: rebuilt.value.truncated,
      tokenizerVersion: '2.0.0',
      tenantId,
    },
  };
  const after = verifyRecords([cleanRecord]);

  return {
    scenario: 'tokenizer-upgrade-model-only-cache-key',
    firstWriteKey: firstWrite.key,
    staleHitKey: staleHit.key,
    before,
    cleanupActions,
    removedLegacyPrefixEntries,
    after,
    safeCacheKeys: fingerprintCache.keys(),
  };
}
