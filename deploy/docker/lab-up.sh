#!/usr/bin/env bash
# 本机 Docker 模拟云端验证环境——一键拉起
# 用法：bash deploy/docker/lab-up.sh
# 前置：docker CLI + daemon 可用（OrbStack：open -a OrbStack；Docker Desktop：open -a Docker）
#       本仓 web/node_modules 已安装（web build 需要；缺失时脚本自动补 npm ci）
# 效果：容器 hub 监听 127.0.0.1:13200（宿主），数据/配置收在 ~/otter-docker-lab/（仓外），
#       与生产 hub(:3000)、alpha 实例(:3100-3198) 三维隔离；清场走 lab-down.sh。
# 注意：LAB_DIR/DOCKER_BIN 不依赖 $HOME（执行环境 HOME 可能非真实用户目录）——
#       默认值从 git 推断主仓根再取 /Users/<user> 前缀，可被环境变量覆写。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MAIN_ROOT="$(cd "$(git -C "$ROOT" rev-parse --git-common-dir)/.." && pwd)"
ROOT_HOST="$(echo "$MAIN_ROOT" | cut -d/ -f1-3)"
LAB_DIR="${LAB_DIR:-$ROOT_HOST/otter-docker-lab}"
LAB_PORT="${LAB_PORT:-13200}"
CONFIG_SOURCE="${CONFIG_SOURCE:-$MAIN_ROOT/config/config.yaml}"
if [ -x "$ROOT_HOST/.orbstack/bin/docker" ]; then
  DOCKER_BIN="${DOCKER_BIN:-$ROOT_HOST/.orbstack/bin/docker}"
else
  DOCKER_BIN="${DOCKER_BIN:-docker}"
fi
# compose 入口探测：优先插件形态（docker compose），回落独立二进制（docker-compose）
if "$DOCKER_BIN" compose version >/dev/null 2>&1; then
  COMPOSE=("$DOCKER_BIN" compose)
elif [ -x "$ROOT_HOST/.orbstack/bin/docker-compose" ]; then
  COMPOSE=("$ROOT_HOST/.orbstack/bin/docker-compose")
else
  echo "✗ 找不到可用 compose（$DOCKER_BIN compose 与 docker-compose 均不可用）" >&2
  exit 1
fi

# 0. daemon 可用性
if ! "$DOCKER_BIN" info >/dev/null 2>&1; then
  echo "✗ docker daemon 不可用——先启动容器运行时（open -a OrbStack / open -a Docker）" >&2
  exit 1
fi

# 1. 本机 build（tsc 产物平台无关；bge 模型下载失败仅降级，容器内 OTTER_EMBEDDING=off 不消费）
echo "==> [1/4] 本仓 build（tsc + tsc-alias）"
(cd "$ROOT" && npx tsc && npx tsc-alias -f)
echo "==> web build"
if [ ! -d "$ROOT/web/node_modules" ]; then
  (cd "$ROOT/web" && npm ci --no-audit --no-fund)
fi
(cd "$ROOT/web" && npm run build)

# 2. 生成隔离 config：主仓 config 结构化拷贝，改端口/DB 路径/口令，llm 段原样保留
# 输出到 $LAB_DIR/config/ 子目录——容器挂载的是目录（设置页写回要在同目录建临时文件再 rename）
CONFIG_OUT="$LAB_DIR/config/config.yaml"
echo "==> [2/4] 生成隔离 config → $CONFIG_OUT"
mkdir -p "$LAB_DIR/data" "$LAB_DIR/config"
# 旧布局迁移：早期把 config.yaml 放 Lab 根，现改到 config/ 子目录（容器挂目录）。
# 直接搬过去以沿用既有口令，避免二次拉起换口令却又撞上运行中容器。
if [ ! -f "$CONFIG_OUT" ] && [ -f "$LAB_DIR/config.yaml" ]; then
  mv "$LAB_DIR/config.yaml" "$CONFIG_OUT"
  echo "    已把旧 $LAB_DIR/config.yaml 迁到 config/ 子目录（沿用原口令）"
fi
# 口令幂等（检视首轮发现③ @ 2026-12-01）：compose up -d 对 config 未变的既有容器不
# recreate——二次拉起若重新生成口令，hub 仍持启动时旧口令，打印新口令登录失败。
# 故既有 config 沿用其口令（gen-lab-config 仍刷新其余 config 内容），仅首次生成随机口令。
if [ -f "$CONFIG_OUT" ]; then
  LAB_PASSWORD="$(sed -n 's/^ *ownerPassword: *//p' "$CONFIG_OUT" | head -1 | sed -e "s/^[\"']//" -e "s/[\"']\$//")"
  if [ -z "$LAB_PASSWORD" ]; then
    echo "✗ 既有 config.yaml 解析不到 ownerPassword——先 bash deploy/docker/lab-down.sh 清场再拉起" >&2
    exit 1
  fi
  echo "    沿用既有 lab config 口令（不轮换——与运行中容器一致）"
else
  if "$DOCKER_BIN" ps --filter name=otter-dclab-hub --format '{{.Names}}' | grep -qx otter-dclab-hub; then
    echo "✗ hub 容器已在运行但 config.yaml 缺失（新生成口令不生效——容器不 recreate），先 bash deploy/docker/lab-down.sh 清场" >&2
    exit 1
  fi
  LAB_PASSWORD="$(openssl rand -hex 8)"
fi
ROOT="$ROOT" node "$SCRIPT_DIR/gen-lab-config.mjs" \
  --source "$CONFIG_SOURCE" \
  --out "$CONFIG_OUT" \
  --db-path "/data/otter-buddy.db" \
  --password "$LAB_PASSWORD"

# 3. 构建镜像（docker build 内置，不依赖 compose buildx 插件）+ compose 起服务
export ROOT LAB_DIR LAB_PORT
echo "==> [3/4] docker build（首次需容器内 npm ci，约 3-8 分钟）"
"$DOCKER_BIN" build -t otter-dclab-hub:lab -f "$SCRIPT_DIR/Dockerfile" "$ROOT"
"${COMPOSE[@]}" -f "$SCRIPT_DIR/compose.yaml" up -d

# 4. 探活（/api/ping 为零依赖 public 探活端点，沿 ECS 部署底座先例）
echo "==> [4/4] 探活轮询（最长 3 分钟）"
for i in $(seq 1 90); do
  if curl -sf "http://127.0.0.1:$LAB_PORT/api/ping" >/dev/null 2>&1; then
    echo ""
    echo "✅ lab hub 探活通过"
    echo "   Web 入口:    http://127.0.0.1:$LAB_PORT"
    echo "   登录口令:    $LAB_PASSWORD"
    echo "   配对流程:    Web 添加设备页生成配对码 → connector --pair <code> --name <名> --hub http://127.0.0.1:$LAB_PORT"
    echo "               （connector 侧用独立 HOME：HOME=$LAB_DIR/connector-home）"
    echo "   清场:        bash deploy/docker/lab-down.sh"
    exit 0
  fi
  sleep 2
done
echo "✗ 3 分钟内探活未通过——日志：${COMPOSE[*]} -f $SCRIPT_DIR/compose.yaml logs --tail 50" >&2
exit 1
