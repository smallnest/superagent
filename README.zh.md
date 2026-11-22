# superagent

[English](README.md) · [架构指南](docs/always-on-architecture.zh.md) · [经验库](LESSONS.md) · [Agent Skill](SKILL.md)

**一个长期运行（Always-On）、基于纯文件状态的开源项目全自动维护 Agent**。持续盯住 **GitHub Issues**、**GitLab Issues**、**飞书消息** 和 **Twitter/X**，参考 [`yetone/magpie`](https://github.com/yetone/magpie) 的维护工作流，自动判断反馈是否为 **Bug Report** 或 **Feature Request**，进行只读源码分析并决定是否实现，第一时间回复分析结论；对决定实现的任务在隔离 Git Worktree 中编码验证、推送分支、回复总结报告；每次实现后自动沉淀经验教训到 [`LESSONS.md`](LESSONS.md)，并定期清理、归档与晋升高频规则到 `AGENTS.md`。

- **无 Web 面板、无数据库**：全部状态以可读 JSON/Markdown 保存在 `stateDir`，`ls` 和 `cat` 即可掌握全局。
- **无模型/工具锁定**：在 `settings.yaml` 中自由切换 **Claude Code**、**Codex** 或 **opencode**，统一执行与汇报契约。
- **只读分诊、隔离实现**：所有外部消息先经过只读源码调查（绝不猜路径、绝不擅自改代码）；确认实现后才在独立 worktree 与受控凭证下编码并执行测试。
- **自我进化的 `LESSONS.md`**：每次实现完成后记录新踩的坑或累加 `Seen N×` 计数；定期自动去重、归档陈旧条目、控制行数上限（`maxLines`），并将出现 ≥ 3 次的铁律晋升到 `AGENTS.md`。

---

## 核心维护闭环

```mermaid
flowchart LR
  S["多源监听<br/>GitHub · GitLab · 飞书 · Twitter/X"] --> I["统一事件收件箱 & 去重"]
  I --> G{"门控与策略"}
  G -- "显式 @ 提及 / 授权用户" --> E["隔离 Worktree 实现"]
  G -- "开放 Issue / 群聊 / 推文" --> T["只读 Triage Agent<br/>(bug_report | feature_request | other)"]
  T -- "other（闲聊/噪音）" --> X["静默忽略"]
  T -- "decline / needs_info / duplicate" --> R1["回复分析与决定<br/>+ 自动打标签"]
  T -- "implement (auto 模式)" --> R2["回复分析与实现计划<br/>+ 自动打标签"]
  R2 --> E
  E --> V["运行验证命令 & 测试"]
  V --> L["沉淀经验教训 -> LESSONS.md"]
  L --> R3["回复完成总结 & PR/MR 链接"]
  P["定期清理与晋升<br/>(去重 · 归档 · 3次晋升 -> AGENTS.md)"] -.-> L
```

### 类 yetone/magpie 处理流程

1. **多源感知**：监听 GitHub Open Issues 与通知、GitLab Open Issues 与待办、飞书群聊与私聊、Twitter/X 关键词搜索（`opencli`）。
2. **意图分类**：区分 `bug_report`、`feature_request` 与 `other`。闲聊、赞美或无关信息直接静默忽略，绝不制造噪音回复。
3. **只读源码调查**：先读取 `LESSONS.md`、`AGENTS.md`、`README.md` 及相关源码/测试（Claude 使用 `--tools Read,Grep,Glob`，Codex 使用 `--sandbox read-only`），基于代码事实做判断。
4. **判断并回复（与提问者同语言）**：
   - `implement`：确认问题根因或架构匹配，回复详细分析与实施计划，自动添加 `bug` / `enhancement` 标签，并派发实现 Ticket。
   - `decline`：结合代码与项目非目标给出有理有据的技术拒绝说明（自动加 `wontfix`）。
   - `needs_info`：说明已在代码中排查过的位置，提出 1–3 个具体复现或设计问题（自动加 `needs-info`）。
   - `duplicate`：指出已修复或已追踪的提交/位置（自动加 `duplicate`）。
5. **隔离实现、验证并回复总结**：在独立 git branch / worktree 中编码修改，运行 `triage.verifyCommands` 验证，推送分支并清理 worktree，最后向原 Issue / 飞书消息 / Tweet（Twitter 自动精简到 260 字符内）回复总结与 PR/MR 链接。
6. **写入并定期清理 `LESSONS.md`**：若本次实现揭示了值得防呆的规则，自动写入 `LESSONS.md` 或增加已有规则的 `Seen N×` 计数；后台定期去重、归档超时单次规则至 `stateDir/lessons/archive.md`、严守 `maxLines` 行数上限，并将 `Seen >= 3×` 的规则晋升至 `AGENTS.md`。

---

## 快速开始

```sh
npm install -g superagent-skill
mkdir my-maintainer && cd my-maintainer
superagent init
superagent setup . github feishu twitter --allow your-handle
$EDITOR settings.yaml
superagent doctor
superagent poll . --once
```

通过 `poll` 长期守护或配合 cron 定时调度（内置 `poll.lock` PID 文件锁防止并发重入）：

```sh
superagent poll .          # 常驻轮询模式
superagent poll . --once   # 单轮模式（等待分诊、实现、回复与 worktree 清理全部完成后退出）
```

---

## 常用 CLI 命令

| 命令 | 说明 |
| --- | --- |
| `superagent init [dir]` | 初始化 `settings.yaml` 与 `stateDir` |
| `superagent setup [dir] [github\|gitlab\|feishu\|twitter]` | 从 `gh`、`glab`、`lark-cli`、`opencli` 自动读取账号并写入配置 |
| `superagent doctor [dir]` | 检查编码 Agent、数据源 CLI、文件锁、Triage 与 `LESSONS.md` 状态 |
| `superagent poll [dir] [--once]` | 启动监听、分诊、实现、回复与经验清理闭环 |
| `superagent status [dir] [--json]` | 查看进行中/已结束 Ticket、Triage 统计与 `LESSONS.md` 健康度 |
| `superagent triage [dir] [--limit N] [--json]` | 查看历史 Triage 判决记录 |
| `superagent triage [dir] --text "..." [--source github]` | 对一条文本执行只读 Triage Dry-Run 预演 |
| `superagent lessons [dir] [stats\|list\|add\|prune]` | 查看 `LESSONS.md` 统计、列出规则、手动记录或执行清理晋升（支持 `--dry-run` 与 `--agent`） |
| `superagent logs [dir] [ticketId] [--tail N]` | 列出 Ticket 或查看执行日志 `log.md` |
| `superagent run <dir> -p <prompt>` | 在指定目录执行单次 Agent Prompt 测试 |

---

## 配置示例（`settings.yaml`）

```yaml
triage:
  enabled: true
  mode: auto                     # observe（仅记录）| reply（仅分析回复）| auto（分析回复+自动实现）
  categories: [bug_report, feature_request]
  autoLabel: true
  allowCommunity: true
  verifyCommands: ["pnpm check"]

lessons:
  enabled: true
  file: LESSONS.md
  maxLines: 220
  pruneIntervalDays: 7
  staleDays: 90
  promoteThreshold: 3
  promoteTo: AGENTS.md
  recordAfterImplementation: true

executor:
  agent: claude                  # claude | codex | opencode
  maxWorkers: 2
assess:
  agent: claude                  # claude | codex | opencode
```

完整配置说明与架构细节请见 [README.md](README.md) 与 [docs/always-on-architecture.zh.md](docs/always-on-architecture.zh.md)。
