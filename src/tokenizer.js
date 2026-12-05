// Deterministic mock tokenizer for cache verification.
//
// This is NOT a real tokenizer: it has no model vocabulary, BPE/SentencePiece
// merges, network access or native bindings. It implements a small, fully
// reproducible pipeline (Unicode normalization -> literal replacements ->
// case folding -> whitespace collapsing -> trimming, longest-match special
// tokens, word/punctuation pieces and truncation) so cache-key and hit
// validation behavior can be tested deterministically on Node.js 24.16.0.

export const ORDINARY_ID_BASE = 100000;
const ORDINARY_ID_MODULUS = 89999;
const STOP_LIKE_PATTERN = /<\|?[A-Za-z]*(?:eot|eos|stop|endoftext)\|?>/i;

export function defaultNormalization() {
  return {
    form: 'NFC',
    lowercase: false,
    trim: true,
    collapseWhitespace: true,
    replace: [],
  };
}

export function normalizeNormalization(input = {}) {
  return {
    form: input.form ?? 'NFC',
    lowercase: input.lowercase ?? false,
    trim: input.trim ?? true,
    collapseWhitespace: input.collapseWhitespace ?? true,
    replace: Array.isArray(input.replace)
      ? input.replace.map((rule) =>
          Array.isArray(rule) ? [String(rule[0] ?? ''), String(rule[1] ?? '')] : [String(rule.from ?? ''), String(rule.to ?? '')],
        )
      : [],
  };
}

export function normalizeTruncation(input = null) {
  const rawMax = input?.maxLength ?? input?.max_tokens ?? null;
  const maxLength = rawMax === null || rawMax === undefined || rawMax === '' ? null : Number(rawMax);
  return {
    maxLength: Number.isInteger(maxLength) && maxLength >= 0 ? maxLength : null,
    strategy: input?.strategy === 'left' ? 'left' : 'right',
  };
}

// Applies the documented normalization pipeline in a fixed order.
export function normalizeText(text, normalization = {}) {
  const config = normalizeNormalization(normalization);
  let output = String(text ?? '');
  if (config.form && config.form !== 'none') {
    output = output.normalize(config.form);
  }
  for (const [from, to] of config.replace) {
    if (from !== '') {
      output = output.split(from).join(to);
    }
  }
  if (config.lowercase) {
    output = output.toLowerCase();
  }
  if (config.collapseWhitespace) {
    output = output.replace(/\s+/gu, ' ');
  }
  if (config.trim) {
    output = output.trim();
  }
  return output;
}

function fnv1a32(value) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// Ordinary pieces get stable ids in a reserved high range so they never
// collide with the small ids normally assigned to special tokens.
export function ordinaryTokenId(piece) {
  return ORDINARY_ID_BASE + (fnv1a32(piece) % ORDINARY_ID_MODULUS);
}

// Accepts either { '<|eot|>': 101 } or [{ token: '<|eot|>', id: 101 }].
export function resolveSpecialTokenList(input) {
  const list = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (item === null || item === undefined) continue;
      if (typeof item === 'string') {
        list.push({ token: item, id: ordinaryTokenId(item) });
      } else {
        list.push({ token: String(item.token ?? item.content ?? ''), id: Number(item.id) });
      }
    }
  } else if (input && typeof input === 'object') {
    for (const [token, id] of Object.entries(input)) {
      list.push({ token, id: Number(id) });
    }
  }
  return list;
}

// Detects special-token configuration conflicts:
//  - same surface string mapped to different ids
//  - same id mapped to different surface strings
//  - two surfaces collapsing to the same normalized form under the active
//    normalization rules (e.g. <|EOT|> vs <|eot|> with lowercase enabled)
export function detectSpecialConflicts(list, normalization = null) {
  const conflicts = [];
  const tokenToId = new Map();
  const idToToken = new Map();

  for (const entry of list) {
    if (entry.token === '') {
      conflicts.push({
        type: 'EMPTY_SPECIAL_TOKEN',
        token: '',
        id: entry.id,
        message: '存在空的特殊 token 字符串',
      });
    }
    if (!Number.isInteger(entry.id)) {
      conflicts.push({
        type: 'INVALID_SPECIAL_ID',
        token: entry.token,
        id: entry.id,
        message: `特殊 token "${entry.token}" 的 id 不是整数: ${String(entry.id)}`,
      });
    }

    const previousId = tokenToId.get(entry.token);
    if (previousId !== undefined && previousId !== entry.id) {
      conflicts.push({
        type: 'DUPLICATE_SPECIAL_TOKEN',
        token: entry.token,
        ids: [previousId, entry.id],
        message: `特殊 token "${entry.token}" 映射到多个 id: ${previousId} 与 ${entry.id}`,
      });
    } else {
      tokenToId.set(entry.token, entry.id);
    }

    const previousToken = idToToken.get(entry.id);
    if (previousToken !== undefined && previousToken !== entry.token) {
      conflicts.push({
        type: 'DUPLICATE_SPECIAL_ID',
        id: entry.id,
        tokens: [previousToken, entry.token],
        message: `特殊 id ${entry.id} 同时映射到 "${previousToken}" 与 "${entry.token}"`,
      });
    } else {
      idToToken.set(entry.id, entry.token);
    }
  }

  if (normalization) {
    const normalizedToEntry = new Map();
    for (const entry of list) {
      const normalized = normalizeText(entry.token, normalization);
      const previous = normalizedToEntry.get(normalized);
      if (previous && previous.id !== entry.id) {
        conflicts.push({
          type: 'NORMALIZED_SPECIAL_COLLISION',
          normalized,
          entries: [
            { token: previous.token, id: previous.id },
            { token: entry.token, id: entry.id },
          ],
          message: `特殊 token 归一化后均为 "${normalized}"，但 id 冲突: ${previous.id} 与 ${entry.id}`,
        });
      } else if (!previous) {
        normalizedToEntry.set(normalized, { token: entry.token, id: entry.id });
      }
    }
  }

  return conflicts;
}

