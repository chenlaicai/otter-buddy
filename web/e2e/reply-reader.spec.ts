import { expect, test, type Page } from '@playwright/test'
import type { EntryDTO } from '../../api-contract/api/entry'

const room = 'reply-reader-fixture'
const createdAt = '2026-12-15T02:00:00Z'
const source = { id: 'old-anchor', text: '被刷出当前窗口的问题 A', author: '发言者', mine: true, createdAt }
const deep = { id: 'deep-anchor', text: '更早的深层原话 B', author: '深层发言者', mine: false, createdAt }
const quote = { id: 'reply-a', text: '这条海獭发言确实引用 A', author: '大獭', mine: false, kind: 'declared_reply', createdAt }

function entry(id: string, sequenceNum: number, body: string, more: Partial<EntryDTO> = {}): EntryDTO {
  return {
    id, conversationId: room, sequenceNum, body, entryType: 'speak', senderType: 'otter', senderId: 'owner-otter', senderName: '大獭',
    invokeId: null, yieldTargets: null, status: 'completed', source: null, metadata: null, contextTokens: null, contextTokensMax: null,
    createdAt, completedAt: createdAt, ...more,
  }
}

async function installFixture(page: Page) {
  const conversation = { id: room, title: '引用回看夹具', status: 'active', otterIds: ['owner-otter'] }
  const data = [
    entry('loaded-anchor', 31, '已加载消息', { senderType: 'user', entryType: 'user' }),
    ...Array.from({ length: 20 }, (_, i) => entry(`more-${i}`, 32 + i, `中间消息 ${i}`)),
    entry('reply-loaded', 52, '可以跳转到当前时间线', { replyOrigin: { entryId: 'loaded-anchor', kind: 'direct_input' } }),
    entry(quote.id, 53, quote.text, { replyOrigin: { entryId: source.id, kind: 'declared_reply' } }),
    entry('reply-deep', 54, '这条引用很深的原话', { replyOrigin: { entryId: deep.id, kind: 'declared_reply' } }),
  ]
  const olderPage = [entry(source.id, 10, source.text, { senderType: 'user', entryType: 'user', senderName: source.author, senderId: 'owner' })]
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url())
    const scope = `/api/conversations/${room}`
    const mode = url.searchParams.get('mode')
    const bodies: Record<string, unknown> = {
      '/api/auth/session': { ok: true, identity: { userId: 'owner', role: 'admin' } },
      '/api/conversations': { items: [conversation], total: 1 },
      '/api/settings': { assistantWebEnabled: false },
      '/api/otters': [{ id: 'owner-otter', name: '大獭', type: 'big' }],
      [scope]: conversation,
      [`${scope}/entries`]: { entries: url.searchParams.has('before') ? olderPage : data, hasMore: false },
      [`${scope}/invokes`]: { invokes: [], hasMore: false },
      [`${scope}/participants`]: [],
      [`${scope}/key-resources`]: { resources: [] },
      [`${scope}/unread`]: { unreadCount: 0, lastReadSeq: 0 },
      [`${scope}/reply-reader`]: mode === 'window'
        ? (url.searchParams.get('target') === deep.id ? { anchor: deep, around: [deep] } : { anchor: source, around: [source] })
        : mode === 'related' ? { items: [quote] } : { items: [source, deep] },
    }
    if (url.pathname.endsWith('/subscribe')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' })
    return route.fulfill({ json: bodies[url.pathname] ?? [] })
  })
}

