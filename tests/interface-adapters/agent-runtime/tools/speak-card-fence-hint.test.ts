import { describe, expect, it } from "vitest";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import type { ToolContext } from "@usecases/ports/agent-tools";
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";

function makeSpeakCtx(turnText = "") {
  const createdEntries: string[] = [];
  const createSpeakEntry = async () => {
    createdEntries.push(`entry-${createdEntries.length + 1}`);
    const n = createdEntries.length;
    return { id: `speak-${n}`, entryType: "speak", sequenceNum: n, createdAt: "2026-12-28T03:00:00.000Z" };
  };
  const client = {
    conversation: {
      entry: { createSpeakEntry },
      participant: { getActive: async () => [{ otterId: "user", otterName: "user", id: "user" }] },
    },
  } as unknown as OtterToolClient;
  const ctx: ToolContext = {
    client,
    otterId: "big",
    conversationId: "conv",
    currentMessageId: "msg-1",
    currentInvokeId: "invoke-1",
    getTurnAssistantText: () => turnText,
  };
  const speak = createTools(ctx).find(t => t.name === "speak")!;
  return { speak, createdEntries };
}

describe("speak 卡片围栏提示回执（#2359：软提醒不阻断）", () => {
  it("B：闭合写成 [/html-card] 的卡片照常落库，但回执明确提示围栏未闭合（不再静默无感）", async () => {
    const { speak, createdEntries } = makeSpeakCtx();
    const res = await speak.execute("s1", {
      body: '清单如下：\n\n```html-card title="清单"\n<table><tr><td>1</td></tr></table>\n[/html-card]\n\n板上还有几件等你。',
    });
    expect(res.isError).toBeFalsy();
    expect(createdEntries).toHaveLength(1);
    expect(res.content[0].text).toContain("未闭合");
    expect(res.content[0].text).toContain("html-card");
  });

  it("正常闭合卡片回执不含未闭合提示", async () => {
    const { speak } = makeSpeakCtx();
    const res = await speak.execute("s1", {
      body: '```html-card title="正常"\n<div>ok</div>\n```',
    });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).not.toContain("未闭合");
  });

  it("A/C：SVG 卡可正常发出；含卡 speak 后紧接着发纯文本不被误拒", async () => {
    const { speak, createdEntries } = makeSpeakCtx('草稿提到 ```html-card title="d"\n<div>x</div>\n```');
    const svgRes = await speak.execute("s1", {
      body: '```html-card title="SVG 图" importance="high"\n<svg viewBox="0 0 10 10"><circle r="4" cx="5" cy="5"/></svg>\n```',
    });
    expect(svgRes.isError).toBeFalsy();
    const plain1 = await speak.execute("s2", { body: "补一句纯文本说明一。" });
    const plain2 = await speak.execute("s3", { body: "补一句纯文本说明二。" });
    expect(plain1.isError).toBeFalsy();
    expect(plain2.isError).toBeFalsy();
    expect(createdEntries).toHaveLength(3);
  });
});
