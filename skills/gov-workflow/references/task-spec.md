# 任务书字段

任务书是一个 JSON 对象，登记时交给 gov 校验：不认识的字段会被拒绝，必填字段缺了也会被拒绝；`agentPolicy` 可以不写。两个模板：

- `engineering-v2`，默认。比旧格式多出类型、复杂度、风险等级、模型通道。
- `engineering-v1`，旧格式。现有试点脚本用的就是它。

## 两版都有的字段

| 字段 | 写什么 | 注意 |
|---|---|---|
| `problem` | 一句话说清给谁解决什么问题 | `draft` 已用标题填好 |
| `inScope` | 这次要改的目录或文件 | 至少一条 |
| `outOfScope` | 明确不动的部分 | 至少一条 |
| `nonGoals` | 这次不做的事 | 至少一条 |
| `ownedPaths` | 执行者可以改的路径 | 仓库相对路径：不以 `/` 开头，不含 `..`，不留空段 |
| `repoId` | `init` 时登记的仓库名，默认是项目目录名 | 不用改 |
| `target` | `{"kind": "top-level", "bookmark": "分支"}` | 分支必须在 `init` 登记的目标分支里。`draft --branch` 会自动加进去 |
| `baseCommitId` | 起点的提交号 | `draft` 自动填当前的 HEAD |
| `acceptanceCriteria` | 验收标准，至少一条 | 写法见下一节 |
| `agentPolicy` | 执行者和评审者各用哪个 agent、模型、推理强度，或者各用哪条启动命令 | 可以不写。不写的角色用默认值：执行者 `omp`，评审者 `claude`。写法见下两节 |
| `budget` | `maxReviewRounds` 最多几轮评审，至少 1；`maxWallSeconds` 最长多少秒，至少 60；`maxEvidenceBytes` 证据最多多大，至少 1024 | `draft` 给的是 3 轮、4 小时、1 MB |

## 执行者和评审者怎么写

`agentPolicy` 里的 `executor` 和 `reviewer` 各有两种写法：

- 字符串：只有 agent 名。已经登记的任务书用的都是这种写法，例如 `"executor": "opencode"`。
- 对象：可以再写模型和推理强度，也可以写一条启动命令（见下一节）。写了启动命令，就不能再写模型和推理强度。

  ```json
  { "agent": "omp", "model": "zhipu-coding-plan/glm-5.4", "effort": "max" }
  ```

| 字段 | 必填 | 写什么 | 注意 |
|---|---|---|---|
| `agent` | 是 | Orca 里已安装的 agent 名，如 `omp`、`claude`、`codex`、`opencode`、`antigravity` | 登记时不查。认领或建评审时查，没安装就拒绝启动，也不建工作区和容器 |
| `model` | 否 | 模型名。omp 照它自己的模型清单写成「供应商/模型」，清单用 `omp models` 看，例如 `zhipu-coding-plan/glm-5.4`、`commandcode/deepseek/deepseek-v4.1-flash` | 不写就不传，由这个 agent 自己的默认设置决定 |
| `effort` | 否 | 推理强度，如 `low`、`high`、`xhigh`、`max` | 给了 `model` 才能给 |
| `command` | 否 | 一条启动命令，在终端里原样执行，如 `ckim --model k3.1-pro --effort high` | 见下一节。写了它，`model` 和 `effort` 就不能再写，`agent` 只能写 `claude` |

不写 `command` 时，对象里只能有 `agent`、`model`、`effort` 这三个字段，多一个会被拒绝。字段都不能是空的或只有空白。强度写在 `effort` 里，不要接在模型名后面。

已经实测过、Orca 记下的实际生效配置和 agent 自己的会话记录一致的有五个：

| agent | `model` | `effort` |
|---|---|---|
| omp | `zhipu-coding-plan/glm-5.4` | `max` |
| omp | `commandcode/deepseek/deepseek-v4.1-flash` | `max` |
| claude | `glm-5.4` | `max` |
| codex | `gpt-6.2-sol` | `xhigh` |
| antigravity | `gemini-4-neon` | `high` |

别的组合第一次用时，核对 Orca 派工记录里实际生效的配置和这个 agent 自己的会话记录。不要只看执行者自报的模型，它可能报错，也可能报 `unknown`。

不写 `agentPolicy`，或者只写其中一个角色时，缺的角色用默认值：执行者 `omp`，评审者 `claude`。

由 Orca 启动的角色，settings 文件和环境变量不写在任务书里，gov 也不传。它们由 Orca 设置里每个 agent 的默认参数和默认环境变量决定，每次启动这个 agent 都会带上。这样启动的 claude 固定用 Orca 设置里的那一个 settings 文件。要按角色用不同的 settings 文件、模型和推理强度，用下一节的启动命令。

## 用一条启动命令

想让角色用你平时启动 Claude Code 的那条命令，比如带自己的 settings 文件、模型和推理强度的别名，就把命令写进 `command`：

```json
"agentPolicy": {
  "executor": { "agent": "claude", "command": "cloc --model deepseek-v4.1-flash --effort max" },
  "reviewer": { "agent": "claude", "command": "ckim --model k3.1-pro --effort high" }
}
```

写了 `command`，gov 不把 agent 交给 Orca 启动。它在这个角色的工作区里开一个终端，把命令敲进去，等 Claude Code 就绪，再把派工挂到这个终端上。

要知道的几件事：

