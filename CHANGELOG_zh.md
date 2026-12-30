# 更新日志

[English](./CHANGELOG.md) | **简体中文**

本文件记录项目的重要版本变更。

格式参考 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/spec/v2.0.0.html)。

## [0.1.1] - 2026-12-29

### 变更

- **Antigravity 统一单路径调度**：Antigravity 的全部单路与 1~3 路并发统一走宿主原生只读离线子代理 `invoke_subagent(TypeName="research")`。调用时按当前会话的实时 `invoke_subagent.Model` 枚举动态解析每个槽位（不写死静态模型表），支持通用档位（`inherit`/`flash_lite`/`flash`/`pro`）、无版本号系列短名（`<family> <effort>`、`<family>-<effort>`、多路 `<family>:<effort>`）与无深度命名模型（`orchestrator-neon`、`orchestrator-carbon`）。
- **Antigravity 校验与提示**：给无深度档模型传入思考深度时，告警忽略深度并照常执行原目标。调用期传入未出现在实时枚举中的带版本号旧 slug（如 `gemini-4-*`、`gemini-3-*`）、歧义短名或枚举外模型会整批拒收（`0` 次子代理调用），并从实时枚举反推合规短名改写建议，不输出原始显示名（配置期仍原样存储）。设置会话默认配置缺少思考深度时的提前告警，现在豁免 `current`、通用档位与无深度命名模型。
- **Gate 4 行数阈值**：交付前强制复核新增按行数触发的条件：本轮所有非测试代码文件累计净增删达到 `added + deleted >= 60` 行（即使不足 3 个文件）即强制触发一次，沿用既有非测试文件排除表，无豁免。
- **评测集与冒烟清单**：`tests/evals/cases.json` 从 39 组扩至 41 组（`35 EN + 6 ZH`），新增 `c40-pre-delivery-60-lines` 与 `c41-pre-delivery-60-lines-excluded`；同步更新 `tests/smoke-checklist.md`，覆盖 Antigravity 单路径与 `--model sonnet --case ...` 定向回归用法。

### 移除

- **Antigravity `swarm` 调度路径**：移除基于 `swarm` 的多代理软隔离调度路径，以及配套的提示词工具限制、派发前配额预检、看门狗定时器、消息板结果回收和 worker 清理流程。

### 已知限制

- **放弃 `swarm` 后的 Antigravity 边界**：仅能调用当前会话实时 `invoke_subagent.Model` 枚举内的模型；无派发前配额预检（额度耗尽以调用期宿主报错为准）；多路并发出现局部失败时如实汇报，不静默换模也不补位。
- **终端 CLI 输出语种**：`v0.1.1` 中 `scripts/install.mjs` 与 `scripts/advisor-hook.mjs` 的终端输出仍为中文，英文 CLI 适配延后至后续版本（所有 Prompt 文件、协议标记与面向模型的 Hook 拒绝提示保持英文）。

## [0.1.0] - 2026-12-14

### 新增

- **双宿主只读顾问技能**：面向 Claude Code 与 Antigravity（`skills/ask-advisor/SKILL.md`），复用宿主自带模型与原生子代理，无需第三方 API Key；目录遵循 `agentskills.io` 规范，并启用双宿主原生支持的 `disable-model-invocation: true`。
- **多路并发盲审**：支持最多 3 路并发，可用 `+` 拼接多模型并按路覆盖 `model:effort`（支持异构或同构独立零偏置盲审）；配套三分支斜杠命令文法、激活期主动复核门控（含交付前强制复核）及固定上限的 6 段 / 4 段取证胶囊。
- **Claude Code 可选 Hook 硬限护栏（`--with-hooks`）**：新增只读取证代理 `ask-advisor-probe`（仅开放 `Read`/`Grep`/`Glob`），强制限制单次 10 次调用、累计 120 KB、单读 300 行或 32 KB，并拦截可读根外路径与敏感文件；配套 `O_EXCL` 并发文件锁、8 轮等价配额池（`1/2/3` 路对应 `8/16/24` 次派发）、Fail-Closed 零工具 `ask-advisor` 回退，以及会话级累计 token 与估算费用统计。
- **Antigravity 双通道调度**：通道 A 走宿主原生只读离线 `research` 子代理；通道 B 面向指定模型与多路盲审，基于原生 `swarm` 实现 Prompt 级软隔离，内置 `models(all=true)` 三阶匹配、配额预检、`90s + 210s` 两段超时检查、防竞态消息板结果回收，以及退出后全量 `kill` 清理。
- **零第三方依赖安装器（`scripts/install.mjs`）**：基于 Node.js `>= 18` ESM，默认仅向已存在的宿主目录写入；首次修改 `settings.json` 时生成 `.bak` 备份并保留原文件 LF/CRLF 换行格式，同步独立副本到 `.ask-advisor/`，同时兼容 `npx skills add chenbb8/ask-advisor`。
- **英文协议层与中英双语文档**：`skills/`、`adapters/` 及直接返回给模型的 Hook 提示词统一为英文，面向用户的回复自动跟随提问语言；提供英文主文档 `README.md` 与中文 `README_zh.md`、中英双语 `CHANGELOG.md` / `CHANGELOG_zh.md`、`SECURITY.md`，以及 39 组双语评测用例（`tests/evals/cases.json`）。
- **跨平台 LF 换行与离线 CI**：公开仓库文件统一为 LF 换行；新增 GitHub Actions 工作流（`.github/workflows/ci.yml`），在 `ubuntu-latest` / `windows-latest` 与 Node `20`、`22`、`24` 矩阵下自动执行离线单元测试与评测干跑校验。

### 已知限制

- **Antigravity 软配额与软隔离边界**：Antigravity 未提供 `maxTurns` 硬上限或子代理 Hook 拦截；通道 A 与通道 B 均为软配额（`cap=soft`），通道 B 依赖 Prompt 级软隔离而非宿主级工具白名单。
- **终端 CLI 输出语种**：`v0.1.0` 中 `scripts/install.mjs` 与 `scripts/advisor-hook.mjs`（`--activate`、`--clear`、`--status` 等）面向人的终端输出仍为中文（技能规则会要求宿主 Agent 按用户当前语言转述 `--status` 摘要），英文 CLI 适配计划在 `v0.2.0` 完成。
- **内置费率表范围**：`scripts/lib/hook-policy.mjs` 中的 `MODEL_PRICE_PER_MTOK` 当前仅收录 `claude-opus-5-5`、`claude-sonnet-5-5` 与 `claude-fable-5-2` 前缀单价。遇到未收录模型时不会报错，仍会输出完整 token 计数，并将美元费用标为无法估算或下限值。
- **仅安装 Skill 的作用范围（`npx skills add`）**：`skills.sh` 仅安装 `skills/ask-advisor/`（不含 Claude Code 的 `agents/` 模板与 Hook），在 Antigravity 下写入 `~/.agents/skills/ask-advisor`；切勿与 `scripts/install.mjs` 混装。

[0.1.1]: https://github.com/chenbb8/ask-advisor/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/chenbb8/ask-advisor/releases/tag/v0.1.0
