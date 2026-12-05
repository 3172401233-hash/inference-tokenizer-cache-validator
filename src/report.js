const VERDICT_LABEL = {
  VALID: '有效',
  STALE_VALUE: '结果过期',
  SPECIAL_CONFLICT: '特殊 token 冲突',
  VALID_BUT_UNSAFE_KEY: '结果正确但键不安全',
};

const KEY_KIND_LABEL = {
  fingerprint: '指纹键',
  'legacy-model': '模型名旧键',
  'stale-fingerprint': '过期指纹键',
  unknown: '未知键',
};

function indent(lines, prefix = '  ') {
  return lines.map((line) => `${prefix}${line}`).join('\n');
}

function formatWrongToken(wrong) {
  const cached = wrong.cached.token === null
    ? `缺失(id=${wrong.cached.id ?? '?'})`
    : `${JSON.stringify(wrong.cached.token)}#${wrong.cached.id ?? '?'}`;
  const expected = wrong.expected.token === null
    ? `缺失(id=${wrong.expected.id ?? '?'})`
    : `${JSON.stringify(wrong.expected.token)}#${wrong.expected.id ?? '?'}`;
  return `    #${wrong.position} [${wrong.kind}] 缓存 ${cached} -> 期望 ${expected}`;
}

export function formatReportText(report, options = {}) {
  const lines = [];
  lines.push('=== tokenizer 缓存校验报告 ===');
  if (options.inputPath) {
    lines.push(`输入: ${options.inputPath}`);
  }
  lines.push(`生成时间: ${report.generatedAt}`);
  const summary = report.summary;
  lines.push(
    `概览: 命中 ${summary.totalHits} | 结果有效 ${summary.validHits} | 无效 ${summary.invalidHits} | 完全合规 ${summary.fullyCompliantHits}`,
  );
  lines.push(
    `      过期结果 ${summary.staleValueHits} | 特殊 token 冲突 ${summary.conflictHits} | 键不安全但结果正确 ${summary.validButUnsafeKeyHits}`,
  );
  lines.push(
    `      污染键 ${summary.pollutedCacheKeys} | 错误 token 位点 ${summary.totalWrongTokenPositions} | 受影响模型 ${summary.affectedModels.join(', ')} | 租户 ${summary.affectedTenants.join(', ')}`,
  );

  lines.push('');
  lines.push('--- 逐条命中判定 ---');
  for (const hit of report.hits) {
    lines.push(
      `[${hit.verdict}] ${hit.id} tenant=${hit.tenantId} model=${hit.model} version=${hit.tokenizerVersion}`,
    );
    lines.push(
      `  缓存键: ${hit.cacheKey} (${KEY_KIND_LABEL[hit.keyAnalysis.kind] ?? hit.keyAnalysis.kind}${hit.keyAnalysis.matchesExpected ? ', 与期望一致' : ', 与期望不一致'})`,
    );
    if (!hit.keyAnalysis.matchesExpected) {
      lines.push(`  期望键: ${hit.keyAnalysis.expectedKey}`);
    }
    const codes = hit.reasons.map((reason) => reason.code).join(', ');
    lines.push(`  判定: valid=${hit.valid} cacheEntryValid=${hit.cacheEntryValid}${codes ? ` 原因: ${codes}` : ''}`);
    for (const reason of hit.reasons) {
      lines.push(`  - [${reason.severity}] ${reason.code}: ${reason.message}`);
    }
    if (hit.comparison.wrongTokens.length > 0) {
      lines.push(`  错误 token (${hit.comparison.wrongTokens.length}):`);
      const shown = hit.comparison.wrongTokens.slice(0, 12);
      lines.push(shown.map(formatWrongToken).join('\n'));
      if (hit.comparison.wrongTokens.length > shown.length) {
        lines.push(`    ... 其余 ${hit.comparison.wrongTokens.length - shown.length} 个位点见 --json 输出`);
      }
    }
    const stop = hit.comparison.stopToken;
    if (stop.expectedPositions.length > 0 || stop.cachedPositions.length > 0) {
      lines.push(
        `  停止符: 期望 positions=[${stop.expectedPositions.join(',')}] ids=[${stop.expectedIds.join(',')}] | 缓存 positions=[${stop.cachedPositions.join(',')}] ids=[${stop.cachedIds.join(',')}]`,
      );
    }
  }

  lines.push('');
  lines.push('--- 缓存污染 ---');
  if (report.pollution.length === 0) {
    lines.push('未发现污染或不安全键。');
  }
  for (const group of report.pollution) {
    lines.push(`- ${group.cacheKey} [${group.status}] (${KEY_KIND_LABEL[group.keyKind] ?? group.keyKind})`);
    lines.push(
      indent([
        `记录: ${group.hitIds.join(', ')}`,
        `模型: ${group.models.join(', ')} | 租户: ${group.tenants.join(', ')}`,
        `请求版本: ${group.tokenizerVersions.join(', ')} | 缓存条目版本: ${group.cachedTokenizerVersions.join(', ') || '未知'}`,
        `错误位点: ${group.wrongTokenCount} | 无效命中: ${group.invalidHits} | 冲突: ${group.conflictHits} | 跨租户: ${group.crossTenant ? '是' : '否'}`,
        `故障代码: ${group.failureCodes.join(', ') || '无'}`,
      ]),
    );
    for (const evidence of group.crossTenantEvidence) {
      lines.push(
        `    跨租户证据: ${evidence.hitId} 请求租户=${evidence.requestTenantId} 命中缓存租户=${evidence.cachedTenantId}`,
      );
    }
  }

  lines.push('');
  lines.push('--- 清理范围 ---');
  const scope = report.cleanupScope;
  lines.push(`策略: ${scope.strategy}`);
  lines.push(`精确删除键 (${scope.evictExactKeys.length}):`);
  for (const key of scope.evictExactKeys) {
    lines.push(`  - ${key}`);
  }
  if (scope.evictKeyPrefixes.length > 0) {
    lines.push('前缀/命名空间清理:');
    for (const prefix of scope.evictKeyPrefixes) {
      lines.push(`  - ${prefix.prefix}  (${prefix.reason}; models=${prefix.models.join(', ')})`);
    }
  }
  if (scope.byModel.length > 0) {
    lines.push('按模型:');
    for (const item of scope.byModel) {
      lines.push(`  - ${item.model}: keys=[${item.keys.join(' | ')}] versions=[${item.tokenizerVersions.join(', ')}] hits=[${item.hitIds.join(', ')}]`);
    }
  }
  if (scope.byTenant.length > 0) {
    lines.push('按租户:');
    for (const item of scope.byTenant) {
      lines.push(`  - ${item.tenantId}: keys=[${item.keys.join(' | ')}]${item.crossTenant ? ' [跨租户泄漏]' : ''} hits=[${item.hitIds.join(', ')}]`);
    }
  }
  if (scope.byCachedTokenizerVersion.length > 0) {
    lines.push('按缓存条目 tokenizer 版本:');
    for (const item of scope.byCachedTokenizerVersion) {
      lines.push(`  - ${item.tokenizerVersion}: keys=[${item.keys.join(' | ')}] hits=[${item.hitIds.join(', ')}]`);
    }
  }
  if (scope.retainKeys.length > 0) {
    lines.push(`保留键 (${scope.retainKeys.length}):`);
    for (const key of scope.retainKeys) {
      lines.push(`  - ${key}`);
    }
  }
  lines.push('执行步骤:');
  scope.steps.forEach((step, index) => lines.push(`  ${index + 1}. ${step}`));

  return lines.join('\n');
}

export function formatLifecycleText(result) {
  const lines = [];
  lines.push('=== 端到端演示: tokenizer 升级后模型名缓存键复用旧序列 ===');
  lines.push('场景: demo-llm / 租户 acme / 文本 "Ｈｅｌｌｏ   Ｗｏｒｌｄ<|eot|>"');
  lines.push('');
  lines.push(formatReportText(result.before, { inputPath: 'lifecycle(before cleanup)' }));
  lines.push('');
  lines.push('--- 执行清理 ---');
  for (const action of result.cleanupActions) {
    lines.push(`  ${action}`);
  }
  lines.push(`  按前缀 model: 删除旧缓存条目数: ${result.removedLegacyPrefixEntries}`);
  lines.push(`  切换到 fingerprint 键策略后缓存键: ${result.safeCacheKeys.join(', ')}`);
  lines.push('');
  lines.push('--- 修复后复验 ---');
  lines.push(formatReportText(result.after, { inputPath: 'lifecycle(after rebuild)' }));
  return lines.join('\n');
}
