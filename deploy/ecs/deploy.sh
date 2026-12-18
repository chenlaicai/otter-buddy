#!/usr/bin/env bash
# 从本机把构建产物推上 ECS，并重启海獭中枢。
# 用法：在【本机】仓库根跑 bash deploy/ecs/deploy.sh
# 传输统一走 .otter/deploy-keys/ecs-ssh.sh（ssh 管道 + 远端 sudo tar 解包）——
# 单一路径单一身份（admin），不做 rsync 直连双分支。
#
# 落点确定性（配置迁移）：用 `mv -T` 强制把目标当普通文件（目标是遗留目录时直接失败，而不是把文件挪进
# 目录里），迁移后用 `cmp -s` 比对源目标内容、并要求最终落点是普通文件（`-f` 且非 symlink）——
# 避免「打印了迁移成功，实际并不在预期文件」。
#
# 权限边界（配置迁移）：root 的写/改名只作用在 root 控制的路径上（/var/lib/otter-buddy.config.import），
# 最后一步 rename 进服务可写目录——rename 替换目录项、不跟随 symlink，服务账号无法借目录内条目把 root
# 的写引向别处；迁移后权限归位（chmod 0600）以服务账号身份执行，失败只告警不阻断（避免服务账号制造 DoS）。
#
# 只发布海獭中枢；数据迁移由独立的 migrate-* 脚本负责。
set -euo pipefail

# 部署密钥 helper 与仓同目录（.otter/deploy-keys，gitignore）。在 worktree 里跑时该目录
# 只存在于主仓，因此按「相对当前目录 → 主仓根」两级探测，避免在 worktree 里跑直接失败。
DEPLOY_KEY="${DEPLOY_KEY:-.otter/deploy-keys/ecs-ssh.sh}"
if [ ! -f "${DEPLOY_KEY}" ] && git rev-parse --git-common-dir >/dev/null 2>&1; then
  MAIN_ROOT="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)"
  [ -f "${MAIN_ROOT}/.otter/deploy-keys/ecs-ssh.sh" ] && DEPLOY_KEY="${MAIN_ROOT}/.otter/deploy-keys/ecs-ssh.sh"
fi
if [ ! -f "${DEPLOY_KEY}" ]; then
  echo "找不到部署密钥 helper（${DEPLOY_KEY}）——见 deploy/ecs/README.md 的前置说明" >&2
  exit 1
fi
SSH="sh ${DEPLOY_KEY}"
REMOTE_CODE="/opt/otter-buddy"
# macOS 的 resource fork（._*）与 .DS_Store 不是内容，带上线会让文档同步整片报
# Missing frontmatter（实证：一次带上 7914 个 ._*，同步 errors 刷屏）。
export COPYFILE_DISABLE=1

# 只读检查必须在构建、传输和安装 unit 之前。systemd 以 root 读取 EnvironmentFile；
# SSH admin 无法穿过 0700 状态目录，不能用其 test 判断配置是否存在。
$SSH 'set -eu
  env_file=/etc/otter-buddy.env
  state=/var/lib/otter-buddy
  config="$state/config.yaml"
  legacy=/etc/otter-buddy/config.yaml
  if ! sudo test -f "$env_file" || ! sudo test -r "$env_file"; then
    echo "FATAL: systemd 必需的 $env_file 缺失或不可读；参照 ECS 部署说明及旧单元升级记录准备现有环境后再部署。线上未换装。" >&2
    exit 1
  fi
  if sudo test -e "$state" || sudo test -L "$state"; then
    if sudo test -L "$state" || ! sudo -u otter test -d "$state" \
       || ! sudo -u otter test -x "$state" || ! sudo -u otter test -w "$state"; then
      echo "FATAL: 配置父目录必须可写且可进入，并且不能是符号链接：${state}。线上未换装。" >&2
      exit 1
    fi
  fi
  if sudo test -e "$config" || sudo test -L "$config"; then
    if ! sudo test ! -L "$config" || ! sudo -u otter test -f "$config" || ! sudo -u otter test -r "$config"; then
      echo "FATAL: $config 必须是 otter 可读的普通文件且不是符号链接。线上未换装。" >&2
      exit 1
    fi
    if ! sudo -u otter test -w "$config"; then
      echo "FATAL: 配置文件必须可写：${config}。线上未换装。" >&2
      exit 1
    fi
  elif ! sudo test -f "$legacy" || ! sudo test -r "$legacy"; then
    echo "FATAL: 既没有 ${config}，也没有可导入的 ${legacy}。线上未换装。" >&2
    exit 1
  fi'

# 本地构建（dist/ 生成；模型下载失败不阻断——云端嵌入走 off 开关）
npm run build
# Vite 来自 web 的 npm lock。每次重建，旧 dist 即使完整也不能放行。
npm --prefix web ci --include=dev
node -e "require('node:fs').rmSync('web/dist', { recursive: true, force: true })"
npm --prefix web run build
SPA_FINGERPRINT=$(node deploy/ecs/check-spa.mjs artifact)
# Only this restricted token can cross the existing quoted remote command.
if [[ ! "$SPA_FINGERPRINT" =~ ^[a-f0-9]{64}:[a-f0-9]{64}:/assets/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}\.js$ ]]; then
  echo 'invalid SPA build fingerprint' >&2
  exit 1
fi

