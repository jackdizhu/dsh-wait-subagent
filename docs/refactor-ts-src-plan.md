# dsh-wait-subagent TS 源码构建改造方案

> 状态：**待确认**（确认后执行）
> 范围：仅本仓库源码仓库，不触碰任何安装副本 / symlink 目标

## 0. 现状盘点（已核实）

- 现有源码：`lib/` 下 13 个手写 ESM `.js`（index / config / activity / summaries / tools×6 / delegate×2 / guard×1，约 2000 行），`package.json` 的 `main`/`exports` 直接指向 `./lib/index.js`，无构建步骤。
- `src/`、`tests/`、`.agent-presets/` 已建空目录（本轮改造目标位置）。
- 测试：`scripts/verify.mjs`（自研 harness，119 项检查）+ `scripts/test-write-scope.mjs`。
- model-facing 文本目前硬编码在代码里：
  - `lib/guard/turn-close.js` → `GUARD_TEXT`（回合收尾守卫纠正语）
  - `lib/tools/*.js` → 五个工具 + dispatch 工具的 description
- 全仓库当前无本机绝对路径（已 grep 核实），需保持并加防回归检查。

## 1. 目标结构（改造后）

```
dsh-wait-subagent/
├── src/                      # TS 源码（唯一手写源）
│   ├── index.ts
│   ├── config.ts
│   ├── activity.ts
│   ├── summaries.ts
│   ├── tools/                # wait-one / status / wait-some / wait-every / send / dispatch
│   ├── delegate/             # dispatch / write-scope
│   ├── guard/                # turn-close
│   └── types.ts              # 宿主 ctx / agent / tools 的宽松接口建模
├── lib/                      # tsc 构建产物（ESM，多文件，不 bundle）——保持 main/exports 不变
├── tests/                    # 测试用例（对构建产物 lib/ 运行）
│   ├── verify.mjs            # 由 scripts/verify.mjs 迁移，改为跑 lib/ + 新增检查
│   └── write-scope.test.mjs  # 由 scripts/test-write-scope.mjs 迁移
├── .agent-presets/           # 核心系统提示词 + 核心 rules（仅插件自身相关的最小集）
│   ├── guard-turn-close.md   # 回合收尾守卫纠正语（原 GUARD_TEXT）
│   └── dispatch-rules.md     # 派发核心 rules（并发满槽拒绝、prompt 自包含、steer/followup 语义）
├── scripts/
│   └── build.mjs             # 构建入口（thin wrapper：tsc + 产物存在性校验）
└── package.json              # scripts 增加 build/test；files 增加 .agent-presets
```

## 2. 关键设计决策

### 2.1 TS 构建：`tsc` 直转译，不 bundle

- 选 `tsc`（`typescript` 仅 devDependency），`module: NodeNext`、`target: ES2023`、`strict: true`、`outDir: lib`。
- **多文件输出、不打包**：现有 `verify.mjs` 有 per-file 行数断言与目录级检查，bundle 成单文件会破坏这些检查；多文件也让构建产物可 diff、可读。
- `lib/` 定位变为**构建产物**：仍列入 `files` 并**提交进 git**——保证其他机器 clone 后不构建也能被宿主 symlink 直接加载（与现行加载方式零差异）。
- 宿主侧无需任何动作：`profiles/desktop` 的 `link:` 依赖与 `main/exports` 路径完全不变，改完重启 DSH 桌面端即可。

### 2.2 类型策略：自建模，不强依赖官方类型

- 宿主 peer deps（`@deepseek-ai/dsh-tools` / `dsh-llm`）的 TS 类型可用性未知，不赌。在 `src/types.ts` 用宽松接口建模 `ctx` / `agent` / `tool definition` / 事件 payload（与现有 feature-detect 风格一致，未知字段走可选 + 运行时探测）。
- `dsh-llm` 的 `createUserMessage` 等命名导入用局部声明兜底，缺类型也能编译。

### 2.3 核心提示词 / rules 外置到 `.agent-presets/`（仅核心，不含全量规则）

