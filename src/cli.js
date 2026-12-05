#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { verifyRecords } from './verifier.js';
import { formatLifecycleText, formatReportText } from './report.js';
import { runLifecycle } from './lifecycle.js';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const strict = args.includes('--strict');
const demo = args.includes('--demo');
const positional = args.filter((arg) => !arg.startsWith('--'));

function printAndMaybeFail(report) {
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReportText(report));
  }
  if (strict && report.summary.invalidHits > 0) {
    process.exitCode = 1;
  }
}

async function main() {
  if (demo) {
    const result = runLifecycle();
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatLifecycleText(result));
    }
    if (strict && result.after.summary.invalidHits > 0) {
      process.exitCode = 1;
    }
    return;
  }

  const inputPath = positional[0]
    ? resolve(positional[0])
    : join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'cache-hits.json');
  const raw = await readFile(inputPath, 'utf8');
  const parsed = JSON.parse(raw);
  const records = Array.isArray(parsed) ? parsed : parsed.records;
  if (!Array.isArray(records)) {
    throw new Error('Input JSON must be an array of hit records or an object with a `records` array.');
  }
  const report = verifyRecords(records);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReportText(report, { inputPath }));
  }
  if (strict && report.summary.invalidHits > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`[cache-validator] ${error.stack ?? error.message}`);
  process.exit(1);
});
