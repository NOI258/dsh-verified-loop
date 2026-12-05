# DESIGN — dsh-verified-loop

本文记录插件的设计依据：调查了什么、依据了哪些真实源码、为什么这样接、状态机怎么运行、哪些风险已知。所有 API 结论都来自本机安装的 DeepSeek Harness（`@deepseek-ai/dsh@0.2.2-rc.1`）包源码，不是凭记忆写的。

---

## 1. 调查范围与方法

环境事实（2026-12-05 实测）：

| 项目 | 实际情况 |
|---|---|
| 工作目录 | `/root/workspace`，不是 git 仓库 |
| DSH | `/opt/dsh` 是安装目录（不是源码 checkout） |
| DSH 版本 | `@deepseek-ai/dsh@0.2.2-rc.1` |
| 官方包位置 | `/opt/dsh/node_modules/@deepseek-ai/`，共 331 个包 |
| Node / npm / pnpm | v24.22.1 / 11.19.1 / 11.28.5 |
| TypeScript | 未全局安装；项目内安装 `typescript@^5.9.3` |

调查方法：逐个读取官方包的 `package.json`、`lib/*.js` 与 `lib/types/*.d.ts`，用 `grep` 定位事件注册与调用点，并对照官方插件 `dsh-repeat-tool-reminder` 与 `dsh-workspace-changes` 的真实用法。凡是源码里没有的能力，本设计不假设它存在。

重点调查对象：`dsh-agent-loop`、`dsh-session`、`dsh-tools`（工具执行流水线）、`dsh-repeat-tool-reminder`、`dsh-workspace-changes`、Cordis 插件加载机制。仓库中不存在 `dsh-tool-call-timeout-policy` 包；超时策略由工具执行器与各工具自身实现，本插件因此在自己的验证执行器里实现超时与取消。

---

## 2. 官方插件模型

Cordis 插件的最小约定（源码确认）：

```js
// dsh-repeat-tool-reminder/lib/index.js 末尾
export { Config, apply, name }

// dsh-workspace-changes/lib/index.js
const name = "workspace-changes"
const inject = ["subprocess", "fs"]
```

- `export const name`：Loader 身份。
- `export const inject`：声明依赖的 Cordis 服务；插件在服务就绪后才 `apply`。
- `export const Config`：`@deepseek-ai/schemastery` schema，Loader 负责校验与默认值。
- `export function apply(ctx, config)`：安装监听器与工具，`ctx.on()` 注册的监听器随插件卸载自动清理。
- `package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，其内容向 composition 插入条目：

```yaml
- insert:
    - id: dsh-verified-loop
      name: 'dsh-verified-loop'
