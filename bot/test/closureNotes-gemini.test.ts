/**
 * FR-2 の 7【v1.33】規則で読めない運休の注記を Gemini で読む部分。答えを行の数字と曜日で裏付けたときだけ張ること
 * （意地の悪い答えをすべて落とすこと）、控えの使い方と寿命、読み取りの失敗で実行を止めないことを固定する。
 * Gemini の呼び出しはしない（readClosureLines の読み取りの口はモック）。
 */

import { describe, expect, it, vi } from 'vitest'
import {
  closureLineKey,
  closureReadTargets,
  judgeClosureLines,
  nextClosureReads,
  readClosureLines,
  usableClosureReads,
  verifyClosureRead,
  type ClosureReadResults,
  type ClosureReader,
} from '../src/closureNotes.js'
import { eachDate } from '../src/time.js'
import type { ClosurePeriodRead, ClosureRead, StateClosureRead } from '../src/types.js'

const NEW_YEAR = '※年末年始 2026年12月28日（月）～2027年1月3（日）は運休します。'
const NEW_YEAR_DAYS = eachDate('2026-12-28', '2027-01-03')
const TODAY = '2026-12-20'

/** 期間 1 件（end を省くと 1 日だけ） */
function p(
  start: [number, number, number, string],
  end: [number, number, number, string] = start,
): ClosurePeriodRead {
  return {
    start_year: start[0],
    start_month: start[1],
    start_day: start[2],
    start_weekday: start[3],
    end_year: end[0],
    end_month: end[1],
    end_day: end[2],
    end_weekday: end[3],
  }
}
const allDay = (...periods: ClosurePeriodRead[]): ClosureRead => ({ kind: 'all_day', periods })
/** 候補（前後の行との関係なし） */
const c = (...lines: string[]) => lines.map((line) => ({ line }))
const GOOD = allDay(p([2026, 12, 28, '月'], [2027, 1, 3, '日']))

describe('Gemini の答えの裏付け（verifyClosureRead）', () => {
  it('実物の年末年始の正しい答えは、注記の全日を返す', () => {
    expect(verifyClosureRead(NEW_YEAR, GOOD, TODAY)).toEqual({ ok: true, dates: NEW_YEAR_DAYS })
  })

  it('月の省かれた日（「8月13日～15日」）と、年の書かれていない行（年は曜日で裏付ける）', () => {
    const line = '8月13日（木）～15日（土）は運休'
    expect(verifyClosureRead(line, allDay(p([0, 8, 13, '木'], [0, 8, 15, '土'])), '2026-08-01')).toEqual({
      ok: true,
      dates: ['2026-08-13', '2026-08-14', '2026-08-15'],
    })
  })

  it('月を繰り返して書いた行（「8月13日～8月15日」）でも数字が合う', () => {
    const line = '※お盆 8月13日（木）～8月15（土）は運休'
    expect(verifyClosureRead(line, allDay(p([0, 8, 13, '木'], [0, 8, 15, '土'])), '2026-08-01').ok).toBe(true)
  })

  // 意地の悪い答え。どれも張らない
  it.each([
    ['作り話の日付（終わりを 1/4 に）', NEW_YEAR, allDay(p([2026, 12, 28, '月'], [2027, 1, 4, '月']))],
    ['作り話の期間を足す', NEW_YEAR, allDay(p([2026, 12, 28, '月'], [2027, 1, 3, '日']), p([2027, 1, 10, '日']))],
    ['取りこぼし（始まりの日だけ）', NEW_YEAR, allDay(p([2026, 12, 28, '月']))],
    ['範囲を 2 件の期間（1 日ずつ）と取り違える', NEW_YEAR, allDay(p([2026, 12, 28, '月']), p([2027, 1, 3, '日']))],
    ['期間が 2 件（同じ期間を 2 回）', NEW_YEAR, allDay(GOOD.periods[0]!, GOOD.periods[0]!)],
    ['範囲の記号があるのに 1 日だけ（終わりの日）', NEW_YEAR, allDay(p([2027, 1, 3, '日']))],
    ['範囲の記号が無いのに範囲', '※ 2027年1月3（日）は運休します', allDay(p([2027, 1, 3, '日'], [2027, 1, 3, '日']), p([2027, 1, 4, '月']))],
    ['範囲の記号が無いのに範囲（1 件）', '※ 1月3（日）は運休します', allDay(p([0, 1, 3, '日'], [0, 1, 4, '月']))],
    [
      'Gemini に回す形でない行（列挙）は、正しそうな答えでも張らない',
      '※ 2026年12月28日（月）、2027年1月3（日）は運休します',
      allDay(p([2026, 12, 28, '月'], [2027, 1, 3, '日'])),
    ],
    ['Gemini に回す形でない行（見出しが一覧に無い）', '※雨天時 2026年12月28日（月）～2027年1月3（日）は運休します。', GOOD],
    ['答えの曜日が違う', NEW_YEAR, allDay(p([2026, 12, 28, '火'], [2027, 1, 3, '日']))],
    [
      '掲示と答えの曜日は合うが、実際の曜日と違う',
      '※年末年始 2026年12月28日（火）～2027年1月3（日）は運休します。',
      allDay(p([2026, 12, 28, '火'], [2027, 1, 3, '日'])),
    ],
    ['書かれていない年を補う', '※年末年始 12月28日（月）～1月3（日）は運休します。', GOOD],
    [
      '15 日間',
      '※年末年始 2026年12月20日（日）～2027年1月3（日）は運休します。',
      allDay(p([2026, 12, 20, '日'], [2027, 1, 3, '日'])),
    ],
    ['partial', NEW_YEAR, { ...GOOD, kind: 'partial' }],
    ['unclear', NEW_YEAR, { ...GOOD, kind: 'unclear' }],
    ['3 回とも一致しなかった控え', NEW_YEAR, { kind: 'unstable', periods: [] }],
    ['期間が 0 件', NEW_YEAR, allDay()],
    ['始まりと終わりの向きが逆', '※ 2027年1月3（日）～2026年12月28日（月）は運休します', allDay(p([2027, 1, 3, '日'], [2026, 12, 28, '月']))],
    ['実在しない日付', '※ 2027年2月30（火）は運休します', allDay(p([2027, 2, 30, '火']))],
    ['今日から 183 日より先', '※ 2027年8月13（金）は運休します', allDay(p([2027, 8, 13, '金']))],
  ])('%s は張らない', (_name, line, read) => {
    expect(verifyClosureRead(line, read as ClosureRead, TODAY).ok).toBe(false)
  })
})

