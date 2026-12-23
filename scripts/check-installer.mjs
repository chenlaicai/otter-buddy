#!/usr/bin/env node
/** 依赖只支持 npm 安装：patch-package 补丁与 package-connector-app 的闭包追踪都假设 npm 提升式布局。 */
const ua = process.env.npm_config_user_agent ?? "";
if (!ua.startsWith("npm/")) {
  const installer = ua.split("/")[0] || "未知安装器";
  console.error(`[check-installer] 检测到 ${installer}，本项目依赖只能用 npm 安装。`);
  console.error("[check-installer] pnpm/yarn 布局下 patch-package 补丁不会完整落上，闭包追踪也会失败。");
  console.error("[check-installer] 修复：rm -rf node_modules pnpm-lock.yaml && npm install");
  process.exit(1);
}
