/**
 * FR-2 の 7【v1.33】: 掲載ページの「運休」の注記（リンクの無い行）から、全便運休（timetable_closed）にする日を決める。
 *
 * 2026-12 の年末年始の運休は、リンクの無い「※年末年始 2026年12月28日（月）～2027年1月3（日）は運休します。」
 * という注記だけで告知され、Bot はこれを読まずに通常の時刻を出した（監査の F201）。
 *
 * 誤って全便運休にする害（授業日に「本日の運行はありません」）が最も重いので、許可する形にぴったり合う行だけを
 * 自動にし、それ以外はすべて要確認（warn）でメールに載せる（2026-12-21 ユーザー決定）。行はコードだけで読む
 * （Gemini は使わない。2026-12-21 ユーザー決定）。判定は judgeByRule の 1 か所で、形は FORM_RE の 1 つ:
 *   [見出し] 日付 [範囲の記号 日付] [は] [全便][臨時]運休 [します|です|となります|いたします] [。]
 * 日付の字句が決まった形（YYYY年M月D日（曜））から崩れた行（「日」の抜け・「/」・波ダッシュ以外の範囲の記号）は、
 * どの日付にも曜日を求め、書かれた曜日と実際の曜日の一致で日付と年を裏付ける。
 * 前後の行との関係（取り消し線・訂正の矢印など。extractLinks.ts が候補の context に持たせる）があれば、形が合っても要確認。
 * 運休の日付は state に持たず、毎回ページの行から求め直す（取り込めなかったイベントの日と同じ考え方）。
 * ここは純関数だけを置く（extractLinks.ts は候補を集めるだけ、plan.ts が入れる先と警告を決める）。
 */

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
import { dayOfWeek, daysInclusive, eachDate, isAfter, isBefore, isRealDate, parseDate } from './time.js'
import type { ClosureCandidate, ClosureContext } from './types.js'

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
/** 曜日の括弧（曜日の字 1 つ。「（月・祝）」も許す）。グループ: 曜日の字、「・祝」 */
const WEEKDAY = '[（(]([日月火水木金土])(・祝)?[）)]'
/** 始まりの日付。グループ: 年、年の区切り、月、月の区切り、日、「日」の字、曜日の字、「・祝」 */
const START_DATE = `(?:(\\d{4})([年/]))?(\\d{1,2})([月/])(\\d{1,2})(日)?(?:${WEEKDAY})?`
/** 終わりの日付（年・月を省いてよい。月を省けば始まりの月）。グループの並びは START_DATE と同じ */
const END_DATE = `(?:(?:(\\d{4})([年/]))?(\\d{1,2})([月/]))?(\\d{1,2})(日)?(?:${WEEKDAY})?`
/** 範囲の記号（波ダッシュの仲間・ダッシュ類・乃至・から・より） */
const RANGE_MARK = `[${RANGE_TILDE_CHARS}${RANGE_DASH_CHARS}]|乃至|から|より`
/** 決まった形の範囲の記号（波ダッシュ ～ 〜 ~）。これ以外は崩れた字句 */
const STRICT_RANGE_MARKS = new Set(['～', '〜', '~'])

/**
 * 許可する形（1 つだけ）。日付は 1 つか、範囲の記号 1 つでつないだ 2 つ（期間）。列挙は自動にしない。
 * グループ: 1〜8 始まりの日付、9 範囲の記号、10〜17 終わりの日付、18 まで・迄（から・より の後ろだけ。readShape が見る）
 */
const FORM_RE = new RegExp(`^${HEADING}${START_DATE}(?:(${RANGE_MARK})${END_DATE}(まで|迄)?)?${PREDICATE}$`)

/** 行から読んだ日付 1 つ（月の省かれた終わりの日は、始まりの月を入れてある） */
interface ShapeDate extends RawDate {
  weekday?: string
}
/**
 * 許可する形で読んだ行。range は日付が 2 つ（範囲の記号でつないだ期間）。
 * loose は日付の字句が決まった形から崩れている（「日」の抜け・「/」・「（月・祝）」・波ダッシュ以外の範囲の記号）
 */
interface Shape {
  dates: ShapeDate[]
  range: boolean
  loose: boolean
}

