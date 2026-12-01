---
id: F20261201anchr
title: "manage_healing_events 短锚支持：resolve/dismiss 的 eventIds 唯一前缀匹配"
summary: "#2002：处置简报承诺「manage_healing_events 接受事件 id 前 8 位短锚」，但工具层把输入原样透传仓库层做 `WHERE id = ?` 精确匹配，短锚必然报「不存在」，处置被迫绕道 SQLite 查完整 UUID。现在 resolve/dismiss 的 eventIds 支持完整 UUID 或唯一前缀短锚：空白条目直接拒、非 UUID 形态先精确匹配再前缀 LIKE（通配符转义）展开，命中多条 = 歧义报错列候选完整 id（超 20 条截断标注），零命中 = 不存在报错，解析失败与执行失败合并列明（部分失败语义不变）。"
change_type: fix
capability_test: "n/a: 工具单元测试 healing-short-anchor.test.ts 14 用例（repo 层唯一/多条/零命中/通配符转义 + 工具层唯一短锚 resolve 与 dismiss/歧义 fail-closed/空白条目/精确优先/不存在/已终态仓库层拦截/混合输入/混合部分失败），不涉面向用户的能力行为面"
intent:
  problem: "处置简报（self-healing-analysis.md）样本行只展示事件 id 前 8 位并承诺工具接受短锚，实际 resolve/dismiss 对存在事件传入唯一 8 位前缀返回「不存在」（工具层无前缀展开、仓库层精确匹配），处置獭每批都要额外查完整 UUID；简报承诺与工具行为长期不一致。"
  solution: "仓库接口与 SQLite 实现新增 findByIdPrefix（LIKE + ESCAPE 通配符转义，全状态匹配，候选上限+1 截断探针）；工具层 resolve/dismiss 在执行前做短锚展开——空白条目直接拒，完整 UUID 直传，其余先精确匹配再前缀匹配：唯一命中展开为完整 id，命中多条报「短锚歧义」列候选完整 id（超 20 条截断标注），零命中报「不存在」（fail-closed 不猜不静默）；解析失败条目与仓库层执行失败合并进部分失败回执，既有部分失败语义不变。工具 description 与 eventIds 字段描述同步契约。"
  expected_effect: "对存在事件传入唯一 8 位前缀可直连处置成功（验证断言：唯一/歧义/不存在三类 fixture 测试钉住）；歧义与不存在均 fail-closed 报错且库无变更；简报承诺与工具行为一致，批量处置不再绕道查库。"
  verify_by:
    type: behavior_check
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
causal_links:
  - {type: "fixes", id: "issue#2002", note: "短锚承诺与 resolve 行为不一致"}
  - {type: "relates-to", id: "F20261102hlpsx", note: "短锚承诺的引入源（处置简报样本行线索化改造写明「接受前 8 位短锚」）"}
  - {type: "relates-to", id: "F20261009hefs", note: "同工具前序修复（不存在 eventIds 假成功 fail-closed），本修复沿用其部分失败回执口径"}
tags: [healing, tool-contract, fail-closed, short-anchor]
modules: [src/interface-adapters/agent-runtime/tools/healing-tools.ts, src/frameworks/db/healing/sqlite-healing-event-repository.ts, src/usecases/healing/healing-event-repository.ts]
---

# manage_healing_events 短锚支持：resolve/dismiss 的 eventIds 唯一前缀匹配

## 预注册

- 预期根因：处置简报线索化改造（F20261102hlpsx）把样本行处置锚点改成事件 id 前 8 位并写明「manage_healing_events 接受前 8 位短锚」，但工具层（healing-tools.ts 的 resolve/dismiss 分支）把 eventIds 原样传仓库层，SQLite `WHERE id = ?` 精确匹配完整 UUID——承诺侧与实现侧从未对齐，任一侧行为漂移即断。
- 成立标准（issue 验证断言三类 fixture）：对存在事件传入唯一 8 位前缀 → 处置成功；对多条同前缀事件传入公共短前缀 → 报错并列候选、库无变更；对不存在前缀 → 报「不存在」、库无变更。

## 修法

- 修法类别：**narrow-fix**（机制识别：兑现简报既有承诺，工具层补输入展开步骤；不新增防线/决策点，部分失败回执复用既有口径）。
- 改动点：
  1. `HealingEventRepository` 接口新增 `findByIdPrefix(prefix)`：全状态前缀匹配（已终态事件的短锚能定位到、由仓库层 open 闸拦截，错误比「不存在」更接近真相）。
  2. SQLite 实现用 `LIKE ? ESCAPE '\'` 下推 SQL，`%`/`_`/反斜杠输入转义后再拼接——输入不经白名单校验，转义防通配符改写匹配语义。
  3. 工具层 resolve/dismiss 执行前展开：空白条目直接拒（空模式经 LIKE 会成全表命中，禁进匹配路径）；完整 UUID 形态直传；其余先精确匹配（存量自定义 id 优先，避免更长同前缀兄弟误判歧义），miss 再前缀匹配——唯一命中展开、多条报「短锚歧义」列候选完整 id、零命中报「不存在: 原输入」。解析失败与仓库层执行失败合并列明，部分失败回执格式不变。
  4. 工具 description 与 eventIds 字段描述同步契约（支持短锚、歧义/不存在 fail-closed）。
