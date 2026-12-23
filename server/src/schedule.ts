/**
 * 「いま誰に送るべきか」を決める純関数群。
 *
 * Cloudflare のランタイムにも D1 にも依存しないので、vitest から直接検証できる。
 * 時刻は引数で受け取る（Date.now() を内部で呼ばない）。
 *
 * 型と命名規約はフロントエンドと同じ定義を参照する。時刻表の契約を
 * サーバ側で写し取ると、Bot との契約と同種の乖離が生まれるため。
 */

import type { CalendarRules, RouteKey, ScheduleEntry, Timetable } from '../../src/types/timetable'
import { hasDepartures, resolveDiagramType } from '../../src/utils/diagramType'

/**
 * 送信対象 1 件（reminders と subscriptions を結合した形）。
 *
 * リマインドは**当日限り**なので、曜日の繰り返しも「最終便」のような
 * 日ごとに解決が要る指定も持たない。指定された便がその日に実在するかだけを見る。
 */
export interface ReminderRow {
  /** reminders.id */
  id: string
  /** 送信先の push エンドポイント */
  endpoint: string
  /** 対象日（"YYYY-MM-DD" / JST） */
  dateKey: string
  route: RouteKey
  /** "HH:mm" */
  departure: string
  leadMinutes: number
}

/**
 * 選べるリード時間（サーバ側の検証に使う）。
 * 同じ一覧が、UI（src/hooks/useDepartureReminders.ts の LEAD_OPTIONS）と
 * 受信側の SW（public/push-sw.js の VALID_LEAD_MINUTES）にも別々に書いてある。変えるときは 3 か所を揃える。
 * 一致は server/test/sharedLists.test.ts で確かめる（ルートの一覧 subscription.ts の VALID_ROUTES も同じ）。
 * 最大値は配信 Worker の Cron の SQL の下限にも使う（server/src/index.ts）。最大値を増やすときは、
 * 配信 Worker を Pages より先に（または同時に）deploy する
 */
export const VALID_LEAD_MINUTES = [5, 10, 15, 20]

// ── JST ─────────────────────────────────────────────────────────────────────
// Worker は UTC で動く。日付・曜日・分はすべて JST で判断する必要がある。

export interface JstMoment {
  /** "YYYY-MM-DD" */
  dateKey: string
  /** 0=日 … 6=土 */
  weekday: number
  /** 0 時からの通算分 */
  minutes: number
}

/** epoch ミリ秒を JST の日付・曜日・通算分に落とす */
export function toJst(epochMs: number): JstMoment {
  const shifted = new Date(epochMs + 9 * 60 * 60 * 1000)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return {
    dateKey: `${y}-${m}-${d}`,
    weekday: shifted.getUTCDay(),
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  }
}

// ── ダイヤの解決 ─────────────────────────────────────────────────────────────

/**
 * 時刻表 ID の形。calendar_rules の値を URL のパスへ埋め込む前の多層防御
 * （`../` などで別のファイルを読ませない）。
 * scripts/validate-data.mjs の TIMETABLE_ID_RE と同じ形にしてある（データが main に入る前に
 * 同じ規則で止める）。片方を変えるときは両方を変える。
 */
export const TIMETABLE_ID_RE = /^timetable_[a-z0-9_]{1,64}$/

/**
 * 適用すべき時刻表 ID を返す。
 * 優先順は src/utils/resolveCalendar.ts と同じ（overrides > 曜日ルール）だが、
 * あちらは dayjs を受け取るため、こちらは日付キーと曜日で受ける。
 *
 * 規則が無い・ID の形が不正なときは、授業日ダイヤなどを推測せずに throw する
 * （誤ったダイヤで予約を受理したり送ったりしない）。予約の受理は 503、Cron は実行の失敗になる。
 */
export function resolveTimetableId(rules: CalendarRules, dateKey: string, weekday: number): string {
  const id: unknown = rules.overrides?.[dateKey] || rules.default_rules?.[String(weekday)]
  if (typeof id !== 'string' || !TIMETABLE_ID_RE.test(id)) {
    throw new Error(`calendar_rules.json から ${dateKey} の時刻表を決められません`)
  }
  return id
}

/** "HH:mm" を通算分に。src/utils/parseTime.ts と同じ規則（2 桁固定・範囲検査） */
export function parseHHmmToMinutes(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{2}):(\d{2})$/.exec(value)
  if (!match) return null
  const h = Number(match[1])
  const m = Number(match[2])
  if (h < 0 || h > 23 || m < 0 || m > 59) return null
  return h * 60 + m
}

/**
 * 「その便の通知を送り始めてよい瞬間」を epoch ミリ秒で返す（= 発車時刻 − リード分）。
 *
 * reminders.notify_at として保存し、Cron が SQL 側で due を絞り込み・並べ替えるために使う。
 * これが無いと「無順序で N 件に切ってから TypeScript で due 判定」になり、
 * 上限内を未到来の行が占めると、上限外にある本当に送るべき行が読まれない。
 *
 * dateKey は JST の日付なので、その日の 00:00 JST（= UTC の 9 時間前）を基準にする。
 */
export function notifyAtEpochMs(dateKey: string, departure: string, leadMinutes: number): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey)
  const minutes = parseHHmmToMinutes(departure)
  if (!match || minutes === null || !Number.isFinite(leadMinutes)) return null
  const jstMidnightUtc =
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) - 9 * 60 * 60 * 1000
  return jstMidnightUtc + (minutes - leadMinutes) * 60 * 1000
}