// 見直しの指摘 1: 規則と Gemini で範囲の記号の定義を揃える（波ダッシュ・ダッシュ類・から・より・まで）
describe('範囲の記号（範囲として答えたかの裏付け）', () => {
  const RANGE = allDay(p([0, 12, 28, '月'], [0, 1, 3, '日']))
  const LIST = allDay(p([0, 12, 28, '月']), p([0, 1, 3, '日']))
  it.each([
    ['から…まで', '※ 12月28日（月）から1月3日（日）まで運休'],
    ['より…まで', '※ 12月28日（月）より1月3日（日）まで運休'],
    ['全角ダッシュ', '※ 12月28日（月）－1月3日（日）は運休'],
    ['ダッシュ', '※ 12月28日（月）―1月3日（日）は運休'],
    ['ハイフン', '※ 12月28日（月）-1月3日（日）は運休'],
    ['長音', '※ 12月28日（月）ー1月3日（日）は運休'],
    ['em ダッシュ', '※ 12月28日（月）—1月3日（日）は運休'],
  ])('%s: 規則では読まずに Gemini に回し、範囲の答えだけを通す', (_name, line) => {
    expect(closureReadTargets(c(line), undefined, TODAY)).toEqual([line])
    expect(verifyClosureRead(line, RANGE, TODAY)).toEqual({ ok: true, dates: NEW_YEAR_DAYS })
    expect(verifyClosureRead(line, LIST, TODAY).ok).toBe(false)
  })

  it('範囲の記号があるのに日付が 1 つだけの行（終わりの無い範囲）は Gemini に回さない（裏付けられず枠を使うだけ）', () => {
    for (const line of ['12月28日（月）から運休', '12月28日（月）まで運休', '12月28日（月）から当面の間運休']) {
      expect(closureReadTargets(c(line), undefined, TODAY)).toEqual([])
      expect(judgeClosureLines(c(line), TODAY)[0]!.status).toBe('unconfirmed')
    }
  })

  it('「～…まで」（範囲の記号が 2 つ）は Gemini に回さない', () => {
    const line = '※ 12月28日（月）～1月3日（日）まで運休'
    expect(closureReadTargets(c(line), undefined, TODAY)).toEqual([])
    expect(verifyClosureRead(line, RANGE, TODAY).ok).toBe(false)
  })
})

