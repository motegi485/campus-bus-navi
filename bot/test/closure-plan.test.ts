/**
 * FR-2 の 7【v1.33】運休の注記を、buildPlan が全便運休の override と警告にするところ（監査の F201）。
 * 実物の年末年始の行（「1月3（日）」の「日」が抜けた文）と、規則で確定する行で、人の指定・イベントとの重なり・
 * 注記の消失・古い state を固定する。ネットワーク・書き込みには触れない。
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLOSURE_VIA_LABEL, closureLineKey, closureReadTargets, type ClosureReadResults } from '../src/closureNotes.js'
import { extractLinks } from '../src/extractLinks.js'
import { buildPlan, type PlanInput } from '../src/plan.js'
import { buildReport } from '../src/report.js'
import { eachDate } from '../src/time.js'
import type { State, StateClosureRead } from '../src/types.js'

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')
const SNAPSHOT_1220 = readFileSync(path.join(FIXTURES, 'page_snapshot_20261220.html'), 'utf-8')

const NEW_YEAR = '※年末年始 2026年12月28日（月）～2027年1月3（日）は運休します。'
const NEW_YEAR_DAYS = eachDate('2026-12-28', '2027-01-03')
/** いまの calendar_rules.json の人の指定（12/28〜1/3 は全便運休、1/4 は冬季休暇の平日） */
const HUMAN_NEW_YEAR: Record<string, string> = {
  ...Object.fromEntries(NEW_YEAR_DAYS.map((date) => [date, 'timetable_closed'])),
  '2027-01-04': 'timetable_vacation_winter_weekday',
}

/** closureLines は候補の行（前後の行との関係なし） */
function plan({ closureLines, ...options }: Partial<PlanInput> & { closureLines: string[]; today: string }) {
  return buildPlan({
    decisions: [],
    intermediates: new Map(),
    state: { version: 1 },
    liveOverrides: {},
    holidays: [],
    runAt: `${options.today}T00:30:00+09:00`,
    readTimetable: () => null,
    timetableExists: () => true,
    ...options,
    closureCandidates: closureLines.map((line) => ({ line })),
  })
}

const codes = (planned: ReturnType<typeof plan>) => planned.warnings.map((w) => w.code)
const closureWarnings = (planned: ReturnType<typeof plan>) => planned.warnings.filter((w) => w.code.startsWith('closure_note_'))

