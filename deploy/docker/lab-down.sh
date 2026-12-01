#!/usr/bin/env bash
# 一键清场——容器、卷、Lab 目录全删（验证数据不残留）
# 用法：bash deploy/docker/lab-down.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MAIN_ROOT="$(cd "$(git -C "$ROOT" rev-parse --git-common-dir)/.." && pwd)"
ROOT_HOST="$(echo "$MAIN_ROOT" | cut -d/ -f1-3)"
# 默认值与 lab-up.sh 同源（git 推断主仓根再取 /Users/<user> 前缀，不依赖 $HOME——
# 执行环境 HOME 可能非真实用户目录）
LAB_DIR="${LAB_DIR:-$ROOT_HOST/otter-docker-lab}"
DOCKER_BIN="${DOCKER_BIN:-docker}"

# compose.yaml 含 ${LAB_DIR}/${LAB_PORT} 插值——不注入会空串渲染（warning 实锤、
# config 卷挂载渲染为 /config.yaml:ro，容器/卷定位漂移；检视首轮发现② @ 2026-12-01）
export ROOT LAB_DIR
export LAB_PORT="${LAB_PORT:-13200}"

CLEANED_CONTAINERS=1
if "$DOCKER_BIN" info >/dev/null 2>&1; then
  "$DOCKER_BIN" compose -f "$SCRIPT_DIR/compose.yaml" down -v || true
  # 零残留承诺自证：down 后容器仍在 → 保留 Lab 目录并以非零退出（不静默残留）
  if "$DOCKER_BIN" ps -a --filter name=otter-dclab-hub --format '{{.Names}}' | grep -qx otter-dclab-hub; then
    echo "⚠ 容器 otter-dclab-hub 清场后仍残留——Lab 目录保留（证据/配置在场），请人工核查后删除" >&2
    CLEANED_CONTAINERS=0
  fi
else
  echo "（docker daemon 未运行——容器/卷已在运行时停止时清理，跳过 compose down）"
fi

if [ "$CLEANED_CONTAINERS" -eq 0 ]; then
  echo "✗ 清场未完成（容器残留）" >&2
  exit 1
fi

# rm 防呆（检视首轮发现④ @ 2026-12-01）：仅默认 Lab 路径（$ROOT_HOST/otter-docker-lab，
# 即 ~/otter-docker-lab）自动删除；LAB_DIR 被覆写到其他路径时删除半径失控——拒绝自动删除
EXPECTED_LAB_DIR="$ROOT_HOST/otter-docker-lab"
if [ "$LAB_DIR" != "$EXPECTED_LAB_DIR" ]; then
  echo "✗ LAB_DIR=$LAB_DIR 非默认 Lab 路径（$EXPECTED_LAB_DIR）——rm 防呆触发，不自动删除；目录请人工清理" >&2
  exit 2
fi

if [ -d "$LAB_DIR" ]; then
  rm -rf "$LAB_DIR"
  echo "✅ Lab 目录已删除：$LAB_DIR"
else
  echo "（Lab 目录不存在，跳过）"
fi
echo "✅ 清场完成"
