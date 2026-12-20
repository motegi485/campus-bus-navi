/**
 * FR-2 の 7【v1.33】運休の注記の許可の形（2026-12-21 ユーザー決定: 許可する形にぴったり合う行だけを自動にし、
 * それ以外はすべて要確認にする）。規則で自動にする形・Gemini に回す形・それ以外（要確認）の境目と、
 * 前後の行との関係で要確認にすることを固定する（監査の F201）。これまでの見直しで見つかった、誤って全便運休が
 * 張られた文の形はすべて「自動にならない」側に入れてある。
 */

import { describe, expect, it } from 'vitest'
import { coverDatesOf, judgeByRule, judgeClosureLines } from '../src/closureNotes.js'
import { eachDate } from '../src/time.js'
import type { ClosureContext } from '../src/types.js'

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

describe('Gemini に回す形（見出しと述語は許可の形で、日付だけが崩れた行）', () => {
  it.each([
    ['実物の年末年始（「1月3（日）」の「日」の抜け）', NEW_YEAR],
    ['から…まで', '12月28日（月）から1月3日（日）まで運休します'],
    ['より…迄', '12月28日（月）より1月3日（日）迄運休'],
    ['から だけ', '12月28日（月）から1月3日（日）は運休'],
    ['全角ダッシュ', '12月28日（月）－1月3日（日）は運休'],
    ['長音', '12月28日（月）ー1月3日（日）は運休'],
    ['異体の波ダッシュ（∼）', '12月28日（月）∼1月3日（日）は運休'],
    ['乃至', '12月28日（月）乃至1月3日（日）は運休'],
    ['スラッシュ', '12/28（月）～1/3（日）は運休'],
    ['（月・祝）', '2027年1月11日（月・祝）は運休となります'],
  ])('%s', (_name, line) => {
    expect(judgeByRule(line, TODAY_DEC)).toEqual({ kind: 'readable' })
  })
})

describe('自動にならない（要確認。規則でも Gemini でも張らない）', () => {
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
    // Gemini に回す形で、曜日の括弧が欠けた日付がある（答えを曜日で裏付けられない）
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
    expect(judgeByRule(NEW_YEAR, '2027-01-03')).toEqual({ kind: 'readable' })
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

describe('前後の行との関係（形が合っても要確認）', () => {
  const LINE = '● 12月28日（月）は運休します'
  it.each<[ClosureContext, string]>([
    ['struck', '取り消し線'],
    ['afterStruck', '直前の行に取り消し線'],
    ['continuation', '前の行から続く注記の可能性'],
    ['arrowClosure', '訂正の可能性'],
    ['arrowChange', '変更・訂正・取り消し'],
    ['precedingNote', '直前の行に別の文'],
    ['followingNote', '次の行に別の文'],
  ])('%s', (context, reason) => {
    expect(judgeByRule(LINE, TODAY_DEC)).toEqual(confirmed(['2026-12-28']))
    expect(judgeClosureLines([{ line: LINE, context }], TODAY_DEC)).toEqual([
      { line: LINE, status: 'unconfirmed', dates: [], reason: expect.stringContaining(reason), coverDates: ['2026-12-28'] },
    ])
  })

  it('過ぎた注記は、前後の行との関係があっても黙る', () => {
    expect(judgeClosureLines([{ line: LINE, context: 'struck' }], '2026-12-29')).toEqual([])
  })
})

describe('judgeClosureLines', () => {
  it('規則で確定した行は via=rule、要確認の行は理由つき（行の文はページの文のまま）', () => {
    expect(judgeClosureLines(candidates('● 10月20日（火）は運休します', '10月20日は運休'), TODAY_OCT)).toEqual([
      { line: '● 10月20日（火）は運休します', status: 'confirmed', dates: ['2026-10-20'], via: 'rule', coverDates: ['2026-10-20'] },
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