describe('実物の年末年始の行（2026-12-20 のページ）', () => {
  it('抽出すると候補は年末年始の行だけ', () => {
    expect(extractLinks(SNAPSHOT_1220, undefined, '2026-12-20').closureCandidates).toEqual([{ line: NEW_YEAR }])
  })

  // 規則では「1月3（日）」を読めないので要確認。人の指定で行の日がすべて埋まっていれば警告は出ない
  it.each([
    ['2026-12-20', true, []],
    ['2026-12-20', false, ['closure_note_unconfirmed']],
    // 12/28 が過ぎて、規則で読める今日以降の日付が 0 個になった日も、緩く読んだ 1/3 で要確認を続ける
    ['2026-12-29', true, []],
    ['2026-12-29', false, ['closure_note_unconfirmed']],
    // 終わりの日が過ぎたら、張らず、警告も出さない
    ['2027-01-04', true, []],
    ['2027-01-04', false, []],
  ])('今日 %s・人の指定 %s → 警告 %j、Bot は運休を張らない', (today, human, expected) => {
    const planned = plan({ closureLines: [NEW_YEAR], today, liveOverrides: human ? { ...HUMAN_NEW_YEAR } : {} })
    expect(closureWarnings(planned).map((w) => w.code)).toEqual(expected)
    expect(planned.calendar.managed.closed).toEqual({})
    expect(planned.calendar.changes.filter((c) => c.op !== 'skip')).toEqual([])
    if (human) expect(planned.calendar.nextOverrides).toEqual(HUMAN_NEW_YEAR)
    expect(planned.closureNotes.map((n) => n.status)).toEqual(today === '2027-01-04' ? [] : ['unconfirmed'])
  })

  it('要確認の警告に、読めた今日以降の日付と元の文を書く', () => {
    const planned = plan({ closureLines: [NEW_YEAR], today: '2026-12-29' })
    const [warning] = closureWarnings(planned)
    expect(warning!.level).toBe('warn')
    expect(warning!.message).toContain('読めた今日以降の日付: 2026-12-29, 2026-12-30, 2026-12-31, 2027-01-01, 2027-01-02, 2027-01-03')
    expect(warning!.message).toContain(`「${NEW_YEAR}」`)
  })

  it('人の指定が一部の日だけなら、警告は止まらない', () => {
    const planned = plan({ closureLines: [NEW_YEAR], today: '2026-12-20', liveOverrides: { '2026-12-28': 'timetable_closed' } })
    expect(closureWarnings(planned).map((w) => w.code)).toEqual(['closure_note_unconfirmed'])
  })

  it('人の削除の記録（suppressed）も人が見た日として数える', () => {
    const { '2027-01-01': _deleted, ...rest } = HUMAN_NEW_YEAR
    const planned = plan({
      closureLines: [NEW_YEAR],
      today: '2026-12-20',
      liveOverrides: rest,
      state: { version: 1, suppressed_overrides: { '2027-01-01': 'timetable_holiday' } },
    })
    expect(closureWarnings(planned)).toEqual([])
  })

  it('Bot の管理キー（長期休暇など）は人が見た日として数えない', () => {
    const managed = Object.fromEntries(NEW_YEAR_DAYS.map((date) => [date, 'timetable_vacation_winter_weekday']))
    const planned = plan({
      closureLines: [NEW_YEAR],
      today: '2026-12-20',
      liveOverrides: { ...managed },
      state: { version: 1, managed_overrides: { special: {}, event: {}, vacation: managed, holiday: {} } },
    })
    expect(closureWarnings(planned).map((w) => w.code)).toEqual(['closure_note_unconfirmed'])
  })
})