```

插件需要 `tools` 服务来注册工具，因此声明 `inject = ['tools']`。不依赖 `fs` / `subprocess` 服务：文件与进程操作直接走 Node 标准库，避免和官方沙箱服务的生命周期耦合（见“兼容性风险”）。

工具注册 API（`dsh-superagent-mini` 的实际用法，官方 `ctx.tools.register`）：

```js
ctx.tools.register({
  name: 'verified_task_start',
  description: '...',
  parameters: { type: 'object', properties: { ... }, required: [...], additionalProperties: false },
  output: {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  },
  execute: async (args, context) => { ... },
})
```

`execute` 的第二个参数是执行对象（`dsh-tools/lib/pipeline.js:511`：`tool.execute(exec.arguments, exec)`），可用于读取调用方 agent 与 session。

---

## 3. 可用接入点（源码确认）

| 事件 | 调度方式 | 参数 | 返回值 | 插件用途 |
|---|---|---|---|---|
| `tools/pre-execute` | waterfall（`pipeline.js:422`） | `(exec, next)` | `{kind:'allow'}` / `deny` / `ask` / `cancel` | 在写入发生前捕获文件 before 内容；不拦截调用 |
| `tools/post-execute` | waterfall（`pipeline.js:714`） | `(exec, result, next)` | `{kind:'accept'}` / `block`，可带 `additionalContexts` | 记录已完成的编辑；投递一次性提醒 |
| `agent/pre-step` | waterfall（`dsh-agent-loop/lib/index.js:738`） | `({messages, turn, step, signal, modelSelection}, next)` | `{kind:'enter'|'reject', messages}` | 本版本未使用 |
| `agent/turn-stopping` | serial（`dsh-agent-loop/lib/index.js:849`） | `({turn, signal})` | 无（只观察，不能否决） | 在回合结束时检查未验证状态并安排提醒 |
| `session/event` | 同步事件 | `(session, event)` | 无 | 官方包用它观察 `turn/start`、`turn/end`、`tool/result`；本插件状态自身持久化，不依赖事件流 |

`tools/pre-execute` 的 `exec` 字段（`pipeline.js` 的 `createExecution`）：`token`、`callId`、`rootCallId`、`name`、`arguments`（深冻结）、`signal`、可选的 `agent`、`toolSet`、`parent`、`schema`。`exec.agent.session` 暴露 `id` 与 `header`（含 `cwd`、`origin`、`delegationDepth`）。

**关键限制（事实）**：`agent/turn-stopping` 是 serial 通知，返回值没有消费方，所以无法从该事件阻止回合结束。插件因此把“回合结束前检查”实现为：检查并持久化待投递提醒，然后在下一个工具结果里通过 `additionalContexts` 投递一次。这是软约束，不阻塞；文档与 CHANGELOG 都明确这一点，不假装它是强制门禁。

---

## 4. 访问 Agent、Session 与工具结果

- **当前 Agent**：工具执行对象的 `exec.agent`；hook 里的 `exec.agent`。
- **当前 Session**：`exec.agent.session.id` / `session.header.cwd`。
- **工具执行结果**：`tools/post-execute` 的 `result`（含 `isError`）；完整工具结果由流水线在 hook 之后落盘，插件只使用自己需要的字段，不缓存大对象。
- **取消信号**：`exec.signal`（工具调用）与 `agent/pre-step` / `agent/turn-stopping` 参数里的 `signal`。验证执行器接受 `AbortSignal` 并 kill 整个进程组。
- **会话隔离**：`session.id` 作为 active task 指针的键，存 `sessions/<id>.json`；不同 session 不共享任务状态。

---

## 5. 持久化

官方 Session 持久化（`dsh-session-persistence-jsonl`、`dsh-session-projection`）保存的是对话事件流，语义是“会话恢复”，不是“工程任务状态”。任务状态需要跨会话、跨进程、可被工具查询、可迁移，因此插件实现自己的存储，但遵守与官方一致的工程约束：

- 每个任务一个 JSON 文件：`<stateDir>/tasks/<id>.json`，避免每次工具调用重写一个大历史文件。
- 原子替换：同目录临时文件 → `fsync` → `rename`；写完 `chmod 600`。
- 跨进程锁：`locks/<id>.lock` 用 `O_EXCL` 创建，带 pid 与时间戳；超过 15 秒视为遗留锁，等待上限 5 秒。
- 损坏安全失败：JSON 解析失败、字段缺失、状态未知、`schemaVersion` 高于当前版本时拒绝加载，**不删除、不覆盖**原文件。
- 任务恢复时检查真实工作区：git HEAD 是否变化、工作区文件数是否变化、`running` 进程是否仍存活。
- Schema 迁移：`SCHEMA_VERSION` + `normalizeTask()` 补齐旧版本缺失字段；未来版本必须显式迁移。

默认状态目录：`$DSH_VERIFIED_LOOP_DIR` → 配置 `stateDir` → `$DSH_PROFILE_DIR/verified-loop` → `~/.dsh/verified-loop`。

---

## 6. 状态机

```
IDLE → READING → EDITING → VERIFYING → ANALYZING → RETRYING → EDITING
                     │           │           │
                     │           │           ├→ RECOVERING → ROLLED_BACK / NEEDS_USER
                     │           │           └→ FAILED / NEEDS_USER
                     │           └→ AUDITING → COMPLETED / PARTIALLY_VERIFIED
                     └→ FAILED / NEEDS_USER
