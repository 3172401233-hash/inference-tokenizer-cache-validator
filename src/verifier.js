import { encodeTokens, normalizeNormalization, normalizeText } from './tokenizer.js';
import { classifyCacheKey, computeExpectedCacheKey } from './cache-key.js';

const ERROR_CODES = new Set([
  'SPECIAL_TOKEN_CONFLICT',
  'LEGACY_MODEL_ONLY_KEY',
  'STALE_FINGERPRINT_KEY',
  'CACHE_KEY_MISMATCH',
  'TOKEN_SEQUENCE_MISMATCH',
  'CONTEXT_LENGTH_MISMATCH',
  'STOP_TOKEN_ID_MISMATCH',
  'STOP_TOKEN_MISSING',
  'STOP_TOKEN_POSITION_MISMATCH',
  'STOP_TOKEN_OUTSIDE_TRUNCATION',
  'TRUNCATION_DRIFT',
  'CROSS_TENANT_CACHE_ENTRY',
  'CACHED_RESULT_MALFORMED',
]);

function addReason(reasons, code, severity, message, details) {
  if (!ERROR_CODES.has(code)) {
    throw new Error(`Unknown reason code: ${code}`);
  }
  reasons.push({ code, severity, message, ...(details === undefined ? {} : { details }) });
}

function compareStopTokens({ record, expected, cached, cachedIds, cachedTokens, normalization }) {
  const errors = [];
  const config = normalizeNormalization(normalization);
  const surfaces = Array.isArray(record.stopTokens) && record.stopTokens.length > 0
    ? record.stopTokens.map(String)
    : expected.stopSurfaces;
  const stopKeys = new Set(surfaces.map((surface) => normalizeText(surface, config)));

  const cachedPositions = [];
  cachedTokens.forEach((token, index) => {
    if (stopKeys.has(normalizeText(token, config))) {
      cachedPositions.push(index);
    }
  });
  if (Array.isArray(cached.stopTokenPositions)) {
    for (const position of cached.stopTokenPositions) {
      const numeric = Number(position);
      if (Number.isInteger(numeric) && !cachedPositions.includes(numeric)) {
        cachedPositions.push(numeric);
      }
    }
  }
  cachedPositions.sort((a, b) => a - b);

  for (const position of expected.stopTokenPositions) {
    const expectedId = expected.tokenIds[position];
    const cachedId = cachedIds[position];
    if (!cachedPositions.includes(position)) {
      errors.push({
        code: 'STOP_TOKEN_MISSING',
        severity: 'error',
        message: `期望停止符 "${expected.tokens[position]}" 位于位置 ${position}（id=${expectedId}），缓存序列中该位置不是停止符`,
        details: { position, token: expected.tokens[position], expectedId, cachedId: cachedId ?? null },
      });
    } else if (cachedId !== expectedId) {
      errors.push({
        code: 'STOP_TOKEN_ID_MISMATCH',
        severity: 'error',
        message: `位置 ${position} 的停止符 "${expected.tokens[position]}" id 错误：缓存 ${cachedId ?? '缺失'}，当前 tokenizer 为 ${expectedId}`,
        details: { position, token: expected.tokens[position], cachedId: cachedId ?? null, expectedId },
      });
    }
  }

  for (const position of cachedPositions) {
    const cachedId = cachedIds[position] ?? null;
    if (position >= expected.length) {
      errors.push({
        code: 'STOP_TOKEN_OUTSIDE_TRUNCATION',
        severity: 'error',
        message: `缓存停止符位于位置 ${position}，超出当前截断后的长度 ${expected.length}：截断规则或 maxLength 已变化`,
        details: { position, cachedId, expectedLength: expected.length, configuredMaxLength: expected.truncation.maxLength },
      });
    } else if (!expected.stopTokenPositions.includes(position)) {
      const expectedId = expected.tokenIds[position];
      if (cachedId !== expectedId) {
        errors.push({
          code: 'STOP_TOKEN_ID_MISMATCH',
          severity: 'error',
          message: `位置 ${position} 的停止符 id 错误：缓存 ${cachedId}，当前 tokenizer 为 ${expectedId}`,
          details: { position, cachedId, expectedId },
        });
      } else {
        errors.push({
          code: 'STOP_TOKEN_POSITION_MISMATCH',
          severity: 'error',
          message: `停止符位置不一致：缓存位于 ${position}，当前期望位于 ${expected.stopTokenPositions.join(', ') || '无'}`,
          details: { cachedPosition: position, expectedPositions: expected.stopTokenPositions },
        });
      }
    }
  }

  return {
    errors,
    summary: {
      configuredStopTokens: surfaces,
      expectedIds: expected.stopTokenIds,
      expectedPositions: expected.stopTokenPositions,
      cachedIds: cachedPositions.map((position) => cachedIds[position] ?? null),
      cachedPositions,
    },
  };
}