- 外置范围 = **插件自身向模型注入的两类文本**，只收核心、不复制宿主全局规则：
  1. `guard-turn-close.md` — 回合收尾守卫纠正语（原 `GUARD_TEXT`）；
  2. `dispatch-rules.md` — 派发行为核心 rules（并发上限满槽 REJECT 不排队、任务 prompt 必须自包含、send 的 steer/followup/不可复活语义）。
- 五个 wait/send 工具的 description 属于工具定义本体，**保留在代码内**（它们随 `tools.register` 走，外置反而增加加载失败面）。
- **加载方式（防本机路径）**：运行时用 `import.meta.url` 相对定位 `.agent-presets/*.md`（`new URL("../../.agent-presets/guard-turn-close.md", import.meta.url)`），任何机器、任何安装方式（npm / link / git clone）路径都成立；**绝不出现 `C:\...`、`/c/...` 等本机绝对路径**。
- **加载失败回退**：文件缺失/不可读时回退到代码内内置文本（与现文本一致），并 `logger.warn`——保证守卫与派发永不因外置文件丢失而失效。
- `.agent-presets/` 加入 `package.json` 的 `files`，随 npm 包发布。

### 2.4 测试迁移到 `tests/`

- `scripts/verify.mjs` → `tests/verify.mjs`：保留自研 harness（119 项断言），调整：
  - 静态扫描目标从 `lib/*.js 手写源` 改为 `src/**/*.ts` + 构建产物 `lib/**/*.js` 双向扫描（工具名、守卫 waterfall `next()` 防回归断言等关键项两边都查）；
  - **新增防回归断言**：全仓库源码/配置中禁止出现本机绝对路径模式（盘符 `X:\`、`/c/global-user-data`、用户名片段）；
  - **新增断言**：`.agent-presets/*.md` 存在且可被加载器读到、内容非空。
- `scripts/test-write-scope.mjs` → `tests/write-scope.test.mjs`。
- package.json scripts：
  - `"build": "tsc -p tsconfig.json"`
  - `"test": "node tests/verify.mjs && node tests/write-scope.test.mjs"`
  - `"verify"` 保留为 `npm run build && npm run test` 兼容入口。
- 测试运行对象是构建后的 `lib/`（Node 22 直接跑 TS 尚不稳定，不引入 loader）。

### 2.5 验收门禁（执行完成标准）

1. `npm run build` 干净产出 `lib/`，无 TS 错误；
2. `npm run test`（新 verify + write-scope）全绿，覆盖不低于现有 119 项；
3. 行为零变化：5+1 工具语义、守卫 waterfall `next()`、配置校验报错文案均不变；
4. 全仓库 grep 无本机绝对路径、无全量规则复制；
5. 构建产物与 `.agent-presets` 已入 git，本地 commit（**不 push**，push 由你手动执行）。

## 3. 执行步骤（确认后按序执行）

| # | 步骤 | 产出 |
|---|------|------|
| 1 | 迁移 `lib/*.js` → `src/*.ts`（13 个文件逐个转译 + types.ts） | src/ 全量 TS 源 |
| 2 | 加 `tsconfig.json` + devDependency `typescript`，`npm run build` 出 lib/ | 构建链路 |
| 3 | 写 `.agent-presets/guard-turn-close.md`、`dispatch-rules.md` + 运行时加载器（相对路径 + 回退） | 外置提示词 |
| 4 | 迁移并增强测试到 `tests/`，加绝对路径/外置文件防回归断言 | tests/ |
| 5 | 更新 `package.json`（scripts / files）、README 构建说明 | 配置收尾 |
| 6 | 全量验证 → 本地 git commit | 交付 |

## 4. 风险与边界

- **不改动**任何安装副本（`profiles/desktop/node_modules/...`、`defect02-scratch-sim/node_modules/...`），只改源码仓库；生效方式仍是重启 DSH 桌面端。
- `guard/turn-close.js` 的 waterfall 修复（2026-11-12）会在 TS 迁移中原样保留，`verify` 中对应防回归断言不动。
- 版本号：本次为结构性改造（无行为变化），建议顺手 `1.4.0 → 1.5.0`，如不需要可保持 1.4.0。
