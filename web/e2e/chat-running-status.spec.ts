import { test, expect, type Page } from '@playwright/test'
import type { InvokeDTO } from '../../api-contract/api/invoke'

const otterId = 'shared-otter'
const conversations = ['alpha', 'beta'].map(id => ({ id, title: `Fixture ${id}`, status: 'active', otterIds: [otterId] }))
const names = { alpha: '甲房海獭', beta: '乙房海獭' }
const running = (id: string, conversationId: keyof typeof names, startedAt: string): InvokeDTO => ({
  id, conversationId, otterId, startedAt, status: 'running', endedAt: null,
  triggerEntryId: null, talkingStonePassedTo: null, tokenUsageCacheRead: null, tokenUsageCacheWrite: null, toolCallCount: 0, tokenUsageInput: null, tokenUsageOutput: null, ctxWindowUsed: null,
})
const alpha = running('invoke-alpha', 'alpha', '2026-12-10T12:00:00Z')
const beta = running('invoke-beta', 'beta', '2026-12-10T12:00:01Z')

declare global {
  interface Window {
    invokeStreams: Record<string, (event: string | null, data?: object) => void>
    invokeSubscriptions: Record<string, number>
  }
}

async function installFixture(page: Page, snapshots: Record<string, InvokeDTO[]>) {
  // Hold streams open and control individual frames without real agents or timing sleeps.
  // The actual browser page still runs its XMLHttpRequest SSE parser and handlers.
  await page.addInitScript(() => {
    const streams: Window['invokeStreams'] = {}
    window.invokeStreams = streams
    window.invokeSubscriptions = {}
    const nativeOpen = XMLHttpRequest.prototype.open
    XMLHttpRequest.prototype.open = function (method, url, ...rest: unknown[]) {
      if (!String(url).endsWith('/subscribe')) {
        return Reflect.apply(nativeOpen, this, [method, url, ...rest])
      }
      let body = ''
      Object.defineProperty(this, 'responseText', { get: () => body })
      this.send = () => {
        const id = String(url).split('/').at(-2)!
        window.invokeSubscriptions[id] = (window.invokeSubscriptions[id] ?? 0) + 1
        streams[id] = (event, data) => {
          body += event ? `event: ${event}\ndata: ${JSON.stringify(data)}\n\n` : ': keep-alive\n\n'
          this.onprogress?.(new ProgressEvent('progress'))
        }
      }
      this.abort = () => {}
    }
  })
  await page.route(/^https?:\/\/[^/]+\/api\//, route => {
    const path = new URL(route.request().url()).pathname
    const [, , , conversationId, resource] = path.split('/')
    const responses: Record<string, unknown> = {
      [`/api/otters/${otterId}/sessions`]: [],
      '/api/auth/session': { ok: true, identity: { userId: 'fixture', role: 'admin' } },
      '/api/conversations': { items: conversations, total: conversations.length },
      '/api/settings': { assistantWebEnabled: false },
    }
    const details: Record<string, unknown> = {
      participants: [{ otterId, otterName: names[conversationId as keyof typeof names], otterType: 'big' }],
      invokes: { invokes: snapshots[conversationId] ?? [], hasMore: false },
      entries: { entries: [], hasMore: false },
      unread: { unreadCount: 0, lastReadSeq: 0 },
      'key-resources': { resources: [] },
      'scheduled-tasks': [],
    }
    return route.fulfill({ json: responses[path] ?? details[resource] ?? {} })
  })
}

async function emit(page: Page, id: string, event: 'invoke.start' | 'invoke.end', data: object) {
  await expect.poll(() => page.evaluate(id => typeof window.invokeStreams[id], id)).toBe('function')
  await page.evaluate(({ id, event, data }) => window.invokeStreams[id](event, data), { id, event, data })
}

async function select(page: Page, name: string) {
  const open = page.getByRole('button', { name: '展开对话列表面板' })
  if (await open.isVisible()) await open.click()
  await page.getByRole('complementary').getByText(name, { exact: true }).click()
  await expect(page.getByRole('heading', { name })).toBeVisible()
}

test.use({ viewport: { width: 720, height: 900 } })