// 見直しの指摘 4: 運休の日と通常の日が同じ行にある行は Gemini に回さない（数字の裏付けは誤った答えだけを通すため）
describe('運休でない日が同じ行にある行', () => {
  it.each([
    ['通常運行', '12月28日（月）～1月3日（日）は運休します。1月4日（月）から通常運行します。'],
    ['運休の後ろに日付', '※年末年始 2026年12月28日（月）～2027年1月3（日）は運休 1月4日（月）は授業日'],
    ['<br> で連結された行', '※年末年始 12月28日（月）～1月3（日）は運休します。1月4日（月）より平常どおり'],
  ])('%s: Gemini に回さず要確認', (_name, line) => {
    expect(closureReadTargets(c(line), undefined, TODAY)).toEqual([])
    const [note] = judgeClosureLines(c(line), TODAY)
    expect(note).toMatchObject({ status: 'unconfirmed' })
  })
})

// 見直しの指摘 3: 年の書かれていない年またぎの注記（Gemini の控えの経路）
describe('年の書かれていない年またぎの注記を控えから張る', () => {
  const line = '※ 12月28日（月）～1月3（日）は運休します。'
  const read = allDay(p([0, 12, 28, '月'], [0, 1, 3, '日']))
  const cache = { [closureLineKey(line)]: { line, ...read, read_at: 'x' } }
  it.each(['2026-12-20', '2026-12-31', '2027-01-01', '2027-01-03'])('%s: 12/28〜1/3 を張り続ける', (today) => {
    expect(judgeClosureLines(c(line), today, { cache })).toEqual([
      expect.objectContaining({ status: 'confirmed', dates: NEW_YEAR_DAYS, via: 'gemini_cached' }),
    ])
  })
  it.each(['2027-01-04', '2027-01-10'])('%s: 何も出さない', (today) => {
    expect(judgeClosureLines(c(line), today, { cache })).toEqual([])
    expect(closureReadTargets(c(line), undefined, today)).toEqual([])
  })
  // 年の下限が今日 − 14 日だと、1/12 から 2027-12-28（火）と読んで要確認の warn を毎日出していた
  it('2027-01-12（過ぎて 9 日）: 控えがあっても無くても何も出さない（Gemini にも回さない）', () => {
    expect(judgeClosureLines(c(line), '2027-01-12', { cache })).toEqual([])
    expect(judgeClosureLines(c(line), '2027-01-12')).toEqual([])
    expect(closureReadTargets(c(line), undefined, '2027-01-12')).toEqual([])
  })
})

// 再確認の (A): 運休でない日付が「運休」より前にあると、数字の裏付けは運休でない日まで運休とした誤答だけを通していた
describe('日付の間に区切り・範囲の記号・曜日の括弧以外の文字がある行は Gemini に回さない', () => {
  it.each([
    ['授業日（年なし）', '12月26日（土）は授業日、12月28日（月）～1月3日（日）は運休', allDay(p([0, 12, 26, '土']), p([0, 12, 28, '月'], [0, 1, 3, '日']))],
    ['授業日（年あり）', '2027年1月4日（月）は授業日、2026年12月28日（月）～2027年1月3日（日）は運休', allDay(p([2027, 1, 4, '月']), p([2026, 12, 28, '月'], [2027, 1, 3, '日']))],
    ['1 日だけ', '12月26日（土）窓口は開室、12月28日（月）は運休', allDay(p([0, 12, 26, '土']), p([0, 12, 28, '月']))],
  ])('%s: 読まずに要確認。誤答の控えがあっても張らない', (_name, line, wrong) => {
    expect(closureReadTargets(c(line), undefined, TODAY)).toEqual([])
    const cache = { [closureLineKey(line)]: { line, ...wrong, read_at: 'x' } }
    expect(judgeClosureLines(c(line), TODAY, { cache })).toEqual([expect.objectContaining({ status: 'unconfirmed', dates: [] })])
  })

  it('間が範囲の記号・曜日の括弧だけの行（実物の年末年始、「8月13日～15（土）」）は回す', () => {
    expect(closureReadTargets(c(NEW_YEAR, '8月13日（木）～15（土）は運休いたします。'), undefined, '2026-08-01')).toEqual([
      NEW_YEAR,
      '8月13日（木）～15（土）は運休いたします。',
    ])
  })
})

