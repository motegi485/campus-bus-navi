/**
 * FR-2 の 7【v1.33】: 掲載ページの「運休」の注記（リンクの無い行）から、全便運休（timetable_closed）にする日を決める。
 *
 * 2026-12 の年末年始の運休は、リンクの無い「※年末年始 2026年12月28日（月）～2027年1月3（日）は運休します。」
 * という注記だけで告知され、Bot はこれを読まずに通常の時刻を出した（監査の F201）。
 *
 * 誤って全便運休にする害（授業日に「本日の運行はありません」）が最も重いので、許可する形にぴったり合う行だけを
 * 自動にし、それ以外はすべて要確認（warn）でメールに載せる（2026-12-21 ユーザー決定）。判定は judgeByRule の 1 か所で、
 *   規則の形（RULE_RE）: [見出し] 日付 [～ 日付] [は] [全便][臨時]運休 [します|です|となります|いたします] [。]
 *   Gemini に回す形（LOOSE_RE）: 見出しと述語は規則と同じで、日付の部分だけが崩れた行（「日」の抜け・「/」・から…まで・ダッシュ）
 * 前後の行との関係（取り消し線・訂正の矢印など。extractLinks.ts が候補の context に持たせる）があれば、形が合っても要確認。
 * 運休の日付は state に持たず、毎回ページの行から求め直す（取り込めなかったイベントの日と同じ考え方）。
 * ここは純関数だけを置く（extractLinks.ts は候補を集めるだけ、plan.ts が入れる先と警告を決める）。
 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { CONFIG } from './config.js'
import {
  CLOSURE_HEADING_SOURCE,
  closureBody,
  looseDateTokenRe,
  RANGE_DASH_CHARS,
  RANGE_TILDE_CHARS,
  rangeMarkRe,
  resolveDates,
  type RawDate,
} from './extractLinks.js'
import { closureReadSchema, type ClosureOcrOutcome, type OcrClient } from './ocr.js'
import { dayOfWeek, daysInclusive, eachDate, isAfter, isBefore, isRealDate, parseDate } from './time.js'
import type { ClosureCandidate, ClosureContext, ClosureRead, StateClosureRead } from './types.js'

/** 曜日番号（0=日 … 6=土）→ 字 */
const WEEKDAY_CHARS = ['日', '月', '火', '水', '木', '金', '土'] as const

/** その日の曜日の字 */
function weekdayChar(date: string): string {
  return WEEKDAY_CHARS[dayOfWeek(date)]!
}

// ---------------------------------------------------------------------------
// 許可する形（closureBody の文。行頭の箇条書きの記号を除き、空白を詰めたもの）
// ---------------------------------------------------------------------------

/** 見出し（空か、CONFIG.closureHeadings の語に「期間」「中」「期間中」が 1 つ付いたもの） */
const HEADING = `(?:${CLOSURE_HEADING_SOURCE})?`
/** 述語（[は] [全便][臨時]運休 [します|です|となります|いたします] [。]） */
const PREDICATE = '(?:は)?(?:全便)?(?:臨時)?運休(?:します|です|となります|いたします)?。?'
/** 規則の曜日の括弧（曜日の字 1 つだけ） */
const WEEKDAY = '[（(]([日月火水木金土])[）)]'
/** Gemini に回す形の曜日の括弧（曜日の字 1 つ。「（月・祝）」も許す） */
const LOOSE_WEEKDAY = '[（(]([日月火水木金土])(?:・祝)?[）)]'

/**
 * 規則で自動にする形。グループ: 1〜4 始まりの年・月・日・曜日、5〜8 終わりの年・月・日・曜日（終わりは年・月を省いてよい）。
 * 日付は 1 つか、波ダッシュ（～ 〜 ~）1 つでつないだ 2 つ（期間）だけ。列挙は自動にしない
 */
const RULE_RE = new RegExp(
  `^${HEADING}(?:(\\d{4})年)?(\\d{1,2})月(\\d{1,2})日(?:${WEEKDAY})?` +
    `(?:[～〜~](?:(?:(\\d{4})年)?(\\d{1,2})月)?(\\d{1,2})日(?:${WEEKDAY})?)?${PREDICATE}$`,
)

