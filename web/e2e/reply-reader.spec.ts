import { expect, test, type Page } from '@playwright/test'
import type { EntryDTO } from '../../api-contract/api/entry'

const room = 'reply-reader-fixture'
const createdAt = '2026-12-15T02:00:00Z'
const source = { id: 'old-anchor', text: '被刷出当前窗口的问题 A', author: '发言者', mine: true, createdAt }
const deep = { id: 'deep-anchor', text: '更早的深层原话 B', author: '深层发言者', mine: false, createdAt }
const quote = { id: 'reply-a', text: '这条海獭发言确实引用 A', author: '大獭', mine: false, kind: 'declared_reply', createdAt }

function entry(id: string, sequenceNum: number, body: string, more: Partial<EntryDTO> = {}): EntryDTO {
  if (more.senderType === 'user') more = { senderId: 'user', source: 'web', ...more }
  return {
    id, conversationId: room, sequenceNum, body, entryType: 'speak', senderType: 'otter', senderId: 'owner-otter', senderName: '大獭',
    invokeId: null, yieldTargets: null, status: 'completed', source: null, metadata: null, contextTokens: null, contextTokensMax: null,
    createdAt, completedAt: createdAt, ...more,
  }
}

async function installFixture(page: Page, opts?: { tailUserText?: string }) {
  const conversation = { id: room, title: '引用回看夹具', status: 'active', otterIds: ['owner-otter'] }
  const data = [
    entry('loaded-anchor', 31, '已加载消息', { senderType: 'user', entryType: 'user' }),
    ...Array.from({ length: 20 }, (_, i) => entry(`more-${i}`, 32 + i, `中间消息 ${i}`)),
    entry('reply-loaded', 52, '可以跳转到当前时间线', { replyOrigin: { entryId: 'loaded-anchor', kind: 'direct_input' } }),
    entry(quote.id, 53, quote.text, { replyOrigin: { entryId: source.id, kind: 'declared_reply' } }),
    entry('reply-deep', 54, '这条引用很深的原话', { replyOrigin: { entryId: deep.id, kind: 'declared_reply' } }),
    ...(opts?.tailUserText ? [
      ...Array.from({ length: 12 }, (_, i) => entry(`tail-otter-${i}`, 60 + i, `尾部回复 ${i}：用于把最近发言推到输入覆盖层下方或屏幕外`)),
      entry('tail-user', 80, opts.tailUserText, { senderType: 'user', entryType: 'user' }),
      entry('tail-after', 81, '我发言之后的最新回复', {}),
    ] : []),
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

  test(`jump-to-latest-own-message icon button sits inside composer and keeps target above input overlay (${width}px)`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 850 })
    await installFixture(page)
    await page.goto(`/conversation/${room}`)
    const scroller = page.locator('[data-reply-reader-scroll]')
    const button = page.getByTestId('jump-my-last')
    await expect(scroller.locator('[data-message-id="loaded-anchor"]')).toBeVisible()
    await expect(button).toBeVisible()

    // 底部流内输入分区契约：分割条与输入框均在分区内
    const overlayLoc = page.locator('[data-chat-composer]')
    const overlayBefore = await overlayLoc.evaluate(overlay => ({
      hasSplitter: !!overlay.querySelector('[role="separator"]'),
      height: overlay.getBoundingClientRect().height,
    }))
    expect(overlayBefore.hasSplitter).toBe(true)

    // 按钮收在输入框玻璃工具行内，纯图标无长文字，不撑高覆盖层、不压消息区
    await expect(page.locator('.glass-input').getByTestId('jump-my-last')).toHaveCount(1)
    expect((await button.textContent())?.trim()).toBe('')
    await expect(button).toHaveAttribute('aria-label', '跳到我最近的发言')
    const afterBtnHeight = await overlayLoc.evaluate(overlay => overlay.getBoundingClientRect().height)
    expect(Math.abs(afterBtnHeight - overlayBefore.height)).toBeLessThanOrEqual(1)

    // 本地最近一条用户消息是 loaded-anchor（非服务端旧条目 old-anchor），点击直接定位且不弹面板
    const topBefore = await scroller.evaluate(el => el.scrollTop)
    await button.click()
    const target = scroller.locator('[data-message-id="loaded-anchor"]')
    await expect(target).toHaveClass(/highlight-message/)
    await expect(scroller.locator('[data-message-id="old-anchor"]')).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)

    const overlayTop = await overlayLoc.evaluate(overlay => overlay.getBoundingClientRect().top)
    const nodeRect = await target.evaluate(el => {
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom }
    })
    const scrollRect = await scroller.evaluate(el => el.getBoundingClientRect().top)
    expect(nodeRect.top).toBeGreaterThanOrEqual(scrollRect - 1)
    expect(nodeRect.bottom).toBeLessThanOrEqual(overlayTop + 1)
    // 等待位置稳定后再验一次（排除任何迟到的自动贴底/补偿把目标推回输入框下）
    await page.waitForTimeout(300)
    const settledRect = await target.evaluate(el => {
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom }
    })
    expect(settledRect.top).toBeGreaterThanOrEqual(scrollRect - 1)
    expect(settledRect.bottom).toBeLessThanOrEqual(overlayTop + 1)
    const shotPath = testInfo.outputPath(`jump-my-last-${width}.png`)
    await page.screenshot({ path: shotPath })

    await page.getByRole('button', { name: '回到刚才' }).click()
    await expect(target).not.toHaveClass(/highlight-message/)
    expect(Math.abs((await scroller.evaluate(el => el.scrollTop)) - topBefore)).toBeLessThanOrEqual(4)
  })

  test(`latest own message already visible above composer only highlights without scrolling or unpinning (${width}px)`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 850 })
    // 尾部追加本人发言且紧跟一条短回复，落在底部输入框上方安全可视区内
    await installFixture(page, { tailUserText: '我最近的一句发言，点击按钮不应把它拽走' })
    await page.goto(`/conversation/${room}`)
    const scroller = page.locator('[data-reply-reader-scroll]')
    const button = page.getByTestId('jump-my-last')
    await expect(scroller.locator('[data-message-id="tail-user"]')).toBeVisible()
    // 滚到最底部让 pin 处于贴底跟随态
    await scroller.evaluate(el => { el.scrollTop = el.scrollHeight })
    await page.waitForTimeout(100)

    const before = await scroller.evaluate(el => el.scrollTop)
    await button.click()
    await expect(scroller.locator('[data-message-id="tail-user"]')).toHaveClass(/highlight-message/)
    expect(Math.abs((await scroller.evaluate(el => el.scrollTop)) - before)).toBeLessThanOrEqual(2)
    await expect(page.getByRole('button', { name: '回到刚才' })).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath(`jump-my-last-visible-${width}.png`) })
  })
}
