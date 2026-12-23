---
id: F20261223swtsk
title: 清扫落点纠正：撤除 launchd，docker 周频清扫改由海獭定时任务承载
summary: 搭档裁定 F20261223dskhg M1 的 launchd 落点属「污染本机」（主机常驻注册项脱离海獭管辖、换电脑需逐台手动重装）——撤除 launchd 交付形态，清扫改由海獭周频定时任务承载，日志与 sightings 落入海獭数据域。
change_type: fix
created_at: 2026-12-23
created_in_conversation: c52a7e36-4f1a-419d-819f-8084ecd0850f
from: [F20261223dskhg]
tags: [disk, docker, scheduler, launchd]
modules: ["scripts/host", "prompts/scheduled", "scripts"]
intent:
  problem: "F20261223dskhg M1 选 launchd 落点（理由：磁盘写满时海獭自身可能不存活，主机层任务独立）。搭档指出该落点是在其本机注册脱离海獭管辖的常驻项——看不见、管不着、卸载海獭后残留，且换电脑需逐台手动重装——属主机污染，要求改为海獭系统能力。"
  expected_effect: "清扫任务在海獭任务列表可见可管、随系统安装走（新机器跑一次幂等注册脚本，与既有任务同惯例）；日志与 sightings 落 <主仓>/data/evidence/docker-hygiene，不写主机 home；launchd 模板从仓库撤除，主机零注册、零残留（launchd 从未安装，无需卸载）。"
  verify_by:
    type: behavior_check
---

## 背景

F20261223dskhg M1（docker 周频清扫）原以 launchd 落点交付（plist 模板 + 手工安装步骤）。合入后搭档连续两问否决该落点：

1. 「那你实现的难道不是海獭系统的能力，而是在我本机启动一个脚本嘛？那这不对，那这不就成了污染我的本机嘛」
2. 「换个电脑咋办？」

自我复核原取舍站不住：海獭系统的日报、健康检查本就全依赖磁盘可用，整个系统与磁盘同生共死，单独让清扫任务「独立存活」没有实际救援价值；代价却是真实的——主机上多出一个脱离海獭任务体系、不可见不可管、卸载残留的常驻注册项。搭档裁定成立，落点纠正为海獭定时任务。

「换电脑咋办」的事实边界：垃圾（OrbStack 虚拟磁盘、孤儿卷、测试容器）长在每台机器自己身上，随旧机器消亡，无需迁移；要迁移的只是机制。海獭任务形态下，新电脑安装海獭后跑一次本特性的幂等注册脚本即完成注册——与既有全部定时任务同一落地惯例（任务行非自动 seed，为系统既有行为，非本特性新引入的缺口）。

## 方案

1. **撤除 launchd 交付形态**：删除 `scripts/host/com.otterbuddy.docker-hygiene.plist`。launchd 从未实际安装（安装步骤留在合入后手工动作，搭档尚未执行即提出异议），主机侧无任何需要清理的残留。
2. **海獭周频任务承载**：新增 `prompts/scheduled/docker-hygiene.md`（task_name: docker-hygiene），每周日 04:11（Asia/Shanghai）在三省吾身对话执行，指令执行獭运行 `node <主仓>/scripts/host/docker-hygiene-sweep.mjs --log-dir <主仓>/data/evidence/docker-hygiene` 并按固定行报告。删除规则不变——脚本与语义零改动（F20261223dskhg 能力测试原样有效）。
3. **一次性幂等注册脚本**：`scripts/migrate-docker-hygiene-task.mjs`（仿 migrate-sanxing-wushen.mjs 形态），向三省吾身对话注册任务行；幂等可重复运行；新机器安装海獭后运行一次即完成注册。
4. **数据域内收**：`--log-dir` 指向 `<主仓>/data/evidence/docker-hygiene`——日志与 sightings 状态文件均落海獭数据域，不写主机 home。日报磁盘卫生观测段探针路径同步改指该目录。

## 变更清单

- 删除：`scripts/host/com.otterbuddy.docker-hygiene.plist`
- 新增：`prompts/scheduled/docker-hygiene.md`（周频任务 prompt 模板）
- 新增：`scripts/migrate-docker-hygiene-task.mjs`（幂等注册脚本）
- 修改：`prompts/scheduled/daily-health-check.md` 磁盘卫生观测段第 2 条（探针路径改指 evidence 目录，删去「未安装」分支表述）
- 预算：daily-health-check.md budget_bytes 维持 12800（本次修改为净缩短）

## 验证

- 清扫脚本能力测试原样通过（`tests/capability/docker-hygiene-sweep.capability.test.ts`，脚本零改动）
- 注册脚本 `--dry-run` 与实跑验证：任务行创建、复跑幂等（body 一致跳过 / 漂移时同步 UPDATE）、引用「每日对话健康检查」常量成功（运行证据见 PR）
- 任务 prompt 的失败处置语义与脚本实际行为一致（脚本失败统一 exit 1，prompt 按输出文本语义区分「docker 不在线」与真实故障，不得静默吞错）
- 日报探针段新路径与实际日志落点一致（注册后首跑前日志缺席时探针报「疑似未运行」为预期）

## 边界与非目标

- 不做定时任务自动 seed 机制（任务行随仓库模板自动注册）——影响全部既有任务的启动路径行为，独立特性另行评估
- 不改变 F20261223dskhg 的删除规则、周报节奏与四类永不动边界
- 不处理 12/22 遗留三桶手工裁决事项（M-29bf9cfd / M-7c2da4df / M-536509be）
