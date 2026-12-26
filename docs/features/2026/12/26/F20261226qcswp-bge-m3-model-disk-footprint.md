---
id: F20261226qcswp
title: bge-m3 模型磁盘瘦身：默认 q8 不再强制下载与检查 2.11GB fp32 权重
summary: 运行时默认 dtype 早已切到 q8（只加载 543MB 的 model_quantized.onnx），但模型就绪检查与下载脚本仍同时要求 q8 + 2.11GB fp32 两份权重，导致每次构建/启动发现缺 fp32 就回拉 2.11GB，且本地沉淀了第二份重复的 fp32 缓存目录（models/bge-m3 实测 4.8GB）。本特性将 bge-m3-files.json 拆为 common/q8/fp32 三组，启动检查与下载脚本统一按既有 OTTER_EMBED_DTYPE（默认 q8）选择对应清单，并提供手动重下 fp32 的明确路径。
change_type: refactor
capability_test: "n/a：模型文件就绪判定与下载脚本调整，不改变向量推理模型与精度语义，由 vitest 单测与脚本黑盒测试覆盖"
tags: [embedding, bge-m3, disk-footprint, model-download]
modules:
  - src/frameworks/embedding/bge-m3-files.json
  - src/frameworks/embedding/ensure-model.ts
  - scripts/download-bge-m3.mjs
  - scripts/verify-onnx-threads.mjs
  - tests/frameworks/embedding/ensure-model.test.ts
  - tests/scripts/download-bge-m3.test.ts
  - config/config.yaml.example
created_at: 2026-12-26
created_in_conversation: afa9c03c-7c94-485b-bb41-c9d9526a3994
intent:
  problem: "bge-m3 默认推理精度已是 q8（embedding-env-config.ts resolveEmbeddingDtype 默认 q8），但 ensure-model.ts 与 download-bge-m3.mjs 共用一份不分精度的 7 文件清单，强制同时要求 fp32 的 model.onnx + model.onnx_data（2.11GB）与 q8 的 model_quantized.onnx（543MB）。结果 q8 文件齐全但缺 fp32 时，npm run build 末尾的下载脚本与启动 ensureBgeM3Model 都会尝试下载 2.11GB fp32，且历史目录里还残留一份 2.11GB 的 Xenova/bge-m3 fp32 缓存副本，models/bge-m3 实测占用 4.8GB。"
  expected_effect: "默认 q8 下只要求约 560MB 的 common + model_quantized.onnx 文件集：缺 fp32 权重时 isModelPresent 返回 true、ensureBgeM3Model 不触发下载、npm run download:bge-m3 与 build 末尾下载步骤直接跳过；显式 OTTER_EMBED_DTYPE=fp32 回滚时严格检查并下载 fp32 权重集，且两种模式下载失败的手动指引都只给出当前 dtype 的权重 URL。"
  verify_by:
    type: behavior_check
---

## 背景与实测账本（2026-12-26 本机取证）

本特性的来源是对话「rust重写」中评估 Rust bge-m3 推理进程时的连带发现：搭档拍板「不换 Rust，先把当前能优化的做了（比如 4G 磁盘）」，connector 继续绑定 pi-durable env 不换。

### 磁盘实测拆解（清理前）

`models/bge-m3/` 实测 `du -sh` = **4.8G**（`du -sk` = 5,001,636 KiB）：

| 文件组 | 字节/大小 | 清理前角色 |
|---|---|---|
| `config.json` + `tokenizer.json` + `tokenizer_config.json` + `special_tokens_map.json` | 16.3MB（精确 17,083,728 B） | 两种精度共用，必需 |
| `onnx/model_quantized.onnx` | 569,694,530 B（约 570MB） | **默认 q8 运行时唯一加载的权重** |
| `onnx/model.onnx` + `onnx/model.onnx_data` | 607,298 + 2,266,820,608 B（约 2.27GB） | 2026-08-03 初版 fp32 权重；11-10 切 q8 后运行时不加载，但仍在 `bge-m3-files.json` 必需清单里 |
| `Xenova/bge-m3/` 子目录（fp32 `model.onnx` + `model.onnx_data` + 2 个 tokenizer json，无 q8 文件） | 约 2.11GB | 历史配置 `modelPath` 走默认 `Xenova/bge-m3` 时沉淀的第二份 fp32 缓存副本（当前主配置 `config/config.yaml:250-252` 为 `modelPath: bge-m3` + `localModelPath: ./models`，worker 解析目录为 `models/bge-m3`） |

### 根因（两处代码口径没随 q8 切换更新）

