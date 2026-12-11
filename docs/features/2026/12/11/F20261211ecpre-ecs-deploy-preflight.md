---
id: F20261211ecpre
doc_type: feature
title: ECS 更新在覆盖线上文件前检查启动条件
summary: 缺失 systemd 环境文件时提前拒绝，部署用正确身份检查私有配置目录。
change_type: fix
created_at: '2026-12-11'
created_in_conversation: 9c35bad1-abc4-4202-865b-23f24ca1a18d
intent:
  problem: 旧 ECS 没有新 unit 必需的环境文件；SSH 登录用户不能直接检查服务私有配置。两处失败过去都发生在覆盖代码之后。
  expected_effect: 缺失环境文件或配置时在构建、上传和重启前终止；私有配置由具有目录访问权限的账号检查。
  verify_by:
    type: behavior_check
---

部署 b9aada422 因 SSH admin 无法穿过 0700 状态目录而误判配置；重试时新 unit 找不到必需环境文件，双服务中断，回滚已恢复。部署开始在已有 SSH 通道只读检查两个文件，让特权账号检查 systemd 环境文件，otter 检查应用配置及已存在状态目录能否写入；只读时部署前拒绝，不先覆盖线上再尝试修权限。保留首次复制旧配置的逻辑，拒绝新位置是链接，不放开状态目录。环境文件由运维通过受控渠道准备，不自动推断变量、不读出凭据、不改 systemd 约束。无新增配置、定时任务、业务信号、持久化或外部通道；属 narrow-fix。生产重试与真机另行验收。

## 从旧服务单元升级

**从旧单元升级**：如果现有服务把 `Environment=` 写在 unit 或 drop-in，且 `/etc/otter-buddy.env` 不存在，先由运维通过 ECS 的受控渠道把仍需保留的有效变量迁入 root 所有、`0600` 的环境文件。不要把值粘到聊天、日志或仓库，不要自动生成/轮换 CoLink 配对凭据；保持现有 App 与中枢配置一致。只创建该文件不会重启旧服务；确认变量、权限和回退后，再执行部署。脚本只读检查该先决条件，缺失时在构建、上传或替换 unit 之前退出。

验证：`npm test -- tests/deploy/ecs-deploy-preflight.test.ts`（实际部署脚本，替换 SSH 和构建，不连接生产；验证缺 env、私有配置、旧配置、符号链接、无配置、配置文件及父目录不可写）和 `bash -n deploy/ecs/deploy.sh`。不是 systemd 全量部署演练。若需回退，revert PR；无数据迁移。