/**
 * Gemini に回す形（日付の書き崩れだけ）。見出しと述語は規則と同じ。日付は緩い月日（「日」の抜け・「/」）で、
 * どの日付にも曜日の括弧がある（答えを曜日で裏付けるため）。範囲の記号は 1 つ以内（から・より の後ろの まで・迄 は対で 1 つ）。
 * グループ: 1〜4 始まり、5 範囲の記号、6〜9 終わり、10 まで・迄
 */
const LOOSE_RE = new RegExp(
  `^${HEADING}(?:(\\d{4})[年/])?(\\d{1,2})[月/](\\d{1,2})日?${LOOSE_WEEKDAY}` +
    `(?:([${RANGE_TILDE_CHARS}${RANGE_DASH_CHARS}]|乃至|から|より)(?:(?:(\\d{4})[年/])?(\\d{1,2})[月/])?(\\d{1,2})日?${LOOSE_WEEKDAY}(まで|迄)?)?` +
    `${PREDICATE}$`,
)

/** 行から読んだ日付 1 つ（月の省かれた終わりの日は、始まりの月を入れてある） */
interface ShapeDate extends RawDate {
  weekday?: string
}
/** 許可する形で読んだ行。range は日付が 2 つ（範囲の記号でつないだ期間） */
interface Shape {
  dates: ShapeDate[]
  range: boolean
}

/** 許可する形（RULE_RE・LOOSE_RE）で行を読む。合わなければ null */
function readShape(line: string, re: RegExp): Shape | null {
  const m = closureBody(line).match(re)
  if (!m) return null
  const loose = re === LOOSE_RE
  const g = (i: number): number | undefined => (m[i] === undefined ? undefined : Number(m[i]))
  const date = (y: number, mo: number, d: number, w: number, month?: number): ShapeDate => ({
    ...(g(y) !== undefined ? { year: g(y)! } : {}),
    month: g(mo) ?? month!,
    day: g(d)!,
    ...(m[w] !== undefined ? { weekday: m[w]! } : {}),
  })
  const start = date(1, 2, 3, 4)
  const endDay = loose ? 8 : 7
  if (m[endDay] === undefined) return { dates: [start], range: false }
  // 「～…まで」は範囲の記号が 2 つ（から・より の後ろだけ まで・迄 を対で 1 つと数える）
  if (loose && m[10] !== undefined && m[5] !== 'から' && m[5] !== 'より') return null
  const end = loose ? date(6, 7, 8, 9, start.month) : date(5, 6, 7, 8, start.month)
  return { dates: [start, end], range: true }
}

/**
 * 運休の注記の年の解決に使う下限の日（今日 − 183 日。先の上限 eventMaxDaysAhead と同じ幅を過去側にも取る）。
 * 年の書かれていない「12月28日（月）～1月3日（日）」が 1/1 に翌年の 12/28 へ外れないようにする（時刻表リンクの行は従来の読み方）。
 * 下限を「今日 − 14 日」のように近くすると、ページに残った過ぎた注記（年なしの「11月20日は運休」）を
 * 翌年の日付と読んで、要確認の warn を毎日出してしまう。過ぎた注記は過去の日付と読んで黙る
 */
function closureEarliest(today: string): string {
  return parseDate(today).subtract(CONFIG.eventMaxDaysAhead, 'day').format('YYYY-MM-DD')
}

/** 運休の注記の日付の年を決める（resolveDates に closureEarliest を渡す） */
function resolveClosureDates(raws: RawDate[], today: string): string[] {
  return resolveDates(raws, today, closureEarliest(today)).dates
}

/**
 * 期間の上限（規則と Gemini の答えで共通）: 実在日、始まり ≦ 終わり、両端を含めて 14 日以内、始まりが今日から 183 日以内。
 * 通れば注記の全日（今日より前の日を含む）
 */
