#!/usr/bin/env bash
# 只切换灰度托管方式，不构建、不传输、不安装依赖。输入必须是已部署的同一批 release。
set -euo pipefail

HUB_UNIT=otter-buddy-gray.service
CONNECTOR_UNIT=otter-buddy-gray-connector.service
DATA_DIR=/var/lib/otter-buddy-gray/data
CONFIG_PATH=/var/lib/otter-buddy-gray/config.yaml
HUB_URL=http://127.0.0.1:13100
NODE_BIN=/opt/node24/bin/node
UNIT_DIR=/etc/systemd/system
CONNECTOR_HOME="$DATA_DIR/hub-connector-home"
APPLY=0
RELEASE_ROOT=
EXPECTED_DIGEST=
EXPECTED_DEVICE_ID=
EXPECTED_DEVICE_NAME="hub-$(hostname)"
MIGRATION_RECORD=
SWITCH_STARTED=0
SWITCH_SUCCEEDED=0
RENDERED_DIR=

cleanup() {
  local rc=$?
  if [ -n "$RENDERED_DIR" ] && [ -d "$RENDERED_DIR" ]; then rm -rf "$RENDERED_DIR"; fi
  if [ "$SWITCH_STARTED" = 1 ] && [ "$SWITCH_SUCCEEDED" != 1 ]; then
    echo "SWITCH_INCOMPLETE: 已进入安装/重启阶段但未满足全部就绪判据；不要把它当作切换成功。按迁移记录执行批准的回滚。" >&2
  fi
  trap - EXIT
  exit "$rc"
}
trap cleanup EXIT

usage() {
  cat >&2 <<'USAGE'
只切换灰度托管方式，不构建、不传输、不安装依赖。
用法（先在 release 内 --check，再经批准 --apply）：
  sudo bash deploy/ecs/gray/switch-executor-isolation.sh \
    --release-root /opt/otter-buddy-gray/releases/<40位commit> \
    --expected-digest <构建批次记录的sha256> \
    --expected-device-id <既有设备ID> \
    [--expected-device-name hub-<hostname>] \
    --migration-record <已填写差异解释与回滚的记录文件> [--apply]

只计算当前 release 摘要（用于与构建批次记录对照）：
  /opt/node24/bin/node deploy/ecs/gray/release-preflight.mjs \
    --release-root /opt/otter-buddy-gray/releases/<40位commit> --print-digest

check/apply 均须以 root 运行并带迁移记录；记录须已存在、非空且非符号链接；所有持久和 /run unit drop-in
已由操作者核对、记录并移出生效路径。本脚本不擅自删除 drop-in，也不自动配对或改身份。
USAGE
  exit 2
}

fail() {
  echo "PREFLIGHT_FAILED: $*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --release-root|--expected-digest|--expected-device-id|--expected-device-name|--migration-record)
      [ "$#" -ge 2 ] || usage
      case "$1" in
        --release-root) RELEASE_ROOT=$2 ;;
        --expected-digest) EXPECTED_DIGEST=$2 ;;
        --expected-device-id) EXPECTED_DEVICE_ID=$2 ;;
        --expected-device-name) EXPECTED_DEVICE_NAME=$2 ;;
        --migration-record) MIGRATION_RECORD=$2 ;;
      esac
      shift 2
      ;;
    *) usage ;;
  esac
done
[ -n "$RELEASE_ROOT" ] && [ -n "$EXPECTED_DIGEST" ] && [ -n "$EXPECTED_DEVICE_ID" ] || usage
[[ "$RELEASE_ROOT" =~ ^/opt/otter-buddy-gray/releases/[0-9a-f]{40}$ ]] \
  || fail "release root 必须是 /opt/otter-buddy-gray/releases/<40位小写commit>"
[[ "$EXPECTED_DIGEST" =~ ^[0-9a-f]{64}$ ]] || fail "expected digest 必须是64位小写sha256"
[ -x "$NODE_BIN" ] || fail "Node 不可执行：$NODE_BIN"
[ "$(id -u)" = 0 ] || fail "必须以 root 运行（需要读取现有进程环境和写 systemd unit）"
[ -f "$MIGRATION_RECORD" ] && [ ! -L "$MIGRATION_RECORD" ] && [ -s "$MIGRATION_RECORD" ] \
  || fail "迁移记录必须已存在、非空且不是符号链接；记录操作者、有效unit/drop-in差异解释与回滚"
