/**
 * FR-2 の 7【v1.33】: 掲載ページの「運休」の注記（リンクの無い行）から、全便運休（timetable_closed）にする日を決める。
 *
 * 2026-12 の年末年始の運休は、リンクの無い「※年末年始 2026年12月28日（月）～2027年1月3（日）は運休します。」
 * という注記だけで告知され、Bot はこれを読まずに通常の時刻を出した（監査の F201）。
 *
 * 誤って全便運休にする害（授業日に「本日の運行はありません」）と、運休を見落とす害（来ないバスを待たせる）の
 * 両方を避けるため、決まった書き方に完全に合う行だけを自動にし、それ以外は要確認（warn）でメールに載せる。
 * 運休の日付は state に持たず、毎回ページの行から求め直す（取り込めなかったイベントの日と同じ考え方）。
 * ここは純関数だけを置く（extractLinks.ts は候補を集めるだけ、plan.ts が入れる先と警告を決める）。
 */

import { CONFIG } from './config.js'
import { findDateMatches, resolveDates, type RawDate } from './extractLinks.js'
import { dayOfWeek, daysInclusive, eachDate, isAfter, isBefore, isRealDate, parseDate } from './time.js'

/** 曜日番号（0=日 … 6=土）→ 字 */
const WEEKDAY_CHARS = ['日', '月', '火', '水', '木', '金', '土'] as const

/** その日の曜日の字 */
export function weekdayChar(date: string): string {
  return WEEKDAY_CHARS[dayOfWeek(date)]!
}

/** 波ダッシュ（U+FF5E / U+301C / ASCII）。TILDE_RE は置換・数え上げ用、TILDE_TEST は有無の判定用 */
const TILDE_RE = /[～〜~]/g
const TILDE_TEST = /[～〜~]/
/** 行頭の記号（見出し・補足・注記） */
const LEADING_MARK_RE = /^[●○◆◇■□→⇒※\s]+/
/** 文の形を見るときに除く区切り（読点・句点・中黒・空白） */
const SEPARATOR_RE = /[、。,.・\s]/g
/**
 * 日付と記号を除いた残りの形（C2）。見出し＋（は）（全便）（臨時）運休（します 等）。
 * 見出しは数字を含まない 15 文字以内（下で別に検査する）
 */
const RESIDUAL_RE = /^(.*?)(?:は)?(?:全便)?(?:臨時)?運休(?:します|です|となります|いたします)?$/
const HEADING_MAX_CHARS = 15
/** 列挙で自動にする日付の数の上限（C4） */
const ENUMERATION_MAX_DATES = 10

/**
 * 緩い形の月日（「日」の抜け・「/」区切りも拾う）。年は「年」か「/」で区切られたものだけ。
 * 過去の注記かどうかの判定と、要確認を人の指定で止めるかの判定（coverDates）にだけ使う。
 * 自動で運休にする日はここから決めない
 */
const looseDateRe = () => /(?<!\d)(?:(\d{4})\s*[年/]\s*)?(\d{1,2})\s*[月/]\s*(\d{1,2})(?!\d)/g

function looseDates(line: string, today: string): string[] {
  const raws: RawDate[] = []
  const re = looseDateRe()
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) {
    raws.push({ ...(m[1] ? { year: Number(m[1]) } : {}), month: Number(m[2]), day: Number(m[3]) })
  }
  if (raws.length === 0) return []
  return resolveDates(raws, today).dates
}

/** 行の中の波ダッシュの数 */
function tildeCount(line: string): number {
  return (line.match(TILDE_RE) ?? []).length
}

/** 行に書かれた「運休」の数 */
function closureWordCount(line: string): number {
  return line.split(CONFIG.closureKeyword).length - 1
}

/**
 * 要確認を人の指定で止めるかの判定に使う、今日以降の日。
 * 緩い形で読めた日付。日付がちょうど 2 つで波ダッシュが 1 つなら、その間の日もすべて含める
 * （範囲の両端だけが人の指定で埋まった状態では止めない）。読めない日付は数えない
 */