function compareTruncation(record, expected, cached, cachedLength) {
  const summary = {
    configuredMaxLength: expected.truncation.maxLength,
    strategy: expected.truncation.strategy,
    expectedTruncated: expected.truncated,
    expectedLength: expected.length,
    expectedOriginalLength: expected.originalLength,
    cachedTruncated: cached.truncated ?? null,
    cachedLength,
  };

  if (expected.truncation.maxLength === null) {
    return { ok: true, summary };
  }

  if (expected.truncated) {
    if (cachedLength !== expected.length) {
      return {
        ok: false,
        code: 'TRUNCATION_DRIFT',
        message: `当前截断 maxLength=${expected.truncation.maxLength} 后期望长度 ${expected.length}，缓存长度为 ${cachedLength}`,
        details: summary,
        summary,
      };
    }
    if (cached.truncated === false) {
      return {
        ok: false,
        code: 'TRUNCATION_DRIFT',
        message: '当前配置会截断序列，但缓存结果标记为未截断（旧截断参数或旧版本结果）',
        details: summary,
        summary,
      };
    }
  } else if (cached.truncated === true && cachedLength !== expected.originalLength) {
    return {
      ok: false,
      code: 'TRUNCATION_DRIFT',
      message: `当前文本长度 ${expected.originalLength} 未触发截断，但缓存标记为 truncated 且长度为 ${cachedLength}`,
      details: summary,
      summary,
    };
  }
  return { ok: true, summary };
}

function summarizeExpected(expected) {
  return {
    length: expected.length,
    originalLength: expected.originalLength,
    truncated: expected.truncated,
    dropped: expected.dropped,
    tokenIds: expected.tokenIds,
    tokens: expected.tokens,
    stopTokenIds: expected.stopTokenIds,
    stopTokenPositions: expected.stopTokenPositions,
    normalizedText: expected.normalizedText,
  };
}

