import { computeExpectedCacheKey, legacyModelCacheKey } from './cache-key.js';

// Minimal in-memory tokenizer cache with switchable key strategy.
// `legacy-model` reproduces the reported defect (key derived from model only);
// `fingerprint` uses the full request fingerprint required for correctness.
export class TokenizerCache {
  constructor({ strategy = 'legacy-model' } = {}) {
    if (strategy !== 'legacy-model' && strategy !== 'fingerprint') {
      throw new Error(`Unknown cache key strategy: ${strategy}`);
    }
    this.strategy = strategy;
    this.store = new Map();
    this.stats = { hits: 0, misses: 0 };
  }

  keyFor(request) {
    if (this.strategy === 'fingerprint') {
      return computeExpectedCacheKey(request);
    }
    return legacyModelCacheKey(request);
  }

  get(key) {
    return this.store.has(key) ? this.store.get(key) : undefined;
  }

  set(key, value) {
    this.store.set(key, value);
    return value;
  }

  delete(key) {
    return this.store.delete(key);
  }

  keys() {
    return [...this.store.keys()];
  }

  size() {
    return this.store.size;
  }

  clear() {
    this.store.clear();
  }

  deleteByPrefix(prefix) {
    let removed = 0;
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  getOrEncode(request, encode) {
    const key = this.keyFor(request);
    if (this.store.has(key)) {
      this.stats.hits += 1;
      return { hit: true, key, value: this.store.get(key) };
    }
    this.stats.misses += 1;
    const value = encode(request);
    this.store.set(key, value);
    return { hit: false, key, value };
  }
}