test('closed drawer: start before first tick and switch to another conversation with the same otter', async ({ page }, testInfo) => {
  await installFixture(page, {})
  await page.goto('/conversation/alpha')
  await expect(page.getByRole('heading', { name: 'Fixture alpha' })).toBeVisible()
  await expect(page.getByRole('button', { name: '展开参与者面板' })).toHaveAttribute('aria-expanded', 'false')
  const status = page.locator('main').getByRole('status').filter({ hasText: '正在处理' })
  await emit(page, 'alpha', 'invoke.start', { ...alpha, invokeId: alpha.id, otterName: names.alpha })
  await expect(status).toHaveText('甲房海獭正在处理')
  await expect(status).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('closed-drawer-running.png') })
  await select(page, 'Fixture beta')
  await expect(status).toHaveCount(0)
  await emit(page, 'beta', 'invoke.start', { ...beta, invokeId: beta.id, otterName: names.beta })
  await expect(status).toHaveText('乙房海獭正在处理')
  await select(page, 'Fixture alpha')
  await expect(status).toHaveText('甲房海獭正在处理')
  await select(page, 'Fixture beta')
  await expect(status).toHaveText('乙房海獭正在处理')
  // A queued callback from the previous subscription cannot clear the current run.
  const terminal = { invokeId: alpha.id, otterId, status: 'completed', endedAt: '2026-12-10T12:00:02Z' }
  await emit(page, 'alpha', 'invoke.end', terminal)
  await expect(status).toHaveText('乙房海獭正在处理')
  await select(page, 'Fixture alpha')
  await expect(status).toHaveCount(0)
  await select(page, 'Fixture beta')
  await expect(status).toHaveText('乙房海獭正在处理')
  await emit(page, 'beta', 'invoke.end', { ...terminal, invokeId: beta.id })
  await expect(status).toHaveCount(0)
})

test('refresh restores the chat running status from the conversation snapshot without SSE', async ({ page }) => {
  await installFixture(page, { alpha: [alpha] })
  await page.goto('/conversation/alpha')
  await expect(page.getByRole('heading', { name: 'Fixture alpha' })).toBeVisible()
  await expect(page.locator('main').getByRole('status').filter({ hasText: '正在处理' })).toHaveText('甲房海獭正在处理')
})


test('periodic audit clears a missed terminal event even when the shared otter is idle in the global view', async ({ page }) => {
  const snapshots = { alpha: [alpha], beta: [beta] }
  await page.clock.install()
  await installFixture(page, snapshots)
  await page.goto('/conversation/alpha')
  const status = page.locator('main').getByRole('status').filter({ hasText: '正在处理' })
  await expect(status).toHaveText('甲房海獭正在处理')
  await select(page, 'Fixture beta')
  await expect(status).toHaveText('乙房海獭正在处理')
  const endedAt = '2026-12-10T12:00:02Z'
  await emit(page, 'beta', 'invoke.end', { invokeId: beta.id, otterId, status: 'completed', endedAt })
  await expect(status).toHaveCount(0)

  const isAlphaInvokes = (url: string) => new URL(url).pathname === '/api/conversations/alpha/invokes'
  await Promise.all([
    page.waitForResponse(response => isAlphaInvokes(response.url())),
    select(page, 'Fixture alpha'),
  ])
  await expect(status).toHaveText('甲房海獭正在处理')
  await expect.poll(() => page.evaluate(() => window.invokeSubscriptions.alpha)).toBe(2)
  // Alpha finishes on the server, but its invoke.end frame never arrives.
  snapshots.alpha = [{ ...alpha, status: 'completed', endedAt }]
  let requests = 0
  page.on('request', request => { if (isAlphaInvokes(request.url())) requests++ })
  for (let i = 0; i < 4; i++) {
    // Keep the connection alive so reconnect cannot do the audit for us.
    await page.evaluate(() => window.invokeStreams.alpha(null))
    await page.clock.runFor(15_000)
  }
  await expect.poll(() => requests).toBe(1)
  await expect(status).toHaveCount(0)
  expect(await page.evaluate(() => window.invokeSubscriptions.alpha)).toBe(2)
})
