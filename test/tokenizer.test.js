import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeTokens,
  normalizeText,
  detectSpecialConflicts,
  ordinaryTokenId,
} from '../src/tokenizer.js';

test('normalization applies Unicode form, replacements, case, whitespace and trim in order', () => {
  assert.equal(
    normalizeText('  Ｈｅｌｌｏ   Ｗｏｒｌｄ  ', {
      form: 'NFKC',
      lowercase: true,
      collapseWhitespace: true,
      trim: true,
    }),
    'hello world',
  );

  // Replacements run before case folding and are literal, case-sensitive.
  assert.equal(
    normalizeText('Foo Bar', { form: 'none', lowercase: true, replace: [['Foo', 'baz']] }),
    'baz bar',
  );
  assert.equal(
    normalizeText('Foo Bar', { form: 'none', lowercase: true, replace: [['foo', 'baz']] }),
    'foo bar',
  );

  assert.equal(normalizeText('a\t\nb  c', { collapseWhitespace: true }), 'a b c');
  assert.equal(normalizeText('  x  ', { trim: false, collapseWhitespace: false }), '  x  ');
});

test('special tokens use longest match and configured ids', () => {
  const result = encodeTokens({
    text: 'a<|eot|>b<|>c',
    normalization: { form: 'none', collapseWhitespace: false, trim: false },
    specialTokens: { '<|eot|>': 201, '<|>': 9 },
  });
  assert.deepEqual(result.tokens, ['a', '<|eot|>', 'b', '<|>', 'c']);
  assert.deepEqual(result.tokenIds, [ordinaryTokenId('a'), 201, ordinaryTokenId('b'), 9, ordinaryTokenId('c')]);
});

test('mock ids are deterministic and change when normalization changes pieces', () => {
  const config = {
    text: 'Hello World',
    normalization: { form: 'NFC', lowercase: false },
    specialTokens: { '<|eot|>': 1 },
  };
  const first = encodeTokens(config);
  const second = encodeTokens(config);
  assert.deepEqual(first.tokenIds, second.tokenIds);
  assert.equal(first.tokenIds[0], ordinaryTokenId('Hello'));

  const lowered = encodeTokens({ ...config, normalization: { form: 'NFC', lowercase: true } });
  assert.notEqual(lowered.tokenIds[0], first.tokenIds[0]);
  assert.equal(lowered.tokens[0], 'hello');
});

test('truncation right keeps the head and can drop the stop token', () => {
  const result = encodeTokens({
    text: 'a b c d <|eot|>',
    normalization: { form: 'none' },
    specialTokens: { '<|eot|>': 7 },
    stopTokens: ['<|eot|>'],
    truncation: { maxLength: 3, strategy: 'right' },
  });
  assert.equal(result.length, 3);
  assert.deepEqual(result.tokens, ['a', 'b', 'c']);
  assert.equal(result.truncated, true);
  assert.equal(result.dropped, 2);
  assert.deepEqual(result.stopTokenPositions, []);
  assert.equal(result.hasStopToken, false);
});

test('truncation left keeps the tail including the stop token', () => {
  const result = encodeTokens({
    text: 'a b c d <|eot|>',
    normalization: { form: 'none' },
    specialTokens: { '<|eot|>': 7 },
    stopTokens: ['<|eot|>'],
    truncation: { maxLength: 3, strategy: 'left' },
  });
  assert.deepEqual(result.tokens, ['c', 'd', '<|eot|>']);
  assert.equal(result.lastTokenIsStop, true);
  assert.deepEqual(result.stopTokenPositions, [2]);
  assert.deepEqual(result.stopTokenIds, [7]);
});

test('detects duplicate surface ids, duplicate ids and normalization collisions', () => {
  const list = [
    { token: '<|eot|>', id: 201 },
    { token: '<|eot|>', id: 301 },
    { token: '<|sep|>', id: 201 },
  ];
  const conflicts = detectSpecialConflicts(list);
  const types = conflicts.map((conflict) => conflict.type);
  assert.ok(types.includes('DUPLICATE_SPECIAL_TOKEN'));
  assert.ok(types.includes('DUPLICATE_SPECIAL_ID'));

  const normalizedCollision = detectSpecialConflicts(
    [
      { token: '<|EOT|>', id: 201 },
      { token: '<|eot|>', id: 202 },
    ],
    { lowercase: true },
  );
  assert.ok(normalizedCollision.some((conflict) => conflict.type === 'NORMALIZED_SPECIAL_COLLISION'));

  const encoded = encodeTokens({
    text: 'Hi<|eot|>',
    normalization: { lowercase: true },
    specialTokens: [
      { token: '<|EOT|>', id: 201 },
      { token: '<|eot|>', id: 202 },
    ],
  });
  assert.equal(encoded.conflicts.length, 1);
});

test('tenant custom tokens are encoded as single special pieces', () => {
  const result = encodeTokens({
    text: 'Deploy <tenant:acme> now',
    normalization: { form: 'NFC' },
    specialTokens: { '<tenant:acme>': 9001 },
  });
  assert.deepEqual(result.tokens, ['Deploy', '<tenant:acme>', 'now']);
  assert.equal(result.tokenIds[1], 9001);
});