if [ "$APPLY" != 1 ]; then
  echo "CHECK_ONLY: 不安装 unit、不重启服务；apply 还需显式 --apply"
fi

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
[ "$SCRIPT_DIR" = "$RELEASE_ROOT/deploy/ecs/gray" ] \
  || fail "必须从待切换 release 内运行本入口，避免预检脚本与目标代码不同批"
[ -d "$RELEASE_ROOT" ] && [ ! -L "$RELEASE_ROOT" ] || fail "release root 不是非符号链接目录"
[ "$("$NODE_BIN" "$SCRIPT_DIR/release-preflight.mjs" --release-root "$RELEASE_ROOT" --print-digest)" = "$EXPECTED_DIGEST" ] \
  || fail "release 实际摘要与构建批次摘要不符"

EXPECTED_UID=$(id -u ottergray) || fail "缺少 ottergray 用户"
EXPECTED_GID=$(id -g ottergray) || fail "缺少 ottergray 组"
PREFLIGHT_JSON=$("$NODE_BIN" "$SCRIPT_DIR/release-preflight.mjs" \
  --release-root "$RELEASE_ROOT" \
  --expected-digest "$EXPECTED_DIGEST" \
  --expected-device-id "$EXPECTED_DEVICE_ID" \
  --expected-device-name "$EXPECTED_DEVICE_NAME" \
  --expected-uid "$EXPECTED_UID" \
  --expected-gid "$EXPECTED_GID" \
  --data-dir "$DATA_DIR" \
  --config-path "$CONFIG_PATH" \
  --hub-url "$HUB_URL") || exit 1

# 旧 drop-in 可能覆盖新模板的 release、模式或限额；脚本只拒绝，不自动删操作者现场。
for unit in "$HUB_UNIT" "$CONNECTOR_UNIT"; do
  [ ! -L "$UNIT_DIR/$unit" ] || fail "$UNIT_DIR/$unit 是符号链接，拒绝以 root 覆盖未知目标"
  for dropin_dir in "$UNIT_DIR/$unit.d" "/run/systemd/system/$unit.d" "/run/systemd/system.control/$unit.d"; do
    if [ -d "$dropin_dir" ] && find "$dropin_dir" -maxdepth 1 \( -type f -o -type l \) -name '*.conf' -print -quit | grep -q .; then
      fail "$dropin_dir 仍有生效 drop-in；先记录差异并由操作者移出，不能用新模板假装覆盖已消失"
    fi
  done
done