export function coverDatesOf(line: string, today: string): string[] {
  const dates = looseDates(line, today).filter((d) => isRealDate(d))
  let all = dates
  if (dates.length === 2 && tildeCount(line) === 1 && !isAfter(dates[0]!, dates[1]!)) {
    if (daysInclusive(dates[0]!, dates[1]!) <= CONFIG.periodMaxRangeDays) all = eachDate(dates[0]!, dates[1]!)
  }
  return [...new Set(all)].filter((d) => !isBefore(d, today)).sort()
}

/** 規則（C1〜C8）での判定の結果 */
export type RuleResult =
  /** 読める日付がすべて今日より前（何もしない。警告も出さない） */
  | { kind: 'past' }
  /** 自動で全便運休にする。dates は注記の全日（今日より前の日を含む。張るのは今日以降だけ） */
  | { kind: 'confirmed'; dates: string[] }
  /**
   * 自動にしない（要確認）。irregular は「外れたのが文の形（C2）か日付の並び（C4）だけ」のとき true
   * （書き方の崩れで、規則で読めた日付からは誤りが分からない。曜日の数と日付の数も合う）
   */
  | { kind: 'unconfirmed'; reason: string; irregular: boolean }

/**
 * 規則で読む（C1〜C8。要件定義 FR-2 の 7）。すべて満たせば confirmed、1 つでも外れたら unconfirmed。
 * 行は extractLinks.ts の候補（正規化済み・アンカーなし・「運休」と緩い月日を含む）であること
 */
