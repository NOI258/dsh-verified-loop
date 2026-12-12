# dsh-verified-loop

> 给 DeepSeek Harness 编码 Agent 的工程验证闭环：**做一步、验一步、能回退**。

`dsh-verified-loop` 是一个 Cordis 插件，不是提示词模板。它把“修改 → 验证 → 分类 → 有限重试/停止/回退 → 审计 → 完成判定”做成可执行的状态机：

- 验证结果是**真实子进程**的退出码与完整原始输出，不是模型说“通过了”；
- 每次修改都记录 before 镜像，能安全回退，同时保护用户原有的未提交修改；
- 失败按 8 类结构化分类，带规则 id 与原始证据行；
- 每类失败有持久化预算；相同错误没有新证据时直接停止，不循环；
- 完成状态必须通过审计与完成门禁，没有验证证据只能 `PARTIALLY_VERIFIED`。

---

## 它解决什么问题

让 Agent 写代码的常见失败模式不是“不会写”，而是：

1. 改完直接说“完成了”，没有跑验证；
2. 跑了一次失败，改两行又跑，反复同一个错误；
3. 报错只说“测试失败”，原始 stderr 丢了；
4. 中途断开，恢复后不知道自己做到哪；
5. Agent 回退时把用户没提交的改动一起清了。

这个插件逐条对应：真实验证记录、持久化重试预算、原始输出保真、磁盘状态恢复、受控回滚。

## 功能

| 能力 | 实现 |
|---|---|
| 任务状态机 | `IDLE → READING → EDITING → VERIFYING → ANALYZING → RETRYING/RECOVERING → AUDITING → COMPLETED/PARTIALLY_VERIFIED/FAILED/NEEDS_USER/ROLLED_BACK`；非法转换被拒绝 |
| 验证执行 | Shell 命令（`npm test`、`npm run build`、`tsc --noEmit`、`cargo check` 或项目自定义脚本）；完整 stdout/stderr、退出码、耗时、超时、取消状态；超时/取消后 **5 秒硬截止**结算，不会因残留子进程挂住 |
| 失败分类 | `COMPILE_ERROR` / `ASSERTION_FAILURE` / `TIMEOUT` / `ENVIRONMENT_ERROR` / `COMMAND_NOT_FOUND` / `PERMISSION_ERROR` / `DEPENDENCY_ERROR` / `UNKNOWN_ERROR` |
| 重试控制 | 每类预算持久化，默认 3 次以内；超时 2 次；环境/权限/配置类 0–1 次；相同指纹且无修改 → 停止 |
| 持久化 | 每任务独立状态文件、原子写、跨进程锁、schema 版本、损坏安全失败 |
| 恢复 | 新进程读取磁盘状态；检查 git HEAD、工作区与 `running` 进程；`action=resume` |
| 审计 | 未记录的文件变更、未验证的修改、依赖/锁文件变更、未处理失败 |
| 回退 | 只回退插件记录过且内容未被外部改动的文件；不删除文件；不用 `git reset/checkout/clean` |
| 完成判定 | required 命令最后一次成功、审计新鲜且干净、无未处理失败、工作区一致 |
| 提醒 | 回合结束时若有未验证修改，在下一个工具结果里注入一次建议（不阻塞回合） |

## 架构

```
Cordis Plugin (src/index.ts)
├── tools/pre-execute    → 捕获 write/edit 的 before 镜像
├── tools/post-execute   → 记录编辑；投递一次性提醒
├── agent/turn-stopping  → 检查未验证状态，安排提醒
└── 7 个工具
     ├── verified_task_start / edit / verify / decide / complete / rollback
     └── verified_task (status | resume | audit | output | escalate)

TaskController ── Verifier          （真实子进程）
      │        ├─ FailureClassifier（8 类 + 指纹）
      │        ├─ RecoveryManager  （预算 + 策略）
      │        ├─ DiffAuditor     （只读 git）
      │        └─ CompletionGate  （证据门禁）
      └── StateStore              （原子写 + 锁 + schema）
```

详细设计、源码依据与风险分析见 [DESIGN.md](./DESIGN.md)。

## 安装

要求：Node.js >= 22，DSH `0.2.2-rc.1`（peer 依赖 `@deepseek-ai/cordis ~4.1.0`）。