1. **单份 7 文件清单无精度区分**：`bge-m3-files.json` 同时列出 q8 和 fp32 权重，`ensure-model.ts:13` 与 `download-bge-m3.mjs:60` 都把全部 7 个文件当必需。只要删掉 fp32 文件，下次 `npm run build`（`package.json` 的 `build` 末尾跑 `download-bge-m3.mjs`）或启动 `database.ts:80` 的 `ensureBgeM3Model` 就会把它当成缺失重新下载 2.11GB——**这就是为什么这台机器上 fp32 一直被拉回磁盘的原因**。
2. **手动下载指引硬编码 fp32 大文件**：`download-bge-m3.mjs` 的 `printManualInstructions` 写死了 `model.onnx_data 有 2.27GB` 的 curl 示例，即便未来用 q8 用户下载失败，也会被指引去拉 2.27GB fp32。

### 运行环境安全性核实（本机清理前）

- 正在运行的两个 embedding worker（`bge-m3-worker.js`）`OTTER_EMBED_WORKER_CONFIG` 环境变量均实测含 `"dtype":"q8"`（live 与 backfill 各一）。
- `lsof` 检查 3 份待删 fp32 大文件均无打开句柄；`models/` 为 gitignore 非追踪目录，清理不触碰任何 git 追踪文件。
- 删除后用 `allowRemoteModels=false`（禁远程回源）冷加载 q8 实测：`loadMs=2407`，`dims=[1,1024]`，两句相关中文文本余弦相似度 `0.8164`；更新后的下载脚本对主仓模型目录输出 `[bge-m3] dtype=q8 所需模型文件已存在，跳过下载`（exit 0）。

## 方案设计

- **清单结构**：`bge-m3-files.json` 由平铺数组改为 `{ common, q8, fp32 }` 三个数组。字节尺寸值不变，仍是唯一尺寸真相源（测试从清单取值，不自抄魔法数字）。
- **启动检查与下载同口径**：`ensure-model.ts` 新增 `getRequiredModelFiles(dtype)`，`isModelPresent(modelDir, dtype = resolveEmbeddingDtype(process.env.OTTER_EMBED_DTYPE))` 与 `ensureBgeM3Model` 都用 `resolveEmbeddingDtype(process.env.OTTER_EMBED_DTYPE)`——与 worker 侧 `embedding-init.ts:71` 传给子进程的 dtype 解析函数完全同一个，非法值回落 q8 的行为也一致。`ensureBgeM3Model` 调下载脚本时显式在 env 里传 `OTTER_EMBED_DTYPE: dtype`。
- **下载脚本**：`scripts/download-bge-m3.mjs` 读取同一 JSON，用本地 `resolveDtype` 镜像函数（`.mjs` 不直接 import `.ts`）解析 `process.env.OTTER_EMBED_DTYPE`，取 `[...common, ...(dtype === "fp32" ? fp32 : q8)]`。手动指引的 curl 示例改为从实际 `missing` 列表里挑最大权重文件动态生成，不再写死 fp32 `model.onnx_data`。
- **文档同步**：`config/config.yaml.example` 目录结构示例列全 q8 所需的 5 个文件（4 个 config/tokenizer 文件 + `model_quantized.onnx`，共约 560MB），并注明 fp32 两个文件仅在 `OTTER_EMBED_DTYPE=fp32` 回滚时需要。
- **既有工具消费者同步**：`scripts/verify-onnx-threads.mjs`（线程诊断脚本）原先默认模型路径硬编码为 `models/bge-m3/onnx/model.onnx`，fp32 清理后默认路径会找不到文件。现改为按 `OTTER_EMBED_DTYPE === "fp32"` 选 `model.onnx`、否则默认 `model_quantized.onnx`，保留既有 `BGE_M3_ONNX` 显式覆盖不变。

### 旧契约破坏负向说明（必须显式交代）