HUB_PID=$(systemctl show "$HUB_UNIT" -p MainPID --value)
[[ "$HUB_PID" =~ ^[1-9][0-9]*$ ]] || fail "现有灰度 Hub 未运行，不能核对进程规范"
mapfile -d '' -t HUB_ARGV < "/proc/$HUB_PID/cmdline"
[ "${HUB_ARGV[2]:-}" = --config ] && [ "${HUB_ARGV[3]:-}" = "$CONFIG_PATH" ] || fail "运行中 Hub 配置路径不符"
HUB_HOME=$(tr '\0' '\n' < "/proc/$HUB_PID/environ" | sed -n 's/^HOME=//p')
[[ "$HUB_HOME" =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "无法从现有 Hub 进程取得规范 HOME"
CURRENT_MODE=$(tr '\0' '\n' < "/proc/$HUB_PID/environ" | sed -n 's/^OTTER_HUB_CONNECTOR_MODE=//p')
[ -z "$CURRENT_MODE" ] && CURRENT_MODE=managed
[ "$CURRENT_MODE" = managed ] || [ "$CURRENT_MODE" = external ] || fail "现有 Hub 模式非法，拒绝覆盖"

MANAGED_PID=
if [ "$CURRENT_MODE" = managed ]; then
  # 首次迁移要求 Hub 与受管 connector 都来自目标批次；外部升级则允许当前进程仍在旧 release。
  [ "${HUB_ARGV[1]:-}" = "$RELEASE_ROOT/dist/src/main.js" ] || fail "受管 Hub main.js 与目标 release 不符"
  [ "$(readlink "/proc/$HUB_PID/cwd")" = "$RELEASE_ROOT" ] || fail "受管 Hub WorkingDirectory 与目标 release 不符"
  MANAGED_COUNT=0
  for child_pid in $(cat "/proc/$HUB_PID/task/$HUB_PID/children"); do
    [ -r "/proc/$child_pid/cmdline" ] || continue
    mapfile -d '' -t CHILD_ARGV < "/proc/$child_pid/cmdline"
    if [ "${CHILD_ARGV[1]:-}" = "$RELEASE_ROOT/dist/src/connector/main.js" ] && printf '%s\0' "${CHILD_ARGV[@]}" | grep -qz '^--managed$'; then
      MANAGED_PID=$child_pid
      MANAGED_COUNT=$((MANAGED_COUNT + 1))
    fi
  done
  [ "$MANAGED_COUNT" = 1 ] || fail "期望恰好一个同 release 的受管 connector，实际 $MANAGED_COUNT"
  mapfile -d '' -t MANAGED_ARGV < "/proc/$MANAGED_PID/cmdline"
  MANAGED_HOME=$(tr '\0' '\n' < "/proc/$MANAGED_PID/environ" | sed -n 's/^HOME=//p')
  [[ "$MANAGED_HOME" =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "受管 connector HOME 不是规范绝对路径"
  [ "$(readlink -f "$MANAGED_HOME")" = "$CONNECTOR_HOME" ] || fail "受管 connector HOME 未解析到既有物理身份目录 $CONNECTOR_HOME"
  managed_arg_value() {
    local key=$1 i
    for ((i = 0; i < ${#MANAGED_ARGV[@]} - 1; i++)); do
      if [ "${MANAGED_ARGV[$i]}" = "$key" ]; then printf '%s\n' "${MANAGED_ARGV[$((i + 1))]}"; return 0; fi
    done
    return 1
  }
  [ "$(managed_arg_value --hub)" = "$HUB_URL" ] || fail "受管 connector --hub 不符"
  MANAGED_WORKSPACE=$(managed_arg_value --workspace-root) || fail "受管 connector 缺 --workspace-root"
  if [[ "$MANAGED_WORKSPACE" = /* ]]; then
    REAL_WORKSPACE=$(readlink -f "$MANAGED_WORKSPACE")
  else
    REAL_WORKSPACE=$(readlink -f "/proc/$MANAGED_PID/cwd/$MANAGED_WORKSPACE")
  fi
  [ "$REAL_WORKSPACE" = "$DATA_DIR" ] || fail "受管 connector --workspace-root 未解析到 dataDir $DATA_DIR"
  printf '%s\0' "${MANAGED_ARGV[@]}" | grep -qz '^--managed$' || fail "受管 connector 缺 --managed"
  # 首启配对成功后 argv 仍保留 --pair；配对状态由身份文件、设备表与凭据一致性判定。
fi

RENDERED_DIR=$(mktemp -d /tmp/gray-executor-isolation.XXXXXX)
sed -e "s|@RELEASE_ROOT@|$RELEASE_ROOT|g" -e "s|@HUB_HOME@|$HUB_HOME|g" \
  "$SCRIPT_DIR/$HUB_UNIT" > "$RENDERED_DIR/$HUB_UNIT"
sed -e "s|@RELEASE_ROOT@|$RELEASE_ROOT|g" \
  "$SCRIPT_DIR/$CONNECTOR_UNIT" > "$RENDERED_DIR/$CONNECTOR_UNIT"
! grep -Eq '@[A-Z_]+@' "$RENDERED_DIR/$HUB_UNIT" "$RENDERED_DIR/$CONNECTOR_UNIT" || fail "unit 模板仍有未渲染占位"
grep -Fx "Environment=OTTER_HUB_CONNECTOR_MODE=external" "$RENDERED_DIR/$HUB_UNIT" >/dev/null
grep -Fx "ExecStart=/opt/node24/bin/node $RELEASE_ROOT/dist/src/main.js --config $CONFIG_PATH" "$RENDERED_DIR/$HUB_UNIT" >/dev/null
grep -Fx "ExecStart=/opt/node24/bin/node $RELEASE_ROOT/dist/src/connector/main.js --hub $HUB_URL --workspace-root $DATA_DIR" "$RENDERED_DIR/$CONNECTOR_UNIT" >/dev/null
grep -Fx "Environment=HOME=$CONNECTOR_HOME" "$RENDERED_DIR/$CONNECTOR_UNIT" >/dev/null
! grep -Eq '^[[:space:]]*(EnvironmentFile=|ExecStart=.*--managed)' "$RENDERED_DIR/$CONNECTOR_UNIT" || fail "connector unit 不得继承 Hub 环境或 managed watch"

if [ "$APPLY" != 1 ]; then
  printf '%s\n' "$PREFLIGHT_JSON"
  echo "CHECK_OK: 同一 release/摘要/身份/HOME/dataDir/台账与当前 $CURRENT_MODE 进程规范均通过；未改任何状态"
  exit 0
fi

# 覆盖前保留机内原 unit 与内容摘要，回滚不依赖操作者凭记忆重建。
UNIT_BACKUP_DIR=$(mktemp -d /var/lib/otter-buddy-gray/executor-isolation-backup.XXXXXX)
chmod 0700 "$UNIT_BACKUP_DIR"
: > "$UNIT_BACKUP_DIR/SHA256SUMS"
for unit in "$HUB_UNIT" "$CONNECTOR_UNIT"; do
  UNIT_SOURCE=$(systemctl show "$unit" -p FragmentPath --value)
  if [ -n "$UNIT_SOURCE" ]; then
    [ -f "$UNIT_SOURCE" ] && [ ! -L "$UNIT_SOURCE" ] || fail "$unit 的 FragmentPath 不是非符号链接普通文件：$UNIT_SOURCE"
    cp -p -- "$UNIT_SOURCE" "$UNIT_BACKUP_DIR/$unit"
    sha256sum "$UNIT_BACKUP_DIR/$unit" >> "$UNIT_BACKUP_DIR/SHA256SUMS"
  fi
done
echo "UNIT_BACKUP_DIR=$UNIT_BACKUP_DIR"

SWITCH_STARTED=1
install -m 0644 "$RENDERED_DIR/$HUB_UNIT" "$UNIT_DIR/$HUB_UNIT"
install -m 0644 "$RENDERED_DIR/$CONNECTOR_UNIT" "$UNIT_DIR/$CONNECTOR_UNIT"
systemctl daemon-reload
systemctl show "$HUB_UNIT" -p ExecStart --value | grep -F "$RELEASE_ROOT/dist/src/main.js" >/dev/null
systemctl show "$HUB_UNIT" -p Environment --value | grep -F 'OTTER_HUB_CONNECTOR_MODE=external' >/dev/null
systemctl restart "$HUB_UNIT"
for _ in $(seq 1 45); do
  if curl -fsS -m 2 "$HUB_URL/api/ping" >/dev/null; then break; fi
  sleep 2
done
curl -fsS -m 2 "$HUB_URL/api/ping" >/dev/null || fail "Hub 在外部模式重启后未通过 /api/ping；不启动执行器"

# systemctl 配置与设备在线都可能与真实进程分叉；成功判据必须读新进程本身。
NEW_HUB_PID=$(systemctl show "$HUB_UNIT" -p MainPID --value)
[[ "$NEW_HUB_PID" =~ ^[1-9][0-9]*$ ]] || fail "重启后 Hub MainPID 无效：$NEW_HUB_PID"
[ "$(systemctl show "$HUB_UNIT" -p ActiveState --value)" = active ] || fail "重启后 Hub unit 不是 active"
[ "$(systemctl show "$HUB_UNIT" -p SubState --value)" = running ] || fail "重启后 Hub unit 不是 running"
RUNNING_HUB_MODE=$(tr '\0' '\n' < "/proc/$NEW_HUB_PID/environ" | sed -n 's/^OTTER_HUB_CONNECTOR_MODE=//p')
[ "$RUNNING_HUB_MODE" = external ] || fail "运行中 Hub 实际模式不是 external；EnvironmentFile 可能覆盖了模板"
mapfile -d '' -t NEW_HUB_ARGV < "/proc/$NEW_HUB_PID/cmdline"
[ "${#NEW_HUB_ARGV[@]}" = 4 ] \
  && [ "${NEW_HUB_ARGV[0]}" = "$NODE_BIN" ] \
  && [ "${NEW_HUB_ARGV[1]}" = "$RELEASE_ROOT/dist/src/main.js" ] \
  && [ "${NEW_HUB_ARGV[2]}" = --config ] \
  && [ "${NEW_HUB_ARGV[3]}" = "$CONFIG_PATH" ] || fail "运行中 Hub argv 与目标 release/配置不符"
[ "$(readlink "/proc/$NEW_HUB_PID/cwd")" = "$RELEASE_ROOT" ] || fail "运行中 Hub cwd 与目标 release 不符"
HUB_CONNECTOR_CHILDREN=0
for child_pid in $(cat "/proc/$NEW_HUB_PID/task/$NEW_HUB_PID/children"); do
  [ -r "/proc/$child_pid/cmdline" ] || continue
  mapfile -d '' -t CHILD_ARGV < "/proc/$child_pid/cmdline"
  if [[ "${CHILD_ARGV[1]:-}" == */dist/src/connector/main.js ]]; then
    HUB_CONNECTOR_CHILDREN=$((HUB_CONNECTOR_CHILDREN + 1))
  fi
done
[ "$HUB_CONNECTOR_CHILDREN" = 0 ] || fail "Hub 仍直接持有 $HUB_CONNECTOR_CHILDREN 个 connector 子进程，隔离未生效"

if [ -n "$MANAGED_PID" ]; then
  for _ in $(seq 1 50); do
    [ ! -e "/proc/$MANAGED_PID" ] || { sleep 0.2; continue; }
    LOCK_PATH="$CONNECTOR_HOME/.otter/connector/instance.lock"
    if [ ! -e "$LOCK_PATH" ]; then break; fi
    LOCK_PID=$(cat "$LOCK_PATH")
    if [[ "$LOCK_PID" =~ ^[0-9]+$ ]] && ! kill -0 "$LOCK_PID" 2>/dev/null; then break; fi
    sleep 0.2
  done
  [ ! -e "/proc/$MANAGED_PID" ] || fail "旧受管 connector 仍存活，禁止双开"
  LOCK_PATH="$CONNECTOR_HOME/.otter/connector/instance.lock"
  if [ -e "$LOCK_PATH" ]; then
    LOCK_PID=$(cat "$LOCK_PATH")
    if [[ "$LOCK_PID" =~ ^[0-9]+$ ]] && kill -0 "$LOCK_PID" 2>/dev/null; then fail "实例锁仍指向存活 PID $LOCK_PID，禁止双开"; fi
    [[ "$LOCK_PID" =~ ^[0-9]+$ ]] || fail "实例锁 PID 无法核实，禁止手动删锁或继续"
  fi
fi

systemctl restart "$CONNECTOR_UNIT"
connector_running() {
  local pid
  [ "$(systemctl show "$CONNECTOR_UNIT" -p ActiveState --value)" = active ] \
    && [ "$(systemctl show "$CONNECTOR_UNIT" -p SubState --value)" = running ] \
    && pid=$(systemctl show "$CONNECTOR_UNIT" -p MainPID --value) \
    && [[ "$pid" =~ ^[1-9][0-9]*$ ]] \
    && [ -d "/proc/$pid" ]
}
for _ in $(seq 1 45); do
  if connector_running && ONLINE_JSON=$("$NODE_BIN" "$SCRIPT_DIR/release-preflight.mjs" \
    --release-root "$RELEASE_ROOT" --expected-digest "$EXPECTED_DIGEST" \
    --expected-device-id "$EXPECTED_DEVICE_ID" --expected-device-name "$EXPECTED_DEVICE_NAME" \
    --expected-uid "$EXPECTED_UID" --expected-gid "$EXPECTED_GID" \
    --data-dir "$DATA_DIR" --config-path "$CONFIG_PATH" --hub-url "$HUB_URL" --require-online 2>/dev/null); then
    break
  fi
  sleep 2
done
[ -n "${ONLINE_JSON:-}" ] || fail "同一设备 ID 未在线或身份/台账复核失败；HTTP 200 不等于执行器就绪"
systemctl enable "$HUB_UNIT" "$CONNECTOR_UNIT" >/dev/null

connector_running || fail "connector unit 未稳定在 active/running，不能把设备在线当作外部执行器就绪"
NEW_CONNECTOR_PID=$(systemctl show "$CONNECTOR_UNIT" -p MainPID --value)
[[ "$NEW_CONNECTOR_PID" =~ ^[1-9][0-9]*$ ]] || fail "connector MainPID 无效：$NEW_CONNECTOR_PID"
[ "$NEW_HUB_PID" != "$NEW_CONNECTOR_PID" ] || fail "Hub 与 connector MainPID 异常相同"
mapfile -d '' -t NEW_CONNECTOR_ARGV < "/proc/$NEW_CONNECTOR_PID/cmdline"
[ "${#NEW_CONNECTOR_ARGV[@]}" = 6 ] \
  && [ "${NEW_CONNECTOR_ARGV[0]}" = "$NODE_BIN" ] \
  && [ "${NEW_CONNECTOR_ARGV[1]}" = "$RELEASE_ROOT/dist/src/connector/main.js" ] \
  && [ "${NEW_CONNECTOR_ARGV[2]}" = --hub ] \
  && [ "${NEW_CONNECTOR_ARGV[3]}" = "$HUB_URL" ] \
  && [ "${NEW_CONNECTOR_ARGV[4]}" = --workspace-root ] \
  && [ "${NEW_CONNECTOR_ARGV[5]}" = "$DATA_DIR" ] || fail "在线设备的 connector 进程 argv 与外部 unit/release 不符"
[ "$(readlink "/proc/$NEW_CONNECTOR_PID/cwd")" = "$RELEASE_ROOT" ] || fail "connector cwd 与目标 release 不符"
RUNNING_CONNECTOR_HOME=$(tr '\0' '\n' < "/proc/$NEW_CONNECTOR_PID/environ" | sed -n 's/^HOME=//p')
[ "$RUNNING_CONNECTOR_HOME" = "$CONNECTOR_HOME" ] || fail "connector 实际 HOME 与既有身份目录不符"
grep -F "/system.slice/$HUB_UNIT" "/proc/$NEW_HUB_PID/cgroup" >/dev/null
grep -F "/system.slice/$CONNECTOR_UNIT" "/proc/$NEW_CONNECTOR_PID/cgroup" >/dev/null

check_property() {
  local unit=$1 property=$2 expected=$3 actual
  actual=$(systemctl show "$unit" -p "$property" --value)
  [ "$actual" = "$expected" ] || fail "$unit $property=$actual，期望 $expected"
}
check_property "$HUB_UNIT" MemoryHigh $((440 * 1024 * 1024))
check_property "$HUB_UNIT" MemoryMax $((650 * 1024 * 1024))
check_property "$HUB_UNIT" MemorySwapMax $((320 * 1024 * 1024))
check_property "$HUB_UNIT" TasksMax 128
check_property "$CONNECTOR_UNIT" MemoryHigh $((320 * 1024 * 1024))
check_property "$CONNECTOR_UNIT" MemoryMax $((384 * 1024 * 1024))
check_property "$CONNECTOR_UNIT" MemorySwapMax 0
check_property "$CONNECTOR_UNIT" TasksMax 128
check_property "$HUB_UNIT" CPUQuotaPerSecUSec 1s
check_property "$CONNECTOR_UNIT" CPUQuotaPerSecUSec 500ms

SWITCH_SUCCEEDED=1
printf '%s\n' "$ONLINE_JSON"
echo "SWITCH_OK: 运行中 Hub 确为 external 且无 connector 子进程；外部 unit active/running，目标 release 的 connector 进程与同一设备在线；独立 cgroup 和有效限额已核对。旧 unit 备份：$UNIT_BACKUP_DIR"
