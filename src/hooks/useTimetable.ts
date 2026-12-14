import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import dayjs from 'dayjs'
import type { CalendarRules, Timetable } from '../types/timetable'
import { resolveCalendar } from '../utils/resolveCalendar'
import { normalizeTimetable } from '../utils/normalizeTimetable'
import { fetchData } from '../utils/fetchData'

/**
 * SW のランタイムキャッシュ名。vite.config.ts の
 * runtimeCaching[0].options.cacheName と一致させること。
 */
const DATA_CACHE = 'timetable-data'

/** 取得時刻の保存先。設定本体（campusBusNaviSettings）とは別キーで持つ */
const FETCHED_AT_KEY = 'campusBusNaviFetchedAt'

/** 取得時刻として妥当と見なす範囲。端末時計のズレを吸収しつつ、明らかな異常値は捨てる */
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** 取得済みデータ。「いつの分か」を必ず一緒に持ち、日付跨ぎで前日の時刻を出さないようにする */
interface TimetableData {
  /** この timetable が対象とする日付（YYYY-MM-DD） */
  dateKey: string
  /** prefetch した tomorrowTimetable が対象とする日付 */
  tomorrowDateKey: string
  timetable: Timetable
  tomorrowTimetable: Timetable | null
}

interface UseTimetableResult {
  timetable: Timetable | null
  tomorrowTimetable: Timetable | null
  loading: boolean
  /** データを保持したまま裏で再取得している（初回ロードの loading とは別物） */
  refetching: boolean
  error: string | null
  /** 保持中データの対象日が今日と違う（＝表示してはいけない） */
  stale: boolean
  /** カレンダーと本日分本文のうち古い取得時刻（epoch ms）。不明なら null */
  fetchedAt: number | null
  refresh: () => Promise<boolean>
}

/** fetchJSON の戻り値。本文と、その本文がサーバから返ってきた時刻を組で返す */
interface FetchResult<T> {
  data: T
  /** Date レスポンスヘッダ（epoch ms）。読めなければ null */
  serverTime: number | null
}

function readStoredFetchedAt(): number | null {
  try {
    const raw = localStorage.getItem(FETCHED_AT_KEY)
    if (!raw) return null
    const value = Number(raw)
    if (!Number.isFinite(value) || value <= 0) return null
    // 保存後に端末時計が巻き戻された場合、未来の値が残りうる。その場合は捨てる
    if (value > Date.now() + CLOCK_SKEW_TOLERANCE_MS) return null
    return value
  } catch {
    // localStorage が使えない環境でも動作継続
    return null
  }
}

function saveFetchedAt(value: number): void {
  try {
    localStorage.setItem(FETCHED_AT_KEY, String(value))
  } catch {
    // 保存できなくてもセッション内の表示には影響しない
  }
}

/**
 * カレンダーと本文の妥当な Date のうち古い方を取得時刻にする。
 *
 * fetch の成功は「サーバから新しいデータが返った」ことを意味しない。オフラインでも
 * SW の NetworkFirst が timetable-data キャッシュへフォールバックするため fetch は解決し、
 * 素朴に Date.now() を入れると数日前のデータに「たった今取得」と表示してしまう。
 *
 * Cache API はレスポンスをヘッダごと保存するので、キャッシュから返った場合の Date ヘッダは
 * 「そのレスポンスが実際にサーバから返ってきた時刻」のまま残る。これを第一の根拠にする。
 * ヘッダが読めない環境では、オフライン中の成功を「取得できた」と数えないことで嘘を防ぐ
 * （null を返し、呼び出し側が前回値を維持する）。
 */
function resolveFetchedAt(...serverTimes: (number | null)[]): number | null {
  const now = Date.now()
  const valid = serverTimes.filter((serverTime): serverTime is number =>
    serverTime !== null && Number.isFinite(serverTime) && serverTime > 0 &&
    serverTime <= now + CLOCK_SKEW_TOLERANCE_MS &&
    now - serverTime <= MAX_AGE_MS
  )
  // 本文が新しくてもカレンダーの古い override で別ダイヤを選んでいる可能性がある。
  if (valid.length > 0) return Math.min(...valid)
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null
  return now
}

