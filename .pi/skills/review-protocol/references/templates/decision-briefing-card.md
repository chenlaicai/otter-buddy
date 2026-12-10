# 模板：决策通报卡（decision-briefing-card）

**何时用**：L2 决策呈搭档拍板——代码 PR 终审、方案终审、审视僵局呈裁决。一个议题一份卡，不每问一卡。

**怎么填**：
1. title 承载 3 秒层结论（`议题：XXX · 建议 X · 等你拍板`）——折叠态唯一可见，必须能独立支撑决策；`XXX` 用搭档能识别的事情，不得只写 issue/PR 编号或内部阶段
2. 3 秒层：**定位句**（先讲哪个使用场景/原本什么问题，再讲现在状态） + **你视角**（你拿到什么 / 这意味着什么） + **要你干什么**（必填：拍板/合入/知晓/无） + 一句话结论 + 风险 + 置信度
3. 30 秒层：背景 ≤3 行 + 方案与关键决策（含被否方案 + 否决理由，推荐行高亮）+ **当前情况**（状态一览：做到哪/验证程度/刻意没做的，数字带来源，完成状态分级）+ **残留与后续**（逐条列残留/排期/衍生/留观，分流「需要你介入/不需要你介入」；**没有也显式写「无残留」**——卡面不出现「残留」字样会被机械闸拒卡）+ 獭间分歧 + 推荐理由
4. 完整版：`<details>` 折叠案发现场 / 锚点
5. 操作区：每个**可选**方案一个按钮，`otterCard.submit` 回执；已被否决的方案只保留在对比中，不提供选择按钮
6. 颜色只用设计 token（`var(--otter-*)` 等），不写死色值；不要前置色块

**完整示例**（写卡前必调 `get_html_card_contract` 核对最新契约）：

