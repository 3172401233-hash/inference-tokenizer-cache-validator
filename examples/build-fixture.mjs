// Regenerates examples/cache-hits.json from the deterministic mock tokenizer.
// Run: node examples/build-fixture.mjs  (or: npm run fixture)
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { encodeTokens } from '../src/tokenizer.js';
import { computeExpectedCacheKey } from '../src/cache-key.js';
import { TOKENIZER_PRESETS } from '../src/presets.js';

const here = dirname(fileURLToPath(import.meta.url));
const v1 = TOKENIZER_PRESETS['1.0.0'];
const v2 = TOKENIZER_PRESETS['2.0.0'];
const legacyKey = (model) => `model:${model}`;

function cachedSnapshot(encoded, extra = {}) {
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

const records = [];

// r01: tokenizer upgrade changes normalization (NFC -> NFKC + lowercase) and
// the <|eot|> id (101 -> 201); the model-only key returns the v1 sequence.
{
  const text = 'Ｈｅｌｌｏ   Ｗｏｒｌｄ<|eot|>';
  const specialTokens = { ...v2.specialTokens, '<tenant:acme>': 9001 };
  const request = {
    id: 'r01-upgrade-normalization-and-stop-id',
    tenantId: 'acme',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text,
    normalization: v2.normalization,
    specialTokens,
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
    cacheKey: legacyKey('demo-llm'),
  };
  const oldEncoded = encodeTokens({
    text,
    normalization: v1.normalization,
    specialTokens: v1.specialTokens,
    stopTokens: v1.stopTokens,
    truncation: v1.truncation,
  });
  records.push({
    ...request,
    cached: cachedSnapshot(oldEncoded, { tokenizerVersion: '1.0.0', tenantId: 'acme' }),
  });
}

// r02: truncation maxLength changes 32 -> 16; the cached full sequence keeps
// the tail and the stop token that the new truncation drops.
{
  const text = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega<|eot|>';
  const request = {
    id: 'r02-upgrade-truncation-drops-stop',
    tenantId: 'acme',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text,
    normalization: v2.normalization,
    specialTokens: { ...v2.specialTokens, '<tenant:acme>': 9001 },
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
    cacheKey: legacyKey('demo-llm'),
  };
  const oldEncoded = encodeTokens({
    text,
    normalization: v1.normalization,
    specialTokens: v1.specialTokens,
    stopTokens: v1.stopTokens,
    truncation: v1.truncation,
  });
  records.push({
    ...request,
    cached: cachedSnapshot(oldEncoded, { tokenizerVersion: '1.0.0', tenantId: 'acme' }),
  });
}

// r03: multi-tenant custom token. Globex sends <tenant:globex>, but the shared
// model key returns Acme's v1 encoding where that surface is unknown and is
// split into ordinary pieces.
{
  const text = 'Deploy <tenant:globex> quota now<|eot|>';
  const specialTokens = { ...v2.specialTokens, '<tenant:globex>': 9002 };
  const request = {
    id: 'r03-multi-tenant-custom-token-split',
    tenantId: 'globex',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text,
    normalization: v2.normalization,
    specialTokens,
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
    cacheKey: legacyKey('demo-llm'),
  };
  const foreignEncoded = encodeTokens({
    text,
    normalization: v1.normalization,
    specialTokens: { ...v1.specialTokens, '<tenant:acme>': 9001 },
    stopTokens: v1.stopTokens,
    truncation: v1.truncation,
  });
  records.push({
    ...request,
    cached: cachedSnapshot(foreignEncoded, { tokenizerVersion: '1.0.0', tenantId: 'acme' }),
  });
}

// r04: same custom surface <shared-tag> has different ids per tenant; the
// shared key returns Globex's id (9102) to Acme (expects 9101).
{
  const text = 'Use <shared-tag> now<|eot|>';
  const acmeSpecials = { ...v2.specialTokens, '<shared-tag>': 9101 };
  const globexSpecials = { ...v2.specialTokens, '<shared-tag>': 9102 };
  const request = {
    id: 'r04-tenant-same-surface-different-id',
    tenantId: 'acme',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text,
    normalization: v2.normalization,
    specialTokens: acmeSpecials,
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
    cacheKey: legacyKey('demo-llm'),
  };
  const foreignEncoded = encodeTokens({
    text,
    normalization: v2.normalization,
    specialTokens: globexSpecials,
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
  });
  records.push({
    ...request,
    cached: cachedSnapshot(foreignEncoded, { tokenizerVersion: '2.0.0', tenantId: 'globex' }),
  });
}

// r05: correct fingerprint key + fresh result -> valid hit, retained.
{
  const text = 'Cached correctly<|eot|>';
  const request = {
    id: 'r05-valid-fingerprint-hit',
    tenantId: 'acme',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text,
    normalization: v2.normalization,
    specialTokens: { ...v2.specialTokens, '<tenant:acme>': 9001 },
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
  };
  const encoded = encodeTokens(request);
  records.push({
    ...request,
    cacheKey: computeExpectedCacheKey(request),
    cached: cachedSnapshot(encoded, { tokenizerVersion: '2.0.0', tenantId: 'acme' }),
  });
}

// r06: a fingerprint-shaped key computed from the old v1 configuration is used
// during the v2 request; the verifier recognizes it as a stale fingerprint.
{
  const text = 'Upgrade me<|eot|>';
  const currentRequest = {
    id: 'r06-stale-fingerprint-key',
    tenantId: 'acme',
    tokenizerVersion: '2.0.0',
    model: 'demo-llm',
    text,
    normalization: v2.normalization,
    specialTokens: { ...v2.specialTokens, '<tenant:acme>': 9001 },
    stopTokens: v2.stopTokens,
    truncation: v2.truncation,
  };
  const oldKey = computeExpectedCacheKey({
    ...currentRequest,
    tokenizerVersion: '1.0.0',
    normalization: v1.normalization,
    specialTokens: v1.specialTokens,
    truncation: v1.truncation,
  });
  const oldEncoded = encodeTokens({
    text,
    normalization: v1.normalization,
    specialTokens: v1.specialTokens,
    stopTokens: v1.stopTokens,
    truncation: v1.truncation,
  });
  records.push({
    ...currentRequest,
    cacheKey: oldKey,
    cached: cachedSnapshot(oldEncoded, { tokenizerVersion: '1.0.0', tenantId: 'acme' }),
  });
}

// r07: explicit special-token conflicts (duplicate surface, duplicate id).
{
  const text = 'Hi<|eot|>';
  const conflictSpecials = [
    { token: '<|bos|>', id: 100 },
    { token: '<|eot|>', id: 201 },
    { token: '<|eot|>', id: 301 },
    { token: '<|sep|>', id: 201 },
  ];
  const request = {
    id: 'r07-special-string-and-id-conflict',
    tenantId: 'cfg',
    tokenizerVersion: '2.1.0',
    model: 'conflict-llm',
    text,
    normalization: v2.normalization,
    specialTokens: conflictSpecials,
    stopTokens: ['<|eot|>'],
    truncation: { maxLength: 32, strategy: 'right' },
    cacheKey: legacyKey('conflict-llm'),
  };
  const encoded = encodeTokens(request);
  records.push({
    ...request,
    cached: cachedSnapshot(encoded, { tokenizerVersion: '2.1.0', tenantId: 'cfg' }),
  });
}

// r08: normalization case-folding makes <|EOT|> and <|eot|> collide.
{
  const text = 'Done<|eot|>';
  const normalization = { form: 'NFC', lowercase: true, trim: true, collapseWhitespace: true, replace: [] };
  const specialTokens = { '<|bos|>': 100, '<|EOT|>': 201, '<|eot|>': 202 };
  const request = {
    id: 'r08-normalization-special-collision',
    tenantId: 'cfg',
    tokenizerVersion: '2.1.0',
    model: 'norm-llm',
    text,
    normalization,
    specialTokens,
    stopTokens: ['<|eot|>'],
    truncation: { maxLength: 32, strategy: 'right' },
    cacheKey: legacyKey('norm-llm'),
  };
  const encoded = encodeTokens(request);
  records.push({
    ...request,
    cached: cachedSnapshot(encoded, { tokenizerVersion: '2.1.0', tenantId: 'cfg' }),
  });
}

const fixture = {
  schema: 'tokenizer-cache-hit-input/v1',
  description: 'Deterministic fixture for tokenizer cache verification. Cached snapshots are produced by the mock tokenizer in src/tokenizer.js; no real tokenizer is used.',
  generatedBy: 'examples/build-fixture.mjs',
  records,
};

const outputPath = join(here, 'cache-hits.json');
writeFileSync(outputPath, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
console.log(`Wrote ${records.length} hit records to ${outputPath}`);
