# dsh-session-master

A project-scoped, zero-dependency **cross-session coordination ledger** for DeepSeek Harness (DSH), inspired by [lsliwko/session-master-kit](https://github.com/lsliwko/session-master-kit). It ships one model-facing tool, `session_master`.

## Why

DSH already has subagents, worktrees, goals and a per-session Timeline tree. What it lacks is state shared between **separate sessions of the same project** (two GUI session tabs, another `dsh` in a terminal, another client). This plugin is the shared whiteboard those sessions can read and update.

| session-master-kit concept | Here |
| --- | --- |
| master session lock | `claim` / `release`; a live holder cannot be stolen, a dead holder can be replaced |
| task ledger | `task_add` / `task_update` / `task_list`, ids `T1…`, states `open / doing / blocked / done / dropped`, append-only notes |
| question ledger | `question_add` / `question_answer` / `question_list`, ids `Q1…` |
| messages / inbox | `message` (direct or broadcast) + pull-based `inbox` with per-session read marks |
| brief / handover | `brief_set` / `handover_set` (master writes, everyone reads) |
| dashboard | generated `LEDGER.md` mirror next to the JSON truth |
| agent registry, search indexes, hooks, token telemetry | **not implemented** — DSH has its own agents, lifecycle and usage views |

Data lives in `<working directory>/.dsh/session-master/`:

- `state.json` — single source of truth (`version: 1`)
- `LEDGER.md` — regenerated after every write for humans
- `lock` — short-lived write lock (exists only during a write)

## Install

Clone the repository, then use the DSH plugin manager with the local package directory:

```bash
git clone https://github.com/nevergow/dsh-session-master.git
```

```
plugin_manager install_bundle  target=/absolute/path/to/dsh-session-master
```

or hand the folder to DSH's plugin installer. `package.json` declares `dsh.bundle.patch`; `cordis.patch.yml` inserts the `session-master` plugin row. Uninstalling the plugin leaves ledger files in place.

> Note: `plugin_manager install_bundle` links the plugin directory into the profile (`link:`). Do not move or delete the source directory; after editing the source, reinstall or reload DSH for changes to take effect.

## Config

| key | default | meaning |
| --- | --- | --- |
| `dir` | `.dsh/session-master` | ledger directory, resolved against the session working directory; must stay inside it |
| `prompt` | `true` | append a short system-prompt pointer once the ledger exists |

Profile `cordis.patch.yml` override:

```yaml
- id: session-master
  name: dsh-session-master
  config:
    dir: .dsh/session-master
    prompt: true
```

## Tool: `session_master`

| action | args | notes |
| --- | --- | --- |
| `status` | — | read-only overview: master, brief, handover, last 30 open tasks, 15 open questions, unread count, `me` |
| `claim` / `release` | `label?` / — | master lock; claiming while a live master holds it fails with the holder's id |
| `brief` / `brief_set` | — / `brief` | write requires the master |
| `handover` / `handover_set` | — / `handover` | write requires the master |
| `task_add` | `title`, `description?`, `owner?` | returns `T<n>` |
| `task_update` | `id`, `status?` `title?` `description?` `owner?` `note?` | `note` appends a progress note; empty string clears `owner`/`description` |
| `task_list` | `all?` | default hides `done`/`dropped` |
| `question_add` / `question_answer` / `question_list` | `question`, `owner?` / `id`, `answer` / `all?` | ids `Q<n>` |
| `message` | `text`, `to?` | `to` = recipient session id (from `status.me`); omit to broadcast |
| `inbox` | `peek?` | returns up to 50 unread and marks them read; `peek: true` leaves them unread |

Session identity is taken from `exec.agent`, never passed by hand. Messages are pull-only: the peer sees them on its next `inbox`/`status`. Any session may edit tasks and questions; the master lock only guards `brief_set`, `handover_set` and `release`. Limits: 300 tasks, 300 questions, last 400 messages kept. Read-only calls create no files; the prompt pointer appears after the first write.

## Concurrency

Writes take an exclusive `lock` file (`open(..., 'wx')`, 5 s timeout, jittered retry), read state, apply, atomically write `state.json` and `LEDGER.md` via temp file + `rename`, then release. A lock older than 20 s is treated as a crash leftover. Corrupt state yields an explicit error instead of a silent reset. Master liveness: in-process sessions are looked up through the `agents` service; other pids via `process.kill(pid, 0)`; unknown is conservatively treated as alive.

## Typical flow

1. New session → `status`: who is master, read brief/handover, open tasks, unread count.
2. No live master → `claim(label)`, then `brief_set` with goal, rules, acceptance criteria and key paths.
3. Work: `task_add` / `task_update` / `question_add` / `question_answer`, notify with `message`.
4. Before ending: `handover_set`; `release` if stepping down.

## Test

```bash
node --test test/*.test.mjs   # 16 tests: ledger logic + plugin contract
```

## License

MIT. Concept inspiration only; no code was copied from session-master-kit.
