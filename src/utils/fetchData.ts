/**
 * データ JSON（/data/*.json）の取得の共通部分。
 * useTimetable・useNews・useWeekTimetables の取得はすべてここを通す。
 *
 * - タイムアウト: SW の NetworkFirst は 3 秒でキャッシュへ落ちるので、キャッシュが
 *   あるときの挙動は変わらない。効くのは、キャッシュが無いとき（初回）と SW が
 *   制御していないときだけ。応答が来ないままスピナーが回り続けるのを止める。
 *   本文の読み取りが終わるまでを 1 回の取得として数える。
 * - JSON として読めない応答: 欠けた /data/*.json には、Pages の SPA のフォールバック
 *   （public/_redirects）で index.html が 200 で返りうる。Content-Type は見ずに
 *   「JSON として読めたか」で判断し、生の SyntaxError の代わりに読める文で投げる。
 *
 * 中断には AbortSignal.timeout ではなく AbortController を使う。ビルドの対象
 * （Vite 7 の既定 baseline-widely-available = safari16 など）で AbortSignal.timeout が
 * 使えることを、手元で確かめられなかったため。
 */

/** 取得のタイムアウト（ミリ秒）。SW の networkTimeoutSeconds（3 秒）より十分長くする */
export const DATA_FETCH_TIMEOUT_MS = 15_000

interface FetchDataOptions {
  /** エラーの文に出す名前（キャッシュバスターを除いたパス）。省略時は url */
  label?: string
  /** fetch に渡す追加の指定（cache: 'reload' など）。signal はここで付ける */
  init?: RequestInit
  /** true なら、本文を読む前に複製した未読の応答を copy に入れて返す（手動更新の書き戻し用） */
  keepCopy?: boolean
}

interface FetchedData<T> {
  /** JSON として読めた本文。形の検査は呼び出し側が行う */
  data: T
  /** 応答のヘッダー（Date の読み取り用） */
  headers: Headers
  /** keepCopy のときだけ。JSON として読めた応答の、未読の複製 */
  copy: Response | null
}

export async function fetchData<T>(url: string, options: FetchDataOptions = {}): Promise<FetchedData<T>> {
  const { label = url, init, keepCopy = false } = options
  const controller = new AbortController()
  // 中断の理由は、例外の名前ではなく自分で立てた印で判断する（ブラウザごとの差を避ける）
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, DATA_FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, { ...init, signal: controller.signal })
    if (!res.ok) throw new Error(`${label} の取得に失敗しました (${res.status})`)
    // 本文を読む前に複製すること（res.json() が本文を消費するため）
    const copy = keepCopy ? res.clone() : null
    let data: T
    try {
      data = (await res.json()) as T
    } catch {
      // 読み取り中のタイムアウトは、外側の catch がタイムアウトの文に置き換える
      throw new Error(`${label} を読み取れませんでした（JSON ではない応答）`)
    }
    return { data, headers: res.headers, copy }
  } catch (e) {
    if (timedOut) throw new Error(`${label} の取得がタイムアウトしました`)
    throw e
  } finally {
    clearTimeout(timer)
  }
}