describe('実物の年末年始の行 × Gemini（控えあり・控えなし・API 失敗）× 人の指定', () => {
  const key = closureLineKey(NEW_YEAR)
  const READ = {
    kind: 'all_day',
    periods: [
      {
        start_year: 2026,
        start_month: 12,
        start_day: 28,
        start_weekday: '月',
        end_year: 2027,
        end_month: 1,
        end_day: 3,
        end_weekday: '日',
      },
    ],
  }
  const record: StateClosureRead = { line: NEW_YEAR, ...READ, read_at: '2026-12-20T00:30:00+09:00' }
  const cached: State = { version: 1, closure_reads: { [key]: record } }
  const freshRead: ClosureReadResults = { fresh: new Map([[key, { record, majority: false }]]), failures: new Map() }
  const apiFailed: ClosureReadResults = { fresh: new Map(), failures: new Map([[key, 'Gemini の呼び出しに失敗しました: 503']]) }

  type Source = 'cached' | 'fresh' | 'none' | 'failed'
  const input = (source: Source): Partial<PlanInput> => {
    if (source === 'cached') return { state: cached }
    if (source === 'fresh') return { closureReads: freshRead }
    if (source === 'failed') return { closureReads: apiFailed }
    return {}
  }

  // [今日, 読み取り, 人の指定, Bot が全便運休にする日, 運休の注記の警告]
  it.each<[string, Source, boolean, string[], string[]]>([
    ['2026-12-20', 'fresh', false, NEW_YEAR_DAYS, []],
    ['2026-12-20', 'fresh', true, [], []],
    ['2026-12-20', 'cached', false, NEW_YEAR_DAYS, []],
    ['2026-12-20', 'cached', true, [], []],
    ['2026-12-20', 'none', false, [], ['closure_note_unconfirmed']],
    ['2026-12-20', 'none', true, [], []],
    ['2026-12-20', 'failed', false, [], ['closure_note_unconfirmed']],
    ['2026-12-20', 'failed', true, [], []],
    // 12/29: 規則で読める今日以降の日付は 0 個。控えがあれば残りの日を張り続け、無ければ要確認
    ['2026-12-29', 'cached', false, eachDate('2026-12-29', '2027-01-03'), []],
    ['2026-12-29', 'cached', true, [], []],
    ['2026-12-29', 'none', false, [], ['closure_note_unconfirmed']],
    ['2026-12-29', 'none', true, [], []],
    ['2026-12-29', 'failed', false, [], ['closure_note_unconfirmed']],
    ['2026-12-29', 'failed', true, [], []],
    // 1/4 以降は張らず、警告も出さない
    ['2027-01-04', 'cached', false, [], []],
    ['2027-01-04', 'cached', true, [], []],
    ['2027-01-04', 'none', false, [], []],
    ['2027-01-04', 'failed', true, [], []],
  ])('今日 %s・読み取り %s・人の指定 %s', (today, source, human, closed, expected) => {
    const planned = plan({
      closureLines: [NEW_YEAR],
      today,
      liveOverrides: human ? { ...HUMAN_NEW_YEAR } : {},
      ...input(source),
    })
    expect(Object.keys(planned.calendar.managed.closed ?? {})).toEqual(closed)
    for (const date of closed) expect(planned.calendar.nextOverrides[date]).toBe('timetable_closed')
    if (human) expect(planned.calendar.nextOverrides).toEqual(HUMAN_NEW_YEAR)
    expect(closureWarnings(planned).map((w) => w.code)).toEqual(expected)
  })

  it('今回読めた答えを控えに残し、翌日はその控えで張る（同じ日の再実行でも state は変わらない）', () => {
    const first = plan({ closureLines: [NEW_YEAR], today: '2026-12-20', closureReads: freshRead })
    expect(first.nextState.closure_reads).toEqual({ [key]: record })
    expect(first.closureNotes[0]!.via).toBe('gemini_match')
    const next = plan({
      closureLines: [NEW_YEAR],
      today: '2026-12-21',
      state: first.nextState,
      liveOverrides: first.calendar.nextOverrides,
    })
    expect(next.closureNotes[0]).toMatchObject({ via: 'gemini_cached', closedDates: NEW_YEAR_DAYS })
    expect(next.calendar.changes).toEqual([])
    expect(next.nextState.closure_reads).toEqual(first.nextState.closure_reads)
  })

  it('API が失敗した回は控えを作らない（翌日に読み直す）', () => {
    const planned = plan({ closureLines: [NEW_YEAR], today: '2026-12-20', closureReads: apiFailed })
    expect(planned.nextState.closure_reads).toBeUndefined()
    expect(closureWarnings(planned)[0]!.message).toContain('Gemini で読めませんでした（Gemini の呼び出しに失敗しました: 503）')
  })

  it('行がページから消えたら控えを捨て、張っていた今日以降の運休を外して closure_note_removed を出す', () => {
    const first = plan({ closureLines: [NEW_YEAR], today: '2026-12-29', state: cached })
    const removed = plan({
      closureLines: [],
      today: '2026-12-30',
      state: first.nextState,
      liveOverrides: first.calendar.nextOverrides,
    })
    expect(removed.nextState.closure_reads).toBeUndefined()
    expect(removed.calendar.nextOverrides).toEqual({})
    expect(closureWarnings(removed).map((w) => w.code)).toEqual(['closure_note_removed'])
  })

  it('3 回とも一致しなかった控えは張らず、要確認にする（読み直さない）', () => {
    const planned = plan({
      closureLines: [NEW_YEAR],
      today: '2026-12-20',
      state: { version: 1, closure_reads: { [key]: { line: NEW_YEAR, kind: 'unstable', periods: [], read_at: 'x' } } },
    })
    expect(planned.calendar.managed.closed).toEqual({})
    expect(closureWarnings(planned)[0]!.message).toContain('3 回読んでも結果が一致しませんでした')
    expect(closureReadTargets([{ line: NEW_YEAR }], planned.nextState.closure_reads, '2026-12-21')).toEqual([])
  })

  // 見直しの指摘 7: 壊れた控えで実行が例外にならない
  it('形の合わない控え（periods が null）は捨てて info を出し、要確認にする（例外にしない）', () => {
    const planned = plan({
      closureLines: [NEW_YEAR],
      today: '2026-12-20',
      state: {
        version: 1,
        closure_reads: { [key]: { line: NEW_YEAR, kind: 'all_day', periods: null, read_at: 'x' } as unknown as StateClosureRead },
      },
    })
    expect(planned.nextState.closure_reads).toBeUndefined()
    expect(planned.warnings.filter((w) => w.code === 'closure_read_discarded').map((w) => w.level)).toEqual(['info'])
    expect(closureWarnings(planned).map((w) => w.code)).toEqual(['closure_note_unconfirmed'])
  })

  it('Gemini で張った日のメールの表に「読み方」を出す', () => {
    const planned = plan({ closureLines: [NEW_YEAR], today: '2026-12-20', closureReads: freshRead })
    const report = buildReport({
      runAt: '2026-12-20T00:30:00+09:00',
      fallbackUsed: false,
      files: [],
      overrideChanges: planned.calendar.changes,
      deletions: [],
      warnings: planned.warnings,
      ocrStats: { matched: 0, total: 0, majority: 0 },
      validationFailures: [],
      closureNotes: planned.closureNotes.map((n) => ({
        line: n.line,
        ...(n.via ? { via: CLOSURE_VIA_LABEL[n.via] } : {}),
        closedDates: n.closedDates,
      })),
    })
    expect(report).toContain(`| ${NEW_YEAR_DAYS.join(', ')} | ${NEW_YEAR} | Gemini・一致 |`)
  })
})