/**
 * 手動更新で取得した内容を、素の URL のキャッシュエントリにも書き込む。
 *
 * Cache API のマッチングは既定でクエリ文字列を無視しないため、`?t=` 付きで取得した
 * レスポンスは SW のキャッシュでは別キーになる。これを行わないと「更新ボタンを
 * 押した直後にオフラインで起動すると旧ダイヤに戻る」（通常起動は素の URL を要求し、
 * NetworkFirst が前回の素の URL のエントリへフォールバックするため）。
 *
 * 書き戻したあとで `?t=` 側のエントリを消すのは、これが更新のたびに 1 件ずつ増え、
 * canonical エントリと同じ `timetable-data` の枠を食い潰すため（Workbox の
 * maxEntries に達すると、オフライン起動が頼りにしている素の URL のエントリが
 * 押し出される）。SW 側の cache.put と競合して消し損ねることはありうるので、
 * これは best-effort であり、枠そのものも vite.config.ts で余裕を持たせてある。
 */
async function syncCanonical(path: string, bustedUrl: string, res: Response): Promise<void> {
  try {
    if (typeof caches === 'undefined') return
    const cache = await caches.open(DATA_CACHE)
    await cache.put(path, res)
    await cache.delete(bustedUrl)
  } catch {
    // Cache API 非対応・容量不足などでは諦める（表示は既に最新になっている）
  }
}

/**
 * キャッシュバスター付きフェッチ
 * CDN・SW両方のキャッシュを回避するため ?t=timestamp を付与
 * タイムアウトと、JSON として読めない応答の扱いは fetchData が担う。
 */
async function fetchJSON<T>(path: string, bustCache = false): Promise<FetchResult<T>> {
  const url = bustCache ? `${path}?t=${Date.now()}` : path
  const { data, headers, copy } = await fetchData<T>(url, {
    label: path,
    init: bustCache ? { cache: 'reload' } : undefined,
    keepCopy: bustCache,
  })
  // 書き戻すのは JSON として読めた応答だけ。SPA のフォールバックで返る index.html を
  // 素の URL のキャッシュへ書き込まない
  if (copy) void syncCanonical(path, url, copy)
  const raw = headers.get('date')
  const parsed = raw ? Date.parse(raw) : NaN
  return { data, serverTime: Number.isFinite(parsed) ? parsed : null }
}

