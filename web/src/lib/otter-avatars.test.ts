import { describe, it, expect, beforeEach } from 'vitest'
import { getOtterAvatar, getUserAvatar, USER_AVATAR, smallOtterAvatarUrl, setOtterAvatarOverride, OTTER_AVATAR_OVERRIDE_PREFIX, SMALL_OTTER_POOL } from './otter-avatars'

describe('getOtterAvatar', () => {
  it('大獭：type=big 返回固定头像 照夜（生产 UUID ID）', () => {
    const uuid = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890'
    expect(getOtterAvatar(uuid, 'big')).toBe('/avatars/liandeng/zhaoye.webp')
    expect(getOtterAvatar('any-id', 'big')).toBe('/avatars/liandeng/zhaoye.webp')
  })

  it('大獭：历史 ID 池兜底已删（F20260921otcl）——type 缺省时历史 ID 不再判大獭，走小獭 hash 池', () => {
    // BIG_OTTER_IDS 删除后的行为契约：type 是唯一大獭判定；
    // 生产环境大獭 ID 为 UUID，历史 ID 池对生产永久失效，属死代码清除
    expect(getOtterAvatar('o1')).toMatch(/^\/avatars\/liandeng\/otter-\d{2}-[a-z]+\.webp$/)
    expect(getOtterAvatar('big-otter')).toMatch(/^\/avatars\/liandeng\/otter-\d{2}-[a-z]+\.webp$/)
  })

  it('小獭返回九款池内头像（《莲灯》资源路径）', () => {
    for (let i =  0; i < 50; i++) {
      const url = getOtterAvatar(`small-otter-${i}`, 'small')
      expect(url).toMatch(/^\/avatars\/liandeng\/otter-\d{2}-(yu|zhuli|zhujie|mianyue|baobei|xianzhu|mohen|lianye|hulu)\.webp$/)
    }
  })

  it('同一 otterId 多次调用结果稳定（确定性 hash）', () => {
    for (let i = 0; i < 20; i++) {
      const id = `stable-check-${i}`
      expect(getOtterAvatar(id)).toBe(getOtterAvatar(id))
      expect(getOtterAvatar(id, 'small')).toBe(getOtterAvatar(id, 'small'))
    }
  })

  it('九款池覆盖性：500 ID 落入后 9 款均被命中（hash 均匀性粗检）', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 500; i++) {
      seen.add(getOtterAvatar(`coverage-${i}`))
    }
    expect(seen.size).toBe(9)
  })

  it('分布合理：500 ID 无单款超 40% 集中（hash 均匀性粗检）', () => {
    const counts = new Map<string, number>()
    const N = 500
    for (let i = 0; i < N; i++) {
      const url = getOtterAvatar(`dist-${i}`)
      counts.set(url, (counts.get(url) || 0) + 1)
    }
    for (const count of counts.values()) {
      expect(count / N).toBeLessThan(0.4)
    }
  })

  it('相邻 ID 头像分布打散（避免连续小獭全撞同一款）', () => {
    const a = getOtterAvatar('neighbor-a')
    const b = getOtterAvatar('neighbor-b')
    const c = getOtterAvatar('neighbor-c')
    expect(new Set([a, b, c]).size).toBeGreaterThan(1)
  })

  it('type=big 优先于 ID：小獭池 ID 显式传 big 也返回大獭头像', () => {
    // 调用方类型错误时 type 显式优先，避免身份错乱
    expect(getOtterAvatar('small-otter-1', 'big')).toBe('/avatars/liandeng/zhaoye.webp')
  })
})

describe('getUserAvatar', () => {
  it('返回固定用户头像莲章', () => {
    expect(getUserAvatar()).toBe(USER_AVATAR)
    expect(USER_AVATAR).toBe('/avatars/liandeng/lianzhang.webp')
  })
})

describe('F20260827ucrt：头像 localStorage override', () => {
  const TEST_ID = 'override-test-otter'

  beforeEach(() => {
    localStorage.clear()
  })

  it.each([
    ['coverage-0', 'otter-01-yu'],
    ['coverage-3', 'otter-02-zhuli'],
    ['coverage-2', 'otter-03-zhujie'],
    ['coverage-12', 'otter-04-mianyue'],
    ['coverage-5', 'otter-05-baobei'],
    ['coverage-4', 'otter-06-xianzhu'],
    ['coverage-7', 'otter-07-mohen'],
    ['coverage-6', 'otter-08-lianye'],
    ['coverage-1', 'otter-09-hulu'],
  ])('改画不重新分配：基线中 %s 仍是 %s', (id, asset) => {
    expect(getOtterAvatar(id, 'small')).toBe(`/avatars/liandeng/${asset}.webp`)
  })

  it('九个已存的旧资源名：仍可读取，且与选择器预览一致', () => {
    const stored = [
      'otter-01-yu', 'otter-02-zhuli', 'otter-03-zhujie',
      'otter-04-mianyue', 'otter-05-baobei', 'otter-06-xianzhu',
      'otter-07-mohen', 'otter-08-lianye', 'otter-09-hulu',
    ]
    expect(SMALL_OTTER_POOL).toEqual(stored)
    for (const asset of stored) {
      localStorage.setItem(`otter-avatar:${TEST_ID}`, asset)
      const expected = `/avatars/liandeng/${asset}.webp`
      expect(getOtterAvatar(TEST_ID, 'small')).toBe(expected)
      expect(smallOtterAvatarUrl(asset)).toBe(expected)
      expect(localStorage.getItem(`otter-avatar:${TEST_ID}`)).toBe(asset)
    }
  })

  it('选择仍存裸资源名，「随机」则清除并返回原 hash 落点', () => {
    setOtterAvatarOverride(TEST_ID, 'otter-04-mianyue')
    expect(localStorage.getItem(`otter-avatar:${TEST_ID}`)).toBe('otter-04-mianyue')
    expect(getOtterAvatar(TEST_ID, 'small')).toBe('/avatars/liandeng/otter-04-mianyue.webp')
    setOtterAvatarOverride(TEST_ID, null)
    expect(localStorage.getItem(`otter-avatar:${TEST_ID}`)).toBeNull()
    expect(getOtterAvatar(TEST_ID, 'small')).toBe('/avatars/liandeng/otter-01-yu.webp')
  })

  it('非法资源名被拒：override 不生效，回 hash 池', () => {
    setOtterAvatarOverride(TEST_ID, 'evil-../../../etc/passwd')
    expect(localStorage.getItem(OTTER_AVATAR_OVERRIDE_PREFIX + TEST_ID)).toBeNull()
    expect(getOtterAvatar(TEST_ID, 'small')).toMatch(/^\/avatars\/liandeng\/otter-\d{2}-[a-z]+\.webp$/)
  })

  it('大獭头像不受 override 影响（getOtterAvatar type=big 恒 照夜）', () => {
    setOtterAvatarOverride('big-otter-id', SMALL_OTTER_POOL[0])
    expect(getOtterAvatar('big-otter-id', 'big')).toBe('/avatars/liandeng/zhaoye.webp')
  })

  it('池外垃圾值（手改 localStorage）被读取时过滤', () => {
    localStorage.setItem(OTTER_AVATAR_OVERRIDE_PREFIX + TEST_ID, 'not-in-pool')
    expect(getOtterAvatar(TEST_ID, 'small')).toMatch(/^\/avatars\/liandeng\/otter-\d{2}-[a-z]+\.webp$/)
  })
})