describe('規則で確定した行', () => {
  const TODAY = '2026-10-03'
  const LINE = '● 10月20日（火）～10月21日（水）は運休します'

  it('今日以降の日を全便運休にし、通知メールの表と確認する点に載せる（警告は出さない）', () => {
    const planned = plan({ closureLines: [LINE], today: TODAY })
    expect(planned.calendar.nextOverrides).toEqual({ '2026-10-20': 'timetable_closed', '2026-10-21': 'timetable_closed' })
    expect(planned.nextState.managed_overrides?.closed).toEqual(planned.calendar.nextOverrides)
    expect(closureWarnings(planned)).toEqual([])
    expect(planned.closureNotes).toEqual([
      expect.objectContaining({ status: 'confirmed', via: 'rule', closedDates: ['2026-10-20', '2026-10-21'], conflictDates: [] }),
    ])
    const report = buildReport({
      runAt: `${TODAY}T00:30:00+09:00`,
      fallbackUsed: false,
      files: [],
      overrideChanges: planned.calendar.changes,
      deletions: [],
      warnings: planned.warnings,
      ocrStats: { matched: 0, total: 0, majority: 0 },
      validationFailures: [],
      closureNotes: planned.closureNotes.map((n) => ({ line: n.line, via: '規則', closedDates: n.closedDates })),
    })
    expect(report).toContain('### 全便運休にした日（運休の注記）')
    expect(report).toContain('| 2026-10-20, 2026-10-21 | ● 10月20日（火）～10月21日（水）は運休します | 規則 |')
    expect(report).toContain('全便運休にした日（運休の注記）が、掲載ページの注記と合っているか')
  })

  it('同じ日にもう一度実行しても何も変わらない（state に運休の日付を持たない）', () => {
    const first = plan({ closureLines: [LINE], today: TODAY })
    const second = plan({
      closureLines: [LINE],
      today: TODAY,
      state: first.nextState,
      liveOverrides: first.calendar.nextOverrides,
    })
    expect(second.calendar.changes).toEqual([])
    expect(second.nextState).toEqual(first.nextState)
    expect(second.warnings).toEqual([])
  })

  it('人の指定がある日は手動が勝ち、表にも載せない', () => {
    const planned = plan({ closureLines: [LINE], today: TODAY, liveOverrides: { '2026-10-20': 'timetable_weekday' } })
    expect(planned.calendar.nextOverrides['2026-10-20']).toBe('timetable_weekday')
    expect(planned.closureNotes[0]!.closedDates).toEqual(['2026-10-21'])
    expect(codes(planned)).toContain('override_conflict_manual_wins')
    expect(closureWarnings(planned)).toEqual([])
  })

  /** state.events に 10/20 のイベントがある（Bot が取り込んだイベントの日） */
  const withEvent: State = {
    version: 1,
    events: {
      '2026-10-20': {
        url: 'https://www.fukuyama-u.ac.jp/e.jpg',
        sha256: 's',
        label: '行事',
        dates: ['2026-10-20'],
        derived: ['timetable_event_20261020'],
        processed_at: 'x',
      },
    },
    managed_overrides: { special: {}, event: { '2026-10-20': 'timetable_event_20261020' }, vacation: {}, holiday: {} },
  }

  it('Bot が取り込んだイベントの日と重なる日だけ張らず、要確認（closure_note_conflict）にする', () => {
    const planned = plan({
      closureLines: [LINE],
      today: TODAY,
      state: withEvent,
      liveOverrides: { '2026-10-20': 'timetable_event_20261020' },
      extractionHealthy: false,
    })
    expect(planned.calendar.nextOverrides['2026-10-20']).toBe('timetable_event_20261020')
    expect(planned.calendar.nextOverrides['2026-10-21']).toBe('timetable_closed')
    expect(planned.closureNotes[0]).toMatchObject({ conflictDates: ['2026-10-20'], closedDates: ['2026-10-21'] })
    const conflict = closureWarnings(planned)
    expect(conflict.map((w) => w.code)).toEqual(['closure_note_conflict'])
    expect(conflict[0]!.message).toContain('2026-10-20')
  })

  it('重なる日に人の指定があれば、重なりの警告は出さない', () => {
    const planned = plan({
      closureLines: [LINE],
      today: TODAY,
      state: withEvent,
      liveOverrides: { '2026-10-20': 'timetable_closed' },
      extractionHealthy: false,
    })
    expect(planned.calendar.nextOverrides['2026-10-20']).toBe('timetable_closed')
    expect(closureWarnings(planned)).toEqual([])
  })

  it('注記が消えたら、今日以降の運休を外して closure_note_removed（warn）を出す', () => {
    const first = plan({ closureLines: [LINE], today: TODAY })
    const removed = plan({
      closureLines: [],
      today: '2026-10-21',
      state: first.nextState,
      liveOverrides: first.calendar.nextOverrides,
    })
    expect(removed.calendar.nextOverrides).toEqual({})
    expect(closureWarnings(removed).map((w) => `${w.level}:${w.code}`)).toEqual(['warn:closure_note_removed'])
    expect(closureWarnings(removed)[0]!.message).toContain('2026-10-21 を')
    expect(closureWarnings(removed)[0]!.message).not.toContain('2026-10-20')
  })

  it('注記が要確認に変わったときも外し、外したことと要確認の両方を知らせる', () => {
    const first = plan({ closureLines: [LINE], today: TODAY })
    const changed = plan({
      closureLines: ['● 10月20日（火）～10月21日（水）は一部の便が運休します'],
      today: TODAY,
      state: first.nextState,
      liveOverrides: first.calendar.nextOverrides,
    })
    expect(changed.calendar.nextOverrides).toEqual({})
    expect(closureWarnings(changed).map((w) => w.code).sort()).toEqual(['closure_note_removed', 'closure_note_unconfirmed'])
  })

  it('古い state（managed_overrides に closed が無い）を読める', () => {
    const planned = plan({
      closureLines: [LINE],
      today: TODAY,
      state: { version: 1, managed_overrides: { special: {}, event: {}, vacation: {}, holiday: {} } },
    })
    expect(planned.nextState.managed_overrides?.closed).toEqual({
      '2026-10-20': 'timetable_closed',
      '2026-10-21': 'timetable_closed',
    })
  })
})
