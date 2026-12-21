# 中枢容器（ECS 同构形态）——本机 Docker 模拟云端验证（归属见 docs/features 同 ID 特性文档）
# 构建上下文 = 仓根（dist/ 与 web/dist/ 由 lab-up.sh 先在本机 build——tsc 产物是平台无关 JS）。
# 原生依赖必须容器内安装：better-sqlite3 等的 darwin 二进制在 linux 不可加载，
# 挂载宿主 node_modules 的快糙跑路径已被否决（方案「关键设计决策 1」）。
# 全量依赖（含 devDeps）：postinstall 的 patch-package 在 devDependencies，
# --omit=dev 会让 postinstall 失败——pi-durable onSpawn patch 随 npm ci 自动应用。
FROM node:24-bookworm-slim
WORKDIR /opt/otter-buddy
ENV NODE_ENV=production OTTER_EMBEDDING=off

# 原生模块编译工具链（better-sqlite3 预编译下载失败时回落 node-gyp 需 python3/make/g++）
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY patches/ patches/
# onnxruntime-node 的 install script 在本网络环境下载 build list HTTP 302 失败
# （F20261119dploy 同款已知坑，ECS 先例用 --ignore-scripts 绕）。
# 全跳后显式补跑必要项：better-sqlite3 rebuild（hub 数据库）+ patch-package（pi-durable onSpawn）。
# onnxruntime 二进制不装——OTTER_EMBEDDING=off 下 hub 不加载它（ECS 同款形态）。
RUN npm ci --ignore-scripts --no-audit --no-fund \
  && npm rebuild better-sqlite3 \
  && npx patch-package

COPY prompts/ prompts/
COPY .pi/ .pi/
COPY dist/ dist/
COPY scripts/mcp-oauth.mjs scripts/mcp-oauth.mjs
COPY web/dist/ web/dist/

# 运行时数据目录预建（镜像无 data/，durable-session 的 SQLITE_CANTOPEN 实证 2026-12-01）
RUN mkdir -p data/durable-sessions data/hub-connector-home data/logs

EXPOSE 3000
# 配置放在宿主 Lab 目录的挂载子目录下（可写——设置页保存默认模型会写回；:ro 单文件挂载会 ENOENT/EBUSY）
CMD ["node", "dist/src/main.js", "--config", "/lab-config/config.yaml"]