// Verifies a single cache hit event. `record` is the input contract documented
// in README: tokenizerVersion, model, text, normalization, specialTokens,
// stopTokens?, truncation?, cacheKey and cached result.
export function verifyHit(record = {}, index = 0) {
  const id = record.id ?? `hit-${String(index + 1).padStart(3, '0')}`;
  const tenantId = String(record.tenantId ?? 'default');
  const model = String(record.model ?? 'unknown');
  const tokenizerVersion = String(record.tokenizerVersion ?? 'unknown');
  const cacheKey = String(record.cacheKey ?? '');
  const cached = record.cached ?? {};
  const reasons = [];

  if (!cached || (cached.tokenIds === undefined && cached.tokens === undefined)) {
    addReason(reasons, 'CACHED_RESULT_MALFORMED', 'critical', '缓存结果缺少 tokenIds/tokens，无法比对');
  }

  const request = { ...record, tenantId };
  const expected = encodeTokens(request);
  const expectedKey = computeExpectedCacheKey(request);
  const keyAnalysis = classifyCacheKey(cacheKey, model, expectedKey);

  if (expected.conflicts.length > 0) {
    addReason(reasons, 'SPECIAL_TOKEN_CONFLICT', 'critical', `特殊 token 配置存在 ${expected.conflicts.length} 个冲突，编码结果不可信`, {
      conflicts: expected.conflicts,
    });
  }

  if (keyAnalysis.kind === 'legacy-model') {
    addReason(
      reasons,
      'LEGACY_MODEL_ONLY_KEY',
      'critical',
      `缓存键 "${cacheKey}" 只按模型名生成，未包含 tokenizer 版本、租户、normalization、特殊 token、截断和文本指纹`,
    );
  } else if (keyAnalysis.kind === 'stale-fingerprint') {
    addReason(reasons, 'STALE_FINGERPRINT_KEY', 'error', '缓存键虽是指纹格式，但与当前请求计算出的指纹不一致（疑似旧 tokenizer 配置写入的键）');
  } else if (!keyAnalysis.matchesExpected) {
    addReason(reasons, 'CACHE_KEY_MISMATCH', 'error', '缓存键与当前请求的期望指纹键不一致', {
      providedKey: cacheKey,
      expectedKey,
    });
  }

  const cachedIds = Array.isArray(cached.tokenIds) ? cached.tokenIds.map((value) => Number(value)) : [];
  const cachedTokens = Array.isArray(cached.tokens) ? cached.tokens.map((value) => String(value)) : [];
  const cachedLength = Number.isInteger(cached.length) ? Number(cached.length) : (cachedIds.length || null);

  const wrongTokens = [];
  const comparisonLength = Math.max(cachedIds.length, expected.tokenIds.length);
  for (let position = 0; position < comparisonLength; position += 1) {
    const cachedId = cachedIds[position];
    const expectedId = expected.tokenIds[position];
    if (cachedId === expectedId) {
      continue;
    }
    let kind;
    if (cachedId === undefined) {
      kind = 'missing-in-cached';
    } else if (expectedId === undefined) {
      kind = 'extra-in-cached';
    } else if (cachedTokens[position] && expected.tokens[position] && cachedTokens[position] !== expected.tokens[position]) {
      kind = 'token-text-mismatch';
    } else {
      kind = 'id-mismatch';
    }
    wrongTokens.push({
      position,
      kind,
      cached: { token: cachedTokens[position] ?? null, id: cachedId === undefined ? null : cachedId },
      expected: { token: expected.tokens[position] ?? null, id: expectedId === undefined ? null : expectedId },
    });
  }

  const lengthMatch = cachedLength === expected.length;
  if (!lengthMatch) {
    addReason(reasons, 'CONTEXT_LENGTH_MISMATCH', 'error', `上下文长度（token 数）不一致：缓存 ${cachedLength ?? '未知'}，当前 tokenizer 期望 ${expected.length}`, {
      cachedLength,
      expectedLength: expected.length,
    });
  }
  if (wrongTokens.length > 0) {
    addReason(reasons, 'TOKEN_SEQUENCE_MISMATCH', 'error', `有 ${wrongTokens.length} 个 token 位置与当前 tokenizer 结果不一致`, {
      mismatchCount: wrongTokens.length,
    });
  }

  const stopComparison = compareStopTokens({
    record,
    expected,
    cached,
    cachedIds,
    cachedTokens,
    normalization: request.normalization,
  });
  for (const error of stopComparison.errors) {
    addReason(reasons, error.code, error.severity, error.message, error.details);
  }

  const truncationComparison = compareTruncation(record, expected, cached, cachedLength);
  if (!truncationComparison.ok) {
    addReason(reasons, truncationComparison.code, 'error', truncationComparison.message, truncationComparison.details);
  }

  if (cached.tenantId && String(cached.tenantId) !== tenantId) {
    addReason(
      reasons,
      'CROSS_TENANT_CACHE_ENTRY',
      'critical',
      `该缓存条目属于租户 "${cached.tenantId}"，却被租户 "${tenantId}" 的请求命中：模型名共享键造成跨租户 token 污染`,
      { cachedTenantId: String(cached.tenantId), requestTenantId: tenantId },
    );
  }

  const valueCorrect = wrongTokens.length === 0
    && lengthMatch
    && stopComparison.errors.length === 0
    && truncationComparison.ok
    && cached.tokenIds !== undefined;
  const configHealthy = expected.conflicts.length === 0;
  const keyCorrect = keyAnalysis.matchesExpected;

  let verdict;
  if (!configHealthy) {
    verdict = 'SPECIAL_CONFLICT';
  } else if (!valueCorrect) {
    verdict = 'STALE_VALUE';
  } else if (!keyCorrect) {
    verdict = 'VALID_BUT_UNSAFE_KEY';
  } else {
    verdict = 'VALID';
  }

  return {
    id,
    tenantId,
    model,
    tokenizerVersion,
    cacheKey,
    verdict,
    // `valid` answers whether the returned tokenization is correct for this
    // request's current tokenizer configuration.
    valid: valueCorrect && configHealthy,
    // `cacheEntryValid` additionally requires the key to be the correct
    // content/config fingerprint.
    cacheEntryValid: valueCorrect && configHealthy && keyCorrect,
    keyAnalysis: { ...keyAnalysis, expectedKey },
    conflicts: expected.conflicts,
    expected: summarizeExpected(expected),
    cached: {
      length: cachedLength,
      truncated: cached.truncated ?? null,
      tokenizerVersion: cached.tokenizerVersion ?? null,
      tenantId: cached.tenantId ?? null,
      tokenIds: cachedIds,
      tokens: cachedTokens,
    },
    comparison: {
      lengthMatch,
      wrongTokens,
      stopToken: stopComparison.summary,
      truncation: truncationComparison.summary,
    },
    reasons,
  };
}

