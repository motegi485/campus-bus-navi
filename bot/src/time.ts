/**
 * JST 固定の日時ユーティリティ（NFR-6）。
 * 素の `new Date()` 比較は使わず、日付判定はすべてここを経由する。
 *
 * ※要件定義 §7.1 のファイル一覧には無いが、「すべての日付判定を JST に統一する」という
 *   NFR-6 を1箇所に閉じ込めるために追加した小モジュール。
 */

import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc.js'
import timezone from 'dayjs/plugin/timezone.js'
import customParseFormat from 'dayjs/plugin/customParseFormat.js'

dayjs.extend(utc)
dayjs.extend(timezone)
dayjs.extend(customParseFormat)

export const TZ = 'Asia/Tokyo'

/** 現在時刻（JST） */
export function nowJst(): dayjs.Dayjs {
  return dayjs().tz(TZ)
}

/** 今日の日付（JST・YYYY-MM-DD） */
export function todayJst(): string {
  return nowJst().format('YYYY-MM-DD')
}

/** ISO8601（JST オフセット付き）。state / holidays.json の processed_at 等に使う */
export function nowIsoJst(): string {
  return nowJst().format('YYYY-MM-DDTHH:mm:ssZ')
}

/** YYYY-MM-DD を JST の Dayjs にする */
export function parseDate(date: string): dayjs.Dayjs {
  return dayjs.tz(date, 'YYYY-MM-DD', TZ)
}

/**
 * その文字列が実在する日付を指しているか。
 *
 * `dayjs.tz(date, 'YYYY-MM-DD', TZ)` は strict parse ではないため、`2026-02-30` は
 * `2026-03-02` へ、`2026-13-01` は `2027-01-01` へ黙って正規化されて valid になる。
 * OCR や掲載文の誤読がそのまま「別の実在日の override」に化けるのを防ぐため、
 * 整形し直した文字列と一致するかで判定する。
 */
export function isRealDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  return parseDate(date).format('YYYY-MM-DD') === date
}

export function formatDate(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/** 曜日番号（0=日 … 6=土） */
export function dayOfWeek(date: string): number {
  return parseDate(date).day()
}

/**
 * start〜end（両端含む）の日数。end が start より前なら 0 以下になる。
 * 期間の長さだけを確かめたいときに使う（eachDate で全日を並べる前に、上限を見るため）
 */
export function daysInclusive(start: string, end: string): number {
  return parseDate(end).diff(parseDate(start), 'day') + 1
}

/** eachDate が列挙する日数の上限。掲示から読んだ期間は、呼び出し側がこれよりずっと短い上限で先に弾く */
const EACH_DATE_MAX_DAYS = 1000

/**
 * start〜end（両端含む）の日付を列挙する。end が start より前なら空。
 *
 * 上限を超える期間は例外にする。以前は黙って上限で切り捨てていたため、年を誤読した期間が
 * 途中まで有効な日付として扱われていた。掲示から読んだ期間は、呼び出し側が
 * CONFIG.periodMaxRangeDays で先に弾くので、ここへ届くのは記録（state）が壊れているときだけ
 */
export function eachDate(start: string, end: string): string[] {
  const days = daysInclusive(start, end)
  if (days > EACH_DATE_MAX_DAYS) {
    throw new Error(`期間が長すぎます（${start}〜${end}、${days} 日）。日付の誤りの可能性があります。`)
  }
  const out: string[] = []
  let cur = parseDate(start)
  for (let i = 0; i < days; i++) {
    out.push(cur.format('YYYY-MM-DD'))
    cur = cur.add(1, 'day')
  }
  return out
}

/** a < b（日単位） */
export function isBefore(a: string, b: string): boolean {
  return parseDate(a).isBefore(parseDate(b), 'day')
}

/** a > b（日単位） */
export function isAfter(a: string, b: string): boolean {
  return parseDate(a).isAfter(parseDate(b), 'day')
}

export { dayjs }