- **被破坏的旧契约**：过去 `isModelPresent(dir)`（默认参数下）保证的是「q8 和 fp32 两套权重都完整存在」；改动后默认只保证「当前激活 dtype（默认 q8）的权重完整存在」。
- **直接影响**：在本机 q8 模式删除 fp32 后，若搭档未来要 `OTTER_EMBED_DTYPE=fp32` 回滚，启动 `ensureBgeM3Model` 会检测到 fp32 缺失并自动下载 2.27GB fp32（首次回滚有一次下载等待，下载失败不阻塞启动、走 FTS-only 降级——既有降级路径不变）。
- **回滚/恢复指引的目录一致性**：裸跑 `OTTER_EMBED_DTYPE=fp32 npm run download:bge-m3` 走的是脚本 `resolveModelDir()` 的默认 `models/bge-m3`，若用户在 `config/config.yaml` 自定义了 `localModelPath` 或 `modelPath`，会下载/检查到错误目录并误报齐全。因此恢复指引统一给两条不会错目录的路径：① 仅当 `OTTER_EMBEDDING` 非 `"off"` 且本地模式已配置 `embedding.localModelPath` 时，设 `OTTER_EMBED_DTYPE=fp32` 启动一次海獭，由 `ensureBgeM3Model` 按配置解析出实际目录并传 `BGE_M3_DIR` 给脚本自动下载（`OTTER_EMBEDDING=off` 或远程模式未设 `localModelPath` 时 `ensureBgeM3Model` 会跳过，不适用此方式）；② 任何模式下均可手动跑脚本并显式带 `BGE_M3_DIR='<localModelPath 解析绝对路径>/<modelPath>'`（默认配置即 `BGE_M3_DIR="$PWD/models/bge-m3"`，单引号包裹可防特殊字符展开）。脚本自身失败重试提示也已改为带上当前 `MODEL_DIR`（经 POSIX 单引号转义）。
- **接管机制**：`OTTER_EMBED_DTYPE=fp32` 路径由单测覆盖（验证触发下载且 spawn env 透传 `fp32`、缺 `model.onnx_data` 时 `isModelPresent(dir, "fp32")` 为 false）与脚本黑盒测试覆盖（fp32 模式缺 `model.onnx_data` exit 1 且手动指引含 `model.onnx_data`）。q8 与 fp32 两种模式互不干扰对方的必需判定（fp32 模式也不要求 q8 文件）。

## 设计取舍与机制判定

- **机制识别检查点逐项核对**（全部未命中，走修法决策树② `scope-reduction`）：
  1. 新增配置字段/枚举/开关？**否**——复用既有环境变量 `OTTER_EMBED_DTYPE`（`embedding-env-config.ts` 已存在），未新增任何配置键、环境变量或 CLI 开关。
  2. 新增状态生命周期？**否**。3. 新增定时任务/后台进程？**否**（沿用既有 `spawnSync` 同步调用）。4. 新增信号类型/消息格式？**否**（未改 worker IPC 协议）。5. 新增持久化存储（表/字段/新文件）？**否**（JSON 清单是既有文件改内部结构，不新增持久化文件类型）。6. 新增结果会被记住影响后续行为的决策分支？**否**——只按当前 dtype 在内存中挑选清单数组做文件存在性判断，纯运行时临时分支。7. 新增跨模块调用路径？**否**——`ensure-model.ts` 本就在同一 `frameworks/embedding` 目录内调用纯函数 `resolveEmbeddingDtype`。
  - 声明 `Modification-Class: scope-reduction`（收窄既有模型文件检查与下载机制的管辖范围到实际激活的精度）。
- **最简实现检查**：未新增源文件、依赖、开关或守护进程；只改既有 JSON 数据文件、既有 `ensure-model.ts`、既有下载脚本内部实现与两处注释文档。已过最简检查。
- **被否方案①：Rust 重写 bge-m3 推理进程**。搭档 2026-12-26 明确拍板「那感觉还是先不换 rust」，且经拆解磁盘收益大头（删 fp32）纯 TS 配置清理即可拿到。
- **撤回的候选优化：worker 批内右填充削峰**。前序分析曾推测 `bge-m3-worker.ts` 把整批文本数组一次传给 `this.extractor([texts])` 造成整批 pad 到最长文本。本次读完整实现核实 `bge-m3-worker.ts` 的 `embed-batch` 分支实际是 `for` 循环逐条 `await fn(msg.texts[index])`，且每完成一条立即发 `batch-progress` 给主进程喂看门狗、支持 worker 死亡后只重算未交付下标。**整批右填充问题在当前代码不存在**；若按原猜测改成数组批推反而会破坏逐条进度交付与 salvage 语义并引入真正的大批 padding。故本 PR 完全不触碰 `bge-m3-worker.ts` 推理路径，在此显式撤回该错误推断。

## 本机清理执行记录（非 git 追踪的环境模型缓存）

在 worktree 代码与测试验证通过后，对主仓非追踪缓存目录 `/Users/orca/ai/otter-buddy/models/bge-m3` 执行清理（删除 `onnx/model.onnx`、`onnx/model.onnx_data` 与陈旧副本目录 `Xenova/`）：

