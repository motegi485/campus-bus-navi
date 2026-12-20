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

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { CONFIG } from './config.js'
import {
  CLOSURE_CONTEXT_TAGS,
  ENUMERATION_SEPARATOR_SOURCE,
  findDateMatches,
  looseDateTokenRe,
  RANGE_MARK_AT_END_RE,
  RANGE_MARK_AT_START_RE,
  rangeMarkInGapRe,
  rangeMarkRe,
  resolveDates,
  TILDE_RE,
  WEEKDAY_PAREN_RE,
  weekdayInParen,
  type RawDate,
  type RawDateMatch,
} from './extractLinks.js'
import { closureReadSchema, type ClosureOcrOutcome, type OcrClient } from './ocr.js'
import { dayOfWeek, daysInclusive, eachDate, isAfter, isBefore, isRealDate, parseDate } from './time.js'
import type { ClosureRead, StateClosureRead } from './types.js'

/** 曜日番号（0=日 … 6=土）→ 字 */
const WEEKDAY_CHARS = ['日', '月', '火', '水', '木', '金', '土'] as const

/** その日の曜日の字 */
export function weekdayChar(date: string): string {
  return WEEKDAY_CHARS[dayOfWeek(date)]!
}

/** 行頭の記号（見出し・補足・注記）。除いてから形と除外語を見る（お盆の実例は行頭が「→」） */
const LEADING_MARK_RE = /^[●○◆◇■□→⇒※\s]+/
/** 文の形を見るときに除く区切り（読点・句点・中黒・空白） */
const SEPARATOR_RE = /[、。,.・\s]/g
/** 見出し（最初の日付より前）の文字数の上限。数字と範囲の記号は含めない */
const HEADING_MAX_CHARS = 15
/** 列挙の日付の間に許す区切り（読点・中黒・と・や・及び・空白）だけ */
const ENUMERATION_GAP_RE = new RegExp(`^(?:${ENUMERATION_SEPARATOR_SOURCE}|\\s)*$`)
/** 範囲の 2 つの日付の間に許すもの（波ダッシュ 1 つだけ。から・まで・ダッシュ類は規則では読まず Gemini に回す） */
const RANGE_GAP_RE = new RegExp(`^\\s*${TILDE_RE.source}\\s*$`)

/**
 * 日付と日付の間の文字の種類（規則の C4 と、Gemini に回すかの判定で共通）。
 *   separator: 区切りだけ / tilde: 波ダッシュ 1 つだけ / range: 区切りと範囲の記号（から・ダッシュ類など）だけ /
 *   other: それ以外の文字がある（「12月26日（土）は授業日、12月28日（月）～…」。運休でない日が同じ行にある可能性）
 */
function gapKind(gap: string): 'separator' | 'tilde' | 'range' | 'other' {
  if (ENUMERATION_GAP_RE.test(gap)) return 'separator'
  if (RANGE_GAP_RE.test(gap)) return 'tilde'
  return ENUMERATION_GAP_RE.test(gap.replace(rangeMarkInGapRe(), '')) ? 'range' : 'other'
}

/** 前後の行から付いた印（extractLinks.ts の CLOSURE_CONTEXT_TAGS）ごとの、要確認の理由 */
const CONTEXT_TAG_REASONS: Record<keyof typeof CLOSURE_CONTEXT_TAGS, string> = {
  struck: '行に取り消し線があります（訂正・取り消しの可能性があります）',
  afterStruck: '直前の行に取り消し線があります（訂正の可能性があります）',
  correction: '運休の行の次に「→」で始まる運休の行があります（訂正の可能性があります）',
  enumeration: '直前の行が列挙の区切り（、・と・及び など）で終わるため、前の行から続く列挙の可能性があります',
}
/** 最後の日付の後ろに許す述語（区切りを除いて見る）。（は）（全便・臨時）運休（します 等） */
const PREDICATE_RE = /^(?:は)?(?:全便|臨時){0,2}運休(?:します|です|となります|いたします)?$/
/** 列挙で自動にする日付の数の上限（C4） */
const ENUMERATION_MAX_DATES = 10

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
function resolveClosureDates(raws: RawDate[], today: string): { dates: string[]; yearGuessed: boolean } {
  return resolveDates(raws, today, closureEarliest(today))
}

/** 緩い形の日付の字句の数（月の無い日も 1 つと数える） */
function looseTokenCount(line: string): number {
  return (line.match(looseDateTokenRe()) ?? []).length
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
  return resolveClosureDates(raws, today).dates
}