- 设计取舍：
  - **支持短锚而非删简报承诺**：简报样本行只有前 8 位，删承诺意味着每批处置先全量 query 拿完整 ID（多一轮往返且易漏）；把承诺做真让链路更短。UUID 空间下 8 位前缀碰撞概率极低，歧义 fail-closed 兜底。
  - **解析阶段与执行阶段分离**：解析失败（歧义/不存在）的条目不执行，解析成功的照常处置——与既有「部分失败：真 ID 已处置 + 假 ID 列明」语义一致（前序假成功修复钉住的模式）。
  - **全状态匹配**：已终态事件的唯一短锚展开后由仓库层 open 闸报错（错误信息含完整 id，证明展开成功、拦截在 open 闸）——若只搜 open 态，错误仍是「不存在」，丢失定位信息。
  - **空白条目 fail-closed（检视严重发现处置）**：空字符串经 LIKE 转义后成 `%` 全表命中——单事件库下被误判「唯一」并真实处置（检视獭实测复现）。空白条目在进匹配路径前直接拒。
  - **精确匹配优先（检视建议项处置）**：非 UUID 输入先 findById 精确命中再前缀匹配——存量自定义 id（如测试常用的 'evt-xxx' 形态）在存在更长同前缀兄弟时不被前缀语义误判歧义；两段全 miss 仍报「不存在」，报错语义不变。
  - **歧义候选列完整 id（检视建议项处置）**：候选列表用完整 id——短前缀（尤其 8 位输入命中更长同前缀）截短显示会重复无区分度。
  - **候选上限截断（检视建议项处置，推翻初版「接受现状」）**：初版以「表量数百级」为由接受无界候选，被生产库实测证伪——healing_events 实测 5451 行（2026-12-01，data/otter-buddy.db），2 位前缀最热命中 34 条。现 findByIdPrefix 以候选上限+1 截断探针查询（LIMIT 21），工具层歧义报错最多列前 20 条并标注总量超限；报错路径 fail-closed 语义不变，回执不无界。

## Verification

- 自动化测试：healing-short-anchor.test.ts 14 用例全绿（repo 层 4：唯一/多条/零命中/通配符转义；工具层 10：唯一短锚 resolve、唯一短锚 dismiss 落 resolution、歧义 fail-closed 列候选完整 id、歧义候选超限截断标注、空白条目 fail-closed、精确 id 优先不误判歧义、不存在 fail-closed、已终态仓库层拦截、混合输入全成功、混合部分失败列明）。
- 全量回归：`npx vitest run` 557 文件通过，2 个既有失败文件（memory-vec-hygiene / durable-runtime）经 stash 基线验证为 main 上既有环境性失败，与本修复无关。
- tsc --noEmit 全仓干净。

### 失败用例证据（bugfix）

- 复现步骤：对存在事件（已终态亦可）传入其 id 前 8 位短锚调用 manage_healing_events(action=dismiss)。
- 修复前（运行服务活体复现，2026-12-01）：

  ```
  > manage_healing_events(action=dismiss, eventIds=["104ef431"])
  [错误] 部分失败：0/1 成功。失败原因：104ef431: healing event 不存在: 104ef431
  ```

  （104ef431-e96a-49fd-991d-d06eb47031d2 在库中存在、状态 resolved——「不存在」即承诺失真现场）
- 修复后：

  ```
  ✓ 唯一短锚 resolve：展开处置成功，库状态落 resolved
  ✓ 唯一短锚 dismiss：展开处置成功，resolution 同构落痕
  ✓ 歧义短锚：isError 列候选 + 库无变更（fail-closed）
  ✓ 不存在短锚：isError 报不存在 + 库无变更（原 fail-closed 行为钉住）
  ✓ 已终态事件唯一短锚 dismiss：展开到完整 id 后由仓库层 open 闸拦截
  ✓ 混合输入：完整 UUID + 唯一短锚 → 全部成功
  ✓ 混合部分失败：唯一短锚已处置 + 不存在短锚列明（部分失败语义不变）

  Test Files  1 passed (1) · Tests  11 passed (11)
  ```

## 影响范围

- 工具调用面：manage_healing_events 的 resolve/dismiss（batch_resolve/batch_bind 不走 eventIds，不受影响）。
- 接口实现面：HealingEventRepository 新增方法的实现仅 SqliteHealingEventRepository（全仓唯一实现）；测试 mock 补齐占位。
- 简报（self-healing-analysis.md）零改动——「接受短锚」承诺即本修复兑现的目标，不动 prompt 预算。
- 部署注意：运行中服务为旧代码，合入后需服务重启短锚支持才在活体生效。

## 已知边界（明示不扩 scope）

- 仓库层 assertUpdated 对「已终态再 dismiss」抛「不存在: <id>」文案失真（事件存在、只是非 open）——既有口径，属另一处文案问题，本修复不动；短锚展开后错误信息含完整 id，定位不受影响。
- resolve 对已终态事件为幂等成功（WHERE 无 status 条件）——既有行为，与本修复无关。
- 同一请求内重复传同一短锚：展开为同一完整 id，行为与重复传完整 id 一致。
