# inference-tokenizer-cache-validator

Tokenizer 缓存校验工具：针对“tokenizer 升级了特殊 token 与 normalization 规则，但缓存键仍只按模型名生成，导致新请求复用旧 token 序列（上下文长度、停止符错误、跨租户自定义 token 串扰）”这一类事故，逐条验证缓存命中是否有效，输出错误 token、缓存污染清单和清理范围。

运行环境：Node.js `v24.16.0`（无第三方依赖、无网络请求）。

> **重要：本仓库不调用任何真实 tokenizer。** `src/tokenizer.js` 是一个确定性的 mock tokenizer，用固定流水线模拟 normalization（Unicode 归一化、字面替换、大小写折叠、空白折叠、trim）、最长匹配特殊 token、词/标点切分和截断；普通 token id 由 FNV-1a 哈希映射到保留区间。这样缓存键与比对结果完全可复现，适合做缓存逻辑的回归验证。接入真实系统时，只需用真实 tokenizer 适配器替换 `encodeTokens`，保持返回结构不变。

## 快速开始

```bash
node -v                      # v24.16.0
node --test                  # 运行全部测试（23 个用例）

# 校验内置 8 条场景输入，输出中文文本报告
node src/cli.js examples/cache-hits.json

# 输出 JSON 报告（含每个错误位点、污染分组、清理范围）
node src/cli.js examples/cache-hits.json --json

# CI 模式：存在无效命中时退出码为 1
node src/cli.js examples/cache-hits.json --strict

# 端到端演示：旧键写入 -> 升级 -> 脏命中 -> 清理 -> 指纹键重建复验
node src/cli.js --demo

# 重新生成 examples/cache-hits.json（缓存快照由 mock tokenizer 计算）
node examples/build-fixture.mjs
```

也可以使用 `npm test`（等价于 `node --test`）、`npm run demo`、`npm run check`、`npm run fixture`。

## 输入契约

CLI 接受一个 JSON 文件，内容为记录数组，或 `{ "records": [...] }`。每条记录描述一次缓存命中事件：

| 字段 | 必需 | 说明 |
| --- | --- | --- |
| `id` | 否 | 记录标识，缺省按序号生成 |
| `tenantId` | 否 | 租户，缺省 `default`；多租户隔离维度 |
| `tokenizerVersion` | 是 | 当前请求使用的 tokenizer 版本，如 `2.0.0` |
| `model` | 是 | 模型名（事故中被错误地当作唯一缓存键） |
| `text` | 是 | 原始文本 |
| `normalization` | 是 | `{ form: 'NFC'|'NFD'|'NFKC'|'NFKD'|'none', lowercase, trim, collapseWhitespace, replace: [[from,to]] }`；流水线顺序固定为 Unicode 归一化 → 字面替换 → 小写化 → 空白折叠 → trim |
| `specialTokens` | 是 | 特殊 token 映射 `{ '<|eot|>': 201 }`，或数组 `[{ token, id }]`（数组形式可表达重复键冲突） |
| `stopTokens` | 否 | 停止符 surface 字符串数组，如 `['<|eot|>']`；缺省时按 `eot/eos/stop/endoftext` 模式推断 |
| `truncation` | 否 | `{ maxLength: 16, strategy: 'right'|'left' }`；`maxLength` 为 `null` 表示不截断 |
| `cacheKey` | 是 | 本次命中实际使用的缓存键（事故中为 `model:demo-llm` 这类模型名键，或旧指纹键） |
| `cached` | 是 | 缓存结果：`{ tokenIds, tokens, length, truncated, originalLength?, stopTokenIds?, stopTokenPositions?, tokenizerVersion?, tenantId? }` |

示例见 `examples/cache-hits.json`，覆盖：tokenizer 升级（normalization + 特殊 id + 截断变化）、截断丢失停止符、租户自定义 token 被拆分、同一 surface 跨租户不同 id、合法指纹命中、旧指纹键、特殊 token 重复冲突、normalization 导致特殊 token 碰撞。

## 校验逻辑

对每条命中，校验器用记录中的当前配置重新编码文本，计算“应当使用”的指纹键，并与缓存结果逐位置比对：

1. **特殊 token 冲突检测**：同一 surface 映射多个 id、同一 id 映射多个 surface、不同特殊 token 经 normalization 后碰撞（如 `lowercase` 下 `<|EOT|>` 与 `<|eot|>`）。
2. **缓存键归类**：与期望指纹一致 → `fingerprint`；等于 `model:<model>` / 裸模型名 / `legacy:model:<model>` → `legacy-model`（根因）；`tokcache:v1:` 前缀但摘要不一致 → `stale-fingerprint`；其余 → `unknown`。
3. **序列比对**：按位置比较 `tokenIds` 与 surface，产出 `wrongTokens`（`id-mismatch` / `token-text-mismatch` / `missing-in-cached` / `extra-in-cached`）。
4. **上下文长度**：比较缓存长度与期望长度，不一致报 `CONTEXT_LENGTH_MISMATCH`。
5. **停止符**：比较停止符 id、位置，以及截断后停止符是否被丢弃（`STOP_TOKEN_ID_MISMATCH` / `STOP_TOKEN_MISSING` / `STOP_TOKEN_POSITION_MISMATCH` / `STOP_TOKEN_OUTSIDE_TRUNCATION`）。
6. **截断漂移**：`maxLength`/策略变化或缓存 `truncated` 标记与实际序列不符时报 `TRUNCATION_DRIFT`。
7. **跨租户泄漏**：`cached.tenantId` 与请求 `tenantId` 不一致时报 `CROSS_TENANT_CACHE_ENTRY`；同一缓存键聚合出多个租户时标记 `crossTenant`。