/** 行の範囲の記号の数。始まりの「から」「より」と終わりの「まで」「迄」は対で 1 つと数える */
function rangeMarkCount(line: string): number {
  const marks = line.match(rangeMarkRe()) ?? []
  const starts = marks.filter((m) => m === 'から' || m === 'より').length
  const ends = marks.filter((m) => m === 'まで' || m === '迄').length
  return marks.length - starts - ends + Math.max(starts, ends)
}

/** 行に書かれた「運休」の数 */
function closureWordCount(line: string): number {
  return line.split(CONFIG.closureKeyword).length - 1
}

/**
 * 要確認を人の指定で止めるかの判定に使う、今日以降の日。
 * 緩い形で読めた日付。日付がちょうど 2 つで範囲の記号があれば、その間の日もすべて含める
 * （範囲の両端だけが人の指定で埋まった状態では止めない）。読めない日付は数えない
 */
export function coverDatesOf(line: string, today: string): string[] {
  const dates = looseDates(line, today).filter((d) => isRealDate(d))
  let all = dates
  if (dates.length === 2 && rangeMarkCount(line) > 0 && !isAfter(dates[0]!, dates[1]!)) {
    if (daysInclusive(dates[0]!, dates[1]!) <= CONFIG.periodMaxRangeDays) all = eachDate(dates[0]!, dates[1]!)
  }
  return [...new Set(all)].filter((d) => !isBefore(d, today)).sort()
}

/**
 * 書き方の形（C2・C4）。見出しは最初の日付より前だけ（数字・範囲の記号なし、15 文字以内）。
 * 日付の間は、区切りだけ（列挙）か波ダッシュ 1 つ（2 つの日付の範囲）。最後の日付の後ろは述語だけ。
 * 合わなければ理由を返す（書き方の崩れ。Gemini に回す候補）
 */
