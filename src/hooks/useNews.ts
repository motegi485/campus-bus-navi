import { useState, useEffect, useCallback, useRef } from 'react'
import type { NewsItem } from '../types/timetable'
import { fetchData } from '../utils/fetchData'

const READ_IDS_KEY = 'campusBusNaviNewsReadIds'

interface UseNewsResult {
  news: NewsItem[]
  loading: boolean
  error: string | null
  readIds: Set<number>
  markAsRead: (id: number) => void
  /** 取得に失敗したときの再取得（useWeekTimetables の reload と同じ形） */
  reload: () => Promise<void>
}

function loadReadIds(): Set<number> {
  try {
    const raw = localStorage.getItem(READ_IDS_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((v): v is number => typeof v === 'number'))
  } catch {
    return new Set()
  }
}

function saveReadIds(ids: Set<number>): void {
  try {
    localStorage.setItem(READ_IDS_KEY, JSON.stringify([...ids]))
  } catch {
    // localStorage 利用不可環境でも動作は継続
  }
}

/**
 * public/data/news.json をフェッチして返す
 * 既読 ID は localStorage に永続化する
 */
export function useNews(): UseNewsResult {
  const [news, setNews] = useState<NewsItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [readIds, setReadIds] = useState<Set<number>>(loadReadIds)
  const mountedRef = useRef(false)
  const seqRef = useRef(0)

  const load = useCallback(async () => {
    const seq = ++seqRef.current
    const isCurrent = () => mountedRef.current && seq === seqRef.current
    setLoading(true)
    setError(null)
    try {
      const { data } = await fetchData<unknown>('/data/news.json')
      // 配列でないと App の news.some(...) が投げて画面ごと落ちる。項目ごとの形は
      // 検証器（scripts/validate-data.mjs）が保証しているので、ここでは配列かだけを見る
      if (!Array.isArray(data)) throw new Error('/data/news.json の形式が正しくありません')
      if (isCurrent()) setNews(data as NewsItem[])
    } catch (e) {
      if (isCurrent()) setError(e instanceof Error ? e.message : 'エラーが発生しました')
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void load()
    return () => { mountedRef.current = false; ++seqRef.current }
  }, [load])

  const markAsRead = useCallback((id: number) => {
    setReadIds(prev => {
      if (prev.has(id)) return prev
      const next = new Set(prev)
      next.add(id)
      saveReadIds(next)
      return next
    })
  }, [])

  return { news, loading, error, readIds, markAsRead, reload: load }
}