// 再確認の (D): 「∼」(U+223C)・「乃至」・「迄」が範囲の記号に入っておらず、両端の 2 日だけの答えが通っていた
describe('範囲の記号「∼」「乃至」「迄」', () => {
  it.each([
    ['∼', '12月28日（月）∼1月3日（日）は運休'],
    ['乃至', '12月28日（月）乃至1月3日（日）は運休'],
    ['から…迄', '12月28日（月）から1月3日（日）迄運休'],
  ])('%s: 範囲の答えだけを通し、両端を 1 日ずつ答えたものは落とす', (_name, line) => {
    expect(verifyClosureRead(line, allDay(p([0, 12, 28, '月'], [0, 1, 3, '日'])), TODAY)).toEqual({ ok: true, dates: NEW_YEAR_DAYS })
    expect(verifyClosureRead(line, allDay(p([0, 12, 28, '月']), p([0, 1, 3, '日'])), TODAY)).toMatchObject({ ok: false })
  })
})

describe('Gemini に回す行（closureReadTargets）', () => {
  it('Gemini に回す形の行だけ。控えがあれば回さない', () => {
    const lines = [
      NEW_YEAR,
      '● 1月10日（日）は運休します', // 規則で確定する
      '● 10月20日（火）は運休します', // 過ぎた注記
      '2027年1月10日（日）は一部の便が運休', // 許可の形に合わない → メール
      '※ 12月28日、29日（火）は運休', // 列挙 → メール
      '※ 1月10（日）は運休', // 「日」の抜け、曜日あり → 回す
    ]
    expect(closureReadTargets(c(...lines), undefined, TODAY)).toEqual([NEW_YEAR, '※ 1月10（日）は運休'])
    const cache = { [closureLineKey(NEW_YEAR)]: { line: NEW_YEAR, ...GOOD, read_at: 'x' } }
    expect(closureReadTargets(c(...lines), cache, TODAY)).toEqual(['※ 1月10（日）は運休'])
  })

  it('前後の行との関係がある候補は、Gemini に回す形でも回さず、正しい答えの控えがあっても張らない', () => {
    const candidate = { line: NEW_YEAR, context: 'precedingNote' as const }
    expect(closureReadTargets([candidate], undefined, TODAY)).toEqual([])
    const cache = { [closureLineKey(NEW_YEAR)]: { line: NEW_YEAR, ...GOOD, read_at: 'x' } }
    expect(judgeClosureLines([candidate], TODAY, { cache })).toEqual([
      expect.objectContaining({ status: 'unconfirmed', dates: [], reason: expect.stringContaining('直前の行') }),
    ])
  })

  it('日付が崩れていても、条件などの語がある行は回さない（要確認のメール）', () => {
    const base = '※ 1月10（日）は運休'
    expect(closureReadTargets(c(base), undefined, TODAY)).toEqual([base])
    const lines = [
      '※ 1月10（日）は雨天時は運休',
      '※ 1月10（日）は台風接近の場合は運休',
      '※ 1月10（日）は状況により運休することがあります',
      '※年末年始 2026年12月28日（月）～2027年1月3（日）は荒天時は運休します。',
    ]
    expect(closureReadTargets(c(...lines), undefined, TODAY)).toEqual([])
    // 正しい答えの控えがあっても使わず、形の理由で要確認にする
    const stormy = lines[3]!
    const cache = { [closureLineKey(stormy)]: { line: stormy, ...GOOD, read_at: 'x' } }
    const judged = judgeClosureLines(c(...lines), TODAY, { cache })
    expect(judged.map((j) => j.status)).toEqual(lines.map(() => 'unconfirmed'))
    for (const note of judged) expect(note.reason).toContain('決まった書き方')
  })

  it('過ぎた注記は回さない', () => {
    expect(closureReadTargets(c(NEW_YEAR), undefined, '2027-01-04')).toEqual([])
  })
})

