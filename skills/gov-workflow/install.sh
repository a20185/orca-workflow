#!/bin/bash
# 把 gov-workflow skill 安装到各 coding agent 的 skill 目录，并记下 gov 仓库的位置。
#
# 用法：bash install.sh [--claude <目录>] [--codex <目录>] [--gov-repo <路径>] [--dry-run]
#   --claude    Claude Code 的 skill 目录，默认 ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills
#   --codex     Codex 的 skill 目录，默认 ${CODEX_HOME:-$HOME/.codex}/skills
#   --gov-repo  gov 仓库的位置，默认是本 skill 所在的仓库
#   --dry-run   只显示要装到哪里，不动任何文件
#
# omp 不用单独装：它直接读 Claude Code 的 skill 目录。
# 源码改过之后重新运行一次，各处就是最新内容。
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLAUDE="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
CODEX="${CODEX_HOME:-$HOME/.codex}/skills"
GOV_REPO="$(cd "$SRC/../.." && pwd)"
DRY=0

usage() { sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --claude) CLAUDE="$2"; shift 2 ;;
    --codex) CODEX="$2"; shift 2 ;;
    --gov-repo) GOV_REPO="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "不认识的参数：$1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ ! -f "$GOV_REPO/src/server.ts" ]; then
  echo "这个路径不是 gov 仓库，里面没有 src/server.ts：$GOV_REPO" >&2
  exit 1
fi

for dest in "$CLAUDE/gov-workflow" "$CODEX/gov-workflow"; do
  if [ "$DRY" -eq 1 ]; then
    echo "将安装到 $dest"
    continue
  fi
  mkdir -p "$dest"
  rsync -a --delete --exclude 'test/' "$SRC/" "$dest/"
  echo "已安装到 $dest"
done

if [ "$DRY" -eq 1 ]; then
  echo "gov 仓库位置将记为 $GOV_REPO"
  exit 0
fi

mkdir -p "$HOME/.gov"
node - "$HOME/.gov/config.json" "$GOV_REPO" <<'JS'
const fs = require('node:fs');
const [file, govRepo] = process.argv.slice(2);
let config = {};
if (fs.existsSync(file)) {
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`${file} 不是合法的 JSON，没有改动它。请先修好或删掉它再运行。`);
    process.exit(1);
  }
}
fs.writeFileSync(file, `${JSON.stringify({ ...config, govRepo }, null, 2)}\n`, { mode: 0o600 });
console.log(`gov 仓库位置已记入 ${file}`);
JS
