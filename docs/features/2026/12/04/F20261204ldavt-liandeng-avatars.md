---
id: F20261204ldavt
title: Web 默认头像换为《莲灯》
doc_type: feature
summary: |
  Web 以《莲灯》身形修订版替换两款固定头像和九款小獭头像。聊天、参与者、选择器和 Web 助理使用新版图片；固定身份、九款池顺序、hash 分配和浏览器已存选择不变。旧 SVG URL 继续可读。
change_type: feature-update
capability_test: "n/a: 静态图片与确定性 Web 头像渲染，无 LLM 行为。"
created_in_conversation: c16c990b-cd3a-4516-9171-ec8268a8919e
created_at: 2026-12-04
causal_links:
  from: [F20260826avtr, F20260914avhd]
tags: [avatar, web-ui]
modules: [web]
intent:
  problem: "内置像素头像没有显示已定稿的《莲灯》身形修订版；浮动助理还有独立硬编码头像。"
  expected_effect: "Web 各现有头像入口展示相应新版画稿；旧选择和分配结果保留，旧 SVG URL 仍可用。"
  verify_by:
    type: behavior_check
---

# Web 默认头像换为《莲灯》

## 范围与设计取舍

大獭固定《照夜》，用户固定《莲章》，九款小獭沿用相同意象和同一位置。选择器、既有 override 与 hash 分配共享 `smallOtterAvatarUrl`；普通聊天、侧栏、资料卡和 Session 继续使用既有头像入口。浮窗头像、面板标题、助理回话和思考占位共享 `BIG_OTTER_AVATAR`，保留 44/24/20px 尺寸，满幅新画裁圆，不改变头像框身份色。无主题切换、上传入口、第十款、API、存储迁移或后端改动。

保留旧 `web/public/avatars/*.svg` 原字节，供还未刷新的旧前端和原 URL 继续读取，是部署兼容，并非两个活动默认主题。未选同路径覆写：旧 URL 的含义会被改变且浏览器可能混用缓存；未选运行时兼容桥：旧制品只需旧静态文件，不需要启动画像选择分支。

机制识别：浮窗增加了到现有头像模块的静态引用（跨模块），但只读共享 URL 常量，未新增工作流、配置/开关、信号、状态生命周期、后台任务、持久化或记忆决策。不引入净新增机制，沿用 `narrow-fix`。

## 画稿与规格

使用定稿的《莲灯》**身形修订版** 1024×1024 PNG。每张输入先对照定稿清单核对 SHA-256；原画和验证附件不入仓。角色对应如下；输出位于 `web/public/avatars/liandeng/`，源 PNG 与输出 WebP 同 stem。

| 画稿 | stem | WebP 字节 |
|---|---|---:|
| 大獭 · 照夜 | `zhaoye` | 6,042 |
| 用户 · 莲章 | `lianzhang` | 6,632 |
| 獭祭鱼 | `otter-01-yu` | 4,654 |
| 竹笠 | `otter-02-zhuli` | 4,904 |
| 朱结 | `otter-03-zhujie` | 4,820 |
| 眠月 | `otter-04-mianyue` | 4,510 |
| 抱贝 | `otter-05-baobei` | 4,454 |
| 衔竹 | `otter-06-xianzhu` | 4,218 |
| 墨痕 | `otter-07-mohen` | 4,504 |
| 莲叶 | `otter-08-lianye` | 4,344 |
| 葫芦 | `otter-09-hulu` | 4,612 |

仓库根目录，以一张为例（`SOURCE` 为已核对的定稿原画；其余按表换 stem）：

```sh
node -e 'const sharp = require("sharp"); (async () => {
  const pixels = await sharp(process.argv[1]).resize(192,192,{kernel:"lanczos3"}).toBuffer();
  await sharp(pixels).webp({quality:85,effort:6}).toFile(process.argv[2]);
})().catch(err => {console.error(err);process.exitCode=1})' "$SOURCE/zhaoye.png" web/public/avatars/liandeng/zhaoye.webp
```

