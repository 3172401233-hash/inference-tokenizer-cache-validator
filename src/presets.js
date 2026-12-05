// Versioned mock tokenizer configurations used by the demo and fixture
// generator. The upgrade from 1.0.0 -> 2.0.0 changes normalization
// (NFC -> NFKC + lowercase), special-token ids (<|eot|> 101 -> 201,
// adds <|sep|>) and truncation (32 -> 16).
export const TOKENIZER_PRESETS = {
  '1.0.0': {
    normalization: {
      form: 'NFC',
      lowercase: false,
      trim: true,
      collapseWhitespace: true,
      replace: [],
    },
    specialTokens: {
      '<|bos|>': 100,
      '<|eot|>': 101,
    },
    stopTokens: ['<|eot|>'],
    truncation: { maxLength: 32, strategy: 'right' },
  },
  '2.0.0': {
    normalization: {
      form: 'NFKC',
      lowercase: true,
      trim: true,
      collapseWhitespace: true,
      replace: [],
    },
    specialTokens: {
      '<|bos|>': 100,
      '<|eot|>': 201,
      '<|sep|>': 202,
    },
    stopTokens: ['<|eot|>'],
    truncation: { maxLength: 16, strategy: 'right' },
  },
};

// Tenant-specific custom special tokens. The same surface `<shared-tag>` is
// intentionally assigned different ids per tenant to demonstrate isolation.
export const TENANT_SPECIAL_TOKENS = {
  acme: {
    '<tenant:acme>': 9001,
    '<shared-tag>': 9101,
  },
  globex: {
    '<tenant:globex>': 9002,
    '<shared-tag>': 9102,
  },
};

export function withTenantSpecials(versionConfig, tenantId, tenantTokens = TENANT_SPECIAL_TOKENS[tenantId]) {
  return {
    ...versionConfig,
    specialTokens: { ...versionConfig.specialTokens, ...(tenantTokens ?? {}) },
  };
}