function periodDates(dates: string[], today: string): { dates: string[] } | { reason: string } {
  const invalid = dates.filter((d) => !isRealDate(d))
  if (invalid.length > 0) return { reason: `実在しない日付があります（${invalid.join(', ')}）` }
  const start = dates[0]!
  const end = dates[dates.length - 1]!
  if (isAfter(start, end)) return { reason: `範囲の始まりが終わりより後です（${start}〜${end}）` }
  const days = daysInclusive(start, end)
  if (days > CONFIG.closureMaxDays) {
    return { reason: `運休の日数が ${days} 日あり、自動で運休にする上限（${CONFIG.closureMaxDays} 日）を超えます` }
  }
  if (parseDate(start).isAfter(parseDate(today).add(CONFIG.eventMaxDaysAhead, 'day'), 'day')) {
    return { reason: `今日から ${CONFIG.eventMaxDaysAhead} 日より先の日付です（${start}）` }
  }
  return { dates: eachDate(start, end) }
}

/** 緩い形で読んだ日付（月の省かれた日は前の日付の月。前に月が無ければ読まない）。年は resolveClosureDates で決める */
function looseDates(line: string, today: string): string[] {
  const raws: RawDate[] = []
  for (const m of line.matchAll(looseDateTokenRe())) {
    if (m[4] !== undefined) {
      const prev = raws[raws.length - 1]
      if (prev) raws.push({ month: prev.month, day: Number(m[4]) })
      continue
    }
    raws.push({ ...(m[1] ? { year: Number(m[1]) } : {}), month: Number(m[2]), day: Number(m[3]) })
  }
  if (raws.length === 0) return []
  return resolveClosureDates(raws, today)
}

/** 行の範囲の記号の数。始まりの「から」「より」と終わりの「まで」「迄」は対で 1 つと数える */
function rangeMarkCount(line: string): number {
  const marks = line.match(rangeMarkRe()) ?? []
  const starts = marks.filter((m) => m === 'から' || m === 'より').length
  const ends = marks.filter((m) => m === 'まで' || m === '迄').length
  return marks.length - starts - ends + Math.max(starts, ends)
}

/**
 * 要確認を人の指定で止めるかの判定に使う、今日以降の日。
 * 緩い形で読めた日付。範囲の形（範囲の記号が 1 つで日付がちょうど 2 つ）なら、その間の日もすべて含める
 * （範囲の両端だけが人の指定で埋まった状態では止めない）。読めない日付は数えない
 */
export function coverDatesOf(line: string, today: string): string[] {
  const dates = looseDates(line, today).filter((d) => isRealDate(d))
  let all = dates
  if (dates.length === 2 && rangeMarkCount(line) === 1 && !isAfter(dates[0]!, dates[1]!)) {
    if (daysInclusive(dates[0]!, dates[1]!) <= CONFIG.periodMaxRangeDays) all = eachDate(dates[0]!, dates[1]!)
  }
  return [...new Set(all)].filter((d) => !isBefore(d, today)).sort()
}

/** 行の形だけでの判定の結果（前後の行との関係は judgeClosureLines が見る） */
export type RuleResult =
  /** 読める日付がすべて今日より前（何もしない。警告も出さない） */
  | { kind: 'past' }
  /** 自動で全便運休にする。dates は注記の全日（今日より前の日を含む。張るのは今日以降だけ） */
  | { kind: 'confirmed'; dates: string[] }
  /** Gemini に回す形（日付の書き崩れだけ）。答えを verifyClosureRead で確かめたときだけ張る */
  | { kind: 'readable' }
  /** 自動にしない（要確認） */
  | { kind: 'unconfirmed'; reason: string }

/** 許可する形に合わない行の理由 */
const SHAPE_REASON =
  '決まった書き方（[見出し] 日付 [～ 日付] は運休します）に合いません（見出しは年末年始・お盆・夏季休業などの語だけ）'
/** Gemini に回す行の理由（要確認になったときの文の頭） */
const READABLE_REASON = '日付の書き方が決まった形と少し違います（「日」の抜け・から…まで など）'

/**
 * 行の形で判定する（許可する形の 1 か所）。行は extractLinks.ts の候補（正規化済み・アンカーなし・「運休」と緩い月日を含む）。
 * 規則の形に合い、日付と曜日が確かめられれば confirmed。規則の形に合わず Gemini に回す形に合えば readable。
 * どちらにも合わなければ unconfirmed
 */