每条命中给出两个布尔值和一个判定：

- `valid`：缓存返回的 token 序列对**当前请求配置**是否正确（值正确且无配置冲突）。
- `cacheEntryValid`：在 `valid` 基础上，缓存键也必须是正确的指纹键。
- `verdict`：`VALID`（完全合规）、`STALE_VALUE`（值过期）、`SPECIAL_CONFLICT`（配置冲突）、`VALID_BUT_UNSAFE_KEY`（值碰巧正确但键仍是模型名旧键，需整改）。

## 报告输出

文本报告（`node src/cli.js`）与 JSON 报告（`--json`）包含三部分：

- `hits[]`：逐条判定、原因码、期望/缓存序列、`comparison.wrongTokens[]`（错误 token 的位置、类型、缓存值与期望值）、停止符与截断比对。
- `pollution[]`：按实际 `cacheKey` 聚合的污染清单，含状态（`polluted` / `unsafe-legacy-key`）、关联记录、模型、租户、请求版本与缓存条目版本、错误位点总数、故障代码、跨租户证据。
- `cleanupScope`：
  - `evictExactKeys`：必须精确删除的键（所有无效/冲突命中键 + 旧模型名键 + 过期指纹键）；
  - `evictKeyPrefixes`：需整体清空的命名空间，当前为 `model:`（legacy 模型名键空间）；
  - `byModel` / `byTenant` / `byCachedTokenizerVersion`：按模型、租户、缓存条目 tokenizer 版本的定向清理范围；
  - `retainKeys`：验证通过、可保留的指纹键；
  - `steps`：清理与重建顺序。

内置 fixture 的预期汇总：8 条命中 → 1 条 `VALID`（r05）、5 条 `STALE_VALUE`（r01–r04、r06）、2 条 `SPECIAL_CONFLICT`（r07–r08）；4 个污染键、24 个错误 token 位点；清理 4 个精确键并清空 `model:` 前缀。

## 正确的缓存键

事故中的键只有 `model`。正确键由 `src/cache-key.js` 的 `computeExpectedCacheKey` 生成，载荷经稳定规范化（对象键排序）后做 SHA-256：

```
tokcache:v1:<model>:<tenantId>:<sha256(canonical payload) 前 20 位>
```

指纹载荷维度：`schema`、`tokenizerVersion`、`model`、`tenantId`、`text`、`normalization`、`specialTokens`（排序后的规范形式）、`stopTokens`、`truncation`。任一维度变化都会产生新键；版本升级、租户自定义 token、normalization/截断规则切换因此天然隔离，旧键不会被新请求命中（可按 TTL 或版本前缀回收）。

## 测试覆盖

`node --test` 共 23 个用例，全部通过：

- `test/tokenizer.test.js`：normalization 流水线与顺序、特殊 token 最长匹配与 id、id 确定性与配置敏感性、左右截断与停止符丢失、三类特殊 token 冲突、租户自定义 token。
- `test/cache-key.test.js`：指纹稳定性、各维度变化导致键变化、special token 顺序无关、键分类。
- `test/verifier.test.js`：tokenizer 升级脏命中（错误 token + 停止符 id）、合法指纹命中、截断漂移、多租户同 surface 不同 id 与跨租户聚合/清理范围、特殊 token 冲突、过期指纹键、`examples/cache-hits.json` 端到端汇总断言。
- `test/lifecycle.test.js`：升级 → 脏命中 → 前缀清理 → 指纹重建复验的完整生命周期。
- `test/cli.test.js`：CLI JSON/文本输出、`--strict` 退出码、`--demo` 严格模式、默认读取 fixture。

## 目录结构

```
src/
  tokenizer.js   # 确定性 mock tokenizer + normalization + 冲突检测
  cache-key.js   # 规范哈希指纹键 + 旧键分类
  cache.js       # 可切换 legacy/fingerprint 策略的内存缓存
  verifier.js    # verifyHit / verifyRecords：判定、污染聚合、清理范围
  report.js      # 中文文本报告格式化
  lifecycle.js   # 升级事故端到端演示
  presets.js     # 1.0.0 / 2.0.0 版本配置与租户自定义 token
  cli.js         # 命令行入口
examples/
  cache-hits.json        # 8 条场景输入（生成物，可直接喂给 CLI）
  build-fixture.mjs      # fixture 生成器
test/                    # node:test 用例（23 个）
```

## 接入真实系统的建议

- 用真实 tokenizer（如 Hugging Face `tokenizers`）包装成 `encodeTokens(request)` 同构返回 `{ tokenIds, tokens, length, truncated, stopTokenPositions, ... }`，替换 mock 即可复用全部校验与报告逻辑。
- 缓存键必须包含上述全部指纹维度；禁止 `model` 单维键，多租户必须带 `tenantId` 与租户自定义 special token 集合哈希。
- tokenizer 版本或配置变更时，先跑 `verifyRecords` 对线上缓存采样做校验，再按 `cleanupScope` 精确/前缀清理，最后以 `--strict` 复验。
- 特殊 token 配置在加载时执行冲突检测（重复 surface/id、归一化碰撞），冲突配置拒绝上线。