/** 不正な departure を除いた発車分の昇順配列 */
function departureMinutes(schedule: ScheduleEntry[] | undefined): number[] {
  if (!Array.isArray(schedule)) return []
  return schedule
    .map(entry => parseHHmmToMinutes(entry?.departure))
    .filter((m): m is number => m !== null)
    .sort((a, b) => a - b)
}

/**
 * 指定した便がすべて、その日のダイヤに実在するか。
 *
 * 予約の受理時（functions/api/reminders.ts）に使う。規則は selectDue と同じ
 * （運休日・特別ダイヤは便なし、"HH:mm" を分にして比較）。送られることのない便の行を
 * D1 に作らせない（sent_at が NULL のまま送信窓のあいだ Cron の SQL と LIMIT の枠を占めるため）。
 * 時刻の前後は見ない（過去便でも実在すれば true）。空配列は true になるので、呼び出し側で扱う。
 */
export function departuresExistOn(params: {
  timetable: Timetable
  timetableId: string
  route: RouteKey
  departures: string[]
}): boolean {
  if (!hasDepartures(resolveDiagramType(params.timetableId))) return false
  const real = new Set(departureMinutes(params.timetable.routes?.[params.route]?.schedule))
  return params.departures.every(departure => {
    const minutes = parseHHmmToMinutes(departure)
    return minutes !== null && real.has(minutes)
  })
}

// ── 送信対象の抽出 ───────────────────────────────────────────────────────────

export interface DueSelection {
  /** いま送るべきリマインド */
  due: ReminderRow[]
  /** 送らなかった理由（ログ・監視用。運休日などで 0 件になったときの判別に使う） */
  reason: 'ok' | 'no-timetable' | 'no-departures'
}

/**
 * いま通知を送るべきリマインドを選ぶ。
 *
 * 送信の窓は `[発車時刻 - リード分, 発車時刻)` とし、ちょうどの分だけを見ない。
 * Cron は 1 分間隔だが実行が遅れることがあり、等号一致にすると遅延した回で
 * 取りこぼす。窓にしておけば遅れても送れる（通知の文面は受信側の SW が
 * 実時刻から組み立てるので、遅れても「あと N 分」は正しいまま）。
 * 二重送信は reminders.sent_at が防ぐ（呼び出し側が未送信だけを渡す）。
 *
 * ⚠️ この窓は server/src/index.ts の WHERE 句
 *    （`notify_at <= now AND now < notify_at + lead_minutes * 60000`）と対。
 *    SQL 側は「引く行を減らす」ための同じ窓で、ここが最終的な判断。片方だけ変えてはいけない。
 *    境界の一致は server/test/cronQuery.test.ts が、Worker の実際の SQL を実 SQLite で実行して
 *    確かめる（server/test/schedule.test.ts は SQL の式を写して比べるだけ）。
 *    窓の上端は functions/api/status.ts の overdue の集計（上端を過ぎた未送信の当日行）にも使う。
 *    その境界も同じ cronQuery.test.ts が実 SQLite で確かめる。
 */
export function selectDue(params: {
  reminders: ReminderRow[]
  timetable: Timetable | null
  timetableId: string
  now: JstMoment
}): DueSelection {
  const { reminders, timetable, timetableId, now } = params

  // 時刻表が取れていない日は何も送らない（推測して送らない）
  if (!timetable) return { due: [], reason: 'no-timetable' }

  // 運休日・特別ダイヤには送らない（存在しない便を知らせない）
  if (!hasDepartures(resolveDiagramType(timetableId))) {
    return { due: [], reason: 'no-departures' }
  }

  const byRoute = new Map<RouteKey, number[]>()
  const minutesFor = (route: RouteKey): number[] => {
    let cached = byRoute.get(route)
    if (!cached) {
      cached = departureMinutes(timetable.routes?.[route]?.schedule)
      byRoute.set(route, cached)
    }
    return cached
  }

  const due = reminders.filter(reminder => {
    // 当日ぶんだけを送る。前日以前の指定は掃除対象であって送信対象ではない
    if (reminder.dateKey !== now.dateKey) return false

    const target = parseHHmmToMinutes(reminder.departure)
    if (target === null) return false

    // 当日のダイヤにその便が実在するときだけ送る（ダイヤが差し替わって消えた便は無視）
    if (!minutesFor(reminder.route).includes(target)) return false

    return now.minutes >= target - reminder.leadMinutes && now.minutes < target
  })

  return { due, reason: 'ok' }
}

/**
 * 送信バッチを分割する。
 *
 * Workers 無料枠は 1 実行あたり外部サブリクエスト 50 件まで。push 送信 1 件が
 * 1 サブリクエストなので、Cron は自分では送らず、送信対象をこの件数ずつ別の実行
 * （Durable Object）へ渡す。上限ちょうどではなく余裕を持たせた値にしてある。
 */
export const BATCH_SIZE = 40

export function splitIntoBatches<T>(items: T[], size = BATCH_SIZE): T[][] {
  if (size <= 0) throw new Error('バッチサイズは 1 以上でなければなりません')
  const batches: T[][] = []
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size))
  return batches
}