export function inferStopSurfaces(specialTokens) {
  return [...new Set(resolveSpecialTokenList(specialTokens).filter((entry) => STOP_LIKE_PATTERN.test(entry.token)).map((entry) => entry.token))];
}

export function resolveStopSurfaces(request) {
  if (Array.isArray(request.stopTokens) && request.stopTokens.length > 0) {
    return request.stopTokens.map(String);
  }
  return inferStopSurfaces(request.specialTokens);
}

// Encodes a request into a deterministic mock token sequence plus metadata.
// `request` fields: text, normalization, specialTokens, stopTokens, truncation.
export function encodeTokens(request = {}) {
  const normalization = normalizeNormalization(request.normalization);
  const truncation = normalizeTruncation(request.truncation);
  const normalizedText = normalizeText(request.text ?? '', normalization);
  const specialList = resolveSpecialTokenList(request.specialTokens);
  const conflicts = detectSpecialConflicts(specialList, normalization);

  const matcher = specialList
    .map((entry, index) => ({ ...entry, index, normalized: normalizeText(entry.token, normalization) }))
    .filter((entry) => entry.normalized.length > 0)
    .sort((a, b) => b.normalized.length - a.normalized.length || a.index - b.index);

  const pieces = [];
  let cursor = 0;
  while (cursor < normalizedText.length) {
    const matched = matcher.find((entry) => normalizedText.startsWith(entry.normalized, cursor));
    if (matched) {
      pieces.push({ type: 'special', token: matched.token, normalizedToken: matched.normalized, id: matched.id });
      cursor += matched.normalized.length;
      continue;
    }

    const character = normalizedText[cursor];
    if (/\s/u.test(character)) {
      cursor += 1;
      continue;
    }

    const remainder = normalizedText.slice(cursor);
    const ordinaryMatch = /^[\p{L}\p{N}]+/u.exec(remainder)
      ?? /^[\p{P}\p{S}]+/u.exec(remainder)
      ?? /^./u.exec(remainder);
    const piece = ordinaryMatch[0];
    pieces.push({ type: 'ordinary', token: piece, id: ordinaryTokenId(piece) });
    cursor += piece.length;
  }

  const originalLength = pieces.length;
  let truncated = false;
  let dropped = 0;
  let kept = pieces;
  if (truncation.maxLength !== null && pieces.length > truncation.maxLength) {
    truncated = true;
    dropped = pieces.length - truncation.maxLength;
    kept = truncation.strategy === 'left'
      ? pieces.slice(pieces.length - truncation.maxLength)
      : pieces.slice(0, truncation.maxLength);
  }

  const stopSurfaces = resolveStopSurfaces(request);
  const stopKeys = new Set(stopSurfaces.map((surface) => normalizeText(surface, normalization)));
  const stopTokenPositions = [];
  const stopTokenIds = [];
  kept.forEach((piece, index) => {
    if (piece.type === 'special' && stopKeys.has(piece.normalizedToken)) {
      stopTokenPositions.push(index);
      if (!stopTokenIds.includes(piece.id)) stopTokenIds.push(piece.id);
    }
  });

  return {
    tokenIds: kept.map((piece) => piece.id),
    tokens: kept.map((piece) => piece.token),
    tokenKinds: kept.map((piece) => piece.type),
    length: kept.length,
    originalLength,
    truncated,
    dropped,
    truncation,
    normalizedText,
    stopSurfaces,
    stopTokenIds,
    stopTokenPositions,
    hasStopToken: stopTokenPositions.length > 0,
    lastTokenIsStop: kept.length > 0 && stopTokenPositions.includes(kept.length - 1),
    conflicts,
  };
}
