# ask-advisor

[English](./README.md) | **简体中文**

`ask-advisor` 是给 **Claude Code** 和 **Antigravity** 用的只读代码顾问技能（Skill）。它直接调用宿主自带的模型和原生子代理做复核，不需要第三方 API Key、外部代理或 MCP Sampling；随附脚本只用 Node.js 内置模块，无 npm 依赖。

`skills/ask-advisor/SKILL.md` 按 `agentskills.io` 目录结构组织，并设置了双宿主原生支持的 `disable-model-invocation: true`，平时聊天不会自动触发。只有手动输入 `/ask-advisor` 后才会启用，支持 1 至 3 路并发只读盲审，并限制单次请求长度和调用配额。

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

主 Agent 会把相关代码指针和风险假设（`A1`…）装进定长胶囊，并发交给两路顾问核实。`opus:high+sonnet:low` 只对这一次提问生效，会话默认仍是 `model=current`。显式 `ask` 或 `?`/`？` 提问不占 `0/5` 自动门控额度；顾问模式会一直开启，直到执行 `/ask-advisor off` 退出。

## 核心机制

- **仅由 `/` 命令触发**：正文中提到“顾问”或 `ask-advisor` 不会触发；在消息开头与其他斜杠技能（如 `/plan-runner`、`/brainstorm`）串联时各自解析参数，互不吞参。
- **1 至 3 路并发盲审**：可用 `+` 组合不同模型（Claude Code 如 `opus+sonnet`，Antigravity 如 `pro+flash` 或 `helium+neon high`），按路指定思考深度（Claude Code 如 `opus:high+sonnet:low`、`opus:xhigh+sonnet:low`，Antigravity 如 `helium:xhigh+neon:high`），或用同构多路（Antigravity 如 `neon+neon high`）独立盲审，不预设正反方角色。多路模式下每路回复限 `<= 600~800 token`、`<= 25 行`、最多 4 条发现，避免挤占主会话上下文。
- **激活期复核门控**：开启后，遇到架构方案分歧、同一错误连续失败 2 次、高风险变更，或交付前（改动 `>= 3` 个非测试代码文件、非测试代码文件累计净增删 `added + deleted >= 60` 行，或涉及高风险区域）时，主 Agent 会先声明 `[Advisor Gate: <type>]`（多路标 `×N`）并请求顾问复核。自动门控默认每会话 5 次（`used=0/5`，显式 `ask`/`?`/`？` 不计入），满 `5/5` 时暂停自动触发，询问是否扩容或执行 `/ask-advisor --clear`。
- **定长取证胶囊**：单次请求限 `<= 6000 字符`、`<= 200 有效行`。默认发送 6 段取证胶囊，允许顾问在可读根内只读查源码；Claude Code 未装 Hook 或取证额度用完时，整批改用只带代码摘录的 4 段零工具胶囊。
- **英文协议标记，按提问语言回复**：状态锚点、门控前缀和胶囊段头固定为英文，防止上下文压缩后解析出错；给用户看的分析与结论跟随提问语言。

## 快速安装

环境要求：**Node.js >= 18**（只用 Node 内置模块，无第三方 npm 依赖）。

### 方式一：源码安装器（推荐；Claude Code 启用 `--with-hooks` 必须用此方式）

