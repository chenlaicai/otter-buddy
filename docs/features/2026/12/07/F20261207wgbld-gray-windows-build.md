---
id: F20261207wgbld
title: ECS 灰度 Windows 双击包的一次性原生构建
summary: 复用既有 Windows CI 批次，验证打包产物并使用仅部署者可解密的临时构建归档。不合并该构建分支，不改变中枢软件或用户下载授权规则。
change_type: fix
created_in_conversation: 6af46649-f93f-4c5b-a6d2-245a4ed33e9f
created_at: 2026-12-07
from: [F20261201wincn]
intent:
  problem: "Windows CI 绿但没有可下载的 Windows ZIP，无法把相同版本的双击包放到部署的 Web 下载入口。"
  expected_effect: "Windows 原生 runner 完成解压、启动和库加载检查；仅经授权部署者可取回 ZIP，上线后授权用户可下载，未登录仍拒绝。"
  verify_by:
    type: behavior_check
---

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 原生 Windows x64 构建 | CI 先运行原有打包，再验证 ZIP hash、解压、包内 Node 及 SQLite，以及含空格路径下无参调用 `OtterConnector.cmd` | 场景通过才上传加密归档；无参非交互启动的预期退出码为 2 |
| 锁定部署版本 | PR head 与 `4533534cb` 全树比较，只排除三处构建归档配置和记录 | 源码、锁文件、包装器与已部署修订一致 |
| 取回产物 | 部署方校验 CI 完成、解密完整归档，并核对 SHA-256 | 可将该 ZIP 放入现有安装包目录；无明文归档上传 GitHub |
| 终端用户 | 真实浏览器登录部署站点，在「设置 → 执行机」点 Windows 安装包 | ZIP 下载成功且与原生构建字节一致；未登录仍返回 401 |

## 取舍

沿用已有 Windows runner、打包器、短期构建归档和 Web 下载路由。没有增加持久发布机制、触发事件、权限或新的产品接口；临时 PR 不进入主线，只有包字节经校验后进入原有灰度下载目录。临时 CMS 公钥可安全存于分支，私钥不进仓库/CI；不上传源码目录、配置、会话或口令。未签名 ZIP 不等于已对 Windows SmartScreen / 企业策略实测。真实用户机器的联网配对另验。

## 失败证据

`gh api repos/chenlaicai/otter-buddy/actions/runs/47763856053/artifacts --jq '.artifacts[].name'` 只有 `e2e-screenshots`。同一 run 的 Windows 脚本完成并生成 ZIP，但原 workflow 没有 Windows ZIP 的收集步骤，因此操作者无法从这个 run 取得字节。