export function useTimetable(now: dayjs.Dayjs): UseTimetableResult {
  const [data, setData] = useState<TimetableData | null>(null)
  const [loading, setLoading] = useState(true)
  const [refetching, setRefetching] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 取得時刻。TimetableData の中ではなく独立して持つ。TimetableData は「いつの分か」と
  // 時刻表だけを持つ形に保ち、日付跨ぎの判定（前日の時刻を出さないための中核）に混ぜないため。
  // 初期値は localStorage から。オフラインで起動した直後にも前回セッションの値を出せる。
  const [fetchedAt, setFetchedAt] = useState<number | null>(readStoredFetchedAt)

  // 最新の now を ref で保持。load クロージャは ref 経由で参照することで
  // 「now が毎分変わるが、再フェッチは日付変化時のみ」を満たす
  const nowRef = useRef(now)
  nowRef.current = now

  // 日付キー。再フェッチのトリガーになる
  const dateKey = useMemo(() => now.format('YYYY-MM-DD'), [now])

  // データ取得済みかどうか。既にデータがある状態での再取得（手動更新・日付跨ぎ）は
  // 画面をスピナーに置き換えず、取得済みの表示を維持したまま裏で更新する
  const hasDataRef = useRef(false)

  // リクエスト世代。23:59 に始まった取得が 00:00 の取得より後に完了しても
  // 古い方が後勝ちしないよう、応答適用前に世代を照合する
  const seqRef = useRef(0)

  const load = useCallback(async (bustCache = false): Promise<boolean> => {
    const seq = ++seqRef.current
    if (!hasDataRef.current) setLoading(true)
    else setRefetching(true)
    // error はここでは消さない。成功したときにだけ消す（再取得のあいだも前回の失敗の
    // 帯を出したままにし、失敗が続くときに帯が消えてはまた出るのを避ける）
    try {
      const rules = await fetchJSON<CalendarRules>('/data/calendar_rules.json', bustCache)
      const current = nowRef.current
      const tomorrow = current.add(1, 'day')
      const todayId = resolveCalendar(rules.data, current)
      const tomorrowId = resolveCalendar(rules.data, tomorrow)

      // 翌日分は normalize まで含めて catch する。翌日の形式不正で今日の表示まで
      // 落とさないため（prefetch はあくまで日付跨ぎ用の保険）。
      // 同じ ID なら取りに行かない（長期休暇中など、連日同じ表になる期間は多い）
      const sameId = todayId === tomorrowId
      const [todayRes, tomorrowFetched] = await Promise.all([
        fetchJSON<Timetable>(`/data/timetables/${todayId}.json`, bustCache),
        sameId
          ? Promise.resolve(null)
          : fetchJSON<Timetable>(`/data/timetables/${tomorrowId}.json`, bustCache)
              .then(res => normalizeTimetable(res.data))
              .catch(() => null),
      ])

      if (seq !== seqRef.current) return false // より新しい取得が始まっている
      const todayTimetable = normalizeTimetable(todayRes.data)
      setData({
        dateKey: current.format('YYYY-MM-DD'),
        tomorrowDateKey: tomorrow.format('YYYY-MM-DD'),
        timetable: todayTimetable,
        // 同じ ID のときは当日分をそのまま翌日分としても使う。日付跨ぎの昇格で
        // 参照されるだけで、内容は同一のオブジェクトで問題ない
        tomorrowTimetable: sameId ? todayTimetable : tomorrowFetched,
      })
      setError(null)
      // 鮮度はカレンダーと本日分本文の古い方。null は「取得できたとは言えない」の意味なので
      // その場合は前回値を維持する（オフラインでキャッシュから読めただけ、など）
      const resolved = resolveFetchedAt(rules.serverTime, todayRes.serverTime)
      if (resolved !== null) {
        setFetchedAt(resolved)
        saveFetchedAt(resolved)
      }
      hasDataRef.current = true
      return true
    } catch (e) {
      if (seq !== seqRef.current) return false
      setError(e instanceof Error ? e.message : '不明なエラーが発生しました')
      return false
    } finally {
      if (seq === seqRef.current) {
        setLoading(false)
        setRefetching(false)
      }
    }
  }, [])

  // 日付が変わったときのみ通常フェッチ（SW NetworkFirst が機能する）
  useEffect(() => {
    void load(false)
  }, [dateKey, load])

  // 更新ボタン用: キャッシュバスター付きで強制再取得
  const refresh = useCallback(() => load(true), [load])

  // 日付が変わり、prefetch 済みの「翌日」が新しい今日と一致するなら、それを今日分として返す。
  // 保持しているデータは書き換えず、描画のたびにここで導く（取得の成功で data が今日の分に
  // 置き換わるまで）。日付が変わった最初の描画から当てはまるので、stale のカードを挟まない。
  // オフラインで日付を跨いでも正しい時刻を出し続けられる。一致しない日は stale にして時刻を隠す。
  const promoted =
    data !== null && data.dateKey !== dateKey && data.tomorrowDateKey === dateKey && data.tomorrowTimetable
      ? data.tomorrowTimetable
      : null

  if (promoted) {
    return { timetable: promoted, tomorrowTimetable: null, loading, refetching, error, stale: false, fetchedAt, refresh }
  }
  return {
    timetable: data?.timetable ?? null,
    tomorrowTimetable: data?.tomorrowTimetable ?? null,
    loading,
    refetching,
    error,
    stale: data !== null && data.dateKey !== dateKey,
    fetchedAt,
    refresh,
  }
}