```bash
git clone https://github.com/chenbb8/ask-advisor.git
cd ask-advisor

# 推荐：安装 SKILL.md 与代理模板，并在 Claude Code 上启用仓库只读取证与 Hook 硬限（Antigravity 会自动跳过 Hook）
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

安装器默认只写入磁盘上已存在的宿主目录（`--scope global` 检测 `$HOME/.gemini` 和 `$HOME/.claude`；`--scope project` 检测 `.agents` 和 `.claude`）。如果目标宿主目录都不存在，脚本不写文件并以退出码 `1` 结束，传 `--force` 才会初始化目录。

安装器还会把 `skills/`、`adapters/`、`scripts/` 同步到 `$HOME/.ask-advisor/`（Windows 为 `%USERPROFILE%\.ask-advisor\`），`--scope project` 则写到 `<project>/.ask-advisor/`（项目级安装建议把 `.ask-advisor/` 和 `.claude/settings.json.bak` 加入 `.gitignore`）。**不要删除 `.ask-advisor/` 目录**：Claude Code 的运行期 Hook 会直接执行其中的 `advisor-hook.mjs`；临时克隆的 `git clone` 目录在安装后可以删掉。

升级时，拉取最新提交（或重新克隆）后重跑当初的安装命令即可（之前装过 Hook 需保留 `--with-hooks`）。脚本会原地更新 Claude `settings.json` 中的 `advisor-hook.mjs` 条目，保留其他自定义 Hook 以及原文件既有的 LF/CRLF 换行格式。升级后请新开宿主会话生效。

### 方式二：通过 `skills.sh` 仅安装 Skill

```bash
npx skills add chenbb8/ask-advisor
```

> [!WARNING]
> **两种安装方式只能二选一，不要混装。**
> - **Antigravity**：方式一全局安装到 `~/.gemini/config/skills/ask-advisor`，方式二（`npx skills add`）安装到 `~/.agents/skills/ask-advisor`。Antigravity 启动时会**同时扫描这两个目录**，混装会留下冲突副本。切换方式前，先手动删除旧目录。
> - **Claude Code**：方式二只复制 `skills/ask-advisor/`，不含 `agents/` 子代理模板和 Hook。首次调用顾问时，Fail-Closed 自检会拒绝调用高权限通用子代理，并输出内置的 6 行零工具兜底代理模板。若要改用方式一（`--with-hooks`）启用仓库只读取证和 Hook 硬限，先删除 `skills.sh` 安装的 `ask-advisor` 目录（`~/.agents/skills/ask-advisor`，以及可能存在的 `~/.claude/skills/ask-advisor`；项目级安装对应 `<project>/.agents/skills/ask-advisor` 和 `<project>/.claude/skills/ask-advisor`），再运行方式一。

## 用法速查

```text
/ask-advisor                                   # 激活（未激活时设 current/current；已激活时保留当前配置，并提示可用 /ask-advisor current 重置）
/ask-advisor current                           # 重置 model=current、effort=current（保留当前 used/limit）
/ask-advisor high                              # 仅修改思考深度，保留当前模型
/ask-advisor --clear                           # 激活态下：清零自动门控计数（保留已扩容的 limit）并重置 Claude 8 轮取证池（保留会话累计花费）
/ask-advisor status                            # 查看当前配置、自动门控计数、Claude 8 轮取证池余量与会话估算花费
/ask-advisor off                               # 退出顾问模式并移除状态锚点
/ask-advisor opus+sonnet                       # [Claude Code] 设 2 路异构默认模型（最多 3 路）
/ask-advisor opus:high+sonnet:low ask 锁稳吗？        # [Claude Code] 单次 2 路按路深度并发盲审
/ask-advisor helium:xhigh+neon:high ask 锁稳吗？      # [Antigravity] 单次 2 路按路深度并发盲审
/ask-advisor pro+flash                         # [Antigravity] 设 2 路通用档位原生只读离线子代理
/ask-advisor helium-xhigh                      # [Antigravity] 设带深度后缀的单路系列模型为会话默认
/ask-advisor orchestrator-neon                 # [Antigravity] 设无深度档命名模型为会话默认
/ask-advisor neon high                         # [Antigravity] 分开指定模型与思考深度（Antigravity 系列模型需指定深度）
/ask-advisor helium+neon high                  # [Antigravity] 设 2 路共享深度默认模型（最多 3 路）
/ask-advisor neon+neon high ask 复核队列释放          # [Antigravity] 单次同构 2 路独立盲审（不预设正反方角色）
/ask-advisor neon-high 用锁还是队列？                 # [Antigravity] 仅首行问句发给顾问，后续行归主 Agent 处理
/ask-advisor /plan-runner run auth-refactor          # 多技能串联：遇到 /plan-runner 立即停止解析，不吞后续参数
```

**语法要点**：多路模型用无空格 `+` 拼接（如 `opus+sonnet`）；冒号深度（`opus:high+sonnet:low`、`helium:xhigh+neon:high`）只用于多路配置，单路请用空格（`opus high`、`neon high`）或连字符短名（`helium-xhigh`、`neon-high`）。Antigravity 支持无版本号短名（包括 `<family>-<effort>` 和 `orchestrator-neon`），调用时传入带版本号的旧 slug（如 `gemini-4-helium-xhigh`）会整批拒收并给出合规短名改写建议。不以 `?` 或 `？` 结尾的句子，以及未填模型参数且直接以 `/命令` 开头的问句（如 `/ask-advisor ask /compact 和 /clear 哪个更省 token？`），都必须加 `ask`，避免直接触发该命令。

三分支输入边界示例：

```text
# 分支 1（不含 ask，且首行不以 ? 或 ？ 结尾）：仅更新默认配置并激活，换行正文交给主 Agent
/ask-advisor helium+neon high
继续

