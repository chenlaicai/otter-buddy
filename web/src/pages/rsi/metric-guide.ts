import type { RsiGroup, RsiMetricId } from '../../api/client'

export interface RsiMetricGuide {
  what: string
  calc: string
  sop: string[]
  exit: string
  fixedNote?: string
}

export const RSI_GROUP_LABELS: Record<RsiGroup, string> = {
  A: '代码结构与防线（静态/AST，扫本地 HEAD 工作树）',
  B: '返工与变更代谢（git origin/main 7 天滚动窗）',
  C: '变更聚焦与测试防线（业务影响半径与 CI）',
  D: '运行时负载与观测自诚实（metrics 文件与状态）',
}

export const METRIC_GUIDES: Record<RsiMetricId, RsiMetricGuide> = {
  Q1: {
    what: '代码库有没有持续长出「牵一发动全身、没人读得全」的巨石文件和超长函数；行内 eslint-disable 不影响测量。',
    calc: '子进程 ESLint 显式开启 max-lines(450)/max-lines-per-function(60) + --no-inline-config 扫 src 与 web/src 非测试 ts/tsx（有效行）；--print-config 校验前端规则已开启，未开启判 unavailable。',
    sop: [
      '红灯（7 天新增超线文件）：面板与派工/审视点名，作者按单一职责拆模块；紧急 hotfix 先止血并当场登记 7 天内拆分欠账。',
      '改存量超线文件：绝不拦 BugFix！只守净增自律——修 bug 加 3–10 行放行，净增 >50 行新逻辑优先抽成旁边新模块。',
      '存量治理按 Q4 返工热度 × 超线行数排优先级，每次拆出 200–400 行小步合入，不搞大爆炸重构。',
    ],
    exit: '文件有效行 ≤450（函数 ≤60）即从超线名单毕业；近 7 天无新增超线且无净膨胀 >50 行转绿。',
  },
  Q2: {
    what: '单个前端组件里互相牵连的 useState/useEffect 塞太多，改 A 忘同步 B 容易出状态不同步 bug。',
    calc: 'TS AST 统计组件函数体直接调用的 useState(S) 与 useEffect(E)；排除自定义 hook、工具函数与测试；热点线 S≥25 或 S+E≥15。',
    sop: [
      '先区分状态性质：互相关联的一组状态（loading/error/data）还是互不相干的 UI 开关。',
      '关联状态合并 useReducer 显式状态机；数据获取/订阅抽自定义 hook；独立开关多拆子组件。',
      '与 Q1 超线大组件联动派单：按子区域拆组件 + 抽 hook 一次解决。',
    ],
    exit: '组件内 S<25 且 S+E<15 即退出热点榜；抽出的单 hook S≥25 同样建议按领域再分，不玩挪行改名游戏。',
  },
  Q3: {
    what: '两个或多个源码文件运行时值依赖互相 import 成环，初始化顺序与职责边界缠死（不含纯 import type）。',
    calc: 'TS AST 构建运行时值依赖图求 SCC（≥2 文件或自 import）；排除聚合桶文件伪环；基线 B0 为既有 1 组 3 文件存量环。',
    sop: [
      '看环路径 A→B→C→A 找最小破环边（多数是一条图方便的工具函数/常量反向引用）。',
      '破环三招：类型/接口下沉端口依赖倒置；提取公共模块 D 斩断回头边；回调/事件解耦替代静态 import。',
      'PR 附破环前后 SCC 对比并跑相关模块单测与全量测试。',
    ],
    exit: '新增环差集 ΔE 为空即无新增报警；存量基线环单独技术债 PR 破掉后将 B0 正式收紧为 0。',
  },
  Q4: {
    what: '同一文件在短期内被反复修改且中间插入别的改动（返工），区分真打地鼠返工与普通连续功能演进。',
    calc: 'origin/main first-parent 重放（≤400 笔热身，7 天窗过滤，仅统计窗内且未删文件）：add+del<10 微触碰不计 touch 也不刷新 lastTouch；reworkCount = 序号差 ≤20 且（标题命中 BugFix 或 deleted≥20）；rework≥8 橙灯、5–7 黄灯，fixCount 只展示不进阈值。',
    sop: [
      '第 0 步底线：Bug 照常修一路绿灯，绝不因文件在返工榜拦截 BugFix。大獭择机做 ≤30 分钟只读根因会诊（拉 commit diff 与关联 issue）。',
      '三分类分流：A 类·同根因打地鼠 → 出半页根因治理方案单（单一事实源 + 参数化回归矩阵 + 同类隐患清查）；B 类·职责过载巨石 → 转 Q1 拆模块出清，不逼改 bug 逻辑；C 类·外部偶发/一次性震荡 → 记录原因摘除观察。',
      'A 类根因方案合入后大獭人工挂 14 天观察：不复发摘牌「已根治」，同根因复发则停止原地打补丁，出「结构性重构对比方案」呈 chen（L2）裁决。',
    ],
    exit: '窗口滚动后未再新增返工且根因动作完成；复盘看新触发频次而非单卡永远常绿。',
    fixedNote: '会诊与 14 天观察由大獭人工推动；滑出窗口转绿 ≠ 根因已根治（v1 无持久化倒计时/自动摘牌状态机）。',
  },
  Q5: {
    what: '近 20 笔主线改动里有多大比例是在短期删改刚写进去的新代码，反映返工 churn 与净膨胀速度。',
    calc: '共用 Q4 重放原始序列末尾 20 笔（先算 shortDel 再更新 lastTouch，序号差 ≤15 内删除行计 shortDel）：churnRate = shortDel/winBizAdd；winBizAdd≥500 且 mass20>0 时 churnRate≥45% 橙灯、≥35% 黄灯，净出清 mass20≤0 不亮灯。',
    sop: [
      '抽看 shortDel 最多的文件与对应删除对（delSha vs prevSha），区分「需求改口重写」与「正常删旧路径」。',
      '需求改口类：下个迭代开工前补清验收口径再动手；频繁改口提示先出小方案对齐。',
      'mass20 突破 6000 且 churn 不高：纯加代码快但没及时删旧，安排一次清旧路径小任务。',
    ],
    exit: '窗口向前滚动后 churnRate 回落 <35%（或 mass20≤0 净出清）自动熄灯；需求改口根因动作以方案口径补齐为准。',
  },
  Q6: {
    what: '一个 PR 改了几个真实垂直业务板块（影响半径有多大、该验证多少地方），不是跨域多就做错了。',
    calc: '13 个垂直业务域 + 2 个横向公共层前缀映射。C_biz≥3 蓝标；tagDrift 仅在标题 [域] 标签可映射时算非标签域毛行占比（≥50% 且 vTot≥200 黄标），无映射 tagDrift=null。',
    sop: [
      '只有混了两件独立可验收的不相干事、体量过大可拆或纯重构混入大 diff 才建议拆 PR；端到端新能力跨域坚决保持一个 PR。',
      '蓝标 C_biz≥3：按面板列出的触碰业务域清单，在 PR 描述逐域补「本域改了什么 + 用什么测试验证」。',
      '黄标 tagDrift：核对偏离部分是同一目标的自然落点（改准标签/补说明即可）还是顺手带入无关改动（后者拆出小 PR）。',
    ],
    exit: '蓝/黄标随 7 天滚动窗或统计 ref 前进更新；人工在 PR 补齐跨域验证清单或一致性说明即完成本标闭环动作（面板不读 PR body 伪造自动消标）。',
  },
  Q7: {
    what: '单个合入 PR 业务净增行数过大导致审不透；以及标着 BugFix 却净增超 500 行混入大段重构。',
    calc: 'origin/main 7 天窗内 netBizLoc = Σ(加−删)（排除测试与文档，testNetLoc 单列）。netBizLoc>800 黄标；BugFix 且 netBizLoc>500 橙标。',
    sop: [
      '把改动拆成「修 bug/达目标必须改的核心行」与「顺带结构调整行」，在 PR 描述写明两部分行数与理由（不拦合入）。',
      '两部分可独立成立时优先「先合最小修复 PR → 再合重构 PR」，回滚重构不带走 bug 修复。',
      '若重构本身是根因修复不可分割的一部分（Q4 A 类）则不硬拆，但须写清机制方案与回归矩阵。',
    ],
    exit: '单 PR 记录在近 7 天窗滑出后移出观察（滑出仅表示移出窗口，不代表评审习惯已变；复盘看新 PR 超线频次）。',
  },
  Q8: {
    what: '默认 CI（npm test）里有没有被新加无条件 .skip/.todo 让测试防线开口，以及新加的类型/豁免压制。',
    calc: 'TS AST 匹配属性方法名 skip/todo（含 t.skip/vitestCtx.skip），区分条件首参、祖先 If 守卫与无守卫无条件跳过，并按 vitest.config.ts 标记 inDefaultCi。主灯只盯默认 CI 无条件跳过=0 及毛新增位置。',
    sop: [
      '默认 CI 出现无条件 .skip：作者必须给三要素（跳过原因/跟踪单号/恢复条件），否则恢复或改写 it.skipIf(真实条件)。',
      '2 处 capability 存量 it.skip 只拿主力模型真跑复核，绝不派人去删 42 处 !ctx.llmAvailable 的 t.skip 或 4 处 e2e 环境保护阀。',
      'describe.skip（suiteLevel=true）跳整套件优先处理；下钻扫读 skipIf/runIf 条件原文防恒真偷跑。',
    ],
    exit: '默认 CI 无条件跳过集合为空且非默认 CI 不超初始 2 处基线、无新增压制即健康；基线只降不升。',
  },
  Q9: {
    what: 'CI 里 Run tests 步骤（含 pretest npm run lint，故口径为 CI 验证耗时）最近 5 次相对过去 4 周基线是否明显变慢。',
    calc: 'GitHub Jobs API 取成功 push run 的 Run tests step 耗时：recent5 中位 vs 剔除近 5 次后 4 周中位（base4w 样本需 ≥10）；涨幅 ≥20% 且绝对增加 ≥60s 黄灯。4h TTL 缓存，翻页 ≤12 页。',
    sop: [
      '先拆慢在 lint 还是 vitest 段：查近 4 周文件数增长/新 eslint 规则，或本地 npx vitest run --reporter=json 找慢测试 Top20。',
      '查耗时突增测试是否引入真实 setTimeout sleep、真实网络请求或未 mock 的模型/embedding 初始化。',
      '针对性优化（外部 I/O mock、长 sleep 改条件等待）；若只是 GitHub runner 外部抖动则标记观察，不瞎改测试。',
    ],
    exit: 'recent5 与基线差距 <10% 恢复绿灯；外部 runner 波动连续 2 个观察周期回落关闭提示。',
  },
  Q10: {
    what: '海獭调用 bash/read/search_memory 等工具的「手速」——近 2 小时相对前 22 小时基线 P90 是否突然变慢。',
    calc: '解析 24h metrics JSONL 直方图桶（含字符串 "+Inf" 桶；n 取 +Inf 差值；序列级原子丢弃重启回退对与 >15min 空档对；首现 prev=0）。近 2h n≥20 且基线 n≥100 才达标，P90 涨 ≥50% 且 ≥500ms 黄灯。',
    sop: [
      '先分内因/外因：bash 慢是否全量测试/build 时段；search_memory 慢查 embedding/向量负载；模型首字节慢查上下文水位（联动 Q11）。',
      '代码退化（合入引入同步阻塞/全仓扫文件/重复建连接）转 troubleshooting 定位 file:line；环境负载高则记录负载因素、派工错峰。',
      '宽桶插值注意看桶区间标注（如 10–30s 桶），下钻看原始桶计数分布。',
    ],
    exit: '后续近 2h 窗口 P90 与基线差 <30% 且 n≥20 退出黄灯；低频未达标工具永远标样本不足不冒充健康。',
  },
  Q11: {
    what: '上下文预算五层：常驻规则 md 与 skill 索引字节是否膨胀、运行时 token 是否频繁超 200k 逼近交接/压缩线、工具 description 是否写成小作文。',
    calc: 'over200kRatio = (Δ(+Inf) − Δ(le=200000)) / Δ(+Inf)（精确尾部占比，不用被 200k 桶顶压扁的 P90）；任一纳入模型（24h n≥20）占比 ≥20% 或 skillsIndexBytes>12KB 或核心 md 周增 >2KB 亮黄。',
    sop: [
      '常驻文本超预算：加 X 减 X 出清（历史考据挪 docs、场景 know-how 挪 SKILL.md 正文），不写调大预算常数的 PR。',
      'skill 索引膨胀：路由关键词留 description，操作步骤挪进 SKILL.md 正文。',
      '上下文 >200k 占比高：长会话按 restart summary 模板主动交接换世；派工要求大段读取落盘工作区、上下文只回结论与路径。',
      '臃肿工具 description：常驻只留是什么/何时用/关键禁忌，完整契约改为按需查询。',
    ],
    exit: '纳入模型 24h over200kRatio 全 <20%（<15% 为努力目标）且 skillsIndexBytes ≤12KB、核心 md 周增 ≤2KB 时保持绿灯。',
  },
  Q12: {
    what: '健康面板自己不能说谎：没算出来的指标不能画成「0 个问题」，上周旧数据不能冒充今天实时状态。',
    calc: '核对每张卡 quality/level/collectedAt/codeRef/denominator 三元组、本地 HEAD 与 origin/main 偏差、stale TTL（静态 2h / 窗口前进 ≥5 笔 / Q9 4h / metrics >15min）与假绿拦截（分母=0 或 rulesActive=false 禁绿）。',
    sop: [
      'unavailable：点「立即重算」只读补采；连续 3 次失败看报错摘要，排查权限/路径/解析问题，不填默认值掩盖故障。',
      'stale：参考旧数值但按水印提示等待复验，不把陈旧信号直接派单。',
      '首周 7 天前对比项与趋势线明确显示「积累中」，只画真实点，不画假平线。',
    ],
    exit: '数据三元组与 rulesActive、样本量补齐且回到 TTL 内即恢复 quality=ok；本地同步到 origin/main 后基准偏差提示消失。',
  },
}