```

合法转换在 `src/types.ts` 的 `ALLOWED_TRANSITIONS` 里声明一次，`assertTransition()` 是唯一执行点；非法转换抛 `IllegalTaskTransitionError`，不做“自动纠正”。允许审计失败后回到 `EDITING`（发现未验证修改时是正常路径），终态不可原地复活，新工作必须新任务。

完成判定（`src/completion-gate.ts`）只有 `COMPLETED` / `PARTIALLY_VERIFIED` / `REJECTED` 三种结论，条件全部来自证据：

1. 有任务目标；
2. 每个 required 命令在最后一次编辑之后至少成功运行过一次，且最后一次运行成功；
3. 存在真实验证记录（退出码、完整输出、耗时）；
4. 最终审计已运行且不早于最后一次编辑，没有 blocking issue；
5. 没有 `OPEN` / `RETRIED` 的失败记录；
6. 没有仍在运行的验证。

没有配置任何验证命令时，最高结论是 `PARTIALLY_VERIFIED`——这是有意的“不伪造通过”。

---

## 7. 模块职责

| 文件 | 职责 |
|---|---|
| `src/index.ts` | Cordis 入口：Config、apply、hooks、工具注册 |
| `src/controller.ts` | 任务生命周期唯一所有者：状态转换、验证、决策、审计、回滚、完成 |
| `src/verifier.ts` | 验证执行器：真实子进程、超时、取消、输出捕获、运行去重 |
| `src/failure-classifier.ts` | 结构化失败分类与错误指纹 |
| `src/recovery-manager.ts` | 重试预算与恢复决策 |
| `src/diff-auditor.ts` | 只读 diff 审计 |
| `src/completion-gate.ts` | 完成门禁 |
| `src/state-store.ts` | 持久化：原子写、锁、schema、损坏处理、session 指针 |
| `src/git.ts` | 只读 git 查询（status/rev-parse/diff）与依赖文件清单 |
| `src/project-config.ts` | `.dsh-verified-loop.json` 校验与读取 |
| `src/tools.ts` | 七个模型可见工具 |
| `src/types.ts` | 类型、状态机、限额、常量 |
| `src/util.ts` | id、hash、截断、原子写辅助 |

---

## 8. 文件结构

```
dsh-verified-loop/
├── src/                    # TypeScript 源码（12 个模块）
├── lib/                    # 构建产物（tsc 输出，发布时包含）
├── test/
│   ├── helpers.mjs
│   ├── unit/               # 分类器、状态机、状态存储、恢复、完成门、验证器
│   └── integration/        # 真实子进程 + 临时 git 仓库 + 模拟 Cordis 上下文
├── examples/checkout-flow/ # 可运行示例（npm run example）
├── scripts/lint.mjs        # 发布前检查（入口、导入、密钥、调试残留、.only）
├── cordis.patch.yml
├── package.json
├── tsconfig.json
├── DESIGN.md / README.md / README.zh-CN.md / README.en.md
├── CHANGELOG.md / TODO.md / LICENSE / .gitignore
```

---

## 9. 安全策略

- **不删除用户文件**：回滚不删除任务期间新创建的文件，只报告 `needsUser`。
- **不覆盖用户未提交修改**：任务开始时记录基线（HEAD、dirty 文件、hash）；回滚只写回“插件亲自记录过、且当前内容仍等于记录时 hash”的文件。任何外部改动都会让该文件被跳过。
- **不使用破坏性 git 命令**：只执行 `git status`、`git rev-parse`、`git diff`；从不 `checkout`、`reset --hard`、`clean`、`commit`、`push`。
- **路径约束**：所有记录与回滚路径必须位于任务 `cwd` 内。
- **无密钥**：插件不读取 `.env`，不写任何凭据；lint 会扫描疑似密钥。
- **预算约束**：每类失败默认 3 次以内；超时类别 2 次；环境/配置类 0–1 次；同一错误签名在无实质修改时直接停止。

---

## 10. 兼容性风险与共存

| 风险 | 评估 | 处理 |
|---|---|---|
| 与 `repeat-tool-reminder` 冲突 | 两者都通过 `tools/post-execute` 的 `additionalContexts` 注入提醒，均为 waterfall 的“追加”而非替换 | 本插件先 `await next()`，再 prepend 自己的上下文；测试模拟了第二个 guard，两者可同时出现 |
| 与 `workspace-changes` 冲突 | 它也用 `tools/pre-execute`/`post-execute` 与 `fs/*-intent`，职责是记录变更 | 只读观察，不修改其文件；本插件不注册 `fs/*` |
| 与超时策略冲突 | 官方没有独立的 timeout-policy 包；工具执行器负责调度 | 验证执行器独立处理超时，kill 进程组并检查存活；不依赖外部策略 |
| 工具名假设 | `write` / `edit` 的 `file_path` 参数来自 `dsh-tool-fs` 源码 | 只自动跟踪这两个工具；其他工具通过 `verified_task_edit` 手动补记录 |
| Cordis 版本 | `peerDependencies` 限定 `~4.1.0`，与安装环境一致 | 版本不匹配时安装即失败，不静默运行 |
| Node 版本 | 使用 `node:test`、`AbortController`、`fs.promises`、`process.kill(pid, 0)` | `engines.node >= 22` |
| 跨平台 | 进程组 kill 在 Windows 退化为 `child.kill()` | 文档标注；Windows 上超时后进程存活检测仍可用 |
| 权限 | 插件本身不申请 `sandbox_permissions` | 与宿主文件策略一致，不越权 |

---

## 11. 测试计划（对应需求 16 项）

| # | 需求用例 | 测试位置 |
|---|---|---|
| 1 | 验证命令成功 | `test/unit/verifier.test.mjs`、`test/integration/controller.test.mjs` |
| 2 | 编译失败 | `test/unit/failure-classifier.test.mjs`、controller 集成 |
| 3 | 测试断言失败 | 分类器：`node-test-failure` / 断言输出 |
| 4 | 命令超时 | `verifier.test.mjs`（真实慢进程 + 300ms 超时） |
| 5 | 命令不存在 | 分类器 `exit-127` / `spawn-enoent`；verifier 真实退出码 |
| 6 | 环境错误 | 分类器 `ENOSPC` / `EACCES` |
| 7 | 重试预算耗尽 | `recovery-manager.test.mjs`、controller 集成 |
| 8 | 状态文件恢复 | `state-store.test.mjs`、controller `restoreTask` |
| 9 | 状态文件损坏 | `state-store.test.mjs`（不改写损坏文件）、controller 抛 `StateCorruptedError` |
| 10 | Git diff 意外修改 | controller 集成（未记录文件 → blocking） |
| 11 | 未验证任务尝试完成 | `completion-gate.test.mjs`、controller `complete` → REJECTED |
| 12 | 用户原有未提交修改受保护 | controller 集成（baseline dirty + rollback 保留用户版本） |
| 13 | 同一个任务重复执行 | `TaskAlreadyExistsError`；相同验证并发 → `VerificationInFlightError` |
| 14 | 多个任务状态隔离 | 状态存储与 controller 多任务测试、插件双 session 测试 |
| 15 | Agent 中断后恢复 | 新 controller 实例 + `restoreTask`；插件重启后 `action=resume` |
| 16 | 原进程未退出时防重复执行 | `running` 持久化 + `isProcessAlive(pid)`；插件级测试 |

集成层面使用**模拟 Cordis 上下文**：记录 `ctx.tools.register` 与 `ctx.on`，按 waterfall 语义手动驱动。另外用真实的 `@deepseek-ai/cordis` `Context` 实际加载过一次插件：`ctx.provide('tools', ...)` 后 `ctx.plugin(plugin, config)`，确认 7 个工具与 3 个 hook 均完成注册。真实 LLM 调用与 DSH profile Loader 安装未接入（无凭据、且不修改用户 profile），这一限制在 README 与最终报告中明确标注。

---

## 12. 已知限制与后续

1. 提醒是建议性的，不能阻止回合结束（harness 无该能力）。
2. 输出捕获有上限（默认 1 MiB/流）；超限内容写入 artifact 文件，状态里只存前 16 KiB。
3. 自动编辑跟踪只覆盖 `write` / `edit`；`apply_patch` 需要手动记录，而手动记录没有 before 镜像，不可回滚。
4. 未做真实 LLM 端到端测试；hook 与工具行为由模拟上下文 + 真实进程覆盖。
5. 不是沙箱：验证命令以当前进程权限运行，用户必须只配置可信命令。
6. 跨进程锁的遗留判定基于时间戳，极端情况下可能误判（与官方 `dsh-superagent-mini` 同样的取舍）。