export function judgeByRule(line: string, today: string): RuleResult {
  // 過去の注記: 緩い形で読める実在日がすべて今日より前（「日」の抜けた終わりの日も数える）
  const loose = looseDates(line, today).filter((d) => isRealDate(d))
  if (loose.length > 0 && loose.every((d) => isBefore(d, today))) return { kind: 'past' }

  const unconfirmed = (reason: string, irregular = false): RuleResult => ({ kind: 'unconfirmed', reason, irregular })

  // C1: 「運休」がちょうど 1 回
  if (closureWordCount(line) !== 1) return unconfirmed('「運休」が 2 回以上書かれています')
  // C3: 一部の便・条件・時刻・予定を表す語
  const excluded = line.replace(/全便/g, '').match(CONFIG.closureExcludePattern)
  if (excluded) return unconfirmed(`一部の便・条件・時刻・予定を表す語（${excluded[0]}）があります`)

  const matches = findDateMatches(line)
  const { dates: resolved, yearGuessed } = resolveDates(matches, today)

  // 規則で読めた日付だけで分かる誤り（実在しない日・曜日の食い違い）。書き方が崩れていても、これがあれば要確認
  const invalid = resolved.filter((d) => !isRealDate(d))
  if (invalid.length > 0) return unconfirmed(`実在しない日付があります（${invalid.join(', ')}）`)
  const wrongWeekday = matches
    .map((m, i) => ({ m, date: resolved[i]! }))
    .find(({ m, date }) => m.weekday !== undefined && m.weekday !== weekdayChar(date))
  if (wrongWeekday) {
    return unconfirmed(
      `曜日が合わない日付があります（${wrongWeekday.date} は${weekdayChar(wrongWeekday.date)}曜日ですが、掲示は「${wrongWeekday.m.weekday}」）`,
    )
  }

  // C2: 日付・曜日の括弧・波ダッシュ・行頭の記号・区切りを除いた残りが決まった形
  let residual = ''
  let cursor = 0
  for (const m of matches) {
    residual += line.slice(cursor, m.index)
    cursor = m.index + m.length
  }
  residual += line.slice(cursor)
  residual = residual.replace(LEADING_MARK_RE, '').replace(TILDE_RE, '').replace(SEPARATOR_RE, '')
  const shape = RESIDUAL_RE.exec(residual)
  const heading = shape?.[1] ?? ''
  const shapeOk = shape !== null && heading.length <= HEADING_MAX_CHARS && !/\d/.test(heading)

  // C4: 日付の並び（1 日 / 波ダッシュを挟む 2 つの範囲 / 波ダッシュなしの列挙）
  const tildes = tildeCount(line)
  const isRange = matches.length === 2 && tildes === 1
  const tildeBetween =
    isRange && TILDE_TEST.test(line.slice(matches[0]!.index + matches[0]!.length, matches[1]!.index))
  const arrangementOk =
    (matches.length === 1 && tildes === 0) ||
    (isRange && tildeBetween) ||
    (matches.length >= 2 && matches.length <= ENUMERATION_MAX_DATES && tildes === 0)

  if (!shapeOk || !arrangementOk) {
    return unconfirmed(
      shapeOk ? '日付の並びが決まった形（1 日・範囲・列挙）に合いません' : '決まった書き方（日付＋「は運休します」など）に合いません',
      true,
    )
  }

  // C5: 範囲の向き
  if (isRange && isAfter(resolved[0]!, resolved[1]!)) {
    return unconfirmed(`範囲の始まりが終わりより後です（${resolved[0]}〜${resolved[1]}）`)
  }
  // C6: 年が一意（先頭の日付に年がある。無ければ、すべての日付に曜日があって一致する）
  if (yearGuessed && matches.some((m) => m.weekday === undefined)) {
    return unconfirmed('年が書かれておらず、曜日も書かれていない日付があるため、年が決まりません')
  }

  const dates = isRange ? null : [...new Set(resolved)].sort()
  const days = isRange ? daysInclusive(resolved[0]!, resolved[1]!) : dates!.length
  // C7: 日数の上限（範囲は両端を含めて、列挙は日数で）
  if (days > CONFIG.closureMaxDays) {
    return unconfirmed(`運休の日数が ${days} 日あり、自動で運休にする上限（${CONFIG.closureMaxDays} 日）を超えます`)
  }
  const all = isRange ? eachDate(resolved[0]!, resolved[1]!) : dates!
  // C8: 終わりの日が今日以降（過ぎた注記は何もしない）、始まりが今日から上限の日数以内
  if (isBefore(all[all.length - 1]!, today)) return { kind: 'past' }
  const limit = parseDate(today).add(CONFIG.eventMaxDaysAhead, 'day')
  if (parseDate(all[0]!).isAfter(limit, 'day')) {
    return unconfirmed(`今日から ${CONFIG.eventMaxDaysAhead} 日より先の日付です（${all[0]}）`)
  }
  return { kind: 'confirmed', dates: all }
}

/** どう読んで決めたか（通知メールの表の「読み方」） */
export type ClosureVia = 'rule'

/** 運休の注記 1 行の判定（過去の注記は含めない） */
export interface ClosureNote {
  line: string
  /** confirmed: 自動で全便運休にする / unconfirmed: 要確認（warn でメールに載せる） */
  status: 'confirmed' | 'unconfirmed'
  /** confirmed のとき、注記の全日（今日より前の日を含む）。unconfirmed は空 */
  dates: string[]
  via?: ClosureVia
  /** unconfirmed の理由 */
  reason?: string
  /** 要確認を人の指定で止めるかの判定に使う、今日以降の日（coverDatesOf） */
  coverDates: string[]
}

/** 運休の注記の候補の行を判定する（過ぎた注記は落とす） */
export function judgeClosureLines(lines: string[], today: string): ClosureNote[] {
  const notes: ClosureNote[] = []
  for (const line of lines) {
    const rule = judgeByRule(line, today)
    if (rule.kind === 'past') continue
    const coverDates = coverDatesOf(line, today)
    if (rule.kind === 'confirmed') {
      notes.push({ line, status: 'confirmed', dates: rule.dates, via: 'rule', coverDates })
      continue
    }
    notes.push({ line, status: 'unconfirmed', dates: [], reason: rule.reason, coverDates })
  }
  return notes
}

/** 通知メールの表の「読み方」 */
export const CLOSURE_VIA_LABEL: Record<ClosureVia, string> = {
  rule: '規則',
}
