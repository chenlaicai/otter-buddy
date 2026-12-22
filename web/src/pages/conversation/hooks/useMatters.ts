import { useState, useEffect, useCallback } from 'react'
import type { MatterDTO } from '../../../api/client'
import * as api from '../../../api/client'

/**
 * 待办板数据 hook（只读——F20261222mtred M3：面板降级只读透明窗口）。
 * 数据源 = GET /api/conversations/:id/matters（matters 表 open 清单 + 含终态近期闭环区）。
 * 轮询 30s。
 *
 * 交互已全部移除（搭档实证零面板使用，主界面=对话区）：原按钮裁决（act）、「+」登记
 * （register）与 html-matter-action 回执合成链一并退役——搭档经对话区回话，獭代执行迁移
 * （SYSTEM.md 待办裁决纪律：代执行附搭档原话、只关被锚定事项）。
 * 等待起点 waiting_since（F20261222mtred M2a）为空时回退 createdAt（存量行口径）。
 */

/** 等待起点回退：waiting_since NULL（存量行）回退 createdAt */
export function effectiveWaitingSince(matter: MatterDTO): string {
  return matter.waitingSince ?? matter.createdAt
}

export interface UseMattersResult {
  matters: MatterDTO[]
  loading: boolean
  /** 近期闭环（只读可追溯区）；updated_at DESC 前 N 条 */
  recentClosed: MatterDTO[]
}

/** 近期闭环区条数上限（折叠区低频展示，不铺满面板） */
const RECENT_CLOSED_LIMIT = 10

export function useMatters(conversationId: string | null): UseMattersResult {
  const [matters, setMatters] = useState<MatterDTO[]>([])
  const [recentClosed, setRecentClosed] = useState<MatterDTO[]>([])
  const [loading, setLoading] = useState(false)

  const fetchAll = useCallback(() => {
    if (!conversationId) return
    setLoading(true)
    // open 清单（主区）+ 含终态（近期闭环可追溯区）——同端点两次查询，面板薄可接受
    Promise.all([
      api.listMatters(conversationId),
      api.listMatters(conversationId, { includeClosed: true }),
    ])
      .then(([open, all]) => {
        setMatters(open)
        setRecentClosed(
          all.filter(m => ['CLOSED', 'SUPERSEDED', 'ABANDONED'].includes(m.state))
            .slice(0, RECENT_CLOSED_LIMIT),
        )
      })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [conversationId])

  useEffect(() => { fetchAll() }, [fetchAll])

  useEffect(() => {
    if (!conversationId) return
    const timer = setInterval(fetchAll, 30_000)
    return () => clearInterval(timer)
  }, [conversationId, fetchAll])

  return { matters, loading, recentClosed }
}
