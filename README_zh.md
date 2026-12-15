# ask-advisor

[English](./README.md) | **简体中文**

`ask-advisor` 是面向 **Claude Code** 与 **Antigravity** 的只读代码顾问技能（Skill）。它直接复用当前宿主内置的模型与原生子代理做独立复核，无需额外配置第三方 API Key、外部代理服务或已废弃的 MCP Sampling；随附脚本全部基于 Node.js 内置模块编写，无第三方 npm 依赖。

`skills/ask-advisor/SKILL.md` 遵循 `agentskills.io` 目录结构，并启用双宿主原生支持的 `disable-model-invocation: true`。日常对话中它不会在后台自动触发；仅当显式输入 `/ask-advisor` 时才会介入，支持单路复核与最多 3 路并发盲审，并受只读取证边界与配额预算约束。

## 效果示例：2 路并发盲审

```text
> /ask-advisor opus:high+sonnet:low ask 并发 401 重试下这个 token 刷新锁安全吗？

### Parallel Blind Review (opus:high + sonnet:low)
**Conclusion**: 不安全。并发 401 重试在 `refreshPromise` 赋值前存在竞态窗口，会触发重复刷新 token。
**Assertion Verification**
- A1 | Verdict: False | Evidence: src/auth/client.ts:84
**Findings**
- High | 过期检查与 `refreshPromise` 赋值之间存在竞态窗口（双路共识） | Verdict: True | Evidence: src/auth/client.ts:82-89
- High | 超时后的 `finally` 会清掉较新的刷新句柄（opus 少数派发现） | Verdict: True | Evidence: src/auth/client.ts:104
**Unverified Items**
- 服务端 refresh token 宽限窗口（不在可读根内）

[ask-advisor | model=current | effort=current | used=0/5 | if rules lost MUST read /home/dev/.claude/skills/ask-advisor/SKILL.md first | /ask-advisor off to exit]
```

调用时，主 Agent 会提取相关代码指针与风险假设（`A1`…）打包进定量胶囊，并发交给两路顾问核实。`opus:high+sonnet:low` 仅覆盖本次提问（会话默认保持 `model=current`），显式 `ask` 或 `?`/`？` 提问不消耗 `0/5` 的自动门控配额；同时当前会话保持顾问激活态，直到执行 `/ask-advisor off` 退出。

## 核心机制

- **仅由 `/` 命令显式唤起**：正文中提到“顾问”或 `ask-advisor` 不会误触发；支持在消息开头与其他斜杠技能（如 `/plan-runner`、`/brainstorm`）多行串联，各自解析参数、互不吞参。
- **1 至 3 路并发盲审**：可用 `+` 组合异构模型（Claude Code 如 `opus+sonnet`，Antigravity 如 `pro+flash` 或 `hydrogen+neon high`）、按路指定思考深度（`opus:high+sonnet:low`，Claude Code 另支持 `opus:xhigh+sonnet:low`），或用同构双路（Antigravity 如 `neon+neon high`）在不预设正反方立场的前提下各自独立盲审。多路模式下单路回复限制在 `<= 600~800 token`、`<= 25 行`、最多 4 条关键发现，避免挤占主会话上下文。
- **激活期复核门控**：开启后，主 Agent 遇到架构方案分歧、同一问题连续失败 2 次、高风险变更，以及交付前（改动 `>= 3` 个非测试代码文件或涉及高风险类别）时，会先声明 `[Advisor Gate: <type>]`（多路标 `×N`）并请求顾问复核。自动门控默认每会话软上限 5 次（`used=0/5`，显式 `ask` 或 `?`/`？` 提问不计入），满 `5/5` 时暂停自动触发并询问是否扩容或执行 `/ask-advisor --clear`。
- **定量上下文胶囊**：单次请求上限 `<= 6000 字符`、`<= 200 有效行`。默认发送带可读根目录的 6 段仓库取证胶囊，由顾问自行检索源码核实假设；Claude Code 未安装 Hook 或取证配额耗尽时，整批切换为仅含内联代码摘录的 4 段零工具胶囊。
- **英文协议标记，按用户语言回复**：状态锚点、门控前缀、胶囊段头与输出节标题固定为英文，避免上下文压缩后丢失状态或解析漂移；面向用户的分析与结论跟随提问语言。

## 快速安装

环境要求：**Node.js >= 18**（仅使用 Node 内置模块）。

