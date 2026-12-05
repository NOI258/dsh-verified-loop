# TODO

本文件按开发阶段记录进展。完成项标 `[x]`，未完成或受环境限制的标 `[ ]` 并写明原因。

## 阶段 1：调查 DSH 官方架构

- [x] 确认工作目录、git 状态、Node / npm / pnpm 版本
- [x] 确认 DSH 版本（`@deepseek-ai/dsh@0.2.2-rc.1`）与安装布局
- [x] 确认 TypeScript 不在 PATH，改为项目内安装
- [x] 读取 `dsh-tools` 工具执行流水线与 `register` API
- [x] 读取 `dsh-agent-loop` 的 `agent/pre-step`、`agent/turn-stopping` 调度方式
- [x] 读取 `dsh-repeat-tool-reminder` 与 `dsh-workspace-changes` 的真实 hook 用法
- [x] 确认 `dsh-session` 持久化语义（对话事件流，不是任务状态）
- [x] 确认不存在 `dsh-tool-call-timeout-policy` 包；超时由执行器/工具各自实现
- [x] 输出 `DESIGN.md`

## 阶段 2：插件架构

- [x] `src/types.ts`：类型、状态机转换表、限额
- [x] `src/controller.ts`：任务生命周期、状态转换、验证、决策、审计、回滚、完成
- [x] `src/verifier.ts`：真实子进程、超时、取消、输出捕获、并发去重
- [x] `src/failure-classifier.ts`：8 类失败、规则 id、原始证据、指纹
- [x] `src/recovery-manager.ts`：预算、无新证据禁止重试、分类策略
- [x] `src/diff-auditor.ts`：未记录文件、未验证修改、依赖变更、未处理失败
- [x] `src/completion-gate.ts`：COMPLETED / PARTIALLY_VERIFIED / REJECTED
- [x] `src/state-store.ts`：原子写、跨进程锁、schema、损坏安全失败、session 指针
- [x] `src/git.ts`：只读 git 查询
- [x] `src/project-config.ts`：`.dsh-verified-loop.json`
- [x] `src/tools.ts`：7 个模型可见工具
- [x] `src/index.ts`：Cordis 入口、Config、hooks
- [x] `cordis.patch.yml` 与 `package.json` 的 `dsh.bundle.patch`

## 阶段 3：持久化

- [x] 每任务独立状态文件
- [x] 原子替换（temp + fsync + rename）
- [x] 跨进程锁（O_EXCL + 遗留锁判定）
- [x] 损坏文件拒绝加载且不覆盖
- [x] `schemaVersion` 与字段补全
- [x] 恢复时检查真实工作区（git HEAD、文件数、running 进程）
- [x] session → active task 指针

## 阶段 4：自动化测试

- [x] 验证命令成功
- [x] 编译失败
- [x] 测试断言失败
- [x] 命令超时
- [x] 命令不存在
- [x] 环境错误
- [x] 重试预算耗尽
- [x] 状态文件恢复
- [x] 状态文件损坏
- [x] Git diff 出现意外修改
- [x] 未验证任务尝试完成
- [x] 用户原有未提交修改受到保护
- [x] 同一个任务重复执行
- [x] 多个任务状态隔离
- [x] Agent 中断后恢复
- [x] 原进程尚未退出时防止重复执行
- [x] 全部测试使用临时目录 / 临时 git 仓库；无网络、无 LLM 费用
- [x] `npm test` 通过（80 个测试）

## 阶段 5：集成验证

- [x] 插件模块可导入；`name` / `inject` / `Config` / `apply` 齐备
- [x] Config schema 默认值与类型校验
- [x] 模拟 Cordis 上下文验证 7 个工具注册
- [x] 模拟 `tools/pre-execute`、`tools/post-execute`、`agent/turn-stopping` 注册
- [x] 端到端流程（start → 自动记录编辑 → verify → audit → complete）
- [x] 与 `repeat-tool-reminder` 风格的 post-execute guard 共存
- [x] 多 session 任务隔离
- [x] 插件重启后 `action=resume`
- [x] 真实 `@deepseek-ai/cordis` Context 加载：7 个工具与 3 个 hook 全部注册成功
- [ ] 通过 DSH profile Loader 安装（未安装进用户 profile，避免修改用户环境；发布后由用户安装验证）
- [ ] 真实 LLM 对话集成（无凭据、无费用预算；用模拟上下文替代）

## 阶段 6：GitHub 发布准备

- [x] `README.md`（中文）
- [x] `README.zh-CN.md`（中文完整版）
- [x] `README.en.md`（英文）
- [x] `DESIGN.md`
- [x] `CHANGELOG.md`
- [x] `LICENSE`（MIT）
- [x] `.gitignore`
- [x] `package.json`（main/types/exports/files/scripts/dsh/peerDependencies）
- [x] `tsconfig.json`
- [x] `examples/checkout-flow/` 可运行示例
- [x] `scripts/lint.mjs` 发布前检查
- [x] 不写入密钥 / Token / 个人隐私

## 阶段 7：最终质量检查

- [x] 安装依赖
- [x] 类型检查（`npm run typecheck`）
- [x] Lint（`npm run lint`）
- [x] 单元测试
- [x] 集成测试
- [x] 完整构建（`npm run build`）
- [x] 示例可运行（`npm run example`）
- [x] 检查 `package.json` 入口与脚本真实存在
- [x] 检查 README 命令可执行
- [x] 检查 git diff（本项目目录独立初始化，见最终报告）
- [x] 无硬编码密钥（lint 扫描 + 人工复查）
- [ ] 真实 LLM 端到端（环境限制，已在文档标注）

## 已知限制（与 CHANGELOG 一致）

1. 提醒不能阻止回合结束（harness 无该能力）。
2. 输出捕获有上限（默认 1 MiB/流），超出部分写 artifact。
3. 自动跟踪只覆盖 `write` / `edit`；`apply_patch` 需手动记录且不可回滚。
4. 未做真实 LLM 集成。
5. 验证命令以当前进程权限运行，不是沙箱。
6. Windows 上进程组 kill 退化为 child.kill()。