生成环境 sharp 0.35.6、libvips 8.18.8、libwebp 1.6.0。WebP q80 / q85 / q90 三档合计分别 41,914 / 53,694 / 74,966 B；在 36 CSS px ×2 圆裁并排检查，q85 未见破坏眼鼻、主轮廓或意象的压缩痕迹，留出一点高密度细节余量而不取 q90。192px 覆盖最大 56px ×3（选中态既有 1.05× 缩放仍小于 192），11 张全套传输体积约 52.4 KiB，不加运行时依赖或额外分辨率。极小浮窗头像让主体和持物靠轮廓区分，不承诺灯瓣/纹理逐笔可读。

## 旧契约与接管

| 替换物 | 原不变量 | 消费者 | 接管／保留 |
|---|---|---|---|
| 两个固定头像 | 大獭按 `type=big`，用户固定；override 不覆盖；类型缺失仍按小獭 | 聊天、`OtterAvatar`、右栏、会话资料、身份视觉测试 | 新版常量只替换 URL；原 `type` 判定和加载失败兜底不变 |
| 九款 SVG 默认路径 | 每个 hash 落点与池顺序固定；已存裸资源名优先；无值、无效值、存储异常落回 hash；选随机删 override | 聊天、右栏与九宫格；浏览器本地存储 | 只替换叶子 URL，不改 key、值解释、写入、删除或分配逻辑 |
| 浮窗硬编码图 | 展开/收起、历史回复和思考占位都用同一大獭图；尺寸/装饰与交互不变 | 浮窗按钮与面板组件 | 换统一的大獭常量及圆形裁切；回复与占位不收缩 |
| 旧公共 URL | 原 SVG 可直接读取，不能因新前端发布就失效 | 缓存中的旧前端、旧书签 | 原文件原路径保留，无重定向 |

## 验收与验证

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 固定、已选与自动分配 | `npm --prefix web test`；对照 `origin/main` `6de38ed86` 的头像模块输出 | UUID 大獭与用户仍固定；503 个 ID 的小獭款式相同；九个旧选项按原顺序可读且与选择器预览一致，脏值落原 hash，「随机」仍清除 |
| 新旧静态路由 | 构建后在隔离 Vite preview 用 Chrome 请求并解码 11 个新 URL 与 11 个旧 URL；对照旧 SVG git diff | 新图全部 HTTP 200 / `image/webp` / 192×192，旧图均 HTTP 200 / SVG 可解码、仓库字节无差异；新页面不请求旧 SVG |
| 实际裁切与尺寸 | Chrome 1440×1000、DPR 2，以合成账号打开聊天、右栏、九宫格，展开并收起浮窗 | 聊天 36px，右栏 32px，九宫格 40/56px；浮窗按钮 44px、标题 24px、历史回话 20px；可见区域内全部成功加载 |
| 画面人工判读 | 看同一构建的聊天、九宫格和浮窗截图 | 四类呈现均能辨认新画；圆框正常，无方形画片伸出；旧有九宫格圆角样式保留 |

本地结果：Web 92 文件 / 903 测试通过，`npm --prefix web run build` 通过，浏览器断言通过。浏览器覆盖使用合成响应，不代表真实后端、生产或其他浏览器；思考占位的画源由实现核对，未在合成浏览器里捕获该瞬态。Web 构建的分块与混合导入警告不阻断构建。

最简检查：复用既有 URL helper、静态资源、CSS 裁切和已装 sharp；不另设头像 registry、缓存层、生成守卫或运行时配置。

## 风险与回滚

影响面是所有采用内置头像的 Web 界面，没有用户数据写放大或接口迁移。发布应将新版 HTML/JS 和 `liandeng/` 静态资产作为同一构建交付，避免新版 JS 拿不到图片。回滚恢复上一完整 Web 制品或 revert；若仍有浏览器缓存本版 JS，保留新静态目录至缓存更新可避免回滚窗口缺图。旧 SVG 原路径保持可用，已选款式不用重设。
