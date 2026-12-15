import { expect, test, type Page } from '@playwright/test'
import type { EntryDTO } from '../../api-contract/api/entry'

const room = 'reply-reader-fixture'
const createdAt = '2026-12-15T02:00:00Z'
const source = { id: 'old-anchor', text: '被刷出当前窗口的问题 A', author: '发言者', mine: true, createdAt }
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
  ]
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
      [`${scope}/entries`]: { entries: url.searchParams.has('before') ? [] : data, hasMore: false },
      [`${scope}/invokes`]: { invokes: [], hasMore: false },
      [`${scope}/participants`]: [],
      [`${scope}/key-resources`]: { resources: [] },
      [`${scope}/unread`]: { unreadCount: 0, lastReadSeq: 0 },
      [`${scope}/reply-reader`]: mode === 'window' ? { anchor: source, around: [source] }
        : { items: mode === 'related' ? [quote] : [source] },
    }
    if (url.pathname.endsWith('/subscribe')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' })
    return route.fulfill({ json: bodies[url.pathname] ?? [] })
  })
}

for (const width of [414, 1190]) {
  test(`reply reader locates old source without inserting it into chat (${width}px)`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 850 })
    await installFixture(page)
    await page.goto(`/conversation/${room}`)
    const scroller = page.locator('[data-reply-reader-scroll]')
    const quoteButton = page.getByRole('button', { name: '回复你：查看原话' })
    await expect(quoteButton).toBeVisible()
    await quoteButton.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText(source.text)).toBeVisible()
    await expect(scroller.locator('[data-message-id="old-anchor"]')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('reply-window.png') })
    await dialog.getByRole('button', { name: '关闭回看' }).click()
    await expect(quoteButton).toBeFocused()
    await page.getByRole('button', { name: '我的发言' }).click()
    await dialog.getByRole('button', { name: '看已关联的后续' }).click()
    await expect(dialog.getByText(quote.text)).toBeVisible()
    await dialog.getByRole('button', { name: '返回', exact: true }).click()
    await expect(dialog.getByText(source.text)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    const baseline = await scroller.evaluate(el => el.scrollTop)
    await page.getByRole('button', { name: '本次输入：查看原话' }).click()
    await expect(scroller.locator('[data-message-id="loaded-anchor"]')).toHaveClass(/highlight-message/)
    await page.getByRole('button', { name: '回到刚才' }).click()
    await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBe(baseline)
  })
}
