import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = join(root, 'src', 'cli.js');
const fixturePath = join(root, 'examples', 'cache-hits.json');

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd: root, encoding: 'utf8' });
}

test('CLI prints JSON verification report for the fixture', () => {
  const result = runCli([fixturePath, '--json']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'tokenizer-cache-verification/v1');
  assert.equal(report.summary.totalHits, 8);
  assert.equal(report.summary.invalidHits, 7);
  assert.ok(Array.isArray(report.cleanupScope.evictExactKeys));
});

test('CLI --strict exits 1 when invalid hits exist', () => {
  const result = runCli([fixturePath, '--strict', '--json']);
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.invalidHits, 7);
});

test('CLI --demo runs the lifecycle and strict mode ends clean after rebuild', () => {
  const result = runCli(['--demo', '--strict', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.before.summary.invalidHits, 1);
  assert.equal(payload.after.summary.invalidHits, 0);
  assert.equal(payload.removedLegacyPrefixEntries, 1);
});

test('CLI default invocation reads examples/cache-hits.json and renders text', () => {
  const result = runCli([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /=== tokenizer 缓存校验报告 ===/);
  assert.match(result.stdout, /r05-valid-fingerprint-hit/);
  assert.match(result.stdout, /清理范围/);
});