export function judgeByRule(line: string, today: string): RuleResult {
  // 過去の注記: 緩い形で読める実在日がすべて今日より前（「日」の抜けた終わりの日も数える）
  const loose = looseDates(line, today).filter((d) => isRealDate(d))
  if (loose.length > 0 && loose.every((d) => isBefore(d, today))) return { kind: 'past' }

  const shape = readShape(line, RULE_RE)
  if (!shape) return readShape(line, LOOSE_RE) ? { kind: 'readable' } : { kind: 'unconfirmed', reason: SHAPE_REASON }
  const unconfirmed = (reason: string): RuleResult => ({ kind: 'unconfirmed', reason })
  // 年: どの日付にも、年か曜日が書いてある（年の無い日付は曜日で年を裏付ける）
  if (shape.dates.some((d) => d.year === undefined && d.weekday === undefined)) {
    return unconfirmed('年が書かれておらず、曜日も書かれていない日付があるため、年が決まりません')
  }
  const resolved = resolveClosureDates(shape.dates, today)
  const invalid = resolved.filter((d) => !isRealDate(d))
  if (invalid.length > 0) return unconfirmed(`実在しない日付があります（${invalid.join(', ')}）`)
  // 書いてある曜日は、すべて実際の曜日と一致する
  for (let i = 0; i < resolved.length; i++) {
    const written = shape.dates[i]!.weekday
    if (written !== undefined && written !== weekdayChar(resolved[i]!)) {
      return unconfirmed(`曜日が合わない日付があります（${resolved[i]} は${weekdayChar(resolved[i]!)}曜日ですが、掲示は「${written}」）`)
    }
  }
  const period = periodDates(resolved, today)
  if ('reason' in period) return unconfirmed(period.reason)
  if (isBefore(period.dates[period.dates.length - 1]!, today)) return { kind: 'past' }
  return { kind: 'confirmed', dates: period.dates }
}

// ---------------------------------------------------------------------------
// Gemini に回す形の行を Gemini で読む（FR-2 の 7【v1.33】の追補）
// ---------------------------------------------------------------------------

/** 行の曜日の括弧ごとの曜日の字（Gemini に回す形の括弧）。行に書かれた順 */
function parenWeekdays(line: string): string[] {
  return [...closureBody(line).matchAll(new RegExp(LOOSE_WEEKDAY, 'g'))].map((m) => m[1]!)
}

/** 控えのキー（正規化した行の SHA-256） */
export function closureLineKey(line: string): string {
  return createHash('sha256').update(line).digest('hex')
}

/** 控え 1 件の形（Gemini の応答の形 ＋ 行と読んだ時刻） */
const stateClosureReadSchema = closureReadSchema.extend({ line: z.string(), read_at: z.string() })

/**
 * 控え（state.closure_reads）のうち形の正しいものだけを返す。手で壊した・形の違う控え（periods が null など）で
 * 判定が例外になり実行全体が止まらないよう、使う前に確かめる。合わない控えは使わず、捨てて読み直す（dropped はそのキー）
 */
export function usableClosureReads(cache: unknown): { reads: Record<string, StateClosureRead>; dropped: string[] } {
  const reads: Record<string, StateClosureRead> = {}
  const dropped: string[] = []
  if (cache === undefined || cache === null) return { reads, dropped }
  if (typeof cache !== 'object' || Array.isArray(cache)) return { reads, dropped: ['(closure_reads)'] }
  for (const [key, value] of Object.entries(cache)) {
    // 書き出す state の形を変えないよう、通った控えは元の値のまま使う
    if (stateClosureReadSchema.safeParse(value).success) reads[key] = value as StateClosureRead
    else dropped.push(key)
  }
  return { reads, dropped }
}

/** 期間 1 件の日付（1 日だけなら 1 つ、範囲なら始まりと終わりの 2 つ） */
function periodEnds(period: ClosureRead['periods'][number]): { year: number; month: number; day: number; weekday: string }[] {
  const start = { year: period.start_year, month: period.start_month, day: period.start_day, weekday: period.start_weekday }
  const end = { year: period.end_year, month: period.end_month, day: period.end_day, weekday: period.end_weekday }
  const single = start.year === end.year && start.month === end.month && start.day === end.day
  return single ? [start] : [start, end]
}

