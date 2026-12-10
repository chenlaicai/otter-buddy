---
id: F20261210chrun
title: 聊天区显示当前对话的「正在处理」
summary: 复用已有行动开始、结束和服务端对账，让搭档不打开右栏也能看到本对话哪些海獭正在处理。
doc_type: feature
change_type: fix
tags: [web, conversation, invoke]
modules: [web/src/lib/invoke-tracker.ts, web/src/pages/conversation/index.tsx, web/src/pages/conversation/ChatView.tsx]
capability_test: 'n/a: 确定性前端投影，以 Chromium 和单元测试验收'
created_at: 2026-12-10
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
intent:
  problem: '右参与者栏收起后，海獭还没发言时，搭档不知道当前对话有没有在处理。'
  expected_effect: '聊天区在收到行动开始或拉到运行中的行动时显示正在处理，切换对话不串台，结束后消失。'
  verify_by:
    type: behavior_check
---

# 聊天区显示当前对话的「正在处理」

## 问题与证据边界

[#2163](https://github.com/chenlaicai/otter-buddy/issues/2163) 的服务端记录（trace `t_33e05b0b264b` / invoke `09a4a772`）证明了运行事件已进入服务端转发，不能证明当时浏览器收到了，也不能由此排除历史现场的其他送达问题。`f77eb570e` 上的真实 Chromium 复现不依赖历史网络：已送入 `invoke.start`，右栏收起时聊天区仍没有状态提示；仅拉到 `running` 快照也一样。

## 设计取舍

`invoke-tracker.ts` 用同一批开始、终态和对账输入更新两种读取口径。右栏保留原本按獭读取最近一次行动的口径以及 tick 计数；聊天区按订阅所属对话或列表请求所属对话、再按獭留最近一次行动。结束仍按 `invokeId` 匹配，在旧对话的回调中只会更新旧对话的聊天提示。UI 只读当前对话的 `running` 并放在标题下，不插消息也不占用消息序号。名字优先取当前对话的参与者名单。

不能给原全局结果只加一个 `conversationId` 再过滤：同一只獭后开始的行动会顶掉另一对话的状态，切回仍在处理的对话便无提示。也不把右栏改成只读当前对话，避免改变右栏的上下文读数、重试和中断入口。选定方案的代价是前端按已见对话多存一份行动快照；生命周期与组件同寿，既有对账决定刷新时点，未增加回收定时器。断连或首次读取未完成时，不承诺状态即时可见。

**机制判定：既有机制内修。** 这是已有运行状态的第二个读取位置，不新增状态跃迁、身份或权限、事件类型、调度、心跳、重连、后台流程和持久化。已过最简检查：复用现有 reducer、事件分发、对账和原生 `role=status`，不引入依赖；不用历史条目猜测是否还在运行。

## 验证

- `web/e2e/chat-running-status.spec.ts`：关闭右栏、首个 tick 前显示；同一只獭在两个对话各自运行；切走、切回和迟到的旧对话终态不串台；收到本对话终态后消失。单独验证只用服务端快照也能恢复提示。
- Chromium（真实页面、可控 SSE 帧和 API 响应）：修前两个用例均卡在找不到聊天区状态；修后每个场景重复两次，4/4 通过；截图随 Playwright 输出。
- `web/src/lib/invoke-tracker.test.ts` 与 `ChatView.test.tsx`：37 项通过，包括同獭跨对话终态与陈旧对账。`npm --prefix web run build` 通过。
- 未复验：历史现场的浏览器实际收包、生产部署。机器证据不外推到生产。

回滚：revert 修复提交。没有数据库、配置、协议或后端迁移。

## 对抗审视处置

初轮 [检视 6281765480](https://github.com/chenlaicai/otter-buddy/pull/2172#pullrequestreview-6281765480)：

- 严重 1，接受并修复。聊天区状态按对话读取，现有 60 秒校准也必须读当前对话，否则另一对话的较新终态会压掉校准条件。保留右栏原门及空缓存兜底，三项条件仍共用一次请求。新增 Chromium 回归：连接保持活跃、当前轮终态从 SSE 漏收；初轮 head 推进一个周期发出 0 次 `/invokes`（预期 1 次）；修订后恰好 1 次，权威快照清除提示，无重订阅。原用例一并重复两轮，6/6 通过。
- 建议 1，接受并修复。PR 正文首行加 `Driver:` 指向当前对话，方便从 GitHub 定位后续处置责任。

待独立 delta 复核。