- 目录体积：`du -sk` 从 **5,001,636 KiB** 降至 **573,052 KiB**（逻辑占用减少 **4,428,584 KiB ≈ 4.22 GiB**），`du -sh` 从 **4.8G** 降至 **560M**。
- 文件系统可用空间（`df -k /System/Volumes/Data`）：可用列从 195,814,772 KiB 变为 198,027,320 KiB（立即可用增加约 2.11 GiB；差额部分预计由 APFS 本地快照/延迟回收暂持，随系统快照轮转释放——此处只陈述 `du` 与 `df` 实测读数，APFS 回收时序未深入验证）。
- 清理后验证：`OTTER_EMBED_DTYPE=q8 BGE_M3_DIR=.../models/bge-m3 node scripts/download-bge-m3.mjs` 输出 `dtype=q8 所需模型文件已存在，跳过下载` 且退出码 0；禁用远程回源（`allowRemoteModels=false`）冷加载 `model_quantized.onnx` 成功产出 1024 维向量。

## 首轮对抗审视处置与公开发现晋升自查（2026-12-26）

首轮独立检视（review 链接见 PR #2363 评论区）给出「需修改」：4 项严重 + 3 项建议。逐条处置全部采纳（复核源码/复现属实，未驳回项）：

1. **严重 1（fp32 恢复命令在错误目录报成功）**：属实。修复脚本重试提示带上 `BGE_M3_DIR="${MODEL_DIR}"`，F 文档与 PR 回滚说明改为「`OTTER_EMBED_DTYPE=fp32` 启动让 `ensureBgeM3Model` 传配置目录」或「手动显式传 `BGE_M3_DIR`」；新增黑盒用例断言失败输出含自定义 `BGE_M3_DIR`。
2. **严重 2（配置示例少列两个必需文件）**：属实。`config/config.yaml.example` 注释树补全 `tokenizer_config.json` 与 `special_tokens_map.json`，与 `common` 4 项严格一致。
3. **严重 3（`verify-onnx-threads.mjs` 默认硬找 fp32 `model.onnx`）**：属实，作者改动前 grep 漏了这个脚本消费者。已将默认模型路径改为按 `OTTER_EMBED_DTYPE` 选择（默认 `model_quantized.onnx`），保留 `BGE_M3_ONNX` 覆盖；在主仓 cwd 实测 `node <worktree>/scripts/verify-onnx-threads.mjs 2` 跑通 q8-only 模型目录，exit 0（baseline 7 → after 8，delta 1 线程）。
4. **严重 4（PR 正文把历史本机结果列成机器锚点）**：属实，违反「机器锚点须可点开回读」的分层标准。F 文档与 PR 正文已改为：远端持久锚点只放 commit SHA、PR、review 与 CI job URL；本地一次性命令执行输出单独归入「本地执行记录（附原始命令与输出，非远端持久锚点）」，并标注其中已被检视獭独立复验的项。
5. **建议 1（小文件显示 0 MB / 示例挑选）**：`formatSize` 增加 B / KB 档位，示例文件改为挑选体积最大的缺失文件；新增只缺 `config.json` 显示 `770 B` 且不出现 `0 MB` 的黑盒断言。
6. **建议 2（变异实验：fp32 额外要求 q8 仍绿）**：属实——原 fp32 用例夹具里本身就放了 q8 文件。新增「仅 common + fp32（完全无 q8 文件）在 `fp32` 下 exit 0」黑盒用例直接杀死该变异。
7. **建议 3（mock 硬编码 `/` 在 Windows 失配）**：`mockPresentFiles` 改用 `path.sep` 拼接后缀并兼容 rel 的正斜杠分隔。

**公开发现晋升自查**：本轮公开评论暴露了作者初稿中四个私人假设错误——① 假设恢复命令默认目录总等于运行目录（漏了配置目录分叉）；② 假设只有 `ensure-model` 和下载脚本消费模型文件路径（漏了独立诊断脚本）；③ 假设示例注释少写两个文件不影响理解（用「只需以上文件」封闭表述放大了漏列）；④ 假设本地历史执行输出可直接充当可回读机器锚点。上述错误已在本轮改正文本并沉淀为对应测试/规则检查。

### 第二轮 delta 复核处置（review `6512222637` 的 2 项阻塞项）

第二轮 delta 确认首轮 7 项中 5 项闭环，另提 2 项阻塞，全部采纳修复：