```bash
# 1. 取得源码并构建
git clone https://github.com/NOI258/dsh-verified-loop dsh-verified-loop
cd dsh-verified-loop
npm install
npm run build          # 产物在 lib/

# 2. 装进某个 profile（dsh plugin 会把参数转发给 pnpm）
dsh plugin --profile web add /absolute/path/to/dsh-verified-loop

# 3. 重启 DSH（或重新加载 profile）
```

仓库推到 GitHub 后也可以直接：

```bash
dsh plugin --profile web add github:NOI258/dsh-verified-loop
```

**验证三步**（三个不同的成功条件，不要拿前一个当前一个）：

1. `plugin_manager` 的 `list_plugins` 中出现 `dsh-verified-loop`，且 `fiberPhase: "active"`；
2. 调用 `verified_task { "action": "status" }`，应返回结构化错误 `no active task for this session`（说明工具已注册）；而不是“unknown tool”；
3. 启动一个任务（见下）并完成一次真实验证。

## 配置

### 插件配置（DSH profile 的 bundle 配置）

| 字段 | 默认值 | 说明 |
|---|---|---|
| `stateDir` | `$DSH_PROFILE_DIR/verified-loop`（兜底 `~/.dsh/verified-loop`） | 任务状态目录 |
| `projectConfigFile` | `.dsh-verified-loop.json` | 项目配置文件（相对任务 cwd） |
| `defaultTimeoutMs` | `120000` | 未指定 timeout 的验证命令默认超时 |
| `maxCaptureBytes` | `1048576` | 每条流捕获上限；超出会明确标注截断 |
| `reminderEnabled` | `true` | 回合结束后的未验证提醒 |

### 项目配置 `.dsh-verified-loop.json`

验证命令必须来自用户或项目配置，插件**不会猜测**项目的测试命令：

```json
{
  "verifyCommands": [
    { "name": "typecheck", "command": "npx tsc --noEmit", "timeoutMs": 120000 },
    { "name": "unit", "command": "npm test", "timeoutMs": 300000 },
    { "name": "build", "command": "npm run build", "timeoutMs": 300000 }
  ],
  "requiredCommands": ["typecheck", "unit", "build"],
  "retryBudget": {
    "COMPILE_ERROR": 3,
    "ASSERTION_FAILURE": 3,
    "TIMEOUT": 2,
    "ENVIRONMENT_ERROR": 1,
    "COMMAND_NOT_FOUND": 0,
    "PERMISSION_ERROR": 0,
    "DEPENDENCY_ERROR": 1,
    "UNKNOWN_ERROR": 1
  }
}
```

也可以把同样的 `verifyCommands` / `requiredCommands` / `retryBudget` 直接传给 `verified_task_start`。配置写坏时启动任务会失败并报出文件与原因，不会静默降级为“没有验证命令”。

## 使用

### 典型流程（模型视角）

```text
verified_task_start {
  goal: "让 npm test 通过",
  verifyCommands: [{ name: "unit", command: "npm test" }],
  requiredCommands: ["unit"]
}
→ taskId，状态 READING，git 基线已记录

（用 write / edit 改代码；插件自动记录修改文件与 before 镜像）

verified_task_verify { commandName: "unit" }
→ 成功：状态 VERIFYING，verificationId
→ 失败：状态 ANALYZING，failureId + 分类 + 证据行 + 原始输出入口

verified_task_decide { failureId: "failure_..." }
→ RETRY / STOP / ROLLBACK / ASK_USER，含剩余预算与规则 id

（按决策修改后再次 verify；若 STOP/ASK_USER 则停止自动修复）

verified_task { action: "audit" }
→ 未记录文件、未验证修改、依赖变更、未处理失败

verified_task_complete {}
→ COMPLETED / PARTIALLY_VERIFIED / REJECTED + 原因
```

### 工具一览

| 工具 | 作用 |
|---|---|
| `verified_task_start` | 开始任务：记录 git 基线、受保护的用户改动、验证命令 |
| `verified_task_edit` | 补记一次手动修改（before 镜像不可得，标记为不可回滚） |
| `verified_task_verify` | 执行一条配置的验证命令；真实退出码 + 完整输出 |
| `verified_task_decide` | 对某个失败给出恢复决策并持久化尝试记录 |
| `verified_task_complete` | 强制新鲜审计后执行完成门禁 |
| `verified_task_rollback` | 安全回退插件记录的文件 |
| `verified_task` | `status` / `resume` / `audit` / `output`（分页读完整原始输出）/ `escalate` |

