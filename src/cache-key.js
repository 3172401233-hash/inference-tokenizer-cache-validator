import crypto from 'node:crypto';
import { normalizeNormalization, normalizeTruncation } from './tokenizer.js';

export const KEY_SCHEMA = 'tokcache-fp/v1';
export const KEY_PREFIX = 'tokcache:v1:';

// Stable canonical JSON: object keys sorted recursively, arrays preserved.
export function stableCanonical(value) {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }
  if (value !== null && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((accumulator, key) => {
        accumulator[key] = sortDeep(value[key]);
        return accumulator;
      }, {});
  }
  return value;
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

// Order-independent canonical form for the effective special-token set.
export function canonicalSpecialTokens(specialTokens) {
  const list = [];
  if (Array.isArray(specialTokens)) {
    for (const item of specialTokens) {
      if (item === null || item === undefined) continue;
      if (typeof item === 'string') {
        list.push({ token: item, id: null });
      } else {
        list.push({ token: String(item.token ?? item.content ?? ''), id: Number(item.id) });
      }
    }
  } else if (specialTokens && typeof specialTokens === 'object') {
    for (const [token, id] of Object.entries(specialTokens)) {
      list.push({ token, id: Number(id) });
    }
  }
  return list.sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : a.id - b.id));
}

// Every dimension that can change a token sequence or stop-token behavior
// belongs in the fingerprint. The historical bug was keying only on model.
export function buildFingerprintPayload(request = {}) {
  const stopTokens = Array.isArray(request.stopTokens) ? [...request.stopTokens].map(String).sort() : null;
  return {
    schema: KEY_SCHEMA,
    tokenizerVersion: String(request.tokenizerVersion ?? 'unknown'),
    model: String(request.model ?? 'unknown'),
    tenantId: String(request.tenantId ?? 'default'),
    text: String(request.text ?? ''),
    normalization: normalizeNormalization(request.normalization),
    specialTokens: canonicalSpecialTokens(request.specialTokens),
    stopTokens,
    truncation: normalizeTruncation(request.truncation),
  };
}

// The correct cache key for one tokenization request.
export function computeExpectedCacheKey(request = {}) {
  const payload = buildFingerprintPayload(request);
  const digest = sha256Hex(stableCanonical(payload));
  return `${KEY_PREFIX}${payload.model}:${payload.tenantId}:${digest.slice(0, 20)}`;
}

// The buggy legacy key shape used by the system under verification.
export function legacyModelCacheKey({ model } = {}) {
  return `model:${String(model ?? 'unknown')}`;
}

export function classifyCacheKey(cacheKey, model, expectedKey) {
  const key = String(cacheKey ?? '');
  if (key === expectedKey) {
    return { kind: 'fingerprint', matchesExpected: true };
  }
  const legacyForms = [`model:${model}`, String(model), `legacy:model:${model}`];
  if (legacyForms.includes(key)) {
    return { kind: 'legacy-model', matchesExpected: false };
  }
  if (key.startsWith(KEY_PREFIX)) {
    return { kind: 'stale-fingerprint', matchesExpected: false };
  }
  return { kind: 'unknown', matchesExpected: false };
}