/**
 * 行に書かれた数字の列と、答えの日付の数字の列が、過不足なく順に一致するか。
 * 答えの日付ごとに「年（書かれた場合）・月・日」。月は前の日付と同じなら省いてよい（「8月13日～15日」）が、
 * 書いてあってもよい（「8月13日～8月15日」）。年は 0 なら行に書かれていないので並べない
 */
function numbersMatch(lineNumbers: number[], dates: { year: number; month: number; day: number }[]): boolean {
  const tokens: { value: number; optional: boolean }[] = []
  dates.forEach((date, i) => {
    if (date.year !== 0) tokens.push({ value: date.year, optional: false })
    tokens.push({ value: date.month, optional: i > 0 && dates[i - 1]!.month === date.month })
    tokens.push({ value: date.day, optional: false })
  })
  const match = (t: number, n: number): boolean => {
    if (t === tokens.length) return n === lineNumbers.length
    const token = tokens[t]!
    if (n < lineNumbers.length && lineNumbers[n] === token.value && match(t + 1, n + 1)) return true
    return token.optional && match(t + 1, n)
  }
  return match(0, 0)
}

/** verifyClosureRead の結果 */
export type ClosureCheck = { ok: true; dates: string[] } | { ok: false; reason: string }

/**
 * Gemini の答えを、行に書かれた数字と曜日で確かめる。控えから使うときも毎回かける。
 * すべて満たしたときだけ、張る日（注記の全日。今日より前の日を含む）を返す。
 *   - 行が Gemini に回す形（LOOSE_RE）である
 *   - kind が all_day で、期間がちょうど 1 件。行に範囲の記号があれば始まり ≠ 終わり、無ければ 1 日だけ
 *   - 答えの年（書かれた場合）・月・日の数字の列が、行の数字と過不足なく順に一致する（作り話・取りこぼしを落とす）
 *   - 行の曜日の括弧の数が答えの日付の数と同じで、順に、答えの曜日・括弧の曜日・実際の曜日が一致する
 *   - 規則と同じ上限（実在日・始まり ≦ 終わり・14 日・今日から 183 日以内）
 */
export function verifyClosureRead(line: string, read: ClosureRead, today: string): ClosureCheck {
  const fail = (reason: string): ClosureCheck => ({ ok: false, reason })
  const shape = readShape(line, LOOSE_RE)
  if (!shape) return fail('Gemini に回す書き方の行ではありません')
  if (read.kind === 'unstable') return fail('Gemini で 3 回読んでも結果が一致しませんでした')
  if (read.kind !== 'all_day') return fail(`Gemini は全便の運休と読みませんでした（${read.kind}）`)
  if (read.periods.length !== 1) return fail(`期間の数が ${read.periods.length} 件です（1 件だけを受け付けます）`)

  const ends = periodEnds(read.periods[0]!)
  if (shape.range && ends.length !== 2) return fail('行に範囲の記号があるのに、範囲として読んでいません')
  if (!shape.range && ends.length !== 1) return fail('行に範囲の記号が無いのに、範囲として読んでいます')
  const lineNumbers = (line.match(/\d+/g) ?? []).map(Number)
  if (!numbersMatch(lineNumbers, ends)) return fail('答えの日付の数字が、行に書かれた数字と一致しません')
  const resolved = resolveClosureDates(
    ends.map((d) => ({ ...(d.year !== 0 ? { year: d.year } : {}), month: d.month, day: d.day })),
    today,
  )
  const invalid = resolved.filter((d) => !isRealDate(d))
  if (invalid.length > 0) return fail(`実在しない日付があります（${invalid.join(', ')}）`)
  const weekdays = parenWeekdays(line)
  if (weekdays.length !== ends.length) return fail('行の曜日の数と、答えの日付の数が一致しません')
  for (let i = 0; i < ends.length; i++) {
    const actual = weekdayChar(resolved[i]!)
    if (ends[i]!.weekday !== weekdays[i] || weekdays[i] !== actual) {
      return fail(`曜日が一致しません（${resolved[i]} は${actual}曜日。掲示「${weekdays[i]}」・答え「${ends[i]!.weekday}」）`)
    }
  }
  const period = periodDates(resolved, today)
  return 'reason' in period ? fail(period.reason) : { ok: true, dates: period.dates }
}

