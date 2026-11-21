# deploy/nix/ —— gov 环境的工具与依赖锁定面（T7.1 / P0.5）

## 定位与边界（已裁定，不重开）

Nix 在 gov 环境里只承担一件事：**锁定任务可用工具与依赖的版本**。
文件权限隔离与资源限制仍由 Docker 双层挂载 + `scripts/orca-vm/create.sh`
固定参数承担（见 `deploy/README.md`）。本目录：

- 不做任何 chmod/ulimit/权限语义；
- 不进入容器镜像（镜像工具面真源仍是 `deploy/docker/Dockerfile`）；
- 不执行全局 profile 删除、`nix-collect-garbage` 或 `nix store gc`——
  清理只发生在 `gc-root-remove` 对单个任务 root 的逐一删除。

## 组件

| 文件 | 职责 |
|---|---|
| `flake.nix` | 工具面定义单一真源：`toolPackageNames` 同时驱动 devShell、buildEnv 与静态自检 probe |
| `flake.lock` | 锁定 nixpkgs 输入 rev，**提交入库**（生成规程见下） |
| `gov-nix` | 唯一入口脚本：`preflight` / `env` / `gc-root-register` / `gc-root-remove` / `gc-root-list` |
| `state/`（不入库） | `GOV_NIX_STATE_DIR` 指到仓库内时的落点；默认在 `${XDG_STATE_HOME:-~/.local/state}/gov/nix`（含 `registry.jsonl` 与 `gcroots.d/`） |

工具面（nixos-25.05 锁定）：`nodejs_24`（与容器 Node 24 对齐）、`git`、
`jujutsu`（0.29.0）、`ripgrep`。增删工具 = 显式改 `toolPackageNames`，
随后在有 nix 的宿主上重锁 `flake.lock` 并提交。

## 失败关闭契约

`gov-nix` 对下列情况一律非零退出并输出单行 JSON 回执
（`{"schemaVersion":1,"ok":false,"stage":...,"message":...}`，与
`scripts/orca-vm/` 回执约定一致），**绝不静默回退到系统包**：

| stage | 含义 |
|---|---|
| `nix-missing` | 本机无 nix（当前开发宿主即此态） |
| `nix-version` | nix 低于下限 2.13 或版本不可解析 |
| `lock-missing` | `flake.lock` 不存在（锁未生成，不是可跳过态） |
| `lock-stale` | `flake.lock` 与 `flake.nix` inputs 不匹配 |
| `eval` | flake 评估失败（含语法错误） |
| `nix-store` / `nix-config` | store/daemon 不可达、系统配置不可读 |
| `package-missing` | 工具属性名在锁定的 nixpkgs 中不存在 |
| `gcroot-build` | `nix build .#gov-task-tools` 失败 |
| `gcroot-scan-dir` | 找不到可写的 nix GC 扫描目录 |
| `registry` | 状态目录/registry.jsonl 不可维护（含损坏行，fail-closed） |
| `usage` | taskId 非法（空、超 128 字符、含 `/`） |

回执分类中 lock-stale 与 eval 依赖 stderr 关键词区分，只为可诊断；
两者都失败关闭，语义不受分类影响。

## gc root 生命周期（与任务 ID 一一对应）

1. **登记**（create 初始化点）：`gov-nix gc-root-register <taskId>`
   - 四道门（nix 存在/lock 存在/评估探针/工具属性名）全过后，
     `nix build --no-update-lock-file -o $STATE/gcroots.d/<scanName> .#gov-task-tools`；
   - 间接 root：在 nix GC 会扫描的目录里放符号链接指向 out-link（官方
     GC roots 机制：扫描目录及其子目录里的 symlink）。扫描目录发现序：
     `GOV_NIX_GCROOTS_SCAN_DIR` 覆盖 → `/nix/var/nix/gcroots/per-user/<user>`
     → `/nix/var/nix/gcroots`；都不可写即失败关闭——登记进不被扫描的
     目录等于假保护；
   - `scanName = gov-nix-<sanitized>-<sha256 前 8 位>`：sanitization 同形
     taskId（如 `gt x` 与 `gt_x`）靠哈希后缀区分，永不碰撞；
   - registry.jsonl 按 taskId upsert（重复登记幂等，`replaced:1`）。
2. **清理记录**（destroy 清理点）：`gov-nix gc-root-remove <taskId>`
   按 registry 登记的 root/scanLink **逐项删除**（不重算命名），并删掉
   该 registry 行；已不存在视为成功（幂等）。不需要 nix；registry 维护
   需要 python3。绝不触碰其他任务的 root，绝不触发全局 GC。
3. **盘点**：`gov-nix gc-root-list` 列出全部登记与存活状态。

与 `scripts/orca-vm/` 的接线（create 成功后登记、destroy 删除容器后清理
root）是后续阶段的装配点；本阶段交付入口与记录面，不改那两个脚本。

## flake.lock 规程

`flake.nix` 的输入用分支 ref（`github:NixOS/nixpkgs/nixos-25.05`），
评估始终吃 `flake.lock` 钉住的 rev，不追分支头。

- **首次生成 / 升级**：在有 nix（≥2.13）的宿主上，本目录内执行
  `nix flake lock`（升级用 `nix flake update`），把生成的 `flake.lock`
  提交入库。
- **当前状态**：开发宿主（macOS，Determinate Nix 2.35.6）已安装 nix，
  `flake.lock` 已生成并提交（`f907706`）；preflight 四门实测通过。
  真实验证序列的实测记录见 `execution/phase-0.6-p05-verify.log`（P0.6）。
- 修改 `toolPackageNames` 后必须重锁；旧 lock 下新工具名会在
  `package-missing` 门被点名拦截。

## 验证（在 nix 宿主上执行）

```bash
deploy/nix/gov-nix preflight                       # 四道门
deploy/nix/gov-nix env -c node --version           # 第 1 次启动
deploy/nix/gov-nix env -c 'node --version; jj --version; git --version; rg --version' > /tmp/v1
deploy/nix/gov-nix env -c 'node --version; jj --version; git --version; rg --version' > /tmp/v2
diff /tmp/v1 /tmp/v2                                # 同一输入两次工具版本一致
deploy/nix/gov-nix gc-root-register gt-a && deploy/nix/gov-nix gc-root-register gt-b
deploy/nix/gov-nix gc-root-list                     # 两条登记，与任务 ID 一一对应
deploy/nix/gov-nix gc-root-remove gt-a && deploy/nix/gov-nix gc-root-list   # gt-b 原样存活
```

工具版本一致性由 lock 的 rev + narHash 决定（同 lock 同输出）；以上序列已在
开发宿主（Determinate Nix 2.35.6）实测，记录见
`execution/phase-0.6-p05-verify.log`。多用户 macOS 安装的注意点：nix 官方
GC 扫描目录（`/nix/var/nix/gcroots/per-user/<user>` 与 `/nix/var/nix/gcroots`）
若均 root 属主不可写，register 按 `gcroot-scan-dir` 失败关闭——用
`GOV_NIX_GCROOTS_SCAN_DIR` 显式指定落点，或由管理员一次性
`sudo mkdir -p /nix/var/nix/gcroots/per-user/<user> && sudo chown <user> /nix/var/nix/gcroots/per-user/<user>` 开通。
逻辑面另有 `test/unit/nix-env.test.ts` 与 `test/isolation/nix/`（双任务隔离）。

## 环境要求

- Nix ≥ 2.13（多用户或单用户安装均可；macOS 官方安装器为多用户）；
- python3（registry 与探针 JSON 处理；macOS 系统自带）。
