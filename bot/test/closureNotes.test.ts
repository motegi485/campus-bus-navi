/**
 * FR-2 の 7【v1.33】運休の注記の許可の形（2026-12-21 ユーザー決定: 許可する形にぴったり合う行だけを自動にし、
 * それ以外はすべて要確認にする。行はコードだけで読み、Gemini は使わない）。決まった字句の形・崩れた字句の形
 * （どの日付にも曜日が要る）・それ以外（要確認）の境目と、同じブロックのほかの行との関係で要確認にすることを固定する（監査の F201）。
 * これまでの見直しで見つかった、誤って全便運休が張られた文の形はすべて「自動にならない」側に入れてある。
 */

import { describe, expect, it } from 'vitest'
import { coverDatesOf, judgeByRule, judgeClosureLines } from '../src/closureNotes.js'
import { CONFIG } from '../src/config.js'
import { daysInclusive, eachDate } from '../src/time.js'
import type { ClosureNeighbor } from '../src/types.js'

const TODAY_OCT = '2026-10-03'
const TODAY_DEC = '2026-12-20'
/** 2026-12 の実物の文（終わりの日の「日」が抜けている。bot/fixtures/page_snapshot_20261220.html の 529 行目） */
const NEW_YEAR = '※年末年始 2026年12月28日（月）～2027年1月3（日）は運休します。'
const NEW_YEAR_DAYS = eachDate('2026-12-28', '2027-01-03')
/** 2026-08-01 の実物の文（bot/fixtures/page_snapshot_20260801.html の 530 行目） */
const OBON = '→ 2026年 8月13日（木）～ 8月15日（土） 運休'

const confirmed = (dates: string[]) => ({ kind: 'confirmed', dates })
const candidates = (...lines: string[]) => lines.map((line) => ({ line }))