function buildCleanupScope(hits) {
  const evictExactKeys = new Set();
  const legacyModels = new Set();
  const staleFingerprintKeys = [];
  const byModel = new Map();
  const byTenant = new Map();
  const byStaleVersion = new Map();
  const retainKeys = new Set();

  const touch = (map, key) => {
    if (!map.has(key)) map.set(key, { keys: new Set(), hitIds: new Set(), versions: new Set() });
    return map.get(key);
  };

  for (const hit of hits) {
    const keyNeedsEviction = !hit.cacheEntryValid || hit.keyAnalysis.kind === 'legacy-model' || hit.keyAnalysis.kind === 'stale-fingerprint';
    if (keyNeedsEviction) {
      evictExactKeys.add(hit.cacheKey);
    }
    if (hit.verdict === 'VALID') {
      retainKeys.add(hit.cacheKey);
    }
    if (hit.keyAnalysis.kind === 'legacy-model') {
      legacyModels.add(hit.model);
    }
    if (hit.keyAnalysis.kind === 'stale-fingerprint') {
      staleFingerprintKeys.push(hit.cacheKey);
    }

    if (keyNeedsEviction) {
      const modelBucket = touch(byModel, hit.model);
      modelBucket.keys.add(hit.cacheKey);
      modelBucket.hitIds.add(hit.id);
      modelBucket.versions.add(hit.tokenizerVersion);

      const tenantBucket = touch(byTenant, hit.tenantId);
      tenantBucket.keys.add(hit.cacheKey);
      tenantBucket.hitIds.add(hit.id);
      tenantBucket.versions.add(hit.tokenizerVersion);
      if (hit.reasons.some((reason) => reason.code === 'CROSS_TENANT_CACHE_ENTRY')) {
        tenantBucket.crossTenant = true;
      }

      const staleVersion = hit.cached.tokenizerVersion ?? (hit.verdict === 'STALE_VALUE' ? null : null);
      if (staleVersion) {
        const versionBucket = touch(byStaleVersion, staleVersion);
        versionBucket.keys.add(hit.cacheKey);
        versionBucket.hitIds.add(hit.id);
      }
    }
  }

  const evictKeyPrefixes = [];
  if (legacyModels.size > 0) {
    evictKeyPrefixes.push({
      prefix: 'model:',
      reason: 'legacy model-only key namespace omits version/tenant/config/text and must be flushed',
      models: [...legacyModels].sort(),
    });
  }

  return {
    strategy: 'evict-bad-keys-then-rebuild-fingerprint-keys',
    evictExactKeys: [...evictExactKeys].sort(),
    evictKeyPrefixes,
    staleFingerprintKeys: [...new Set(staleFingerprintKeys)].sort(),
    byModel: [...byModel.entries()].map(([model, bucket]) => ({
      model,
      keys: [...bucket.keys].sort(),
      hitIds: [...bucket.hitIds].sort(),
      tokenizerVersions: [...bucket.versions].sort(),
    })).sort((a, b) => a.model.localeCompare(b.model)),
    byTenant: [...byTenant.entries()].map(([tenantId, bucket]) => ({
      tenantId,
      keys: [...bucket.keys].sort(),
      hitIds: [...bucket.hitIds].sort(),
      tokenizerVersions: [...bucket.versions].sort(),
      crossTenant: Boolean(bucket.crossTenant),
    })).sort((a, b) => a.tenantId.localeCompare(b.tenantId)),
    byCachedTokenizerVersion: [...byStaleVersion.entries()].map(([tokenizerVersion, bucket]) => ({
      tokenizerVersion,
      keys: [...bucket.keys].sort(),
      hitIds: [...bucket.hitIds].sort(),
    })).sort((a, b) => a.tokenizerVersion.localeCompare(b.tokenizerVersion)),
    retainKeys: [...retainKeys].sort(),
    rebuildKeyContract: {
      prefix: 'tokcache:v1:',
      dimensions: ['schema', 'tokenizerVersion', 'model', 'tenantId', 'text', 'normalization', 'specialTokens', 'stopTokens', 'truncation'],
      note: '所有维度规范化后做 SHA-256，取前 20 位作为摘要；租户自定义 token 与版本切换因此自然隔离。',
    },
    steps: [
      '停止读取 model:<model> 单维键，先按 evictKeyPrefixes 清空 legacy model: 命名空间。',
      '按 evictExactKeys 删除已确认污染的键，重点覆盖 byModel / byTenant / byCachedTokenizerVersion 列出的范围。',
      '多租户场景按 tenantId 拆分键空间；租户自定义特殊 token 必须进入指纹，禁止跨租户共享编码结果。',
      'tokenizer 升级时版本号进入指纹；旧版本指纹键不会被新请求命中，可按 TTL 或版本前缀批量清理。',
      '特殊 token 变更前运行冲突检测（重复 surface/id、归一化碰撞），冲突配置不得上线。',
      '用 fingerprint 策略回填缓存，并重新运行本校验器（或 node src/cli.js examples/cache-hits.json --strict）确认 invalidHits 为 0。',
    ],
  };
}

