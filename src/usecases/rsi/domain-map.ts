/** 附录 A：13 个垂直业务域 + 2 个横向公共层（最长前缀匹配） */

export interface DomainPrefix {
  name: string;
  kind: "vertical" | "shared";
  prefixes: string[];
}

export const VERTICAL_DOMAIN_PREFIXES: Array<{ name: string; prefixes: string[] }> = [
  { name: "对话与消息", prefixes: ["src/usecases/conversation/", "src/entities/conversation/", "src/usecases/channel/", "web/src/pages/conversation/", "web/src/pages/conversation-list"] },
  { name: "海獭与模型运行时", prefixes: ["src/usecases/otter/", "src/entities/otter/", "src/frameworks/agent/", "src/interface-adapters/agent-runtime/", "src/usecases/recruiting/"] },
  { name: "派工与执行机", prefixes: ["src/usecases/dispatch/", "src/entities/dispatch/", "src/usecases/execution/", "src/entities/execution/", "src/frameworks/execution/", "src/connector/"] },
  { name: "信号与急停", prefixes: ["src/usecases/signal/", "src/entities/signal/"] },
  { name: "待办事项", prefixes: ["src/usecases/matter/", "src/entities/matter/"] },
  { name: "定时任务与调度", prefixes: ["src/usecases/scheduled-task/", "src/usecases/scheduler/", "src/entities/scheduled-task/", "src/frameworks/scheduler/"] },
  { name: "记忆系统", prefixes: ["src/usecases/memory/", "src/entities/memory/", "src/frameworks/embedding/", "web/src/pages/memory"] },
  { name: "健康度与指标", prefixes: ["src/usecases/health/", "src/entities/health/", "src/frameworks/metrics/", "web/src/pages/health"] },
  { name: "自愈与排障", prefixes: ["src/usecases/healing/", "src/entities/healing/"] },
  { name: "文档与产物", prefixes: ["src/usecases/document/", "src/entities/document/"] },
  { name: "外部渠道(IM/飞书/微信/GitHub)", prefixes: ["src/usecases/im/", "src/entities/im/", "src/interface-adapters/feishu/", "src/interface-adapters/weixin/", "src/interface-adapters/github/", "src/frameworks/feishu/", "src/frameworks/weixin/", "web/src/components/feishu/", "web/src/components/weixin/", "web/src/pages/im"] },
  { name: "安全守卫与设置", prefixes: ["src/usecases/security/", "src/usecases/settings/", "src/frameworks/config/", "web/src/pages/settings"] },
  { name: "麻将示例游戏", prefixes: ["src/usecases/mahjong/", "src/entities/mahjong/"] },
];

export const SHARED_BASE_NAME = "横向层 · 公共底座与契约";
export const SHARED_WEB_NAME = "横向层 · 面板前端公共壳";

export interface FileLayerMapping {
  name: string;
  kind: "vertical" | "shared";
  matchedPrefix: string | null;
}

/** 最长前缀匹配；未命中垂直域时：web/src 归前端公共壳，其余（src、api-contract 等）归公共底座 */
export function mapFileToLayer(filePath: string): FileLayerMapping {
  let best: { name: string; prefix: string } | null = null;
  for (const domain of VERTICAL_DOMAIN_PREFIXES) {
    for (const prefix of domain.prefixes) {
      if (!filePath.startsWith(prefix)) continue;
      if (!best || prefix.length > best.prefix.length) {
        best = { name: domain.name, prefix };
      }
    }
  }
  if (best) return { name: best.name, kind: "vertical", matchedPrefix: best.prefix };
  if (filePath.startsWith("web/src/")) {
    return { name: SHARED_WEB_NAME, kind: "shared", matchedPrefix: "web/src/" };
  }
  return { name: SHARED_BASE_NAME, kind: "shared", matchedPrefix: null };
}

/** 标题第二段 [域] 标签 → 垂直业务域（无映射返回 null，tagDrift 不算） */
const TAG_TO_DOMAIN: Record<string, string> = {
  conversation: "对话与消息",
  session: "海獭与模型运行时",
  tools: "海獭与模型运行时",
  prompt: "海獭与模型运行时",
  context: "海獭与模型运行时",
  skill: "海獭与模型运行时",
  llm: "海獭与模型运行时",
  guard: "安全守卫与设置",
  config: "安全守卫与设置",
  health: "健康度与指标",
  evaluation: "健康度与指标",
  reporting: "健康度与指标",
  memory: "记忆系统",
  scheduler: "定时任务与调度",
  matters: "待办事项",
  execution: "派工与执行机",
  connector: "派工与执行机",
  healing: "自愈与排障",
};

export function mapTagToVerticalDomain(tag: string | null): string | null {
  if (!tag) return null;
  return TAG_TO_DOMAIN[tag.toLowerCase()] ?? null;
}

/** 提取标题三段式 [F...][域][Type] 中的第二段 [域] */
export function extractSecondBracketTag(subject: string): string | null {
  const m = subject.match(/^\[[^\]]*\]\[([^\]]*)\]/);
  return m ? m[1].trim() : null;
}
