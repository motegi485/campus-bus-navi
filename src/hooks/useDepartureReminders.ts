import { useCallback, useEffect, useRef, useState } from 'react'
import type { RouteKey } from '../types/timetable'
import { clearPushMirror, writePushMirror, type MirroredReminder } from '../utils/pushMirror'

/**
 * 当日の便ごとのリマインド指定。
 *
 * 正はサーバ（D1）にある。端末を再起動しても時刻表に印を復元できるよう、
 * 起動時に GET で取り直す。localStorage には「何分前」の好みだけを残す
 * （毎回選び直させないため。指定した便そのものは当日限りなので残さない）。
 *
 * 端末が未登録（設定画面のトグルがオフ）のときは、サーバが 409 を返す。
 * 「トグルをオンにして初めて指定できる」という順序を UI 側でも守る。
 *
 * ── 保存の前提 ─────────────────────────────────────────────────────────
 * POST は「その日・そのルートの指定を送られた内容で置き換える」総入れ替えなので、
 * **現在の集合を正しく読めていることが前提**になる。GET に失敗した状態から保存すると、
 * 見えていない既存の予約を利用者が自覚しないまま消してしまう。そのため読み込み結果を
 * `loadState` で持ち、失敗している間は保存を止めて再読み込みを促す。
 *
 * ── push-sw への写し ───────────────────────────────────────────────────
 * ペイロードなし push では「どの便の通知か」がサーバから届かない。
 * サーバの状態が変わるたびに `utils/pushMirror` へ全ルートぶんを写し、
 * `public/push-sw.js` がそれを読んで便を同定する。
 */

/** 「何分前」の好みだけを残す。指定した便は当日限りなので保存しない */
const LEAD_STORAGE_KEY = 'campusBusNaviReminderLead'

// server/src/schedule.ts と public/push-sw.js の VALID_LEAD_MINUTES との一覧の一致は server/test のテストで確かめる
export type ReminderLead = 5 | 10 | 15 | 20
export const LEAD_OPTIONS: ReminderLead[] = [5, 10, 15, 20]
const DEFAULT_LEAD: ReminderLead = 10

/** サーバの現在値を読めているか。'ok' 以外では総入れ替えの保存を許さない */
export type ReminderLoadState = 'idle' | 'loading' | 'ok' | 'error'

function loadLead(): ReminderLead {
  try {
    const raw = Number(localStorage.getItem(LEAD_STORAGE_KEY))
    return LEAD_OPTIONS.includes(raw as ReminderLead) ? (raw as ReminderLead) : DEFAULT_LEAD
  } catch {
    return DEFAULT_LEAD
  }
}

function saveLead(value: ReminderLead): void {
  try {
    localStorage.setItem(LEAD_STORAGE_KEY, String(value))
  } catch {
    // 保存できなくてもその場の指定は成立する
  }
}

async function readError(response: Response): Promise<string> {
  const detail = await response.json().catch(() => null)
  return (detail as { error?: string } | null)?.error ?? `HTTP ${response.status}`
}