describe('控え・今回の読み取り・失敗からの判定（judgeClosureLines）', () => {
  const key = closureLineKey(NEW_YEAR)
  const record: StateClosureRead = { line: NEW_YEAR, ...GOOD, read_at: '2026-12-20T00:30:00+09:00' }
  const results = (partial: Partial<ClosureReadResults>): ClosureReadResults => ({
    fresh: new Map(),
    failures: new Map(),
    ...partial,
  })

  it('今回の読み取り（一致・多数決）', () => {
    const match = judgeClosureLines(c(NEW_YEAR), TODAY, { results: results({ fresh: new Map([[key, { record, majority: false }]]) }) })
    expect(match).toEqual([expect.objectContaining({ status: 'confirmed', dates: NEW_YEAR_DAYS, via: 'gemini_match' })])
    const majority = judgeClosureLines(c(NEW_YEAR), TODAY, { results: results({ fresh: new Map([[key, { record, majority: true }]]) }) })
    expect(majority[0]!.via).toBe('gemini_majority')
  })

  it('控え（12/29 以降、規則で読める今日以降の日付が 0 個になっても張り続ける）', () => {
    const notes = judgeClosureLines(c(NEW_YEAR), '2026-12-29', { cache: { [key]: record } })
    expect(notes).toEqual([expect.objectContaining({ status: 'confirmed', dates: NEW_YEAR_DAYS, via: 'gemini_cached' })])
  })

  it('控えの行が違う（キーの衝突・壊れた控え）なら使わない', () => {
    const notes = judgeClosureLines(c(NEW_YEAR), TODAY, { cache: { [key]: { ...record, line: '別の行' } } })
    expect(notes[0]!.status).toBe('unconfirmed')
  })

  it('読めなかった（失敗・見送り・読み取りなし）なら要確認で、理由を書く', () => {
    const failed = judgeClosureLines(c(NEW_YEAR), TODAY, { results: results({ failures: new Map([[key, '429 で失敗']]) }) })
    expect(failed[0]).toMatchObject({ status: 'unconfirmed', reason: expect.stringContaining('Gemini で読めませんでした（429 で失敗）') })
    expect(judgeClosureLines(c(NEW_YEAR), TODAY)[0]!.reason).toContain('読み取りを行っていません')
  })

  it('控えの答えも毎回検査する（作り話の控えは張らない）', () => {
    const bad = { ...record, periods: [p([2026, 12, 28, '月'], [2027, 1, 4, '月'])] }
    const notes = judgeClosureLines(c(NEW_YEAR), TODAY, { cache: { [key]: bad } })
    expect(notes[0]).toMatchObject({ status: 'unconfirmed', reason: expect.stringContaining('確かめられませんでした') })
  })

  it('終わりの日が過ぎた注記は、控えがあっても何もしない', () => {
    expect(judgeClosureLines(c(NEW_YEAR), '2027-01-04', { cache: { [key]: record } })).toEqual([])
  })
})

describe('読み取りの実行（readClosureLines）', () => {
  const options = { noReaderReason: 'SKIP_OCR=1 のため読み取りませんでした', skipReason: () => null, runAt: 'RUN' }
  const key = closureLineKey(NEW_YEAR)

  it('読み取りの口が無い（SKIP_OCR・鍵なし）なら呼ばずに失敗にする', async () => {
    const results = await readClosureLines([NEW_YEAR], null, options)
    expect(results.fresh.size).toBe(0)
    expect(results.failures.get(key)).toBe('SKIP_OCR=1 のため読み取りませんでした')
  })

  it('締切・呼び出し上限の後は呼ばずに見送る', async () => {
    const reader: ClosureReader = { readClosureNote: vi.fn() }
    const results = await readClosureLines([NEW_YEAR], reader, { ...options, skipReason: () => '上限に達したため読み取りをスキップしました' })
    expect(reader.readClosureNote).not.toHaveBeenCalled()
    expect(results.failures.get(key)).toContain('上限')
  })

  it('例外を投げても外へ出さず、失敗にする（控えには残さない）', async () => {
    const reader: ClosureReader = { readClosureNote: vi.fn().mockRejectedValue(new Error('boom')) }
    const results = await readClosureLines([NEW_YEAR], reader, options)
    expect(results.failures.get(key)).toContain('boom')
    expect(results.fresh.size).toBe(0)
  })

  it('ok:false（呼び出しの失敗・形の崩れた応答）は失敗、3 回とも不一致は unstable として控えに残す', async () => {
    const failing: ClosureReader = {
      readClosureNote: vi.fn().mockResolvedValue({ ok: false, attempts: 1, majority: false, unstable: false, reason: '応答が JSON ではありません' }),
    }
    expect((await readClosureLines([NEW_YEAR], failing, options)).failures.get(key)).toContain('JSON')
    const unstable: ClosureReader = {
      readClosureNote: vi.fn().mockResolvedValue({ ok: false, attempts: 3, majority: false, unstable: true, reason: '不一致' }),
    }
    const results = await readClosureLines([NEW_YEAR], unstable, options)
    expect(results.fresh.get(key)).toEqual({ record: { line: NEW_YEAR, kind: 'unstable', periods: [], read_at: 'RUN' }, majority: false })
  })

  it('読めた行は控えの形にする', async () => {
    const reader: ClosureReader = {
      readClosureNote: vi.fn().mockResolvedValue({ ok: true, read: GOOD, attempts: 3, majority: true, unstable: false }),
    }
    const results = await readClosureLines([NEW_YEAR], reader, options)
    expect(results.fresh.get(key)).toEqual({ record: { line: NEW_YEAR, ...GOOD, read_at: 'RUN' }, majority: true })
  })
})