// Verifies a batch of cache hit events and aggregates pollution + cleanup scope.
export function verifyRecords(records = []) {
  const hits = records.map((record, index) => verifyHit(record, index));
  const groups = new Map();

  for (const hit of hits) {
    if (!groups.has(hit.cacheKey)) {
      groups.set(hit.cacheKey, {
        cacheKey: hit.cacheKey,
        keyKind: hit.keyAnalysis.kind,
        hitIds: [],
        models: new Set(),
        tenants: new Set(),
        tokenizerVersions: new Set(),
        cachedTokenizerVersions: new Set(),
        failureCodes: new Set(),
        wrongTokenCount: 0,
        invalidHits: 0,
        conflictHits: 0,
        crossTenantEvidence: [],
      });
    }
    const group = groups.get(hit.cacheKey);
    group.hitIds.push(hit.id);
    group.models.add(hit.model);
    group.tenants.add(hit.tenantId);
    group.tokenizerVersions.add(hit.tokenizerVersion);
    if (hit.cached.tokenizerVersion) {
      group.cachedTokenizerVersions.add(hit.cached.tokenizerVersion);
    }
    for (const reason of hit.reasons) {
      if (reason.severity === 'critical' || reason.severity === 'error') {
        group.failureCodes.add(reason.code);
      }
    }
    group.wrongTokenCount += hit.comparison.wrongTokens.length;
    if (!hit.valid) {
      group.invalidHits += 1;
    }
    if (hit.verdict === 'SPECIAL_CONFLICT') {
      group.conflictHits += 1;
    }
    if (hit.reasons.some((reason) => reason.code === 'CROSS_TENANT_CACHE_ENTRY')) {
      group.crossTenantEvidence.push({
        hitId: hit.id,
        requestTenantId: hit.tenantId,
        cachedTenantId: hit.cached.tenantId,
      });
    }
  }

  const pollution = [...groups.values()]
    .map((group) => {
      const crossTenant = group.tenants.size > 1 || group.crossTenantEvidence.length > 0;
      const status = group.invalidHits > 0 || group.conflictHits > 0
        ? 'polluted'
        : group.keyKind === 'legacy-model'
          ? 'unsafe-legacy-key'
          : 'healthy';
      return {
        cacheKey: group.cacheKey,
        keyKind: group.keyKind,
        status,
        hitIds: group.hitIds,
        models: [...group.models].sort(),
        tenants: [...group.tenants].sort(),
        tokenizerVersions: [...group.tokenizerVersions].sort(),
        cachedTokenizerVersions: [...group.cachedTokenizerVersions].sort(),
        failureCodes: [...group.failureCodes].sort(),
        wrongTokenCount: group.wrongTokenCount,
        invalidHits: group.invalidHits,
        conflictHits: group.conflictHits,
        crossTenant,
        crossTenantEvidence: group.crossTenantEvidence,
      };
    })
    .filter((group) => group.status !== 'healthy')
    .sort((a, b) => b.wrongTokenCount - a.wrongTokenCount || a.cacheKey.localeCompare(b.cacheKey));

  const cleanupScope = buildCleanupScope(hits);
  const totalWrongTokens = hits.reduce((sum, hit) => sum + hit.comparison.wrongTokens.length, 0);

  return {
    schema: 'tokenizer-cache-verification/v1',
    generatedAt: new Date().toISOString(),
    summary: {
      totalHits: hits.length,
      validHits: hits.filter((hit) => hit.valid).length,
      invalidHits: hits.filter((hit) => !hit.valid).length,
      fullyCompliantHits: hits.filter((hit) => hit.cacheEntryValid).length,
      staleValueHits: hits.filter((hit) => hit.verdict === 'STALE_VALUE').length,
      conflictHits: hits.filter((hit) => hit.verdict === 'SPECIAL_CONFLICT').length,
      validButUnsafeKeyHits: hits.filter((hit) => hit.verdict === 'VALID_BUT_UNSAFE_KEY').length,
      pollutedCacheKeys: pollution.length,
      totalWrongTokenPositions: totalWrongTokens,
      affectedModels: [...new Set(hits.map((hit) => hit.model))].sort(),
      affectedTenants: [...new Set(hits.map((hit) => hit.tenantId))].sort(),
      cleanupExactKeyCount: cleanupScope.evictExactKeys.length,
    },
    hits,
    pollution,
    cleanupScope,
  };
}