- `agent` 只能写 `claude`，`model` 和 `effort` 不能再写，它们已经在命令里。gov 不解析、不改写命令，也不替它补参数。命令要写成一行：不能是空的或只有空白，也不能含换行，Orca 把换行当成回车。
- 命令的第一个词要写别名或程序名，不要在前面加 `exec`、`command`、`time` 这类内置命令。gov 靠终端里的 `command not found` 判断命令没有被执行，加了 gov 也能认出来，但多写一层，没有必要。
- 命令要自己带上跳过确认的参数，比如 `--dangerously-skip-permissions`。没有它，执行者会停在确认上。
- Orca 是把命令敲进一个新开的登录 shell。别名只在你的登录 shell 里有，换一台机器、换一个人就多半没有。这时 gov 很快就报「命令没有被执行」，认领回滚，不留东西。
- 命令的第一个字符可能被吃掉，比如 `ckim` 变成 `kim`。原因是新开的 shell 停在了启动提示上等人按键，比如 oh-my-zsh 的更新提示。gov 同样报「命令没有被执行」，并在错误信息里点出终端里执行的是哪个词。
- 登录 shell 启动时自己报的 `command not found` 不算启动失败，比如找不到 `pyenv`。gov 接着等，等到时限再把它写进错误信息。
- gov 只认 Claude Code 的界面来判断就绪，别的 agent 没有验证过。等不到就绪，默认最多等 60 秒，还要受 gov 单个请求 30 秒处理时间的限制，按失败处理。
- 等就绪能等多久，取的是这次请求里剩下的那一段，所以实际常常等不到 60 秒。没等到就绪时，错误信息会写明这次实际等了多久、配置的上限和请求的上限各是多少、开终端之前用掉了多少；这一次算一次启动尝试。
- gov 处理一次请求最多 30 秒，其中要给「把派工挂到终端上」留 13 秒，这一步实测要 8 到 9 秒。建工作区和容器用的时间太长时，gov 不开终端；等就绪用的时间太长时，gov 不把派工挂上去。两种都按失败回滚，不算启动尝试，错误信息会写明是请求时间不够。
- 执行者启动的任何一步确定失败，gov 都先关掉终端，再回滚认领，这次算一次启动尝试，同一个任务 3 次失败后转人工。开终端的结果不确定，或者终端没能关掉时，gov 不回滚，把认领置为结果不确定，交人工处理。
- 命令原样记进 gov 的步骤账本、事件和归档。等不到就绪时，终端画面的最后几行也会记进失败的回执和事件。所以命令里不要写密钥、令牌这类不能入库的内容。
- 和通道不能同时用：这个角色对应的阶段声明了通道，就不能再写 `command`，登记时会拒绝。研究和实验类任务也不支持 `command`。
- 执行者干完活要回报，评审者干活要运行命令。用命令启动的 Claude Code 要不要确认，由命令和它的 settings 文件决定，所以命令里要带上跳过确认的参数。

不写 `command` 的角色还是由 Orca 启动，写法和以前一样。

## 由 Orca 启动的角色

要运行命令的角色，它用的 agent 在 Orca 设置里的权限要设成完全访问，也就是 `full-access`。这样的角色有四个：执行者，它干完活要运行一条命令回报；评审者、研究任务的采集者、实验任务的运行者，干活时都要运行命令。停下来的样子实测过 omp：在 `own` 权限下，它写文件、改文件不用确认，运行命令要人在它的聊天里点同意，没人点任务就完不了。在 Orca 里把 omp 改成完全访问之后，同一个任务不再停。别的 agent 在 `own` 下会不会停，没有测过。启动 worker 的命令没有权限参数，gov 传不了，只能在 Orca 设置里改。

## 验收标准的三种写法

- `command`：在评审工作区里跑一条命令，退出码为 0 才算过。`cwd` 固定写 `review-workspace`，`expectedExit` 固定写 0。

  ```json
  { "type": "command", "criterionId": "check", "config": { "command": ["pnpm", "test"], "cwd": "review-workspace", "expectedExit": 0 } }
  ```

- `artifact`：检查一个产物文件存在，并且大小在范围内。`path` 是仓库相对路径。

  ```json
  { "type": "artifact", "criterionId": "report", "config": { "path": "out/report.md", "minBytes": 10, "maxBytes": 500000 } }
  ```

- `manual`：人工验收，写清看什么。

  ```json
  { "type": "manual", "criterionId": "accept", "config": { "description": "弱网下登录一次，确认会自动重试" } }
  ```

同一个任务书里 `criterionId` 不能重复。

## 只有 engineering-v2 才有的字段

| 字段 | 写什么 |
|---|---|
| `workType` | 固定写 `engineering` |
| `complexity` | `simple`、`medium` 或 `complex`。只影响给执行者的材料写多细，不决定评审几轮 |
| `riskLevel` | `low`：实现后评审一次。`medium`：先审方案，再审实现。`high`：方案、实现都审，再由第三方做终审 |
| `stageChannels` | 某个阶段用哪个模型通道。阶段名是 `executor`（执行者）或 `reviewer`（评审者），形如 `{"reviewer": "通道名"}`。通道要先在 gov 配置里登记。不需要就留空 `{}`。通道生效时启动的是通道自己的 agent，任务书给这个角色写的其余内容都不起作用，所以登记时有四种情况会被拒绝：这个角色写了 `model` 或 `effort`；这个角色写了 `command`；这个角色没有写；这个角色点名的 agent 不是 `opencode`、`claude`、`codex`。要用通道，就把这个角色写成这三个之一，例如 `"executor": "opencode"`；要点名别的 agent 或写模型和强度，就不要给这个阶段声明通道 |

## 怎么写好

- 范围写路径，不写愿望。`src/login` 可以检查，「优化登录」没法检查。
- 每条验收标准都要能被别人照着检验一遍。
- 「不做的事」写具体，免得执行者顺手改了不该改的地方。
- 风险等级由提任务的人定。拿不准时取更高的一档。