describe('規則で自動にする形', () => {
  it('お盆の実例（行頭の「→」・範囲・年あり・述語は「運休」だけ）は 8/13〜15', () => {
    expect(judgeByRule(OBON, '2026-08-01')).toEqual(confirmed(['2026-08-13', '2026-08-14', '2026-08-15']))
  })

  it.each([
    ['● の行（年なし・曜日が一致）', '● 10月20日（火）は運休します', TODAY_OCT, ['2026-10-20']],
    ['※ の注記', '※ 10月17日（土）は運休', TODAY_OCT, ['2026-10-17']],
    ['臨時運休（今日ちょうど）', '2026年10月3日（土） 臨時運休', TODAY_OCT, ['2026-10-03']],
    ['全便運休です', '2026年10月20日（火）は全便運休です', TODAY_OCT, ['2026-10-20']],
    ['全便臨時運休となります', '・2026年10月20日（火）は全便臨時運休となります', TODAY_OCT, ['2026-10-20']],
    ['年が書いてあれば曜日なしでもよい', '2026年10月20日は運休', TODAY_OCT, ['2026-10-20']],
    ['年またぎ・年あり・述語の前に空白', '2026年12月28日（月）～2027年1月3日（日） 全便運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['見出し（年末年始期間中）・いたします', '年末年始期間中 12月28日（月）～1月3日（日）は臨時運休いたします。', TODAY_DEC, NEW_YEAR_DAYS],
    ['見出し（冬季休業中）', '■冬季休業中 12月28日（月）～1月3日（日）は運休です', TODAY_DEC, NEW_YEAR_DAYS],
    ['見出し（お盆期間）・終わりの月を省く', 'お盆期間 2027年8月13日（金）～15日（日）は運休', '2027-08-01', eachDate('2027-08-13', '2027-08-15')],
    ['半角の括弧と ASCII のチルダ', '12月28日(月)~1月3日(日)は運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['全角の数字', '１２月２８日（月）は運休', TODAY_DEC, ['2026-12-28']],
    ['14 日ちょうどの範囲', '2026年12月21日（月）～2027年1月3日（日）は運休', TODAY_DEC, eachDate('2026-12-21', '2027-01-03')],
  ])('%s', (_name, line, today, dates) => {
    expect(judgeByRule(line, today)).toEqual(confirmed(dates))
  })
})

describe('年の書かれていない年またぎの注記が 1/1 に外れない（年の下限は今日 − 183 日）', () => {
  const line = '12月28日（月）～1月3日（日）は運休'
  it.each(['2026-12-20', '2026-12-31', '2027-01-01', '2027-01-03'])('%s: 12/28〜1/3 を張り続ける', (today) => {
    expect(judgeByRule(line, today)).toEqual(confirmed(NEW_YEAR_DAYS))
    expect(coverDatesOf(line, today)).toEqual(NEW_YEAR_DAYS.filter((d) => d >= today))
  })
  it.each(['2027-01-04', '2027-01-10', '2027-01-12'])('%s: 何も出さない', (today) => {
    expect(judgeByRule(line, today)).toEqual({ kind: 'past' })
    expect(judgeClosureLines(candidates(line), today)).toEqual([])
  })
  it('今日 12/20 に「11月20日（金）は運休」→ 2026-11-20 と読んで黙る（2027-11-20 の土曜と読まない）', () => {
    expect(judgeByRule('11月20日（金）は運休', TODAY_DEC)).toEqual({ kind: 'past' })
  })
})

describe('日付の字句が崩れた形（どの日付にも曜日があり、実際の曜日と一致すれば自動）', () => {
  it.each([
    ['実物の年末年始（「1月3（日）」の「日」の抜け）', NEW_YEAR, TODAY_DEC, NEW_YEAR_DAYS],
    ['から…まで', '12月28日（月）から1月3日（日）まで運休します', TODAY_DEC, NEW_YEAR_DAYS],
    ['より…迄', '12月28日（月）より1月3日（日）迄運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['から…迄', '12月28日（月）から1月3日（日）迄運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['から だけ', '12月28日（月）から1月3日（日）は運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['全角ダッシュ', '12月28日（月）－1月3日（日）は運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['ダッシュ', '12月28日（月）―1月3日（日）は運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['ハイフン', '12月28日（月）-1月3日（日）は運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['長音', '12月28日（月）ー1月3日（日）は運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['em ダッシュ', '12月28日（月）—1月3日（日）は運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['異体の波ダッシュ（∼）', '12月28日（月）∼1月3日（日）は運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['乃至', '12月28日（月）乃至1月3日（日）は運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['スラッシュ', '12/28（月）～1/3（日）は運休します', TODAY_DEC, NEW_YEAR_DAYS],
    ['年つきのスラッシュ', '2026/12/28（月）～2027/1/3（日）は運休', TODAY_DEC, NEW_YEAR_DAYS],
    ['年なし・曜日ありの年またぎ（「日」の抜け）', '※ 12月28日（月）～1月3（日）は運休します。', TODAY_DEC, NEW_YEAR_DAYS],
    ['（月・祝）', '2027年1月11日（月・祝）は運休となります', TODAY_DEC, ['2027-01-11']],
    ['1 日だけ・「日」の抜け', '※ 1月10（日）は運休', TODAY_DEC, ['2027-01-10']],
    ['終わりの月を省き「日」の抜け', '8月13日（木）～15（土）は運休いたします。', '2026-08-01', eachDate('2026-08-13', '2026-08-15')],
    ['月を繰り返して「日」の抜け', '※お盆 8月13日（木）～8月15（土）は運休', '2026-08-01', eachDate('2026-08-13', '2026-08-15')],
    ['半角の括弧と全角の数字', '１２/２８(月)～１/３(日)は運休', TODAY_DEC, NEW_YEAR_DAYS],
  ])('%s', (_name, line, today, dates) => {
    expect(judgeByRule(line, today)).toEqual(confirmed(dates))
  })

  it.each([
    ['曜日の無いスラッシュ', '12/28～1/3は運休'],
    ['曜日の無い「日」の抜け（年あり）', '2026年12月28～2027年1月3は運休'],
    ['終わりの日だけ曜日が無い（から…まで・年あり）', '2026年12月28日（月）から2027年1月3日まで運休'],
    ['始まりの日だけ曜日が無い（ダッシュ・年あり）', '2026年12月28日－2027年1月3日（日）は運休'],
    ['曜日の括弧が欠けた日付がある', '12月28日～1月3（日）は運休'],
    ['（月・祝）の日付と、曜日の無い年つきの日付', '2027年1月11日（月・祝）～2027年1月12日は運休'],
  ])('崩れた字句で曜日の無い日付がある: %s', (_name, line) => {
    const result = judgeByRule(line, TODAY_DEC)
    expect(result).toMatchObject({ kind: 'unconfirmed', reason: expect.stringContaining('曜日の書かれていない日付') })
  })

  it.each([
    ['曜日の食い違い（始まり）', '12/28（火）～1/3（日）は運休'],
    ['曜日の食い違い（終わり）', '※年末年始 2026年12月28日（月）～2027年1月3（月）は運休します。'],
    ['掲示の曜日は正しい年の別の日', '※ 2027年1月3（月）は運休します'],
  ])('%s', (_name, line) => {
    expect(judgeByRule(line, TODAY_DEC)).toMatchObject({ kind: 'unconfirmed', reason: expect.stringContaining('曜日が合わない') })
  })

  it.each([
    ['始まりと終わりの向きが逆', '※ 2027年1月3（日）～2026年12月28日（月）は運休します', '始まりが終わりより後'],
    ['実在しない日付', '※ 2027年2月30（火）は運休します', '実在しない日付'],
    ['15 日間', '※年末年始 2026年12月20日（日）～2027年1月3（日）は運休します。', '15 日'],
    ['今日から 183 日より先', '※ 2027年8月13（金）は運休します', '183 日より先'],
    ['範囲の記号があるのに同じ日', '2026/12/28（月）～2026/12/28（月）は運休', '始まりと終わりが同じ日'],
    ['時刻のような数字（7/40）', '7/40（月）は運休', '実在しない日付'],
  ])('%s', (_name, line, reason) => {
    expect(judgeByRule(line, TODAY_DEC)).toMatchObject({ kind: 'unconfirmed', reason: expect.stringContaining(reason) })
  })

  it.each([
    // 月の無い字句・範囲の記号が 2 つ・日付が 3 つ以上・終わりの無い範囲
    '28（月）～3（日）は運休',
    '12/28（月）～1/3（日）まで運休',
    '12月28日（月）乃至1月3日（日）まで運休',
    '12/28（月）～12/30（水）～1/2（土）は運休',
    '12/28（月）、1/3（日）は運休',
    '12/28（月）から運休',
    '12月28日（月）から当面の間運休',
    // 全角のスラッシュ・日付の後ろの別の文字・ISO の日付
    '12／28（月）～1／3（日）は運休',
    '2026-12-28（月）は運休',
    '12/28（月）頃は運休',
    // 運休でない日が同じ行にある
    '12月26日（土）は授業日、12月28日（月）～1月3日（日）は運休',
    '※年末年始 12月28日（月）～1月3（日）は運休します。1月4日（月）より平常どおり',
    '※年末年始 2026年12月28日（月）～2027年1月3（日）は運休 1月4日（月）は授業日',
    // 条件などの語
    '※ 1月10（日）は雨天時は運休',
    '※ 1月10（日）は状況により運休することがあります',
    '※年末年始 2026年12月28日（月）～2027年1月3（日）は荒天時は運休します。',
    '※雨天時 2026年12月28日（月）～2027年1月3（日）は運休します。',
  ])('形に合わない: %s', (line) => {
    expect(judgeByRule(line, TODAY_DEC)).toMatchObject({ kind: 'unconfirmed', reason: expect.stringContaining('決まった書き方') })
  })

  it('月も「日」も無い終わりの日（「8月13日（木）～15（土）」）は、期間の途中で過去と見なさない', () => {
    const line = '8月13日（木）～15（土）は運休'
    const days = eachDate('2026-08-13', '2026-08-15')
    expect(judgeByRule(line, '2026-08-14')).toEqual(confirmed(days))
    expect(judgeByRule(line, '2026-08-15')).toEqual(confirmed(days))
    expect(judgeByRule(line, '2026-08-16')).toEqual({ kind: 'past' })
  })

  it('終わりの月を省いた日が始まりより前（「12/28（月）～3（日）」）は、翌年の 12/3 と読んで要確認（1/3 と読まない）', () => {
    const result = judgeByRule('12/28（月）～3（日）は運休', TODAY_DEC)
    expect(result.kind).toBe('unconfirmed')
  })
})

describe('年なし・曜日ありの行を、今日を 1 年じゅう動かしても誤った年で確定しない（曜日の一致が歯止め）', () => {
  // [行, 正しい日付の範囲]。どの今日でも、確定するならこの日付だけ
  it.each<[string, string[]]>([
    ['12月28日（月）～1月3日（日）は運休', NEW_YEAR_DAYS],
    ['12/28（月）～1/3（日）は運休', NEW_YEAR_DAYS],
    ['※ 12月28日（月）～1月3（日）は運休します。', NEW_YEAR_DAYS],
    ['10月20日（火）は運休', ['2026-10-20']],
    ['1/3（日）は運休', ['2027-01-03']],
    ['8月13日（木）～15（土）は運休', eachDate('2026-08-13', '2026-08-15')],
    ['2月28日（日）～3月1日（月）は運休', ['2027-02-28', '2027-03-01']],
    // 4 年ぶん（1461 日）を 1 日ずつ判定するので、単独でも 2〜3 秒かかる。テスト全体を並行で
    // 回すと既定の 5 秒を超えて落ちることがあった（2026-12-23、6 回中 3 回）ので、上限を延ばす
  ])('%s', { timeout: 30_000 }, (line, truth) => {
    const confirmedOn: string[] = []
    // eachDate は長い期間を拒むので、1 年ずつつなぐ
    const sweep = ['2025', '2026', '2027', '2028'].flatMap((y) => eachDate(`${y}-01-01`, `${y}-12-31`))
    for (const today of sweep) {
      const result = judgeByRule(line, today)
      if (result.kind !== 'confirmed') continue
      expect(result.dates, `${today}`).toEqual(truth)
      confirmedOn.push(today)
    }
    // 確定する日は途切れずに続き、終わりの日で止まる（年またぎの 1/1〜1/3 も途切れない）。
    // 始まりは「始まりの日の約 183 日前」（年の下限 今日 − 183 日と、先の上限 183 日のうち狭いほう）
    expect(confirmedOn.length).toBeGreaterThan(0)
    expect(confirmedOn).toEqual(eachDate(confirmedOn[0]!, truth[truth.length - 1]!))
    const lead = daysInclusive(confirmedOn[0]!, truth[0]!) - 1
    expect(lead).toBeGreaterThanOrEqual(CONFIG.eventMaxDaysAhead - 2)
    expect(lead).toBeLessThanOrEqual(CONFIG.eventMaxDaysAhead)
  })
})

describe('自動にならない（要確認）', () => {
  const expectUnconfirmed = (line: string, today = TODAY_DEC) => {
    const result = judgeByRule(line, today)
    expect(result.kind).toBe('unconfirmed')
    return result as { kind: 'unconfirmed'; reason: string }
  }

  it.each([
    // 条件・取消・否定・訂正・保留の見出しや文
    '雨天時 12月28日（月）は運休',
    '12月28日（月）雨天時は運休します',
    '台風接近時 12月28日（月）は運休',
    '大雪の際は12月28日（月）運休',
    '【取消】12月28日（月）は臨時運休します',
    '【検討中】12月28日（月）は運休',
    '【未確定】12月28日（月）は運休',
    '【仮】12月28日（月）は運休',
    '【撤回】12月28日（月）は運休',
    '【旧】12月28日（月）は運休',
    '【予備日】12月28日（月）は運休',
    '中止 12月28日（月）臨時運休',
    '例年 12月28日（月）は運休',
    '昨年は12月28日（月）は運休',
    '学生は12月28日（月）は運休',
    '12月28日（月）以外は運休',
    '12月28日（月）を除き運休',
    '12月28日（月）を除いて運休',
    '12月28日（月）ではなく12月29日（火）が運休です',
    '12月28日（月）は運休しません',
    '12月28日（月）は運休の予定',
    // 一部運休
    '12月28日（月）は一部の便が運休',
    '12月28日（月）最終便は運休',
    '12月28日（月）17時以降は運休',
    '12月28日（月）午前のみ運休',
    '12月28日（月）福山駅行きは運休',
    // 運休と通常運行が同じ行・「運休」の後ろに日付
    '12月28日（月）～1月3日（日）は運休します。1月4日（月）から通常運行します。',
    '2026年12月28日（月）は運休 1月4日（月）は授業日',
    '運休 12月28日（月）',
    '運休日 12月28日（月）～1月3日（日）',
    // 列挙
    '12月28日（月）、12月29日（火）は運休',
    '12月28日（月）と12月29日（火）は運休',
    '12月28日（月）、1月4日（月）～1月6日（水）は運休します',
    '12月28日（月）～12月30日（水）、1月2日（土）は運休します',
    '12月28日（月）～30日（水）と1月2日（土）～3日（日）は運休',
    // 範囲の記号が 2 つ・日付が 3 つ以上・終わりの無い範囲
    '12月28日（月）～1月3日（日）まで運休します',
    '12月28日（月）から12月30日（水）、1月2日（土）まで運休',
    '12月28日（月）－12月30日（水）－1月2日（土）は運休',
    '12月28日（月）乃至12月30日（水）乃至1月2日（土）は運休',
    '12月28日（月）～12月30日（水）～1月2日（土）は運休',
    '12月28日（月）から運休',
    // 理由の文
    '都合により12月28日（月）は運休',
    '12月28日（月）は都合により運休',
    // 見出しの一覧の語を悪用する形・記号・括弧の中の文・曜日の括弧に別の文字
    '年末年始以外 12月28日（月）は運休',
    '年末年始中止 12月28日（月）は運休',
    '年末年始（予定）12月28日（月）は運休',
    '年末年始は 12月28日（月）は運休',
    '年末・年始 12月28日（月）は運休',
    'お盆期間中期間 12月28日（月）は運休',
    '昨年の年末年始 12月28日（月）は運休',
    '【年末年始】12月28日（月）は運休',
    '12月28日（月）は運休！',
    '12月28日（月）は運休。。',
    '12月28日（月）（予定）は運休',
    '12月28日（月）は運休（予定）',
    '12月28日（月曜）は運休',
    '12月28日（月・中止）は運休',
    '12月28日（月・火）は運休',
    '12月28日（月?）は運休',
    // 崩れた字句で、曜日の括弧が欠けた日付がある（年を曜日で裏付けられない）
    '12月28日～1月3（日）は運休',
  ])('%s', (line) => {
    expectUnconfirmed(line)
  })

  it('日付の確かめ（年・曜日・実在日・向き・日数・183 日）', () => {
    expect(expectUnconfirmed('10月20日は運休', TODAY_OCT).reason).toContain('年が決まりません')
    // 終わりの日付に年も曜日も無い（始まりの年から決まるが、書いてあるものだけで確かめる）
    expect(expectUnconfirmed('2026年12月28日～1月3日は運休').reason).toContain('年が決まりません')
    expect(judgeByRule('12月28日（月）～2027年1月3日は運休', TODAY_DEC)).toEqual(confirmed(NEW_YEAR_DAYS))
    expect(expectUnconfirmed('10月20日（水）は運休', TODAY_OCT).reason).toContain('2026-10-20 は火曜日')
    expect(expectUnconfirmed('2026年10月20日（水）は運休', TODAY_OCT).reason).toContain('曜日が合わない')
    expect(expectUnconfirmed('2027年2月30日は運休').reason).toContain('実在しない日付')
    expect(expectUnconfirmed('2027年1月3日（日）～2026年12月28日（月）は運休').reason).toContain('始まりが終わりより後')
    expect(expectUnconfirmed('2026年12月20日（日）～2027年1月3日（日）は運休').reason).toContain('15 日')
    expect(expectUnconfirmed('2027年8月13日（金）は運休').reason).toContain('183 日より先')
  })

  it('数字の間の空白は詰めない（「12月2 8日」を 28 日と読まない）', () => {
    expect(judgeByRule('12月2 8日（月）は運休', TODAY_DEC).kind).not.toBe('confirmed')
  })
})

describe('過ぎた注記（何もしない）', () => {
  it('今日より前の日付だけの行は past', () => {
    expect(judgeByRule('2026年10月3日（土） 臨時運休', '2026-10-04')).toEqual({ kind: 'past' })
    expect(judgeByRule(OBON, '2026-08-16')).toEqual({ kind: 'past' })
  })

  it('実物の年末年始は、終わりの日（「日」の抜けた 1月3）が過ぎるまで past にならない', () => {
    expect(judgeByRule(NEW_YEAR, '2027-01-03')).toEqual(confirmed(NEW_YEAR_DAYS))
    expect(judgeByRule(NEW_YEAR, '2027-01-04')).toEqual({ kind: 'past' })
    expect(judgeClosureLines(candidates(NEW_YEAR, OBON), '2027-01-04')).toEqual([])
  })
})

describe('要確認を人の指定で止めるかに使う日（coverDatesOf）', () => {
  it('範囲の形（範囲の記号 1 つ・日付 2 つ）は間の日も含める（「日」の抜けた終わりの日も緩く読む）', () => {
    expect(coverDatesOf(NEW_YEAR, TODAY_DEC)).toEqual(NEW_YEAR_DAYS)
    expect(coverDatesOf(NEW_YEAR, '2026-12-29')).toEqual(eachDate('2026-12-29', '2027-01-03'))
    expect(coverDatesOf('12月28日（月）から1月3日（日）まで運休', TODAY_DEC)).toEqual(NEW_YEAR_DAYS)
  })

  it('範囲の形でなければ読めた日付だけ', () => {
    expect(coverDatesOf('※ 10月17日（土）、10月24日は運休', TODAY_OCT)).toEqual(['2026-10-17', '2026-10-24'])
    expect(coverDatesOf('12月28日（月）～1月3日（日）まで運休', TODAY_DEC)).toEqual(['2026-12-28', '2027-01-03'])
  })
})

describe('同じブロックのほかの行（すべてが許可する形でなければ、形が合っても要確認）', () => {
  const LINE = '● 12月28日（月）は運休します'
  const judge = (others: ClosureNeighbor[], line = LINE, today = TODAY_DEC, struck = false) =>
    judgeClosureLines([{ line, others, ...(struck ? { struck: true as const } : {}) }], today)
  const link: ClosureNeighbor = { text: '2026年12月22日（火）～12月27日（日） 時刻表はコチラ', timetableLink: true }

  it.each<[string, ClosureNeighbor[]]>([
    ['ほかに行が無い', []],
    ['(a) 時刻表リンクの行（まとめた見出しの行を含む）', [link, { text: '● 冬季休業', timetableLink: true }]],
    ['(b) 許可の形の運休の行', [{ text: '12月27日（日）は運休します' }, { text: '2026年12月29日は運休' }]],
    ['(c) お盆の実例の形の補足（運休の日の外）', [{ text: '→ 2026年 8月12日（水） 大学発10：00 最終時刻' }, { text: '⇒ 12月29日（火）17:00 始発時刻' }]],
    ['(d) 時刻表の見出しとボックスの題', [{ text: '【 令和8年度 前期 スクールバス時刻表 】' }, { text: '無料スクールバス運行アナウンス' }]],
  ])('%s は問題なし', (_name, others) => {
    expect(judge(others)).toEqual([{ line: LINE, status: 'confirmed', dates: ['2026-12-28'], coverDates: ['2026-12-28'] }])
  })

  it.each<[string, ClosureNeighbor[], string]>([
    ['時刻表でないリンクの行', [{ text: '下記の運休は取り消しました。詳細はこちら' }], '同じブロックの行'],
    ['「→」の訂正（訂正の語なし）', [{ text: '→ 12月28日（月）は通常どおり運行します' }], '同じブロックの行'],
    ['最終時刻の補足の形に別の文', [{ text: '→ 12月27日（日） 大学発10：00 最終時刻（取りやめ）' }], '同じブロックの行'],
    ['日付の無い ● 見出し', [{ text: '● 上記の運休は取りやめになりました' }], '同じブロックの行'],
    ['見出しの一覧の語だけの行（リンクにまとめられていない）', [{ text: '● 冬季休業' }], '同じブロックの行'],
    ['許可の形でない運休の行（過去の日付だけ）', [{ text: '※12月20日掲載の下記の運休は中止します' }], '同じブロックの行'],
    ['範囲の記号で終わる行', [{ text: '※12月21日（月）～' }], '同じブロックの行'],
    ['取り消し線のある時刻表リンクの行', [{ ...link, struck: true }], '同じブロックの行に取り消し線'],
    // 2026-12-21 の独立した確認で見つかった配置
    ['離れた行の取りやめ（間に時刻表リンクの行）', [{ text: '● 年末年始の運休は取りやめになりました' }, link], '同じブロックの行'],
    ['「運休」を含む時刻表リンクの行', [{ text: '● 年末年始の運休は取りやめ、通常ダイヤで運行します 時刻表はコチラ', timetableLink: true }], '同じブロックの行'],
    ['運休の日の中の日付の補足', [{ text: '→ 12月28日（月） 大学発10：00 始発時刻' }], '同じブロックの行'],
    ['スクールバス時刻表でない【】', [{ text: '【時刻表のとおり運行します】' }], '同じブロックの行'],
    ['運休の行が 2 つで後ろが「→」', [{ text: '→ 12月29日（火）は運休します' }], 'どちらかが「→」'],
  ])('%s は要確認', (_name, others, reason) => {
    expect(judgeByRule(LINE, TODAY_DEC)).toEqual(confirmed(['2026-12-28']))
    expect(judge(others)).toEqual([
      { line: LINE, status: 'unconfirmed', dates: [], reason: expect.stringContaining(reason), coverDates: ['2026-12-28'] },
    ])
  })

  it('行の取り消し線は要確認', () => {
    expect(judge([link], LINE, TODAY_DEC, true)[0]).toMatchObject({ status: 'unconfirmed', reason: expect.stringContaining('行に取り消し線') })
  })

  it('運休の行が 2 つで「→」で始まる側も要確認', () => {
    expect(judge([{ text: LINE }], '→ 12月29日（火）は運休します')[0]).toMatchObject({
      status: 'unconfirmed',
      reason: expect.stringContaining('どちらかが「→」'),
    })
  })

  it('理由に合わなかった行の文を入れる', () => {
    expect(judge([{ text: '※ただし、午前の便は運行します' }])[0]!.reason).toContain('「※ただし、午前の便は運行します」')
  })

  it('崩れた字句の形（実物の年末年始）でも、ほかの行が問題なしの形でなければ要確認', () => {
    expect(judge([{ text: '【取消】' }], NEW_YEAR)).toEqual([
      expect.objectContaining({ status: 'unconfirmed', dates: [], reason: expect.stringContaining('同じブロックの行') }),
    ])
  })

  it('過ぎた注記は、ほかの行に問題があっても黙る', () => {
    expect(judge([{ text: '【取消】' }], LINE, '2026-12-29', true)).toEqual([])
  })
})

describe('過ぎた注記（黙る）と、年の書き誤り（要確認）', () => {
  it.each([
    // 2025-12-28 は日曜、2026-01-04 は日曜（掲示の曜日は 2026〜2027 年のもの）
    '※年末年始 2025年12月28日（月）～2026年1月3日（日）は運休します。',
    '2026年1月4日（月）は運休します',
    '※ 2025年12月28日（月）、29日（火）は運休',
  ])('曜日が実際の曜日と合わない過去の日付の行は、黙らず要確認 %j', (line) => {
    expect(judgeByRule(line, '2026-12-21')).toMatchObject({ kind: 'unconfirmed' })
  })

  it('年の書き誤りの年末年始の行は、理由つきで要確認（メールに載る）', () => {
    expect(judgeClosureLines(candidates('2025年12月28日（月）～2026年1月3日（日）は運休します'), '2026-12-21')).toEqual([
      expect.objectContaining({ status: 'unconfirmed', reason: expect.stringContaining('曜日が合わない') }),
    ])
  })

  it.each([
    ['曜日が合う過ぎた注記', '2026年12月14日（月）は運休します', '2026-12-21'],
    ['曜日の無い過ぎた注記', '● 8月13日～8月15日 運休', '2026-12-21'],
    ['曜日の合う、許可の形でない過ぎた注記', '※ 12月14日（月）、15日（火）は運休', '2026-12-21'],
    // 年の無い過ぎた注記は、曜日の合わない翌年の日付と読まれても黙る（年の書き誤りは年のある日付だけで見る）
    ['年の無い過ぎた注記（1 年後。2027-12-28 は火曜）', '12月28日（月）～1月3日（日）は運休します', '2028-01-04'],
    ['年の無い過ぎた注記（1 年後。2027-08-13 は金曜）', '8月13日（木）～15（土）は運休いたします。', '2027-08-14'],
    ['年の無い、許可の形でない過ぎた注記（1 年後）', '※ 10月17日（土）、10月24日は運休', '2027-10-25'],
  ])('%s は今までどおり黙る', (_name, line, today) => {
    expect(judgeByRule(line, today)).toEqual({ kind: 'past' })
  })

  it('年の無い過ぎた注記が要確認になる日は、前と同じ（183 日後に翌年の日付と読まれてから、その日付が過ぎるまで）', () => {
    const line = '12月28日（月）～1月3日（日）は運休します'
    expect(judgeByRule(line, '2027-06-29')).toEqual({ kind: 'past' })
    expect(judgeByRule(line, '2027-06-30')).toMatchObject({ kind: 'unconfirmed' })
    expect(judgeByRule(line, '2028-01-03')).toMatchObject({ kind: 'unconfirmed' })
    expect(judgeByRule(line, '2028-01-04')).toEqual({ kind: 'past' })
  })
})

describe('judgeClosureLines', () => {
  it('確定した行は日付つき、要確認の行は理由つき（行の文はページの文のまま）', () => {
    expect(judgeClosureLines(candidates('● 10月20日（火）は運休します', '10月20日は運休'), TODAY_OCT)).toEqual([
      { line: '● 10月20日（火）は運休します', status: 'confirmed', dates: ['2026-10-20'], coverDates: ['2026-10-20'] },
      {
        line: '10月20日は運休',
        status: 'unconfirmed',
        dates: [],
        reason: expect.stringContaining('年が決まりません'),
        coverDates: ['2026-10-20'],
      },
    ])
  })

  it('許可の形に合わない行は、形の理由で要確認', () => {
    expect(judgeClosureLines(candidates('雨天時 12月28日（月）は運休'), TODAY_DEC)[0]).toMatchObject({
      status: 'unconfirmed',
      reason: expect.stringContaining('決まった書き方'),
    })
  })
})