/** どう読んで決めたか（通知メールの表の「読み方」） */
export type ClosureVia = 'rule' | 'gemini_match' | 'gemini_majority' | 'gemini_cached'

/** 通知メールの表の「読み方」 */
export const CLOSURE_VIA_LABEL: Record<ClosureVia, string> = {
  rule: '規則',
  gemini_match: 'Gemini・一致',
  gemini_majority: 'Gemini・多数決',
  gemini_cached: 'Gemini・前回の読み取り',
}

/** この実行で Gemini で読んだ結果（readClosureLines） */
export interface ClosureReadResults {
  /** 読み取りが済んだ行（キー → 控えに残す内容。3 回とも一致しなかったものは kind が "unstable"）と、多数決だったか */
  fresh: Map<string, { record: StateClosureRead; majority: boolean }>
  /** 呼び出しに失敗した・見送った行（キー → 理由）。控えには残さず、翌日に読み直す */
  failures: Map<string, string>
}

/** 前後の行との関係ごとの、要確認の理由 */
const CONTEXT_REASONS: Record<ClosureContext, string> = {
  struck: '行に取り消し線があります（訂正・取り消しの可能性があります）',
  afterStruck: '直前の行に取り消し線があります（訂正の可能性があります）',
  continuation: '直前の行が範囲の記号か列挙の区切りで終わるため、前の行から続く注記の可能性があります',
  arrowClosure: '運休の行が続き、後ろの行が「→」で始まります（訂正の可能性があります）',
  arrowChange: '次の行が「→」で始まり、変更・訂正・取り消しなどを表す語があります（訂正の可能性があります）',
  precedingNote: '直前の行に別の文があります（見出し・但し書きの可能性があります）',
  followingNote: '次の行に別の文があります（但し書き・補足の可能性があります）',
}