### 验证结果里要看的字段

`verified_task_verify` 返回的 `verification` 是这次运行的全部证据，判断「跑没跑、成没成」只看它：

| 字段 | 含义 |
|---|---|
| `exitCode` | 子进程真实退出码；进程被信号杀掉时为 `null` |
| `signal` | 终止信号，如 `SIGTERM` / `SIGKILL` |
| `success` | 仅当未超时、未取消、无 spawn 错误且退出码为 0 时为 `true` |
| `timedOut` | 超过 `timeoutMs` 被主动终止 |
| `cancelled` | 调用方通过 AbortSignal 取消 |
| `stillRunning` | 超时/取消后原进程是否仍在；`null` 表示不适用（正常退出） |
| `closeTimedOut` | 5 秒硬截止先于 `close` 事件触发，记录由已采集的证据结算 |
| `stdoutTruncated` / `stderrTruncated` | 超出 `maxCaptureBytes`，完整内容在 artifact 文件里 |

`closeTimedOut=true` 不代表验证通过，只代表这次运行没能干净收尾：拿到的证据照常记录，`success` 一定是 `false`。

### 状态机

```
IDLE → READING → EDITING → VERIFYING → ANALYZING → RETRYING → EDITING
                     │           │           ├→ RECOVERING → ROLLED_BACK / NEEDS_USER
                     │           │           └→ FAILED / NEEDS_USER
                     │           └→ AUDITING → COMPLETED / PARTIALLY_VERIFIED
                     └→ FAILED / NEEDS_USER
```

终态不会原地复活；新工作请开新任务。

## 示例

仓库内有一个可运行示例（临时目录、真实 git、真实子进程）：

```bash
npm run example
```

输出会依次展示：任务开始 → 第一次验证失败 → 恢复决策 `RETRY` → 记录修改 → 第二次验证成功 → diff 审计 → `COMPLETED`。示例源码在 [`examples/checkout-flow/`](./examples/checkout-flow/)。

## 开发

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run lint        # 入口、导入、密钥、console、.only 检查
npm run build       # src/ → lib/
npm test            # 构建后跑全部测试
npm run check       # typecheck + lint + test
```

目录：

```
src/         TypeScript 源码（12 个模块）
test/unit/   分类器、状态机、状态存储、恢复、完成门、验证器
test/integration/ 真实子进程 + 临时 git 仓库 + 模拟 Cordis 上下文
examples/    可运行示例
scripts/     lint
```

## 测试

```bash
npm test
```

当前结果：**81 个测试全部通过**（单元 + 集成），覆盖需求中的 16 个场景，包括编译失败、断言失败、超时、命令不存在、环境错误、预算耗尽、状态损坏、意外文件修改、未验证完成、用户修改保护、任务重复、多任务隔离、中断恢复、原进程未退出防重复、超时后孙进程持有管道仍能返回。测试全部使用临时目录与临时 git 仓库，不访问网络、不调用 LLM。

## 已知限制

1. `agent/turn-stopping` 只能观察不能否决，提醒是建议性的，不阻止回合结束。
2. 输出捕获每流上限默认 1 MiB；超限时写入 artifact 文件，状态里只保留前 16 KiB 并明确标记截断。
3. 自动编辑跟踪只覆盖 `write` / `edit`；`apply_patch` 等需 `verified_task_edit` 手动补记录，且手动记录不可回滚。
4. 本仓库未做真实 LLM 端到端测试；hook 与工具行为通过模拟 Cordis 上下文与真实进程验证。
5. 验证命令以 DSH 进程权限运行，不是沙箱；只应配置可信命令。
6. Windows 上超时会退化为 `child.kill()`，进程组语义弱于 POSIX。
7. 超时或取消后如果仍有孙进程持有 stdio 管道，`close` 可能永不触发；此时在 5 秒硬截止后按已采集的证据结算，并把 `closeTimedOut` 标为 `true`、`stillRunning` 记录当时观察到的进程状态。
8. 任务状态目录不在 git 仓库内，因此 `git diff` 审计不会包含它；如果自定义到仓库内，请把它加入 `.gitignore`。

## 许可证

MIT，见 [LICENSE](./LICENSE)。