for (const width of [414, 1190]) {
  test(`reply quote jumps to original message in chat or reader window (${width}px)`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 850 })
    await installFixture(page)
    await page.goto(`/conversation/${room}`)
    const scroller = page.locator('[data-reply-reader-scroll]')
    const dialog = page.getByRole('dialog')
    await expect(scroller.locator('[data-message-id="loaded-anchor"]')).toBeVisible()
    const initialTop = await scroller.evaluate(el => el.scrollTop)

    // 1. Already loaded quote jumps directly in main timeline.
    await page.getByRole('button', { name: '本次输入：查看原话' }).click()
    await expect(scroller.locator('[data-message-id="loaded-anchor"]')).toHaveClass(/highlight-message/)
    await expect(dialog).toHaveCount(0)
    await page.getByRole('button', { name: '回到刚才' }).click()
    await expect.poll(async () => Math.abs((await scroller.evaluate(el => el.scrollTop)) - initialTop)).toBeLessThan(2)

    // 2. Unloaded recent quote is loaded into main timeline and highlighted without opening side panel.
    const firstVisible = await scroller.evaluate(el => {
      const listTop = el.getBoundingClientRect().top
      const node = [...el.querySelectorAll<HTMLElement>('[data-message-id]')].find(n => n.getBoundingClientRect().bottom > listTop + 1)!
      return { id: node.dataset.messageId!, top: node.getBoundingClientRect().top }
    })
    await expect(scroller.locator('[data-message-id="old-anchor"]')).toHaveCount(0)
    await page.getByRole('button', { name: '回复你：查看原话' }).click()
    await expect(scroller.locator('[data-message-id="old-anchor"]')).toHaveClass(/highlight-message/)
    await expect(dialog).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('reply-timeline-jump.png') })
    await page.getByRole('button', { name: '回到刚才' }).click()
    await expect(scroller.locator('[data-message-id="old-anchor"]')).not.toHaveClass(/highlight-message/)
    await expect.poll(async () => Math.abs(await scroller.locator(`[data-message-id="${firstVisible.id}"]`).evaluate(n => n.getBoundingClientRect().top) - firstVisible.top)).toBeLessThan(2)

    // 3. Unloaded deep quote beyond history budget falls back to reader window with manual locate option.
    const deepButton = page.getByRole('button', { name: '回复深层发言者：查看原话' })
    await deepButton.click()
    await expect(dialog.getByText(deep.text)).toBeVisible()
    await dialog.getByRole('button', { name: '在时间线定位' }).click()
    await expect(dialog.getByText(deep.text)).toBeVisible()
    await dialog.getByRole('button', { name: '关闭回看' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(deepButton).toBeFocused()

    // 4. My-messages reader flow and focus restoration stay intact.
    await page.getByRole('button', { name: '我的发言' }).click()
    await dialog.getByRole('button', { name: '看已关联的后续' }).first().click()
    await expect(dialog.getByText(quote.text)).toBeVisible()
    await dialog.getByRole('button', { name: '返回', exact: true }).click()
    await expect(dialog.getByText(source.text)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  })

  test(`jump-to-latest-own-message button sits above composer and jumps directly in timeline (${width}px)`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 850 })
    await installFixture(page)
    await page.goto(`/conversation/${room}`)
    const scroller = page.locator('[data-reply-reader-scroll]')
    const button = page.getByTestId('jump-my-last')
    await expect(scroller.locator('[data-message-id="loaded-anchor"]')).toBeVisible()
    await expect(button).toBeVisible()

    // 覆盖层直接子节点契约保持不变（分割条 + 输入容器 = 2），且按钮绝对定位不撑高输入区
    const overlayChildren = await page.locator('[data-reply-reader-scroll]').evaluate(el => {
      const main = el.parentElement!
      const overlay = Array.from(main.children).find(c => c.className.includes('absolute bottom-0')) as HTMLElement
      return { count: overlay.children.length, height: overlay.getBoundingClientRect().height }
    })
    expect(overlayChildren.count).toBe(2)

    // 按钮在输入区正上方，不与输入框重叠，且完整落在视口内
    const rect = await button.boundingBox()
    const textarea = page.locator('textarea').first()
    const inputRect = await textarea.boundingBox()
    expect(rect && inputRect).toBeTruthy()
    expect(rect!.y + rect!.height).toBeLessThanOrEqual(inputRect!.y + 1)
    expect(rect!.x).toBeGreaterThanOrEqual(0)
    expect(rect!.x + rect!.width).toBeLessThanOrEqual(width)

    // 未展开回看弹层、未加载原话也直接补进主时间线并高亮，出现「回到刚才」
    await expect(scroller.locator('[data-message-id="old-anchor"]')).toHaveCount(0)
    await button.click()
    await expect(scroller.locator('[data-message-id="old-anchor"]')).toHaveClass(/highlight-message/)
    // 点击按钮没有触发外层分割条拖拽改高
    const afterHeight = await page.locator('[data-reply-reader-scroll]').evaluate(el => {
      const overlay = Array.from(el.parentElement!.children).find(c => (c as HTMLElement).className.includes('absolute bottom-0')) as HTMLElement
      return overlay.getBoundingClientRect().height
    })
    expect(Math.abs(afterHeight - overlayChildren.height)).toBeLessThanOrEqual(1)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '回到刚才' })).toBeVisible()

    const nodeRect = await scroller.locator('[data-message-id="old-anchor"]').evaluate(el => {
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom }
    })
    const scrollRect = await scroller.evaluate(el => el.getBoundingClientRect().top)
    expect(nodeRect.top).toBeGreaterThanOrEqual(scrollRect - 1)
    const shotPath = testInfo.outputPath(`jump-my-last-${width}.png`)
    await page.screenshot({ path: shotPath })

    await page.getByRole('button', { name: '回到刚才' }).click()
    await expect(scroller.locator('[data-message-id="old-anchor"]')).not.toHaveClass(/highlight-message/)
  })
}
