import type { Code, Nodes, Root } from 'mdast';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

export type HtmlCardLanguage = 'html-card' | 'html-card-play';

export interface HtmlCardNode {
  code: Code;
  index: number;
  language: HtmlCardLanguage;
}

export interface HtmlCardFence {
  index: number;
  language: HtmlCardLanguage;
  content: string;
}

/** 与 react-markdown 渲染管线一致；GFM 容器内的围栏也必须使用同一语法树。 */
function parseMarkdown(body: string): Root {
  return unified().use(remarkParse).use(remarkGfm, { singleTilde: false }).parse(body);
}

function visitCodeNodes(tree: Nodes, callback: (code: Code) => void): void {
  const visit = (node: Nodes) => {
    if (node.type === 'code') callback(node as Code);
    if ('children' in node) for (const child of node.children) visit(child);
  };
  visit(tree);
}

/** 普通代码围栏是不透明块，内部展示的卡片源码不会成为独立 code 节点。 */
export function collectMarkdownCodeNodes(body: string): Code[] {
  const codes: Code[] = [];
  visitCodeNodes(parseMarkdown(body), code => codes.push(code));
  return codes;
}

/** 浏览器渲染与服务端 sourceRef 定位共享的唯一卡片序号算法。 */
export function collectHtmlCardNodes(tree: Root): HtmlCardNode[] {
  const cards: HtmlCardNode[] = [];
  visitCodeNodes(tree, code => {
    if (code.lang !== 'html-card' && code.lang !== 'html-card-play') return;
    cards.push({ code, index: cards.length, language: code.lang });
  });
  return cards;
}

/** remark 插件通过 hProperties 把同一 AST 序号交给 react 组件。 */
export function applyHtmlCardIndexes(tree: Root): void {
  for (const { code, index, language } of collectHtmlCardNodes(tree)) {
    // mdast 官方 data 不含 hast 扩展键；渲染管线约定经 hProperties 透传 fenceIndex。
    const data = (code.data ?? {}) as NonNullable<Code['data']> & { hProperties?: Record<string, unknown> };
    code.data = data;
    data.hProperties = {
      ...(data.hProperties || {}),
      dataFenceIndex: index,
      ...(language === 'html-card-play' ? { dataPlayable: true } : {}),
    };
  }
}

/** 服务端从原始 Markdown 取得真实围栏；反引号/波浪线、blockquote/list 均由 AST 处理。 */
export function parseHtmlCardFences(body: string): HtmlCardFence[] {
  return collectHtmlCardNodes(parseMarkdown(body)).map(({ code, index, language }) => ({
    index, language, content: code.value,
  }));
}
