import type { Root } from 'mdast'
import type { Plugin } from 'unified'
import { applyHtmlCardIndexes } from '../../../src/entities/conversation/html-card-markdown'

/** 按文档序为真实 html-card/html-card-play AST 节点写入 fenceIndex。
 * 序号算法与后端 sourceRef 定位共用实体层实现；外层源码展示不会成为卡片节点。 */
export const remarkHtmlCardIndex: Plugin<[], Root> = () => {
  return tree => applyHtmlCardIndexes(tree)
}
