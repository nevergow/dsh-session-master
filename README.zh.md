# dsh-session-master

参考 [lsliwko/session-master-kit](https://github.com/lsliwko/session-master-kit) 为 DeepSeek Harness（DSH）做的**项目级跨会话协调账本**插件。零运行时依赖，只向模型暴露一个工具 `session_master`。

## 它补的是什么

DSH 自带的 subagent、worktrees、goals 以及 Timeline 任务树解决的是「一个会话内部」的调度。但同一个项目里经常同时开着**多个彼此独立的会话**（GUI 的两个会话页、终端里的另一个 `dsh`、别人/另一个客户端的会话），它们之间没有共享状态：后开的会话不知道前一个在做什么、做到哪、留下了什么坑。

本插件就是这块共享白板：

| session-master-kit 的概念 | DSH 里的落地方式 |
| --- | --- |
| master session lock | `claim` / `release` 主会话锁，活跃持有者不能被抢占；持有会话已结束时新会话可接替 |
| task ledger | `task_add` / `task_update` / `task_list`，自动编号 `T1…`，状态 `open / doing / blocked / done / dropped`，可追加进度备注 |
| question ledger | `question_add` / `question_answer` / `question_list`，自动编号 `Q1…` |
| messages / inbox | `message`（定向或广播）+ `inbox`（拉取式，按会话记录已读） |
| brief | `brief_set` 写项目目标、规则、验收标准（主会话可写，所有人可读） |
| handover | `handover_set` 写「已完成 / 下一步 / 阻塞」（主会话可写，所有人可读） |
| dashboard / 索引 | 生成人类可读的 `LEDGER.md` 镜像；不做搜索索引 |
| agent registry / hooks / token telemetry | **未实现**：DSH 有自己的 Agent、生命周期与用量展示，不在这里重复 |

所有数据都在当前工作目录的 `.dsh/session-master/` 里：

- `state.json` —— 唯一真源（`version: 1`）
- `LEDGER.md` —— 每次写入后自动重生成的人类可读账本，可直接提交或查看
- `lock` —— 写锁文件（仅写入期间存在）

## 安装与卸载

先获取源码（或直接使用本仓库的克隆）：

```bash
git clone https://github.com/nevergow/dsh-session-master.git
```

然后在 DSH 里用插件管理器按本地目录安装这个包：

```
plugin_manager install_bundle  target=/绝对路径/dsh-session-master
```

或把整个 `dsh-session-master/` 目录交给 DSH 的插件安装入口（它的 `package.json` 带 `dsh.bundle.patch`，`cordis.patch.yml` 会插入一行 `session-master` 插件）。

卸载：在插件列表中移除 `dsh-session-master` 即可；账本文件留在工作目录里，不会自动删除。

> 注意：`plugin_manager install_bundle` 以 `link:` 方式把插件目录链接进 profile，源码目录不要移动或删除；修改源码后需要重新安装或重载 DSH 才会生效。

## 配置

可在插件设置（或 profile 的 `cordis.patch.yml` 里该插件行的 `config`）中配置：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `dir` | `.dsh/session-master` | 账本目录，相对会话工作目录解析；绝对路径也必须位于工作目录内，否则工具报错 |
| `prompt` | `true` | 是否在账本已存在时追加系统提示词引导（工具本身注册后始终可用） |

示例（profile 的 `cordis.patch.yml`）：

```yaml
- id: session-master
  name: dsh-session-master
  config:
    dir: .dsh/session-master
    prompt: true
```

## 工具：`session_master`

| action | 参数 | 说明 |
| --- | --- | --- |
| `status` | — | 只读概览：主会话、brief、handover、未完成任务（最近 30）、未关闭问题（15）、未读消息数、`me`（本会话 id） |
| `claim` | `label?` | 当前会话成为主会话；被活跃主会话占用时会报错并给出对方 id。重复 claim 是幂等的，可更新 `label` |
| `release` | — | 仅当前主会话可释放 |
| `brief_set` | `brief` | 仅主会话可写 |
| `handover_set` | `handover` | 仅主会话可写 |
| `brief` / `handover` | — | 读取 |
| `task_add` | `title`、`description?`、`owner?` | 创建任务，返回 `T<n>` |
| `task_update` | `id`，以及 `status?`/`title?`/`description?`/`owner?`/`note?` | 更新字段；`note` 追加摘要；`owner`/`description` 传空串表示清空 |
| `task_list` | `all?` | 默认只列未完成（不含 `done/dropped`），`all=true` 列全部 |
| `question_add` | `question`、`owner?` | 创建问题，返回 `Q<n>` |
| `question_answer` | `id`、`answer` | 回答问题并记为 `answered` |
| `question_list` | `all?` | 默认只列 `open` |
| `message` | `text`、`to?` | `to` 为收件会话 id（见 `status` 的 `me`）；省略即广播 |
| `inbox` | `peek?` | 取本会话未读（一次最多 50 条）并标记已读；`peek=true` 只看不标记 |

行为细节：

- 会话身份 = DSH 的 SessionId，由工具从 `exec.agent` 自动取，不需要手动传。
- 消息为**拉取式**：对方要调用 `inbox` 或 `status` 才能看到；不会主动推送进对话。
- 任何会话都可以创建/更新任务与问题；主会话锁只约束 `brief_set`、`handover_set` 和 `release`。
- 任务最多 300 条、问题 300 条；消息保留最近 400 条。`owner` 只是自由文本标签，用于说明「谁负责」，不做强制鉴权。
- 只读操作（`status` / `task_list` / `question_list`）不会创建账本文件；首次写操作（含把消息标记为已读的 `inbox`）才会落盘 `state.json`。系统提示词引导只在账本文件存在后出现（工具描述始终可见）。

## 并发与健壮性

- 写入流程：写操作先尝试 `open(lock, 'wx')` 拿排他锁（等锁最多 5 秒、20 ms 抖动重试）→ 读 `state.json` → 应用修改 → 临时文件 + `rename` 原子写 `state.json` 与 `LEDGER.md` → 释放锁。
- 正常持有的锁不会过期；锁文件超过 20 秒未更新会被视为崩溃残留并清理。
- `state.json` 损坏时给出明确的 JSON 错误，不会静默重置。
- 主会话存活性：同进程内查 `agents` 服务（会话已归档/不存在即视为可接替）；跨进程用 `process.kill(pid, 0)`。拿不到判断依据时按「仍存活」保守处理，此时需要持有者自己 `release`。没有心跳线程。

## 给 agent 的典型流程

1. 新会话先调 `session_master(action="status")`：看主会话是谁、读 brief / handover、看未完成任务和未读消息数。
2. 要接手协调且没有主会话（或已有主会话已死）：`claim(label="planner")`，然后 `brief_set` 写清目标、规则、验收标准与关键文件路径。
3. 过程中用 `task_add` / `task_update` / `question_add` / `question_answer` 记录，用 `message` 通知相关会话。
4. 结束或交接前：`handover_set` 写清已完成什么、下一步、阻塞点；不再当协调者时 `release`。

## 开发与测试

```bash
cd dsh-session-master
node --test test/*.test.mjs     # 16 个测试：账本逻辑 12 个 + 插件契约 4 个
```

测试覆盖：锁冲突/释放/死主接替、任务与问题 CRUD、广播与定向消息及已读语义、并发 20 次 `task_add` 不丢数据、陈旧锁清理、原子写与镜像内容、目录越界拒绝、插件注册、提示词切换、配置项。

## 限制与后续想法

- 消息靠对方主动拉取，没有推送；没有 Web UI 或 dashboard。
- 没有实现 agent 注册表、代码/文档全文检索索引、token/成本统计、生命周期 hooks。
- 不做跨设备同步；同一工作目录的所有会话共享，不同目录各自独立。
- 如果以后 DSH 官方把「多会话共享任务账本」做进核心，本插件可以整体停用，`state.json` 仍可读。

## 许可

MIT。灵感来自 [lsliwko/session-master-kit](https://github.com/lsliwko/session-master-kit)（未复制其代码，仅借鉴其问题与概念划分）。