```html-card title="议题：长时间等待会挡住新消息 · 建议改成可打断等待 · 等你拍板" importance="high"
<style>
.rd{font-family:inherit;color:var(--ink);line-height:1.6}
.layer{margin-bottom:16px;padding:14px;border-radius:8px}
.exec{background:var(--otter-50);border-left:4px solid var(--teal-500)}
.key{background:var(--paper);border:1px solid var(--line)}
.verdict{font-size:16px;font-weight:700;margin-bottom:6px}
.meta{font-size:12px;color:var(--ink-3);line-height:1.8}
h4{margin:12px 0 6px;font-size:13.5px;color:var(--otter-700)}
table{width:100%;border-collapse:collapse;font-size:12.5px;margin:8px 0}
th{background:var(--otter-100);padding:7px;text-align:left;font-weight:600;border:1px solid var(--line)}
td{padding:7px;border:1px solid var(--line);vertical-align:top}
.rec{background:var(--teal-300);font-weight:600}
ul{margin:6px 0;padding-left:20px}
li{margin:3px 0}
.acts{display:flex;gap:10px;margin-top:14px;padding-top:14px;border-top:2px solid var(--line)}
.btn{flex:1;padding:11px 0;border:none;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer}
.btn-n{background:var(--paper);color:var(--ink);border:1.5px solid var(--line)}
.btn-r{background:var(--teal-500);color:#fff}
details summary{cursor:pointer;padding:8px;background:var(--otter-100);border-radius:6px;font-weight:600;font-size:13px}
code{background:var(--otter-100);padding:2px 6px;border-radius:4px;font-size:11px}
</style>
<div class="rd">

<div class="layer exec">
  <div class="verdict">长时间等待会挡住新消息 → 是否改成可打断等待</div>
  <div class="meta">
    <b>风险</b>：中——会改变等待中的消息处理顺序，需保留旧调用回退路径<br>
    <b>置信度</b>：高（阻塞场景已复现；方案尚未实施，效果未验证）<br>
    <b>要你干什么</b>：从可选的 A/B 选一个实施路径（下方按钮）
  </div>
</div>

<div class="layer key">
<h4>背景</h4>
<p>海獭执行长时间等待时，新消息要等命令结束才被处理。同事发「停下」或新的高优任务，不能马上接管；本次需要决定等待方式怎么改。</p>

<h4>方案选项对比</h4>
<table>
  <tr><th>方案</th><th>做什么</th><th>关键取舍</th><th>成本</th></tr>
  <tr><td><b>A 只处理超时等待</b></td><td>等待超过 5 分钟才允许新消息打断</td><td>短任务行为不变，但阈值内仍排队</td><td>1 天</td></tr>
  <tr class="rec"><td><b>B 可打断等待 ⭐</b></td><td>等待期间先处理新消息</td><td>能急停，需验证顺序与超时</td><td>1.5 天</td></tr>
  <tr><td><b>C 新建调度系统</b></td><td>重做消息队列与优先级</td><td>覆盖更广，但超出当前问题</td><td>3 天</td></tr>
</table>
<p class="meta"><b>被否方案</b>：只在文档里提醒「不要长时间等待」（没有解决消息被卡住）；直接重写整个调度系统（当前问题不需要替换全部队列）。</p>

<h4>当前情况</h4>
<p>已完成现状复现与方案比较；代码尚未开始，测试与独立审视均未进行。<b>完成状态</b>：方案待拍板——不是已验证的实现。</p>

<h4>残留与后续</h4>
<p><b>需要你介入</b>：拍板等待方式（本卡底部按钮）。</p>
<p><b>不需要你介入</b>：实现后的测试与独立审视由獭按研发流程完成。</p>
<p><b>残留（不需要你介入）</b>：新建调度系统不在本议题内；若 B 验证后仍覆盖不了，再另起方案。没有这类项时这里写「无残留」。</p>

<h4>獭间分歧</h4>
<p>无——本议题尚在方案选择阶段，代码实现与独立审视尚未开始；后续若有不同意见，在此分别写明双方观点。</p>

<h4>推荐：方案 B</h4>
<p><b>理由</b>：它直接解决「等待时无法急停」，同时保留现有超时与回退路径；A 没修根因，C 的范围远超当前问题。<b>最大风险</b>：消息顺序变化——实现时必须补急停、超时和新旧调用兼容测试。</p>
</div>

<details>
  <summary>📂 完整版：案发现场 / 锚点</summary>
  <ul>
    <li>复现：等待 10 分钟期间发送新消息，消息在命令结束后才被处理</li>
    <li>影响：急停与高优任务不能及时接管，旧调用需要保留兼容</li>
    <li>锚点：<code>analysis/&lt;分析文档路径&gt;</code> · &lt;特性编号&gt;</li>
  </ul>
</details>

<div class="acts">
  <button class="btn btn-n" onclick="otterCard.submit({summary:'选 A：仅处理超时等待',data:{choice:'A'}})">选 A：仅处理超时等待</button>
  <button class="btn btn-r" onclick="otterCard.submit({summary:'选 B：改成可打断等待',data:{choice:'B'}})">选 B：可打断等待 ⭐</button>
</div>

</div>
```

**自检清单**（发出前过一遍）：
- [ ] title 单独读能否支撑决策？（折叠态唯一可见）
- [ ] 六要素齐了吗？（这是什么事 / 要你干什么 / 背景 / 方案与关键决策 / 当前情况 / 残留与后续）
- [ ] 未参与者不看 PR 也能从首屏知道原本什么问题、不修的影响与现在的结果？
- [ ] 作者已连同正文检查标题、首屏和按钮：只看首屏能理解议题与影响，按钮能看出点击后会做什么？
- [ ] 「要你干什么」在 3 秒层且明确（拍板/合入/知晓/无）？
- [ ] 结论是否在最前？（没有技术细节铺垫）
- [ ] ≥3 个选项用了表格？推荐行高亮？
- [ ] 被否方案和否决理由写了？
- [ ] 当前情况的数字带来源？完成状态有分级（已验证/自检/未验证）？
- [ ] 残留与后续分流（需要你介入 / 不需要你介入）？有残留逐条列并给双按钮选项，没有也显式写「无残留」？（卡面不出现「残留」字样会被机械闸拒卡）
- [ ] 按钮 onclick 走 `otterCard.submit` 且 summary 人话可读？
- [ ] 没有前置色块、没有写死色值？