/** FORM_RE で行を読む。合わなければ null（「～…まで」のように範囲の記号が 2 つの行も null） */
function readShape(line: string): Shape | null {
  const m = closureBody(line).match(FORM_RE)
  if (!m) return null
  const num = (i: number): number | undefined => (m[i] === undefined ? undefined : Number(m[i]))
  /** base から始まる日付 1 つ（START_DATE・END_DATE のグループの並び）。loose はその日付の字句が崩れているか */
  const read = (base: number, month?: number): { date: ShapeDate; loose: boolean } => ({
    date: {
      ...(num(base) !== undefined ? { year: num(base)! } : {}),
      month: num(base + 2) ?? month!,
      day: num(base + 4)!,
      ...(m[base + 6] !== undefined ? { weekday: m[base + 6]! } : {}),
    },
    loose: m[base + 1] === '/' || m[base + 3] === '/' || m[base + 5] === undefined || m[base + 7] !== undefined,
  })
  const start = read(1)
  const mark = m[9]
  if (mark === undefined) return { dates: [start.date], range: false, loose: start.loose }
  // まで・迄 は から・より と対で 1 つの範囲の記号（「～…まで」は記号が 2 つなので形に合わない）
  if (m[18] !== undefined && mark !== 'から' && mark !== 'より') return null
  const end = read(10, start.date.month)
  return {
    dates: [start.date, end.date],
    range: true,
    loose: start.loose || end.loose || !STRICT_RANGE_MARKS.has(mark),
  }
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
  /** 自動にしない（要確認） */
  | { kind: 'unconfirmed'; reason: string }

/** 許可する形に合わない行の理由 */
const SHAPE_REASON =
  '決まった書き方（[見出し] 日付 [～ 日付] は運休します）に合いません（見出しは年末年始・お盆・夏季休業などの語だけ）'

/**
 * 行の形で判定する（許可する形の 1 か所）。行は extractLinks.ts の候補（正規化済み・アンカーなし・「運休」と緩い月日を含む）。
 * 次をすべて満たせば confirmed、1 つでも外れれば unconfirmed（理由つき）:
 *   1. FORM_RE に合う（見出し・日付・範囲の記号・述語のほかの文字が無い）
 *   2. 日付の字句が決まった形なら、どの日付にも年か曜日がある。崩れていれば（Shape.loose）、どの日付にも曜日がある
 *   3. 年は書いてあればその年、無ければ今日 − 183 日を下限に決める（終わりは始まり以降）。実在する日
 *   4. 書かれた曜日が、すべて実際の曜日と一致する（年の無い日付の年は、これで裏付ける）
 *   5. 範囲の記号があれば始まり ≠ 終わり
 *   6. 始まり ≦ 終わり、両端を含めて 14 日以内、始まりが今日から 183 日以内
 * 1〜6 を満たした行は、終わりの日が今日より前なら past（何もしない）。
 * 満たさない行は、緩い形で読める実在日がすべて今日より前なら past（ページに残った過ぎた注記は黙る）、それ以外は unconfirmed
 */
export function judgeByRule(line: string, today: string): RuleResult {
  const shape = readShape(line)
  const checked = shape ? checkShape(shape, today) : { reason: SHAPE_REASON }
  if ('dates' in checked) {
    // 過去かどうかは形で読んだ終わりの日で見る（「8月13日（木）～15（土）」の、月も「日」も無い終わりの日は
    // 緩い字句では読めず、緩い形で見ると 8/14 に過去と見なして期間の途中で運休を外してしまう）
    if (isBefore(checked.dates[checked.dates.length - 1]!, today)) return { kind: 'past' }
    return { kind: 'confirmed', dates: checked.dates }
  }
  // 自動にしない行。過去の注記は、緩い形で読める実在日がすべて今日より前（「日」の抜けた「1月3」も数える）
  const loose = looseDates(line, today).filter((d) => isRealDate(d))
  if (loose.length > 0 && loose.every((d) => isBefore(d, today))) return { kind: 'past' }
  return { kind: 'unconfirmed', reason: checked.reason }
}

/** judgeByRule の 2〜6。通れば注記の全日（今日より前の日を含む）、通らなければ理由 */
function checkShape(shape: Shape, today: string): { dates: string[] } | { reason: string } {
  if (shape.loose) {
    if (shape.dates.some((d) => d.weekday === undefined)) {
      return {
        reason:
          '日付の書き方が決まった形（YYYY年M月D日（曜））と少し違う（「日」の抜け・「/」・から…まで など）のに、曜日の書かれていない日付があります',
      }
    }
  } else if (shape.dates.some((d) => d.year === undefined && d.weekday === undefined)) {
    // 年の無い日付は曜日で年を裏付ける
    return { reason: '年が書かれておらず、曜日も書かれていない日付があるため、年が決まりません' }
  }
  const resolved = resolveClosureDates(shape.dates, today)
  const invalid = resolved.filter((d) => !isRealDate(d))
  if (invalid.length > 0) return { reason: `実在しない日付があります（${invalid.join(', ')}）` }
  for (let i = 0; i < resolved.length; i++) {
    const written = shape.dates[i]!.weekday
    if (written !== undefined && written !== weekdayChar(resolved[i]!)) {
      return { reason: `曜日が合わない日付があります（${resolved[i]} は${weekdayChar(resolved[i]!)}曜日ですが、掲示は「${written}」）` }
    }
  }
  const start = resolved[0]!
  const end = resolved[resolved.length - 1]!
  if (shape.range && start === end) return { reason: `範囲の記号があるのに、始まりと終わりが同じ日です（${start}）` }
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
  /** unconfirmed の理由 */
  reason?: string
  /** 要確認を人の指定で止めるかの判定に使う、今日以降の日（coverDatesOf） */
  coverDates: string[]
}

/**
 * 運休の注記の候補を判定する（過ぎた注記は落とす）。前後の行との関係があれば、形が合っても要確認。
 * それ以外は judgeByRule のとおり
 */
export function judgeClosureLines(candidates: ClosureCandidate[], today: string): ClosureNote[] {
  const notes: ClosureNote[] = []
  for (const { line, context } of candidates) {
    const rule = judgeByRule(line, today)
    if (rule.kind === 'past') continue
    const coverDates = coverDatesOf(line, today)
    if (context) {
      notes.push({ line, status: 'unconfirmed', dates: [], reason: CONTEXT_REASONS[context], coverDates })
    } else if (rule.kind === 'confirmed') {
      notes.push({ line, status: 'confirmed', dates: rule.dates, coverDates })
    } else {
      notes.push({ line, status: 'unconfirmed', dates: [], reason: rule.reason, coverDates })
    }
  }
  return notes
}