describe('控えの寿命（nextClosureReads）', () => {
  const record = (line: string): StateClosureRead => ({ line, ...GOOD, read_at: 'x' })
  const prev = { [closureLineKey('A')]: record('A'), [closureLineKey('B')]: record('B') }

  it('ページから消えた行の控えを捨て、今回読めた分を足す。空なら undefined', () => {
    const fresh = new Map([[closureLineKey('C'), { record: record('C'), majority: false }]])
    expect(Object.values(nextClosureReads(prev, ['A', 'C'], { fresh, failures: new Map() }) ?? {}).map((r) => r.line).sort()).toEqual([
      'A',
      'C',
    ])
    expect(nextClosureReads(prev, [], undefined)).toBeUndefined()
  })

  it('古い state（控えが無い）を読める', () => {
    expect(nextClosureReads(undefined, ['A'], undefined)).toBeUndefined()
  })

  it('形の合わない控えは捨てる（元の値の形はそのまま残す）', () => {
    const broken = { ...prev, [closureLineKey('D')]: { line: 'D', kind: 'all_day', periods: null, read_at: 'x' } }
    expect(nextClosureReads(broken, ['A', 'D'], undefined)).toEqual({ [closureLineKey('A')]: record('A') })
  })
})

// 見直しの指摘 7: 壊れた控え（periods が null・[null]、控えそのものが配列）で例外にならず、捨てて読み直す
describe('壊れた控え（usableClosureReads）', () => {
  const key = closureLineKey(NEW_YEAR)
  it.each([
    ['periods が null', { line: NEW_YEAR, kind: 'all_day', periods: null, read_at: 'x' }],
    ['periods が [null]', { line: NEW_YEAR, kind: 'all_day', periods: [null], read_at: 'x' }],
    ['kind が無い', { line: NEW_YEAR, periods: [], read_at: 'x' }],
    ['月が文字列', { line: NEW_YEAR, kind: 'all_day', periods: [{ ...GOOD.periods[0]!, start_month: '12' }], read_at: 'x' }],
    ['控えが null', null],
  ])('%s: 判定は例外にならず要確認、Gemini で読み直す対象にする', (_name, value) => {
    const cache = { [key]: value }
    expect(() => judgeClosureLines(c(NEW_YEAR), TODAY, { cache })).not.toThrow()
    expect(judgeClosureLines(c(NEW_YEAR), TODAY, { cache })[0]).toMatchObject({
      status: 'unconfirmed',
      reason: expect.stringContaining('読み取りを行っていません'),
    })
    expect(closureReadTargets(c(NEW_YEAR), cache, TODAY)).toEqual([NEW_YEAR])
    expect(usableClosureReads(cache)).toEqual({ reads: {}, dropped: [key] })
  })

  it('控え全体が配列・文字列でも例外にならない', () => {
    expect(usableClosureReads([GOOD]).reads).toEqual({})
    expect(usableClosureReads('x').reads).toEqual({})
    expect(closureReadTargets(c(NEW_YEAR), [GOOD], TODAY)).toEqual([NEW_YEAR])
  })
})
