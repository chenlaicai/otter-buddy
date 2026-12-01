#!/usr/bin/env bash
# 一键清场——容器、卷、Lab 目录全删（验证数据不残留）
# 用法：bash deploy/docker/lab-down.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB_DIR="${LAB_DIR:-$HOME/otter-docker-lab}"
DOCKER_BIN="${DOCKER_BIN:-docker}"

export ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

if "$DOCKER_BIN" info >/dev/null 2>&1; then
  "$DOCKER_BIN" compose -f "$SCRIPT_DIR/compose.yaml" down -v || true
else
  echo "（docker daemon 未运行——容器/卷已在运行时停止时清理，跳过 compose down）"
fi

if [ -d "$LAB_DIR" ]; then
  rm -rf "$LAB_DIR"
  echo "✅ Lab 目录已删除：$LAB_DIR"
else
  echo "（Lab 目录不存在，跳过）"
fi
echo "✅ 清场完成"