### 方式一：源码安装器（推荐；Claude Code 启用 `--with-hooks` 必须使用此方式）

```bash
git clone https://github.com/chenbb8/ask-advisor.git
cd ask-advisor

# 推荐：安装 SKILL.md 与代理模板，并在 Claude Code 上启用仓库只读取证与 Hook 硬限护栏（Antigravity 会自动跳过 Hook）
node scripts/install.mjs --host all --with-hooks

# 或不修改 Claude settings.json（Antigravity 功能不变；Claude Code 运行在仅看代码摘录的零工具模式）
node scripts/install.mjs --host all
```

常用参数：

```bash
# 预览目标写入路径，不实际落盘
node scripts/install.mjs --host all --with-hooks --dry-run

# 仅安装到当前项目目录（目标宿主目录尚未创建时需加 --force）
node scripts/install.mjs --host claude --scope project --with-hooks --force
```

安装器默认只向磁盘上已存在的宿主目录写入文件（`--scope global` 检测 `$HOME/.gemini` 与 `$HOME/.claude`；`--scope project` 检测 `.agents` 与 `.claude`）。若目标宿主目录均不存在，脚本不写入任何文件并以退出码 `1` 结束，需显式传入 `--force` 才会初始化目录。

安装器还会将 `skills/`、`adapters/`、`scripts/` 同步至 `$HOME/.ask-advisor/`（Windows 为 `%USERPROFILE%\.ask-advisor\`），`--scope project` 则写入当前项目下的 `<project>/.ask-advisor/`（项目级安装建议将 `.ask-advisor/` 与 `.claude/settings.json.bak` 加入 `.gitignore`）。**请勿删除 `.ask-advisor/` 目录**：Claude Code 的运行期 Hook 会直接执行其中的 `advisor-hook.mjs`；临时克隆的 `git clone` 源码目录则可在安装完成后删除。

升级时，拉取最新提交（或重新克隆）后重跑当初的安装命令即可（之前装过 Hook 需保留 `--with-hooks`）。脚本会原地更新 Claude `settings.json` 中的 `advisor-hook.mjs` 条目，保留其他自定义 Hook 以及原文件既有的 LF/CRLF 换行格式。升级完成后请新开宿主会话使其生效。

### 方式二：通过 `skills.sh` 仅安装 Skill

```bash
npx skills add chenbb8/ask-advisor
```

> [!WARNING]
> **两种安装方式只能二选一，切勿混装。**
> - **Antigravity**：方式一全局安装到 `~/.gemini/config/skills/ask-advisor`，方式二（`npx skills add`）安装到 `~/.agents/skills/ask-advisor`。Antigravity 启动时会**同时扫描这两个目录**，混装会导致同名 Skill 冲突。切换安装方式前，请先手动删除旧目录。
> - **Claude Code**：方式二只复制 `skills/ask-advisor/`，不包含 `agents/` 子代理模板与 Hook。首次调用顾问时，Fail-Closed 自检会拒绝直接调用高权限通用子代理，并输出内置的 6 行零工具兜底代理模板。若需切换至方式一（`--with-hooks`）启用仓库只读取证与 Hook 限额护栏，请先删除 `skills.sh` 安装的 `ask-advisor` 目录（`~/.agents/skills/ask-advisor`，以及可能存在的 `~/.claude/skills/ask-advisor`；项目级安装对应 `<project>/.agents/skills/ask-advisor` 与 `<project>/.claude/skills/ask-advisor`），再运行方式一。

## 用法速查

```text
/ask-advisor                                   # 激活（未激活时设 current/current；已激活时保留当前配置，并提示可用 /ask-advisor current 重置）
/ask-advisor current                           # 重置 model=current、effort=current（保留当前 used/limit）
/ask-advisor high                              # 仅修改思考深度，保留当前模型
/ask-advisor --clear                           # 激活态下：清零主动门控计数（保留已扩容的 limit）并重置 Claude 8 轮取证池（保留会话累计花费）
/ask-advisor status                            # 查看当前配置、主动门控计数、Claude 8 轮取证池余量与会话估算花费
/ask-advisor off                               # 退出顾问模式并移除状态锚点
/ask-advisor opus+sonnet                       # [Claude Code] 设 2 路异构默认模型（最多 3 路）
/ask-advisor opus:high+sonnet:low ask 锁稳吗？  # [Claude Code / Antigravity 通道 B] 单次 2 路按路深度并发盲审
/ask-advisor pro+flash                         # [Antigravity 通道 A] 设 2 路原生只读离线子代理
/ask-advisor gemini-4-hydrogen-xhigh           # [Antigravity 通道 B] 将带深度后缀的原生模型 slug 设为会话默认
/ask-advisor neon high                         # [Antigravity 通道 B] 分开指定短模型名与思考深度（通道 B 必须指定深度）
/ask-advisor hydrogen+neon high                # [Antigravity 通道 B] 设 2 路共享深度默认模型（最多 3 路）
/ask-advisor neon+neon high ask 复核队列释放    # [Antigravity 通道 B] 单次同构 2 路独立盲审（不预设正反方立场）
/ask-advisor gemini-4-neon-high 用锁还是队列？  # [Antigravity 通道 B] 仅首行问句发给顾问，后续行归主 Agent 处理
/ask-advisor /plan-runner run auth-refactor    # 多技能串联：遇到 /plan-runner 立即停止解析，不吞后续参数
```

**语法要点**：多路 `+` 前后不能留空格（`opus+sonnet`）；冒号深度（`opus:high+sonnet:low`）仅限多路使用，单路请用空格分隔（`opus high`）。不以 `?` 或 `？` 结尾的祈使句，以及未填模型参数且直接以 `/命令` 开头的问句（如 `/ask-advisor ask /compact 和 /clear 哪个更省 token？`），都必须加上 `ask`，避免直接触发该斜杠命令。

三分支输入边界示例：

```text
# 分支 1（不含 ask，且首行不以 ? 或 ？ 结尾）：仅更新默认配置并激活，换行正文交给主 Agent
/ask-advisor hydrogen+neon high
继续