# 分支 2（含 ask）：ask 之后直到消息末尾（或新行行首出现已知 /skill）的内容整段发给顾问
/ask-advisor ask 为什么 /api 返回 502？
/metrics 端点也超时了

# 分支 3（不含 ask，首行以 ? 或 ？ 结尾）：仅首行问句发给顾问；模型配置之后的 /compact 不会被误触发
/ask-advisor neon-high /compact 和 /clear 哪个更省 token？
顺便把 banner.ts 的版权年份改为 2026
```

## 双宿主能力矩阵

| 宿主 | 执行路径 | 模型与思考深度 | 只读隔离与配额上限 | 可选 Hook 约束 |
|---|---|---|---|---|
| **Claude Code** | 原生 `Agent`。启用 `--with-hooks` 且自检通过时派发仓库只读取证代理 `ask-advisor-probe`；未装 Hook 或配额用完时，整批切换为零工具代理 `ask-advisor`。 | 透传 `model` 与 `effort`（`low`..`max`），支持 `opus:xhigh+sonnet:low`。多轮取证将 `max` 降为 `xhigh` 并提示；未知模型直接返回宿主原生报错。 | **零工具**：禁用全部工具，`maxTurns: 1`。**只读取证**：仅开放 `Read`/`Grep`/`Glob`，单路限 10 次调用 / 120 KB（单读限 300 行或 32 KB），每会话 8 轮取证池，`maxTurns: 12`。 | 通过 `--with-hooks` 安装全局与代理级 Hook，硬性校验只读路径、单路调用与字节上限及会话级取证配额。 |
| **Antigravity** | 单路及 1~3 路并发统一走宿主原生只读离线子代理 `invoke_subagent(TypeName="research")`。 | 按当前会话实时 `invoke_subagent.Model` 枚举解析全部槽位（通用档位、`<family> <effort>`、`<family>-<effort>`、`orchestrator-neon`/`orchestrator-carbon`）。带版本号旧 slug、歧义或枚举外模型整批拒收并反推短名；给无深度档模型传深度时告警忽略并照常执行。 | 宿主只读离线沙盒（`cap=soft`，无 `maxTurns` 或读取字节 Hook 硬限；`[Readable Roots]` 与敏感文件排除为提示词软约束；无残留 worker）。 | 不安装 Hook。Antigravity 的 `PreToolUse` 载荷不含子会话 ID，不写入占位伪 Hook。 |

> [!NOTE]
> **成本与安全边界**
> - **多路默认配置会成倍放大开销**：把 2~3 路设为会话默认后，每次自动门控都会并发调用所有槽位（2~3 路 Opus 取证单轮约 `$0.64~$0.96+`）。激活状态下，`/ask-advisor --clear` 会同时清零自动门控计数和 Claude 8 轮取证池；`/ask-advisor status` 保留当前会话的累计估算花费。
> - **Antigravity 为软边界与软限额（`cap=soft`）**：所有槽位运行在宿主原生 `research` 只读离线沙盒内（无残留 worker 清理问题），但 Antigravity 不安装子代理 Hook，也无 `maxTurns` 或读取字节硬限，`[Readable Roots]` 与敏感文件排除依赖胶囊提示词。详见 [SECURITY.md](./SECURITY.md) 与 [adapters/antigravity/README.md](./adapters/antigravity/README.md)。
> - **敏感文件忽略**：取证代理在可读根下执行 `Grep` 时，可能匹配到未被 `.gitignore` 排除的本地文件，请把 `.env` 和各类密钥文件写入 `.gitignore`。

## 底层协议细则

<details>
<summary>三阶截断优先序与多 Skill 隔离</summary>

1. **`ask` 分支（分支 2）**：仅在新行行首遇到上下文已知 `/skill`（且不在代码块、冒号引出列表或疑问句内）时截断交还；`/api`、`/metrics` 等普通路径原样留在问题里。
2. **行内问句分支（分支 3，`?`/`？`）**：仅当 `/ask-advisor` 后未带任何配置参数且紧跟已知 `/skill` 时才切分给其他技能；填了模型或深度参数后，问句里的 `/compact` 等按纯文本处理。
3. **配置 / 无参分支（分支 1）**：遇到换行 `\n` 或后续 `/[a-z0-9][a-z0-9:_-]*` 立即停止解析并交还控制权，不会把 `/` 开头的 token 存入 `model`。

完整文法见 [skills/ask-advisor/SKILL.md](./skills/ask-advisor/SKILL.md)。
</details>

<details>
<summary>Claude Code 8 轮等价池、O_EXCL 并发锁与 Hook 自检</summary>

- **代理工具隔离**：零工具代理 `ask-advisor` 通过 `tools: Read` 配合 `disallowedTools: [Read, ...]`（`maxTurns: 1`）求差集禁用全部工具，避免直接写 `tools: []` 继承全部默认工具；取证代理 `ask-advisor-probe` 开放 `Read`/`Grep`/`Glob`（`maxTurns: 12`），受全局 `PreToolUse`/`PostToolUse`/`PostToolUseFailure` 与代理 frontmatter `PreToolUse`/`PostToolUse`/`Stop` 双层 Hook 约束。
- **激活期 5 项自检（`--activate --selfcheck`）**：检查 `ask-advisor-probe.md` 已就位、三层 `settings*.json` 未设置 `disableAllHooks: true`、`PreToolUse` 覆盖 `Agent`/`Task`、取证代理包含全部三项 `--event` 钩子，且无未替换的 `<ADVISOR_HOOK_SCRIPT>` 占位符。
- **8 轮等价池与内部 `advisor-hook.mjs` CLI**：底层按 48 个单位换算不同路数配额（`1 / 2 / 3` 路分别对应 `8 / 16 / 24` 次派发），并发派发通过 `O_EXCL` 锁文件串行记账。内部脚本 `advisor-hook.mjs` 的 CLI 参数（`--activate`、`--lanes`、`--burst`、`--clear`、`--status`、`--verify-probe`、`--deactivate`）维护会话隔离账本；剩余额度不足一轮完整多路调用时，首路直接拒批并整批退回零工具 `ask-advisor`，不混用取证和零工具槽位。
- **首轮运行期核验与跨目录取证**：首个取证轮次结束后（多路需等全部槽位返回）执行一次 `--verify-probe`，判定 `fail` 则切回 `evidence=inline`。在 Claude `settings*.json` 的 `permissions.additionalDirectories` 中登记额外目录，即可纳入合法可读根。

详见 [skills/ask-advisor/references/host-adapters.md](./skills/ask-advisor/references/host-adapters.md)。
</details>

<details>
<summary>Antigravity 实时枚举匹配、短名解析与运行边界</summary>

- **实时枚举解析（不写死静态表）**：调用时动态读取当前会话的 `invoke_subagent.Model` 枚举，覆盖通用档位（`inherit`/`flash_lite`/`flash`/`pro`，`current` 对应 `inherit`）、多深度系列模型（`<family> <effort>`、`<family>-<effort>`、多路 `<family>:<effort>`）与无深度命名模型（`orchestrator-neon`、`orchestrator-carbon`）。
- **全槽预检与整批拒收**：先校验全部槽位再派发。未出现在实时枚举中的带版本号旧 slug（如 `gemini-4-*`、`gemini-3-*`）、歧义短名或枚举外模型会整批拒收（`0` 次子代理调用，不静默换模也不退回 `inherit`），并反推合规短名候选，不输出原始显示名，单路建议不含 `:`。预检通过后，给无深度档模型传思考深度会告警忽略并照常执行原目标。
- **放弃 `swarm` 后的边界**：仅能调用当前会话实时 `invoke_subagent.Model` 枚举内的模型；无派发前配额预检；多路并发出现局部失败时如实汇报，不静默换模也不补位。

详见 [skills/ask-advisor/references/host-adapters.md](./skills/ask-advisor/references/host-adapters.md) 与 [adapters/antigravity/README.md](./adapters/antigravity/README.md)。
</details>

## 已知限制（v0.1.1）

- **Antigravity 实时枚举与软限额边界**：放弃 `swarm` 后，Antigravity 统一运行在 `invoke_subagent(TypeName="research")`（`cap=soft`），存在三项边界：（1）仅能调用当前会话实时 `invoke_subagent.Model` 枚举内的模型；（2）无派发前配额预检，额度耗尽以调用期宿主报错为准；（3）多路并发出现局部失败时如实汇报，不静默换模也不补位。
- **`SKILL.md` frontmatter 宿主扩展字段**：`disable-model-invocation: true` 是 Claude Code 与 Antigravity 原生支持的宿主扩展字段，不在 `agentskills.io` 核心字段集内；开启严格未知键校验的第三方 `agentskills.io` 校验工具可能会将其标为扩展键。
- **费率表覆盖范围（`MODEL_PRICE_PER_MTOK`）**：[`scripts/lib/hook-policy.mjs`](./scripts/lib/hook-policy.mjs) 内置了 `claude-opus-5-5`、`claude-sonnet-5-5`、`claude-fable-5-2` 三组模型前缀单价。遇到未收录的模型时，`advisor-hook.mjs --status` 不会报错，仍输出完整分项 token 计数（`input`、`output`、`cache_read`、`cache_creation`），并注明无法估算美元费用（若与已知模型混用则标为费用下限）。
- **终端 CLI 输出语种**：`v0.1.1` 中 `scripts/install.mjs` 与 `scripts/advisor-hook.mjs`（`--activate`、`--clear`、`--status` 等）的终端输出仍为中文。所有 Prompt 文件、协议标记及面向模型的 Hook 拒绝提示均已为英文，且技能规则要求主 Agent 将 `--status` 输出按当前会话语言整理转述，不原样粘贴终端中文。终端 CLI 的英文适配延后至后续版本完成。

## 卸载

若只卸载 Claude Code Hook，打开 `$HOME/.claude/settings.json`（项目级安装对应 `<project>/.claude/settings.json`）删掉含 `advisor-hook.mjs` 的条目，并删除同级 `.claude/agents/ask-advisor-probe.md`。`--with-hooks` 只在首次改写配置时生成 `settings.json.bak`；若安装后新增过其他 Claude 配置，请手动删除 `advisor-hook.mjs` 条目，不要直接拿 `.bak` 覆盖还原。

若要完整卸载 `ask-advisor`，清理上述 Claude Hook 条目后，删除全局目录 `~/.claude/skills/ask-advisor`、`~/.claude/agents/ask-advisor*.md`、`~/.gemini/config/skills/ask-advisor`、`~/.agents/skills/ask-advisor`（若曾用 `skills.sh` 安装）及 `~/.ask-advisor/`；项目级安装则删除 `<project>/.claude/skills/ask-advisor`、`<project>/.claude/agents/ask-advisor*.md`、`<project>/.agents/skills/ask-advisor` 及 `<project>/.ask-advisor/`。

## 测试与验证

```bash
# 1. 离线确定性单元测试（显式列出测试文件，兼容 Node 18 / 20 / 22 / 24）
node --test tests/hook-policy.test.mjs tests/install.test.mjs

# 2. SKILL.md 行数上限与 41 组双语评测用例离线 schema 校验
node tests/evals/run-skill-eval.mjs --dry-run

# 3. 真模型行为评测（需本机已登录 claude CLI 且可联网，会产生 API 调用费用）
node tests/evals/run-skill-eval.mjs
```

- 双宿主手工冒烟清单：[tests/smoke-checklist.md](./tests/smoke-checklist.md)
- 版本更新记录：[CHANGELOG_zh.md](./CHANGELOG_zh.md)
- 安全边界与漏洞反馈：[SECURITY.md](./SECURITY.md)

## 开源协议

MIT，详见 [LICENSE](./LICENSE)。