1. **远端 PR 正文未同步 + 启动恢复条件未写全**：根因是作者上一轮把 `write pr-body.md` 与读取该文件的 `gh pr edit --body-file` 放在同一批并行工具调用中，`bash` 在 `write` 落盘前读到了旧版正文，后续保存给检视獭的 `/tmp/pr2363-meta.json` 也抓到了旧正文（并非 `gh pr edit` 失效）。本轮严格先完成 `write` 再单独执行 `gh pr edit`，并用 REST `gh api ... --jq '.body'` 回读确认新内容命中后才交回。同时在 F 文档与 PR 正文中把「方式①启动自动下载」补齐精确前提：`OTTER_EMBEDDING` 未设为 `"off"`（`database.ts:77-80`）且 `localModelPath` 已配置（本地模式，`ensure-model.ts:55`）；不满足前提时用方式②手动 `BGE_M3_DIR=...` 下载。
2. **重试与 curl 提示双引号路径在目录名含 `$` 时被 shell 展开**：属实（双引号内仍展开 `$VAR` 与反引号）。新增 `shellQuote`（POSIX 单引号包裹 + 内部 `'` 转义为 `'\''`）统一处理 `BGE_M3_DIR`、curl `-o` 目标路径与下载 URL；测试改为构造含空格、字面 `$MODEL_LABEL` 和单引号的目录名，把打印出的重试行 ` npm run` 前赋值前缀交给真实 `/bin/sh -c` 解析执行后比对 `BGE_M3_DIR` 值逐字节等于原路径（Windows 无 `/bin/sh` 时跳过该 sh 解析测试）。

## 验收标准（可机械断言）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| q8 文件齐、无 fp32 权重时检查就位 | 运行 `npx vitest run tests/frameworks/embedding/ensure-model.test.ts` | 全部用例 PASS，其中「q8 默认 common + model_quantized.onnx 齐全即就位」断言 `isModelPresent === true`（外部行为正向断言） |
| 脚本在只有 q8 文件时不触发外部下载 | 运行 `npx vitest run tests/scripts/download-bge-m3.test.ts`（测试内 PATH 置为空目录使 curl 必失败） | q8 文件齐全用例 `exitCode === 0`——若脚本尝试下载 fp32 必非 0，因此直接证明「零外部下载尝试」 |
| fp32 回滚模式仍完整保护 fp32 权重（且双向不要求对方） | 上述两组测试中 `OTTER_EMBED_DTYPE=fp32` 用例（含 fp32-only 无 q8 文件黑盒用例） | 缺 `model.onnx_data` 时 `isModelPresent` 为 false、`ensureBgeM3Model` 触发下载且 spawn env `OTTER_EMBED_DTYPE="fp32"`；脚本 fp32-only 齐全 exit 0、缺 `model.onnx_data` exit 1 且 stderr 含 `model.onnx_data`（负向保护断言） |
| q8 下载失败指引不再误导拉 fp32 | 脚本黑盒测试「默认 q8：缺 model_quantized.onnx」 | exit 1，输出含 `onnx/model_quantized.onnx` 且不含 `model.onnx_data` |
| 自定义模型目录失败重试提示保留目录 | 脚本黑盒测试「自定义 BGE_M3_DIR 缺文件」 | exit 1，输出含 `BGE_M3_DIR="<该目录>"` 且小文件尺寸显示 `770 B`（非 `0 MB`） |
| 线程诊断脚本在 q8-only 目录可用 | 在仅有 q8 权重的仓库模型目录 cwd 下运行 `node scripts/verify-onnx-threads.mjs 2` | exit 0，打印 `after session create` 与 `delta` 线程数 |
| 主仓真实模型目录清理后自检通过 | `BGE_M3_DIR=/Users/orca/ai/otter-buddy/models/bge-m3 OTTER_EMBED_DTYPE=q8 CI= node scripts/download-bge-m3.mjs` | 输出 `dtype=q8 所需模型文件已存在，跳过下载`，exit 0 |

## 回滚方式

- 代码回滚：revert 本 PR 的 commit。回滚后 `isModelPresent` 会再次要求 fp32 文件——若本机 fp32 已删，回滚代码后下一次 `npm run build` 会重新下载 2.11GB fp32，这是预期行为。
- 环境恢复（二选一，均确保写进实际运行配置目录）：① 仅当 `OTTER_EMBEDDING` 非 `"off"` 且本地模式配置了 `embedding.localModelPath` 时，设 `OTTER_EMBED_DTYPE=fp32` 启动一次海獭，`ensureBgeM3Model` 会按 `config/config.yaml` 解析出的 `modelDir` 自动下载 fp32 文件；② 任何模式下（含远程模式或 `OTTER_EMBEDDING=off` 环境）手动执行 `BGE_M3_DIR='<localModelPath 解析绝对路径>/<modelPath>' OTTER_EMBED_DTYPE=fp32 npm run download:bge-m3`（仓库根默认配置对应 `BGE_M3_DIR="$PWD/models/bge-m3"`；路径含 `$` 或空格时用单引号包裹）。下载 fp32 文件不影响 q8 文件与默认 q8 推理。