function arrangementOf(body: string, matches: RawDateMatch[]): { kind: 'single' | 'range' | 'enumeration' } | { reason: string } {
  const shapeNg = { reason: '決まった書き方（日付＋「は運休します」など）に合いません' }
  if (matches.length === 0) return shapeNg
  const heading = body.slice(0, matches[0]!.index).replace(SEPARATOR_RE, '')
  if (heading.length > HEADING_MAX_CHARS || /\d/.test(heading) || rangeMarkRe().test(heading)) return shapeNg
  const last = matches[matches.length - 1]!
  if (!PREDICATE_RE.test(body.slice(last.index + last.length).replace(SEPARATOR_RE, ''))) return shapeNg
  const gaps = matches.slice(1).map((m, i) => body.slice(matches[i]!.index + matches[i]!.length, m.index))
  if (gaps.length === 0) return { kind: 'single' }
  if (gaps.length === 1 && gapKind(gaps[0]!) === 'tilde') return { kind: 'range' }
  if (matches.length <= ENUMERATION_MAX_DATES && gaps.every((gap) => gapKind(gap) === 'separator')) return { kind: 'enumeration' }
  return { reason: '日付の並びが決まった形（1 日・波ダッシュの範囲・区切りだけの列挙）に合いません' }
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
  // 行頭の記号を除いた文。除外語・形はこれで見る
  const body = line.replace(LEADING_MARK_RE, '')

  // 前後の行から付いた印（取り消し線・訂正の矢印・前の行から続く列挙。extractLinks.ts が付ける）
  const tagged = (Object.keys(CLOSURE_CONTEXT_TAGS) as (keyof typeof CLOSURE_CONTEXT_TAGS)[]).find((k) =>
    body.startsWith(CLOSURE_CONTEXT_TAGS[k]),
  )
  if (tagged) return unconfirmed(CONTEXT_TAG_REASONS[tagged])
  // C1: 「運休」がちょうど 1 回
  if (closureWordCount(body) !== 1) return unconfirmed('「運休」が 2 回以上書かれています')
  // C3: 一部の便・条件・時刻・予定・取消・否定・訂正・ほかの運行を表す語
  const excluded = body.replace(/全便/g, '').match(CONFIG.closureExcludePattern)
  if (excluded) return unconfirmed(`一部の便・条件・時刻・予定を表す語（${excluded[0]}）があります`)
  // 範囲の記号で始まる・終わる（「1月3日（日）は運休」の前の行が「※12月28日（月）～」。extractLinks.ts が記号を付けて渡す）
  if (RANGE_MARK_AT_START_RE.test(body) || RANGE_MARK_AT_END_RE.test(body)) {
    return unconfirmed('行が範囲の記号で始まる・終わるため、前の行から続く範囲の可能性があります')
  }
  // 「運休」の後ろに別の日付・数字が続く（「…は運休します。1月4日から…」）。運休でない日が同じ行にある
  if (/\d/.test(body.slice(body.indexOf(CONFIG.closureKeyword)))) {
    return unconfirmed('「運休」の後ろに別の日付・数字があります（運休でない日が同じ行に書かれている可能性）')
  }

  const matches = findDateMatches(body)
  const { dates: resolved, yearGuessed } = resolveClosureDates(matches, today)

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

  // C2・C4: 書き方の形（見出し・日付の並び・述語）。外れたら書き方の崩れ（irregular）
  const arrangement = arrangementOf(body, matches)
  if ('reason' in arrangement) return unconfirmed(arrangement.reason, true)
  const isRange = arrangement.kind === 'range'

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

// ---------------------------------------------------------------------------
// 規則で読めない行を Gemini で読む（FR-2 の 7【v1.33】の追補）
// ---------------------------------------------------------------------------

/** 行の曜日の括弧ごとの曜日の字（「（祝）」だけの括弧は undefined）。行に書かれた順 */
function parenWeekdays(line: string): (string | undefined)[] {
  return (line.match(WEEKDAY_PAREN_RE) ?? []).map((paren) => weekdayInParen(paren))
}

/**
 * Gemini に回す行か。規則で外れた理由が文の形（C2）か日付の並び（C4）だけで（irregular）、
 * 緩い形の日付の字句（月の無い日を含む）の数と、曜日の字のある括弧の数が同じ（1 つ以上）。
 * 曜日の書かれていない日付がある行は、答えを曜日で裏付けられないので回さず、要確認のメールにする（2026-12-20 ユーザー決定）。
 * 範囲の記号があるのに日付が 1 つだけの行（「12月28日（月）から運休」）は、閉じた範囲として裏付けられない（G2・G3 で必ず落ちる）ので回さない。
 * 日付と日付の間に、区切り・範囲の記号・曜日の括弧以外の文字がある行（「12月26日（土）は授業日、12月28日（月）～…」）も回さない
 * （G2 は行の数字をすべて使う答えしか通さないので、運休でない日まで運休とした誤答だけが通る）
 */
function isReadableLine(line: string, rule: RuleResult): boolean {
  if (rule.kind !== 'unconfirmed' || !rule.irregular) return false
  const weekdays = parenWeekdays(line)
  const tokens = looseTokenCount(line)
  if (tokens < 2 && rangeMarkCount(line) > 0) return false
  // 緩い形の日付の字句の間（「28日」の「日」と曜日の括弧は除いて見る）
  const found = [...line.matchAll(looseDateTokenRe())]
  const gaps = found.slice(1).map((m, i) => line.slice(found[i]!.index + found[i]![0].length, m.index))
  if (gaps.some((gap) => gapKind(gap.replace(/^\s*日/, '').replace(WEEKDAY_PAREN_RE, '')) === 'other')) return false
  return tokens > 0 && weekdays.length === tokens && weekdays.every((w) => w !== undefined)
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
 * 行に書かれた数字の列と、答えの日付の数字の列が、過不足なく順に一致するか（G2）。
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
 * Gemini の答えを、行に書かれた数字と曜日で確かめる（G1〜G5）。控えから使うときも毎回かける。
 * すべて満たしたときだけ、張る日（注記の全日。今日より前の日を含む）を返す。
 *   G1: kind が all_day で、期間が 1〜10 件
 *   G2: 答えの年（書かれた場合）・月・日の数字の列が、行の数字と過不足なく順に一致する（作り話・取りこぼしを落とす）
 *   G3: 範囲として答えたのは、行に範囲の記号（波ダッシュ・ダッシュ類・から・より・まで）があるときだけ。
 *       あるのに範囲が無いのも落とす。範囲の数は記号の数まで
 *   G4: 行の曜日の括弧の数が答えの日付の数と同じで、順に、答えの曜日・括弧の曜日・実際の曜日が一致する
 *   G5: 実在日・始まり ≦ 終わり・日数の上限（14 日）・今日から 183 日以内（年は書かれていなければ resolveClosureDates で決め、G4 の曜日で裏付ける）
 */
export function verifyClosureRead(line: string, read: ClosureRead, today: string): ClosureCheck {
  const fail = (reason: string): ClosureCheck => ({ ok: false, reason })
  if (read.kind === 'unstable') return fail('Gemini で 3 回読んでも結果が一致しませんでした')
  if (read.kind !== 'all_day') return fail(`Gemini は全便の運休と読みませんでした（${read.kind}）`)
  if (read.periods.length === 0 || read.periods.length > 10) return fail(`期間の数が ${read.periods.length} 件です`)

  const ends = read.periods.map(periodEnds)
  const flat = ends.flat()
  // G2
  const lineNumbers = (line.match(/\d+/g) ?? []).map(Number)
  if (!numbersMatch(lineNumbers, flat)) return fail('答えの日付の数字が、行に書かれた数字と一致しません')
  // G3（範囲の記号は規則と同じ定義。extractLinks.ts の rangeMarkRe）
  const markers = rangeMarkCount(line)
  const ranges = ends.filter((e) => e.length === 2).length
  if (markers === 0 && ranges > 0) return fail('行に範囲を表す記号が無いのに、範囲として読んでいます')
  if (markers > 0 && ranges === 0) return fail('行に範囲を表す記号があるのに、範囲として読んでいません')
  if (ranges > markers) return fail('範囲の数が、行の範囲を表す記号の数より多いです')
  // G5（年の解決と実在日）
  const resolved = resolveClosureDates(
    flat.map((d) => ({ ...(d.year !== 0 ? { year: d.year } : {}), month: d.month, day: d.day })),
    today,
  ).dates
  const invalid = resolved.filter((d) => !isRealDate(d))
  if (invalid.length > 0) return fail(`実在しない日付があります（${invalid.join(', ')}）`)
  // G4
  const weekdays = parenWeekdays(line)
  if (weekdays.length !== flat.length) return fail('行の曜日の数と、答えの日付の数が一致しません')
  for (let i = 0; i < flat.length; i++) {
    const actual = weekdayChar(resolved[i]!)
    if (flat[i]!.weekday !== weekdays[i] || weekdays[i] !== actual) {
      return fail(`曜日が一致しません（${resolved[i]} は${actual}曜日。掲示「${weekdays[i] ?? ''}」・答え「${flat[i]!.weekday}」）`)
    }
  }
  // G5（向き・日数・距離）
  const dates = new Set<string>()
  let cursor = 0
  for (const e of ends) {
    const start = resolved[cursor]!
    const end = resolved[cursor + e.length - 1]!
    cursor += e.length
    if (isAfter(start, end)) return fail(`範囲の始まりが終わりより後です（${start}〜${end}）`)
    if (daysInclusive(start, end) > CONFIG.closureMaxDays) {
      return fail(`運休の日数が自動で運休にする上限（${CONFIG.closureMaxDays} 日）を超えます`)
    }
    for (const date of eachDate(start, end)) dates.add(date)
  }
  if (dates.size > CONFIG.closureMaxDays) {
    return fail(`運休の日数が ${dates.size} 日あり、自動で運休にする上限（${CONFIG.closureMaxDays} 日）を超えます`)
  }
  const all = [...dates].sort()
  const limit = parseDate(today).add(CONFIG.eventMaxDaysAhead, 'day')
  if (parseDate(all[0]!).isAfter(limit, 'day')) return fail(`今日から ${CONFIG.eventMaxDaysAhead} 日より先の日付です（${all[0]}）`)
  return { ok: true, dates: all }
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

/**
 * Gemini で読む必要がある行（Gemini に回す書き方で、使える控えが無い。過ぎた注記は除く）。
 * index.ts がイベントの画像の後・学年暦の前に読む（AC-5 の読み取り対象の数には入れない。ocr.ts の ocrClientDecision）
 */
export function closureReadTargets(lines: string[], cache: unknown, today: string): string[] {
  const { reads } = usableClosureReads(cache)
  return lines.filter((line) => {
    if (!isReadableLine(line, judgeByRule(line, today))) return false
    return reads[closureLineKey(line)]?.line !== line
  })
}

/**
 * 運休の注記の候補の行を判定する（過ぎた注記は落とす）。
 * 規則で確定すればそれを使う。Gemini に回す行は、控えか今回の読み取りの答えを verifyClosureRead で確かめ、
 * 通ったときだけ確定にする。読めなかった・確かめられなかった行は要確認
 */
export function judgeClosureLines(
  lines: string[],
  today: string,
  reads: { cache?: unknown; results?: ClosureReadResults } = {},
): ClosureNote[] {
  const notes: ClosureNote[] = []
  const cache = usableClosureReads(reads.cache).reads
  for (const line of lines) {
    const rule = judgeByRule(line, today)
    if (rule.kind === 'past') continue
    const coverDates = coverDatesOf(line, today)
    if (rule.kind === 'confirmed') {
      notes.push({ line, status: 'confirmed', dates: rule.dates, via: 'rule', coverDates })
      continue
    }
    const unconfirmed = (reason: string): ClosureNote => ({ line, status: 'unconfirmed', dates: [], reason, coverDates })
    if (!isReadableLine(line, rule)) {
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
        unconfirmed(
          `${rule.reason}。Gemini で読めませんでした（${failure ?? '読み取りを行っていません'}）。翌日の実行で読み直します`,
        ),
      )
      continue
    }
    const checked = verifyClosureRead(line, record, today)
    if (!checked.ok) {
      notes.push(unconfirmed(`${rule.reason}。Gemini の読み取りを、行の数字と曜日で確かめられませんでした（${checked.reason}）`))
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