# 分支 2（含 ask）：ask 之后直到消息末尾（或新行行首出现已知 /skill）的内容整段发给顾问
/ask-advisor ask 为什么 /api 返回 502？
/metrics 端点也超时了

# 分支 3（不含 ask，首行以 ? 或 ？ 结尾）：仅首行问句发给顾问；模型配置之后的 /compact 不会被误触发
/ask-advisor gemini-4-neon-high /compact 和 /clear 哪个更省 token？
顺便把 banner.ts 的版权年份改为 2026
```

## 双宿主能力矩阵

| 宿主 | 执行通道 | 模型与思考深度 | 只读隔离与配额上限 | 可选 Hook 护栏 |
|---|---|---|---|---|
| **Claude Code** | 原生 `Agent`。启用 `--with-hooks` 且自检通过时派发仓库只读取证代理 `ask-advisor-probe`；未装 Hook 或配额耗尽时，整批切换为零工具代理 `ask-advisor`。 | 透传 `model` 与 `effort`（`low`..`max`），支持 `opus:xhigh+sonnet:low`。多轮取证将 `max` 降为 `xhigh` 并提示；未知模型直接返回宿主原生报错。 | **零工具**：禁用全部工具，`maxTurns: 1`。**只读取证**：仅开放 `Read`/`Grep`/`Glob`，单路限 10 次调用 / 120 KB（单读限 300 行或 32 KB），每会话 8 轮取证池，`maxTurns: 12`。 | 通过 `--with-hooks` 安装全局与代理级 Hook，硬性校验只读路径、单路调用与字节上限及会话级取证配额。 |
| **Antigravity** | **通道 A**：原生只读离线 `research` 子代理。**通道 B**：原生 `swarm` worker，仅通过 `read_file` 分片读取源码。 | `current` 或 tier 名（`inherit`/`flash_lite`/`flash`/`pro`）走通道 A（附带深度会忽略并提示）。指定具体模型走通道 B；设默认配置时若短模型名未带思考深度，会当场提示补齐。 | **通道 A**：宿主原生离线只读沙箱。**通道 B**：Prompt 级软隔离（仅允许 `read_file` + `post_message`，禁命令/改写/联网），隔离已有 `/swarm` 会话，300s 超时看门狗，退出时 `kill` 清理。 | 不安装 Hook。Antigravity 的 `PreToolUse` 载荷不含子会话 ID，因此不写入占位伪 Hook。 |

> [!NOTE]
> **成本与安全边界**
> - **多路默认配置会成倍放大开销**：将 2~3 路设为会话默认后，每次主动门控都会并发调用所有槽位（例如 2~3 路 Opus 取证单轮约 `$0.64~$0.96+`）。激活状态下，`/ask-advisor --clear` 会同时清零主动门控计数与 Claude 8 轮取证池，而 `/ask-advisor status` 始终保留当前会话的累计估算花费。
> - **Antigravity 为软限额与软隔离（`cap=soft`）**：Antigravity 未提供 `maxTurns` 硬上限，通道 B 也无宿主级工具白名单；遇到断网或手动中断会话后，建议打开 Swarm 面板确认无残留 worker。详见 [SECURITY.md](./SECURITY.md) 与 [adapters/antigravity/README.md](./adapters/antigravity/README.md)。
> - **敏感文件忽略**：取证代理在可读根下执行 `Grep` 时，可能匹配到未被 `.gitignore` 排除的本地文件，请确保 `.env` 与各类密钥文件已列入 `.gitignore`。

## 底层协议细则

<details>
<summary>三阶截断优先序与多 Skill 隔离</summary>

1. **`ask` 分支（分支 2）**：仅在新行行首遇到上下文已知 `/skill`（且不在代码块、冒号引出列表或疑问句内）时截断交还；`/api`、`/metrics` 等普通路径原样保留在问题中。
2. **行内问句分支（分支 3，`?`/`？`）**：仅当 `/ask-advisor` 后未带任何配置参数且紧跟已知 `/skill` 时才切分给其他技能；填了模型或深度参数后，问句里出现的 `/compact` 等按纯文本处理。
3. **配置 / 无参分支（分支 1）**：遇到换行 `\n` 或后续 `/[a-z0-9][a-z0-9:_-]*` 立即停止解析并交还控制权，不会把 `/` 开头的 token 存入 `model`。

完整文法见 [skills/ask-advisor/SKILL.md](./skills/ask-advisor/SKILL.md)。
</details>

<details>
<summary>Claude Code 8 轮等价池、O_EXCL 并发锁与 Hook 自检</summary>

- **代理工具隔离机制**：零工具代理 `ask-advisor` 通过 `tools: Read` 配合 `disallowedTools: [Read, ...]`（`maxTurns: 1`）求差集禁用全部工具，避免直接写 `tools: []` 继承全部默认工具；取证代理 `ask-advisor-probe` 开放 `Read`/`Grep`/`Glob`（`maxTurns: 12`），受全局 `PreToolUse`/`PostToolUse`/`PostToolUseFailure` 与代理 frontmatter `PreToolUse`/`PostToolUse`/`Stop` 双层 Hook 约束。
- **激活期 5 项自检（`--activate --selfcheck`）**：检查 `ask-advisor-probe.md` 已就位、三层 `settings*.json` 未设置 `disableAllHooks: true`、`PreToolUse` 覆盖 `Agent`/`Task`、取证代理包含全部三项 `--event` 钩子，且无未替换的 `<ADVISOR_HOOK_SCRIPT>` 占位符。
- **8 轮等价池与内部 `advisor-hook.mjs` CLI**：底层按 48 个单位换算不同路数配额（`1 / 2 / 3` 路分别对应 `8 / 16 / 24` 次派发），并发派发通过 `O_EXCL` 锁文件串行记账。内部脚本 `advisor-hook.mjs` 的 CLI 参数（`--activate`、`--lanes`、`--burst`、`--clear`、`--status`、`--verify-probe`、`--deactivate`）负责维护会话隔离账本；剩余额度不足一轮完整多路调用时，首路直接拒批并整批退回零工具 `ask-advisor`，不混用取证与零工具槽位。
- **首轮运行期核验与跨目录取证**：首个取证轮次结束后（多路需等全部槽位返回）执行一次 `--verify-probe`，若判定 `fail` 则切回 `evidence=inline`。在 Claude `settings*.json` 的 `permissions.additionalDirectories` 中登记额外目录，即可纳入合法可读根。

详见 [skills/ask-advisor/references/host-adapters.md](./skills/ask-advisor/references/host-adapters.md)。
</details>

<details>
<summary>Antigravity 通道 B 三阶匹配、配额预检与 90s+210s 超时看门狗</summary>

- **`models(all=true)` 三阶匹配**：（1）优先匹配完全一致的 `slug` 或 `display_name`；（2）再按 `(family, effort)` 匹配唯一尾段；（3）匹配为 0 个或超过 1 个候选时整批中止，并列出可用模型与改写示例，不做静默替换。
- **配额预检与活跃 `/swarm` 隔离**：任一目标槽位 `quota_remaining <= 0%`（且无可用 AI credits）时整批中止报错；检测到当前已有非顾问 `/swarm` 在运行时拒绝强行插入，除非用户明确同意改走通道 A。
- **`90s + 210s` 两段检查与防竞态收割**：所有 worker `add` 完毕后先设一个 `90s` 定时器（`TimerCondition="never"`）；到点若仍有槽位处于 `working` 则续挂 `210s`（总上限 300s）。判定 `waiting`/`stopped` 成员失败前，会先比对 `member.last_post_seq` 与 `status.head` 以防漏读刚发出的结果；正常结束、超时或用户中断时一律执行 `kill` 清理全部 `advisor-<N>` 并取消定时器。

详见 [skills/ask-advisor/references/host-adapters.md](./skills/ask-advisor/references/host-adapters.md) 与 [adapters/antigravity/README.md](./adapters/antigravity/README.md)。
</details>

## 已知限制（v0.1.0）

- **`SKILL.md` frontmatter 宿主扩展字段**：`disable-model-invocation: true` 是 Claude Code 与 Antigravity 原生支持的宿主扩展字段，不在 `agentskills.io` 核心字段集内；部分开启严格未知键校验的第三方 `agentskills.io` 校验工具可能会将其标为扩展键。
- **费率表覆盖范围（`MODEL_PRICE_PER_MTOK`）**：[`scripts/lib/hook-policy.mjs`](./scripts/lib/hook-policy.mjs) 内置了 `claude-opus-5-5`、`claude-sonnet-5-5`、`claude-fable-5-2` 三组模型前缀单价。遇到未收录的模型时，`advisor-hook.mjs --status` 不会报错，仍会输出完整的分项 token 计数（`input`、`output`、`cache_read`、`cache_creation`），并注明无法估算美元费用（若与已知模型混用则标为费用下限）。
- **终端 CLI 输出语种**：`v0.1.0` 中 `scripts/install.mjs` 与 `scripts/advisor-hook.mjs`（`--activate`、`--clear`、`--status` 等）的终端输出仍为中文；所有 Prompt 文件、协议标记及直接返回给模型的 Hook 拒绝提示均已统一为英文，且技能规则要求主 Agent 将 `--status` 输出按当前会话语言整理转述，不直接原样粘贴终端中文。终端 CLI 的英文适配计划在 `v0.2.0` 完成。

## 卸载

若仅卸载 Claude Code Hook，请打开 `$HOME/.claude/settings.json`（项目级安装对应 `<project>/.claude/settings.json`）移除含 `advisor-hook.mjs` 的条目，并删除同级 `.claude/agents/ask-advisor-probe.md`。`--with-hooks` 仅在首次修改配置文件时生成 `settings.json.bak`；若安装后新增过其他 Claude 配置，请手动删除 `advisor-hook.mjs` 条目，避免直接用 `.bak` 覆盖还原而丢失后续改动。

若需完整卸载 `ask-advisor`，在清理上述 Claude Hook 条目后，删除全局目录 `~/.claude/skills/ask-advisor`、`~/.claude/agents/ask-advisor*.md`、`~/.gemini/config/skills/ask-advisor`、`~/.agents/skills/ask-advisor`（若曾用 `skills.sh` 安装）及 `~/.ask-advisor/`；项目级安装则删除 `<project>/.claude/skills/ask-advisor`、`<project>/.claude/agents/ask-advisor*.md`、`<project>/.agents/skills/ask-advisor` 及 `<project>/.ask-advisor/`。

## 测试与验证

```bash
# 1. 离线确定性单元测试（显式列出测试文件，兼容 Node 18 / 20 / 22 / 24）
node --test tests/hook-policy.test.mjs tests/install.test.mjs

# 2. SKILL.md 行数上限与 39 组双语评测用例离线 schema 校验
node tests/evals/run-skill-eval.mjs --dry-run

# 3. 真模型行为评测（需本机已登录 claude CLI 且可联网，会产生 API 调用费用）
node tests/evals/run-skill-eval.mjs
```

- 双宿主手工冒烟清单：[tests/smoke-checklist.md](./tests/smoke-checklist.md)
- 版本更新记录：[CHANGELOG_zh.md](./CHANGELOG_zh.md)
- 安全边界与漏洞反馈：[SECURITY.md](./SECURITY.md)

## 开源协议

MIT，详见 [LICENSE](./LICENSE)。