/** 運休の注記 1 行の判定（過去の注記は含めない） */
export interface ClosureNote {
  /** ページの文（正規化しただけのもの。メール・警告にそのまま出す） */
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

/**
 * Gemini で読む必要がある行（Gemini に回す形で、前後の行との関係が無く、使える控えが無い。過ぎた注記は除く）。
 * index.ts がイベントの画像の後・学年暦の前に読む（AC-5 の読み取り対象の数には入れない。ocr.ts の ocrClientDecision）
 */
export function closureReadTargets(candidates: ClosureCandidate[], cache: unknown, today: string): string[] {
  const { reads } = usableClosureReads(cache)
  return candidates
    .filter(({ line, context }) => !context && judgeByRule(line, today).kind === 'readable' && reads[closureLineKey(line)]?.line !== line)
    .map(({ line }) => line)
}

/**
 * 運休の注記の候補を判定する（過ぎた注記は落とす）。前後の行との関係があれば要確認。
 * 規則で確定すればそれを使う。Gemini に回す形の行は、控えか今回の読み取りの答えを verifyClosureRead で確かめ、
 * 通ったときだけ確定にする。それ以外はすべて要確認
 */
export function judgeClosureLines(
  candidates: ClosureCandidate[],
  today: string,
  reads: { cache?: unknown; results?: ClosureReadResults } = {},
): ClosureNote[] {
  const notes: ClosureNote[] = []
  const cache = usableClosureReads(reads.cache).reads
  for (const { line, context } of candidates) {
    const rule = judgeByRule(line, today)
    if (rule.kind === 'past') continue
    const coverDates = coverDatesOf(line, today)
    const unconfirmed = (reason: string): ClosureNote => ({ line, status: 'unconfirmed', dates: [], reason, coverDates })
    if (context) {
      notes.push(unconfirmed(CONTEXT_REASONS[context]))
      continue
    }
    if (rule.kind === 'confirmed') {
      notes.push({ line, status: 'confirmed', dates: rule.dates, via: 'rule', coverDates })
      continue
    }
    if (rule.kind === 'unconfirmed') {
      notes.push(unconfirmed(rule.reason))
      continue
    }

    const key = closureLineKey(line)
    const cached = cache[key]
    const fresh = reads.results?.fresh.get(key)
    const record = fresh?.record ?? (cached?.line === line ? cached : undefined)
    if (!record) {
      const failure = reads.results?.failures.get(key)
      notes.push(
        unconfirmed(`${READABLE_REASON}。Gemini で読めませんでした（${failure ?? '読み取りを行っていません'}）。翌日の実行で読み直します`),
      )
      continue
    }
    const checked = verifyClosureRead(line, record, today)
    if (!checked.ok) {
      notes.push(unconfirmed(`${READABLE_REASON}。Gemini の読み取りを、行の数字と曜日で確かめられませんでした（${checked.reason}）`))
      continue
    }
    if (checked.dates.every((date) => isBefore(date, today))) continue // 読めた注記の全日が過ぎた
    const via: ClosureVia = fresh ? (fresh.majority ? 'gemini_majority' : 'gemini_match') : 'gemini_cached'
    notes.push({ line, status: 'confirmed', dates: checked.dates, via, coverDates })
  }
  return notes
}

/** readClosureLines に渡す読み取りの口（OcrClient。テストではモックに差し替える） */
export type ClosureReader = Pick<OcrClient, 'readClosureNote'>

/**
 * 運休の注記の行を Gemini で読む（index.ts から呼ぶ）。呼び出しがどう失敗しても例外を外へ出さず、
 * その行を failures に入れる（要確認になり、翌日に読み直す）。reader が null（SKIP_OCR・鍵なし）なら呼ばない。
 * 締切・呼び出し上限に達した後の行は、時刻表の画像と同じ理由（skipReason。index.ts は ocr.ts の ocrSkipReason を渡す）で見送る
 */
export async function readClosureLines(
  lines: string[],
  reader: ClosureReader | null,
  options: { noReaderReason: string; skipReason: () => string | null; runAt: string; log?: (message: string) => void },
): Promise<ClosureReadResults> {
  const results: ClosureReadResults = { fresh: new Map(), failures: new Map() }
  for (const line of lines) {
    const key = closureLineKey(line)
    if (!reader) {
      results.failures.set(key, options.noReaderReason)
      continue
    }
    const skip = options.skipReason()
    if (skip) {
      results.failures.set(key, skip)
      options.log?.(`見送り（${skip}）: ${line}`)
      continue
    }
    let outcome: ClosureOcrOutcome
    try {
      outcome = await reader.readClosureNote(line)
    } catch (e) {
      results.failures.set(key, `Gemini の呼び出しに失敗しました: ${(e as Error).message}`)
      options.log?.(`失敗: ${line}`)
      continue
    }
    if (outcome.ok && outcome.read) {
      results.fresh.set(key, { record: { line, ...outcome.read, read_at: options.runAt }, majority: outcome.majority })
      options.log?.(`読み取り（${outcome.attempts}回読み${outcome.majority ? '・多数決採用' : '・一致'}）: ${line}`)
    } else if (outcome.unstable) {
      results.fresh.set(key, { record: { line, kind: 'unstable', periods: [], read_at: options.runAt }, majority: false })
      options.log?.(`3 回とも不一致: ${line}`)
    } else {
      results.failures.set(key, outcome.reason ?? 'Gemini の読み取りに失敗しました')
      options.log?.(`失敗: ${line}`)
    }
  }
  return results
}

/**
 * 控えの更新（rejected_images と同じ寿命）。今回の候補の行に無い控えと形の合わない控えは捨て、今回読めた分を足す。
 * ページからリンクを 1 件も抽出できなかった回は extractLinks が例外を投げて実行が止まるので、ここには来ない
 */
export function nextClosureReads(
  prev: unknown,
  lines: string[],
  results: ClosureReadResults | undefined,
): Record<string, StateClosureRead> | undefined {
  const present = new Set(lines.map(closureLineKey))
  const next: Record<string, StateClosureRead> = {}
  for (const [key, record] of Object.entries(usableClosureReads(prev).reads)) {
    if (present.has(key)) next[key] = record
  }
  for (const [key, { record }] of results?.fresh ?? []) next[key] = record
  const keys = Object.keys(next).sort()
  if (keys.length === 0) return undefined
  return Object.fromEntries(keys.map((key) => [key, next[key]!]))
}