# 打包（排除本地数据/依赖/模型/密钥目录、本地 config 与 macOS 垃圾文件）→ ssh 管道 → 远端原子换装
tar --exclude='./.git' --exclude='./node_modules' --exclude='./data' --exclude='./models' \
    --exclude='./.otter' --exclude='./.claude' --exclude='./.githooks' \
    --exclude='./config/config.yaml' \
    --exclude='./web/node_modules' \
    --exclude='._*' --exclude='.DS_Store' \
    -czf - ./ \
  | $SSH "cat > /tmp/otter-deploy.tgz \
      && sudo rm -rf ${REMOTE_CODE}.new \
      && sudo mkdir -p ${REMOTE_CODE}.new \
      && sudo tar -xzf /tmp/otter-deploy.tgz -C ${REMOTE_CODE}.new \
      && sudo rsync -a --delete --exclude node_modules --exclude data ${REMOTE_CODE}.new/ ${REMOTE_CODE}/ \
      && sudo rm -rf ${REMOTE_CODE}.new /tmp/otter-deploy.tgz \
      && sudo mkdir -p /var/lib/otter-buddy/data \
      && sudo chown otter:otter /var/lib/otter-buddy /var/lib/otter-buddy/data \
      && if [ -e ${REMOTE_CODE}/data ] && [ ! -L ${REMOTE_CODE}/data ]; then \
           echo \"FATAL: ${REMOTE_CODE}/data 是真实目录（非 symlink）——ln -sfn 不会替换它只会建嵌套链，服务将静默读旧目录。请先人工处置（确认无数据后 rm -rf 或 mv），再重跑部署。\" >&2; exit 1; \
         fi \
      && sudo ln -sfn /var/lib/otter-buddy/data ${REMOTE_CODE}/data \
      && [ \"\$(readlink ${REMOTE_CODE}/data)\" = \"/var/lib/otter-buddy/data\" ] \
      && sudo -u otter test -w /var/lib/otter-buddy/data \
      && { if sudo test ! -e /var/lib/otter-buddy/config.yaml && sudo test ! -L /var/lib/otter-buddy/config.yaml && sudo test -f /etc/otter-buddy/config.yaml; then \
             sudo install -m 600 -o otter -g otter /etc/otter-buddy/config.yaml /var/lib/otter-buddy.config.import \
             && sudo mv -T /var/lib/otter-buddy.config.import /var/lib/otter-buddy/config.yaml \
             && sudo cmp -s /etc/otter-buddy/config.yaml /var/lib/otter-buddy/config.yaml \
             && echo '已把配置迁到 /var/lib/otter-buddy/config.yaml（旧 /etc 文件留备份；内容已比对一致）'; \
           fi; } \
      && sudo test ! -L /var/lib/otter-buddy/config.yaml \
      && sudo -u otter test -f /var/lib/otter-buddy/config.yaml \
      && { sudo -u otter chmod 600 /var/lib/otter-buddy/config.yaml 2>/dev/null \
           || echo 'WARN: 配置权限未能归位 0600（条目异常，请人工检查；不阻断部署）' >&2; } \
      && sudo -u otter test -r /var/lib/otter-buddy/config.yaml \
      && sudo -u otter test -w /var/lib/otter-buddy \
      && sudo -u otter test -w /var/lib/otter-buddy/config.yaml \
      || { echo \"FATAL: data symlink 建链/属主校验失败，或配置读写/父目录可写校验失败（设置保存会 500）\" >&2; exit 1; }"

# 远端：装生产依赖 → 依赖闭包校验 → 重启 → 探活。
# npm ci 在这台机的 onnxruntime-node 安装脚本上会因二进制源不可达而失败（云端本就关闭嵌入），
# 失败时退回「按 lock 就地安装 + 跳过安装脚本」——就地安装不会重建已装的 native 模块
# （better-sqlite3 等），比让 npm ci 半途留下残缺 node_modules 安全。
$SSH "cd ${REMOTE_CODE} \
  && { sudo /opt/node24/bin/npm ci --omit=dev --silent \
       || { echo '⚠ npm ci 失败（已知嵌入二进制源不可达），改按 lock 就地安装并跳过安装脚本' >&2; \
            sudo /opt/node24/bin/npm install --omit=dev --no-audit --no-fund --no-save --ignore-scripts --silent; }; } \
  && for dep in \$(sudo /opt/node24/bin/node -e \"const p=require('${REMOTE_CODE}/package.json');console.log(Object.keys(p.dependencies||{}).join(' '))\"); do \
       sudo test -f ${REMOTE_CODE}/node_modules/\$dep/package.json \
         || { echo \"中枢生产依赖缺失：\$dep\" >&2; exit 1; }; \
     done \
  && echo '中枢依赖闭包完整' \
  && { sudo install -m 644 ${REMOTE_CODE}/deploy/ecs/otter-buddy.service /etc/systemd/system/otter-buddy.service \
       && sudo systemctl daemon-reload \
       && sudo systemctl show otter-buddy -p ExecStart --value | grep -Eq 'argv\[\]=[^;]*main\.js --config /var/lib/otter-buddy/config\.yaml ;'; } \
  || { echo 'FATAL: unit 安装/daemon-reload 失败，或 ExecStart 未指向 /var/lib/otter-buddy/config.yaml（会出现「部署成功但设置仍 500」）' >&2; exit 1; } \
  && sudo systemctl restart otter-buddy \
  && deadline=\$((\$(date +%s) + 90)) \
  && for i in \$(seq 1 45); do \
       [ \$(date +%s) -lt \$deadline ] || break; \
       /opt/node24/bin/node deploy/ecs/check-spa.mjs probe '${SPA_FINGERPRINT}' \
       && exit 0; sleep 2; done \
  && echo 'health check failed: /api/ping or SPA entry/assets not ready within startup retry window (90s / 45 attempts); release may already be installed, see rollback runbook' >&2; exit 1"

echo "== 中枢回环就绪（/api/ping + SPA 首页和入口 JS）"