export function useDepartureReminders(params: {
  /** 端末の push エンドポイント。null なら通知がオフ */
  endpoint: string | null
  /** 当日（JST）の "YYYY-MM-DD" */
  dateKey: string
  route: RouteKey
}) {
  const { endpoint, dateKey, route } = params

  /** サーバに保存されている、このルート・この日の指定（"HH:mm" の集合） */
  const [marked, setMarked] = useState<Set<string>>(new Set())
  const [lead, setLead] = useState<ReminderLead>(loadLead)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadState, setLoadState] = useState<ReminderLoadState>('idle')
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  /** reload() 用の世代。値が変わると下の useEffect が再取得する */
  const [loadSeq, setLoadSeq] = useState(0)

  /**
   * 直近の GET で得た「その日の全ルートぶん」。
   * push-sw のミラーは全ルートを持つ必要があるため、保存時に他ルートぶんを残せるよう控える。
   */
  const allRef = useRef<MirroredReminder[]>([])
  const contextKey = JSON.stringify([endpoint, dateKey, route])
  const contextRef = useRef(contextKey)
  contextRef.current = contextKey
  const generationRef = useRef(0)
  const readyRef = useRef<string | null>(null)
  const activeSaveRef = useRef<number | null>(null)
  const pendingSaveRef = useRef<Promise<boolean> | null>(null)
  const mountedRef = useRef(false)

  // 起動時とルート・日付の変化時にサーバから取り直す
  useEffect(() => {
    mountedRef.current = true
    const generation = ++generationRef.current
    let cancelled = false
    const isCurrent = () => !cancelled && contextRef.current === contextKey && generationRef.current === generation
    readyRef.current = null
    setLoadedKey(contextKey)
    setMarked(new Set())
    setError(null)
    if (!endpoint) {
      setLoadState('idle')
      allRef.current = []
      // 通知がオフ（または未登録）なら端末に予約を残さない
      void clearPushMirror()
    } else {
      setLoadState('loading')
      void (async () => {
        try {
          // 前の方向・日付の保存を読み越さない。POST 自体は取り消せないため、
          // 完了してから正であるサーバを読み直す。
          await pendingSaveRef.current
          if (!isCurrent()) return
          const query = `?endpoint=${encodeURIComponent(endpoint)}&dateKey=${dateKey}`
          const res = await fetch(`/api/reminders${query}`, { cache: 'no-store' })
          if (!res.ok) throw new Error(String(res.status))
          const body = await res.json() as { reminders?: MirroredReminder[] }
          if (!isCurrent()) return
          const all = body.reminders ?? []
          const list = all.filter(r => r.route === route)
          allRef.current = all
          readyRef.current = contextKey
          setMarked(new Set(list.map(r => r.departure)))
          if (list.length > 0 && LEAD_OPTIONS.includes(list[0].leadMinutes as ReminderLead)) {
            setLead(list[0].leadMinutes as ReminderLead)
          }
          setLoadState('ok')
          void writePushMirror(dateKey, all)
        } catch {
          if (!isCurrent()) return
          allRef.current = []
          setMarked(new Set())
          setLoadState('error')
        }
      })()
    }
    return () => {
      cancelled = true
      mountedRef.current = false
      readyRef.current = null
      ++generationRef.current
    }
  }, [endpoint, dateKey, route, contextKey, loadSeq])

  const reload = useCallback(() => {
    readyRef.current = null
    ++generationRef.current
    setLoadState('loading')
    setLoadSeq(n => n + 1)
  }, [])

  const changeLead = useCallback((value: ReminderLead) => {
    if (activeSaveRef.current !== null) return
    setLead(value)
    saveLead(value)
  }, [])

  /**
   * 選んだ便をサーバへ保存する。
   * その日・そのルートの指定を総入れ替えするので、空配列なら全解除になる。
   */
  const save = useCallback(
    (departures: string[]): Promise<boolean> => {
      // state の再描画前に同じ操作が重なっても POST を二重送信しない。
      if (activeSaveRef.current !== null || contextRef.current !== contextKey) return Promise.resolve(false)
      if (!endpoint) {
        setError('設定画面で通知をオンにしてください')
        return Promise.resolve(false)
      }
      if (readyRef.current !== contextKey || loadState !== 'ok') {
        // 総入れ替えの前提（現在の集合が既知）が崩れている。ここで止めないと
        // サーバにある既存の予約を、利用者が気づかないまま消してしまう
        setError('現在の設定を読み込めていないため保存できません。再読み込みしてください')
        return Promise.resolve(false)
      }
      // 便の集合もリード時間もサーバの値（直近の GET か保存の結果）と同じなら送らない。
      // 変更系の要求は共有の日次上限を 1 件使うため
      const current = allRef.current.filter(r => r.route === route)
      const requested = new Set(departures)
      if (
        requested.size === current.length &&
        current.every(r => requested.has(r.departure) && r.leadMinutes === lead)
      ) {
        setError(null)
        return Promise.resolve(true)
      }
      const generation = ++generationRef.current
      activeSaveRef.current = generation
      const isCurrent = () => mountedRef.current && contextRef.current === contextKey && generationRef.current === generation
      setSaving(true)
      setError(null)
      const pending = (async () => {
        try {
          const response = await fetch('/api/reminders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint, dateKey, route, departures, leadMinutes: lead }),
          })
          if (!response.ok) throw new Error(await readError(response))
          if (!isCurrent()) return false
          setMarked(new Set(departures))
          const next: MirroredReminder[] = [
            ...allRef.current.filter(r => r.route !== route),
            ...departures.map(departure => ({ route, departure, leadMinutes: lead })),
          ]
          allRef.current = next
          void writePushMirror(dateKey, next)
          return true
        } catch (e) {
          if (isCurrent()) setError(e instanceof Error ? e.message : String(e))
          return false
        } finally {
          if (activeSaveRef.current === generation) {
            activeSaveRef.current = null
            pendingSaveRef.current = null
            if (mountedRef.current) setSaving(false)
          }
        }
      })()
      pendingSaveRef.current = pending
      return pending
    },
    [endpoint, dateKey, route, contextKey, lead, loadState]
  )

  // effect によるリセットを待つ描画でも、前の方向・日付の予約を見せない。
  const matches = loadedKey === contextKey
  return {
    marked: matches ? marked : new Set<string>(),
    lead, changeLead, save, saving,
    error: matches ? error : null,
    loadState: matches ? loadState : endpoint ? 'loading' as const : 'idle' as const,
    reload,
  }
}
