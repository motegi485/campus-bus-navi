import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { calculateOverrides, isPastCleanupOnly, type CalendarInput } from '../src/calendar.js'
import type { CalendarRules, Holiday, ManagedOverrides, State } from '../src/types.js'

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')
const liveRules = JSON.parse(readFileSync(path.join(FIXTURES, 'calendar_rules_live.json'), 'utf-8')) as CalendarRules

const TODAY = '2026-08-01'

/** 2026年の祝日（内閣府CSV由来の抜粋） */
const HOLIDAYS: Holiday[] = [
  { date: '2026-07-20', name: '海の日' },
  { date: '2026-08-11', name: '山の日' },
  { date: '2026-09-21', name: '敬老の日' },
  { date: '2026-09-22', name: '休日' },
  { date: '2026-09-23', name: '秋分の日' },
  { date: '2026-10-12', name: 'スポーツの日' },
]

const managed = (partial: Partial<ManagedOverrides> = {}): ManagedOverrides => ({
  special: {},
  event: {},
  vacation: {},
  holiday: {},
  ...partial,
})

function run(overrides: Partial<CalendarInput> = {}) {
  const input: CalendarInput = {
    liveOverrides: { ...liveRules.overrides },
    state: { version: 1 },
    holidays: HOLIDAYS,
    today: TODAY,
    timetableExists: () => true,
    ...overrides,
  }
  return calculateOverrides(input)
}

describe('通知用のカレンダー変更分類', () => {
  it('過去日の削除だけなら定期剪定として扱う', () => {
    expect(
      isPastCleanupOnly(
        [
          { date: '2026-07-31', op: 'remove', id: 'timetable_vacation_summer_weekday' },
          // skip は calendar_rules.json の実変更ではない
          { date: '2026-08-11', op: 'skip', id: 'timetable_holiday' },
        ],
        [],
        TODAY,
      ),
    ).toBe(true)
  })

  // イベントの翌日の掃除: 前日の override の削除と、前日の event ファイルの削除
  const pastRemove = { date: '2026-07-31', op: 'remove' as const, id: 'timetable_event_20260731' }
  const pastDelete = { op: 'delete' as const, fileName: 'timetable_event_20260731.json', kind: 'event' as const }

  it('過去日の override の削除と、過去日の event ファイルの削除だけなら定期剪定として扱う', () => {
    expect(isPastCleanupOnly([pastRemove], [pastDelete], TODAY)).toBe(true)
  })

  it('過去日の event ファイルの削除だけでも定期剪定として扱う', () => {
    expect(isPastCleanupOnly([], [pastDelete], TODAY)).toBe(true)
  })

  it.each([
    ['今日の event ファイルの削除', [pastRemove], [{ ...pastDelete, fileName: 'timetable_event_20260801.json' }]],
    ['未来日の event ファイルの削除（撤去）', [pastRemove], [pastDelete, { ...pastDelete, fileName: 'timetable_event_20260805.json' }]],
    ['ファイルの書込みが混ざる', [pastRemove], [pastDelete, { op: 'update' as const, fileName: 'timetable_weekday.json', kind: 'regular' as const }]],
    ['event 以外のファイルの削除', [pastRemove], [{ ...pastDelete, fileName: 'timetable_weekday.json' }]],
    ['未来日の override の追加が混ざる', [pastRemove, { date: '2026-08-02', op: 'add' as const, id: 'timetable_holiday' }], [pastDelete]],
  ])('%s は今日以降に関わるので通知対象にする', (_label, changes, plans) => {
    expect(isPastCleanupOnly(changes, plans, TODAY)).toBe(false)
  })

  it.each([
    ['変更なし', []],
    ['skip のみ', [{ date: '2026-08-11', op: 'skip' as const, id: 'timetable_holiday' }]],
    ['今日の削除', [{ date: TODAY, op: 'remove' as const, id: 'timetable_special' }]],
    ['未来日の削除', [{ date: '2026-08-02', op: 'remove' as const, id: 'timetable_special' }]],
    ['未来日の追加', [{ date: '2026-08-02', op: 'add' as const, id: 'timetable_holiday' }]],
    [
      '過去日の削除と未来日の追加の混在',
      [
        { date: '2026-07-31', op: 'remove' as const, id: 'timetable_holiday' },
        { date: '2026-08-02', op: 'add' as const, id: 'timetable_holiday' },
      ],
    ],
  ])('%s は通知対象外の定期剪定だけとは扱わない', (_label, changes) => {
    expect(isPastCleanupOnly(changes, [], TODAY)).toBe(false)
  })

  it('日付が進んで前日分だけ消える実運用ケースを定期剪定と判定する', () => {
    const timetableId = 'timetable_vacation_summer_weekday'
    const liveOverrides = {
      '2026-09-01': timetableId,
      '2026-09-02': timetableId,
    }
    const prevManaged = managed({ vacation: { ...liveOverrides } })
    const state: State = {
      version: 1,
      vacations: {
        summer: {
          url: 'u',
          sha256: 's',
          period: { start: '2026-09-01', end: '2026-09-02' },
          derived: [timetableId],
          processed_at: 'x',
        },
      },
    }

    const result = run({
      liveOverrides,
      prevManaged,
      state,
      holidays: [],
      today: '2026-09-02',
    })

    expect(result.nextOverrides).toEqual({ '2026-09-02': timetableId })
    expect(result.changes).toEqual([
      { date: '2026-09-01', op: 'remove', id: timetableId, reason: '過去日付の管理キー' },
    ])
    expect(isPastCleanupOnly(result.changes, [], '2026-09-02')).toBe(true)
  })
})

describe('テスト6: calendar（FR-9）', () => {
  it('(a) 手動キーは不可侵（過去日でも保持し、値も変えない）', () => {
    const result = run()
    // live スナップショットの手動キーがすべて残る
    for (const [date, id] of Object.entries(liveRules.overrides)) {
      expect(result.nextOverrides[date], date).toBe(id)
    }
    expect(result.nextOverrides['2026-05-02']).toBe('timetable_weekday')
    // 管理集合には入れない
    expect(Object.keys(result.managed.holiday)).not.toContain('2026-05-02')
  })

  it('(b) 優先順位: 同日に event と vacation と祝日があれば event が勝つ', () => {
    const state: State = {
      version: 1,
      events: {
        '2026-09-21': {
          url: 'u',
          sha256: 's',
          label: 'OC',
          dates: ['2026-09-21'],
          derived: ['timetable_event_20260921'],
          processed_at: 'x',
        },
      },
      vacations: {
        summer: {
          url: 'u',
          sha256: 's',
          period: { start: '2026-08-17', end: '2026-09-23' },
          derived: [],
          processed_at: 'x',
        },
      },
    }
    const result = run({ state })
    expect(result.nextOverrides['2026-09-21']).toBe('timetable_event_20260921')
    expect(result.managed.event['2026-09-21']).toBe('timetable_event_20260921')
    // 祝日である 09-22/09-23 は vacation の休日ダイヤになる（祝日 baseline より vacation が優先）
    expect(result.nextOverrides['2026-09-22']).toBe('timetable_vacation_summer_holiday')
    expect(result.nextOverrides['2026-09-23']).toBe('timetable_vacation_summer_holiday')
    // 期間内の平日は平日ダイヤ、土日は休日ダイヤ
    expect(result.nextOverrides['2026-08-18']).toBe('timetable_vacation_summer_weekday') // 火
    expect(result.nextOverrides['2026-08-22']).toBe('timetable_vacation_summer_holiday') // 土
    // 期間内の祝日（山の日 8/11）は期間外なので祝日 baseline のまま
    expect(result.nextOverrides['2026-08-11']).toBe('timetable_holiday')
  })

  it('(b2) 長期休暇期間内の平日祝日は休日ダイヤになる', () => {
    const state: State = {
      version: 1,
      vacations: {
        summer: {
          url: 'u',
          sha256: 's',
          period: { start: '2026-08-10', end: '2026-08-14' },
          derived: [],
          processed_at: 'x',
        },
      },
    }
    const result = run({ state })
    expect(result.nextOverrides['2026-08-10']).toBe('timetable_vacation_summer_weekday') // 月
    expect(result.nextOverrides['2026-08-11']).toBe('timetable_vacation_summer_holiday') // 火・山の日
    expect(result.nextOverrides['2026-08-12']).toBe('timetable_vacation_summer_weekday') // 水
  })

  it('(c) 改ざん検知: 管理キーの値が変えられていたら手動化し、Bot は元に戻さない', () => {
    const liveOverrides = { ...liveRules.overrides, '2026-10-12': 'timetable_weekday' }
    const prevManaged = managed({ holiday: { '2026-10-12': 'timetable_holiday' } })
    const result = run({ liveOverrides, prevManaged })

    expect(result.nextOverrides['2026-10-12']).toBe('timetable_weekday') // 人の値のまま
    expect(result.managed.holiday['2026-10-12']).toBeUndefined() // 管理から外れる
    expect(result.warnings.some((w) => w.code === 'managed_override_modified')).toBe(true)
  })

  it('(c2) 管理キーが人に削除されていたら再追加せず、抑止リストに記録する', () => {
    const prevManaged = managed({ holiday: { '2026-10-12': 'timetable_holiday' } })
    // live には 2026-10-12 が無い（人が削除した）
    const result = run({ prevManaged })
    expect(result.nextOverrides['2026-10-12']).toBeUndefined()
    expect(result.suppressed['2026-10-12']).toBe('timetable_holiday')
    expect(result.warnings.some((w) => w.code === 'managed_override_deleted')).toBe(true)
  })

  it('(c2b) 人が学年暦の授業日を消した祝日は、祝日 baseline も張らず、曜日の既定になる（警告でそう案内する）', () => {
    // 抑止は日付単位。誤った指定を直すときは、削除ではなく値を書き換えるよう案内する
    const prevManaged = { ...managed(), academic: { '2026-10-12': 'timetable_weekday' } }
    const result = run({ prevManaged })
    expect(result.nextOverrides['2026-10-12']).toBeUndefined()
    expect(result.managed.holiday['2026-10-12']).toBeUndefined()
    const warning = result.warnings.find((w) => w.code === 'managed_override_deleted')!
    expect(warning.message).toContain('曜日の既定のダイヤになります')
    expect(warning.message).toContain('削除せずに値を書き換えてください')
    expect(warning.message).not.toContain('特別ダイヤにしません')
  })

  it('(c2b2) 人が特別ダイヤの日を消したら、特別ダイヤだけを抑止し、ほかの段のダイヤを張る（警告でそう案内する）', () => {
    // live には 2026-10-12 が無い（人が削除した）。10/12 は祝日なので祝日 baseline が張られる
    const prevManaged = managed({ special: { '2026-10-12': 'timetable_special' } })
    const result = run({ prevManaged })
    expect(result.suppressed['2026-10-12']).toBe('timetable_special')
    expect(result.nextOverrides['2026-10-12']).toBe('timetable_holiday')
    const warning = result.warnings.find((w) => w.code === 'managed_override_deleted')!
    expect(warning.message).toContain('特別ダイヤにしません')
    expect(warning.message).toContain('ほかの段のダイヤは張ります')
    expect(warning.message).not.toContain('曜日の既定のダイヤになります')
    expect(warning.message).not.toContain('削除せずに値を書き換えてください')
  })

  it('(c2c) 今日以降の管理キーが計算から外れたときの理由は、原因を断定しない', () => {
    // 長期休暇の期間が短くなり、9/23 が外れた（TODAY = 2026-08-01）
    const prevManaged = managed({ vacation: { '2026-09-23': 'timetable_vacation_summer_holiday' } })
    const liveOverrides = { ...liveRules.overrides, '2026-09-23': 'timetable_vacation_summer_holiday' }
    const result = run({ liveOverrides, prevManaged, holidays: [] })
    expect(result.changes).toContainEqual({
      date: '2026-09-23',
      op: 'remove',
      id: 'timetable_vacation_summer_holiday',
      reason: '今日以降の管理キー（Bot の計算から外れた）',
    })
    expect(isPastCleanupOnly(result.changes, [], TODAY)).toBe(false)
  })

  it('(c3) 抑止リストにある日付は次回以降も再生成しない（削除が恒久的に効く）', () => {
    // 前回の実行で抑止リストに入った状態から再実行する
    const result = run({ prevSuppressed: { '2026-10-12': 'timetable_holiday' } })
    expect(result.nextOverrides['2026-10-12']).toBeUndefined()
    expect(result.suppressed['2026-10-12']).toBe('timetable_holiday')
    // 他の祝日は通常どおり生成される
    expect(result.nextOverrides['2026-08-11']).toBe('timetable_holiday')
  })

  it('(c4) 抑止リストの過去日エントリは自動的に捨てる', () => {
    const result = run({ prevSuppressed: { '2026-05-04': 'timetable_holiday' } })
    expect(result.suppressed['2026-05-04']).toBeUndefined()
  })

  it('(c5) 抑止された日付に人が改めて override を書いたらその値が使われる', () => {
    const liveOverrides = { ...liveRules.overrides, '2026-10-12': 'timetable_weekday' }
    const result = run({ liveOverrides, prevSuppressed: { '2026-10-12': 'timetable_holiday' } })
    expect(result.nextOverrides['2026-10-12']).toBe('timetable_weekday')
  })

  it('(d) 過去日付の管理キーは消え、対応する event ファイルは削除計画に載る', () => {
    const liveOverrides = {
      ...liveRules.overrides,
      '2026-06-14': 'timetable_event_20260614',
      '2026-09-05': 'timetable_event_20260905',
    }
    const prevManaged = managed({
      event: { '2026-06-14': 'timetable_event_20260614', '2026-09-05': 'timetable_event_20260905' },
    })
    const state: State = {
      version: 1,
      events: {
        '2026-09-05': {
          url: 'u',
          sha256: 's',
          label: 'OC',
          dates: ['2026-09-05'],
          derived: ['timetable_event_20260905'],
          processed_at: 'x',
        },
      },
    }
    const result = run({ liveOverrides, prevManaged, state })

    expect(result.nextOverrides['2026-06-14']).toBeUndefined() // 過去 → 消える
    expect(result.nextOverrides['2026-09-05']).toBe('timetable_event_20260905') // 未来 → 残る
    expect(result.deletions).toEqual(['timetable_event_20260614.json'])
    expect(result.changes).toContainEqual(
      expect.objectContaining({ date: '2026-06-14', op: 'remove' }),
    )
  })

  it('(d2) state に記録の無い event ファイルは削除しない', () => {
    const result = run({ prevManaged: managed() })
    expect(result.deletions).toEqual([])
  })

  it('(e) 祝日 baseline が手動キーと同日なら スキップする', () => {
    // 2026-10-12（スポーツの日・月）を手動で timetable_weekday にしている場合
    const liveOverrides = { ...liveRules.overrides, '2026-10-12': 'timetable_weekday' }
    const result = run({ liveOverrides })
    expect(result.nextOverrides['2026-10-12']).toBe('timetable_weekday')
    expect(result.changes).toContainEqual(
      expect.objectContaining({ date: '2026-10-12', op: 'skip', id: 'timetable_holiday' }),
    )
    expect(result.warnings.some((w) => w.code === 'override_conflict_manual_wins')).toBe(true)
  })

  it('(e2) 手動キーと値が同じなら警告を出さない', () => {
    const liveOverrides = { ...liveRules.overrides, '2026-10-12': 'timetable_holiday' }
    const result = run({ liveOverrides })
    expect(result.nextOverrides['2026-10-12']).toBe('timetable_holiday')
    expect(result.warnings.some((w) => w.code === 'override_conflict_manual_wins')).toBe(false)
  })

  it('土日の祝日は override を作らない（default_rules で既に休業日ダイヤ）', () => {
    const result = run({ holidays: [{ date: '2026-08-15', name: 'テスト祝日' }] }) // 土曜
    expect(result.nextOverrides['2026-08-15']).toBeUndefined()
  })

  it('参照先の時刻表ファイルが無い管理キーは追加せず警告する', () => {
    const result = run({ timetableExists: (id) => id !== 'timetable_holiday' })
    expect(result.nextOverrides['2026-08-11']).toBeUndefined()
    expect(result.warnings.some((w) => w.code === 'override_target_missing')).toBe(true)
  })

  it('手動キーの参照先が無い場合は情報警告のみ（修正・削除はしない）', () => {
    const liveOverrides = { ...liveRules.overrides, '2026-12-01': 'timetable_spring_vac_hld_2026' }
    const result = run({ liveOverrides, timetableExists: (id) => !id.includes('vac_hld') })
    expect(result.nextOverrides['2026-12-01']).toBe('timetable_spring_vac_hld_2026') // 触らない
    expect(result.warnings.some((w) => w.code === 'manual_override_target_missing')).toBe(true)
  })

  it('終了日不明の長期休暇は override を生成せず警告する', () => {
    const state: State = {
      version: 1,
      vacations: {
        summer: { url: 'u', sha256: 's', period: { start: '2026-08-17' }, derived: [], processed_at: 'x' },
      },
    }
    const result = run({ state })
    expect(result.warnings.some((w) => w.code === 'vacation_period_unknown')).toBe(true)
    expect(Object.keys(result.managed.vacation)).toEqual([])
  })

  it('期間が逆転した長期休暇は override を生成せず警告する', () => {
    const state: State = {
      version: 1,
      vacations: {
        summer: { url: 'u', sha256: 's', period: { start: '2026-09-23', end: '2026-08-17' }, derived: [], processed_at: 'x' },
      },
    }
    const result = run({ state })
    expect(result.warnings.filter((w) => w.code === 'vacation_period_invalid').map((w) => w.level)).toEqual(['warn'])
    expect(Object.keys(result.managed.vacation)).toEqual([])
  })

  it('撤去した event のファイルは消すが、手動 override がまだ参照している ID のファイルは残す', () => {
    const result = run({
      liveOverrides: { ...liveRules.overrides, '2026-09-20': 'timetable_event_20260920' },
      retiredEventIds: ['timetable_event_20260920', 'timetable_event_20260925'],
    })
    // 手動の指定（前回の管理集合に無いキー）は Bot が触らないので、参照が残る
    expect(result.nextOverrides['2026-09-20']).toBe('timetable_event_20260920')
    expect(result.deletions).toEqual(['timetable_event_20260925.json'])
  })

  describe('長期休暇の期間の上限（92 日）', () => {
    const summer = (end: string): State => ({
      version: 1,
      vacations: {
        summer: { url: 'u', sha256: 's', period: { start: '2026-08-17', end }, derived: [], processed_at: 'x' },
      },
    })

    it('上限ちょうどの期間は、最終日まで張る', () => {
      // 2026-08-17 から 92 日目が 2026-11-16
      const result = run({ state: summer('2026-11-16') })
      expect(result.warnings.some((w) => w.code === 'vacation_period_too_long')).toBe(false)
      expect(result.managed.vacation['2026-08-17']).toBe('timetable_vacation_summer_weekday')
      expect(result.managed.vacation['2026-11-16']).toBe('timetable_vacation_summer_weekday')
      expect(Object.keys(result.managed.vacation)).toHaveLength(92)
    })

    it('上限を 1 日超える期間は張らず、警告を出す。ほかの段（祝日）は残る', () => {
      const result = run({ state: summer('2026-11-17') })
      const warning = result.warnings.find((w) => w.code === 'vacation_period_too_long')
      expect(warning?.level).toBe('warn')
      expect(warning?.message).toContain('93 日（2026-08-17〜2026-11-17）')
      expect(Object.keys(result.managed.vacation)).toEqual([])
      // 長期休暇が覆わなくなった祝日には、祝日の指定が入る
      expect(result.managed.holiday['2026-09-21']).toBe('timetable_holiday')
    })

    it('年を誤読した長大な期間でも、例外にせず警告で止める', () => {
      const result = run({ state: summer('2029-09-23') })
      expect(result.warnings.some((w) => w.code === 'vacation_period_too_long')).toBe(true)
      expect(Object.keys(result.managed.vacation)).toEqual([])
    })
  })

  it('overrides は日付昇順で出力される', () => {
    const keys = Object.keys(run().nextOverrides)
    expect(keys).toEqual([...keys].sort())
  })

  it('過去日のイベントは override を作らない', () => {
    const state: State = {
      version: 1,
      events: {
        '2026-06-14': {
          url: 'u',
          sha256: 's',
          label: '簿記',
          dates: ['2026-06-14'],
          derived: ['timetable_event_20260614'],
          processed_at: 'x',
        },
      },
    }
    expect(run({ state }).nextOverrides['2026-06-14']).toBeUndefined()
  })

  it('(c3) 管理キーを人が「変更」したら以後 Bot は再計算しない（suppressed に記録）', () => {
    // Bot が張った 2026-08-11 → timetable_holiday を、人が timetable_weekday に書き換えた状況
    const liveOverrides = { ...liveRules.overrides, '2026-08-11': 'timetable_weekday' }
    const prevManaged = managed({ holiday: { '2026-08-11': 'timetable_holiday' } })

    const first = run({ liveOverrides, prevManaged })
    expect(first.warnings.some((w) => w.code === 'managed_override_modified')).toBe(true)
    expect(first.suppressed['2026-08-11']).toBe('timetable_holiday')
    expect(first.nextOverrides['2026-08-11']).toBe('timetable_weekday')
    // 抑止済みなので「手動と衝突」の警告は出ない（毎実行 PR に出続けるのを防ぐ）
    expect(first.warnings.some((w) => w.code === 'override_conflict_manual_wins')).toBe(false)

    const second = run({
      liveOverrides,
      prevManaged: first.managed,
      prevSuppressed: first.suppressed,
    })
    expect(second.nextOverrides['2026-08-11']).toBe('timetable_weekday')
    expect(second.managed.holiday['2026-08-11']).toBeUndefined()
    expect(second.warnings.some((w) => w.code === 'override_conflict_manual_wins')).toBe(false)
  })
})

describe('テスト6b: 特別ダイヤ（読めない掲示の期間を塗り潰す）', () => {
  const withSpecial = (start: string, end: string): State => ({
    version: 1,
    specials: {
      [start]: {
        url: 'https://example.invalid/obon.jpg',
        line: `2026年8月8日（土）～8月16日（日）`,
        period: { start, end },
        reason: '長期休暇の語彙に一致しません',
        processed_at: 'x',
      },
    },
  })

  it('祝日 baseline より特別ダイヤが優先される（8/11 山の日）', () => {
    const result = run({ state: withSpecial('2026-08-08', '2026-08-16') })
    expect(result.nextOverrides['2026-08-11']).toBe('timetable_special')
    expect(result.managed.special['2026-08-11']).toBe('timetable_special')
    expect(result.managed.holiday['2026-08-11']).toBeUndefined()
    expect(Object.keys(result.managed.special)).toHaveLength(9)
  })

  it('event・長期休暇より特別ダイヤが優先される', () => {
    const state: State = {
      ...withSpecial('2026-09-01', '2026-09-30'),
      events: {
        '2026-09-21': { url: 'u', sha256: 's', label: 'OC', dates: ['2026-09-21'], derived: [], processed_at: 'x' },
      },
      vacations: {
        summer: {
          url: 'u',
          sha256: 's',
          period: { start: '2026-09-01', end: '2026-09-23' },
          derived: [],
          processed_at: 'x',
        },
      },
    }
    const result = run({ state })
    expect(result.nextOverrides['2026-09-21']).toBe('timetable_special')
    expect(result.nextOverrides['2026-09-10']).toBe('timetable_special')
    expect(Object.keys(result.managed.event)).toEqual([])
    expect(Object.keys(result.managed.vacation)).toEqual([])
  })

  it('手動 override は特別ダイヤより優先される', () => {
    const liveOverrides = { ...liveRules.overrides, '2026-08-11': 'timetable_weekday' }
    const result = run({ liveOverrides, state: withSpecial('2026-08-08', '2026-08-16') })
    expect(result.nextOverrides['2026-08-11']).toBe('timetable_weekday')
    expect(result.warnings.some((w) => w.code === 'override_conflict_manual_wins')).toBe(true)
  })

  it('期間内でも過去日には張らない', () => {
    // TODAY = 2026-08-01
    const result = run({ state: withSpecial('2026-07-28', '2026-08-05') })
    expect(result.nextOverrides['2026-07-30']).toBeUndefined()
    expect(result.nextOverrides['2026-08-03']).toBe('timetable_special')
  })

  it('timetable_special.json が無ければ張らずに警告する', () => {
    const result = run({
      state: withSpecial('2026-08-08', '2026-08-16'),
      timetableExists: (id) => id !== 'timetable_special',
    })
    expect(result.nextOverrides['2026-08-11']).toBeUndefined()
    expect(result.warnings.some((w) => w.code === 'override_target_missing')).toBe(true)
  })
})

/**
 * FR-9【v1.16】: 掲示はあるのに取り込めなかったイベントの適用日（failedEventDates）。
 * 特別ダイヤと同じ段（イベントより上）で timetable_special にする。手動キーと人の削除は尊重する。
 */
describe('テスト6c: 取り込めなかったイベント日の特別ダイヤ（failedEventDates）', () => {
  /** 9/21（敬老の日・月）に前回取り込んだ event 項目があり、9/1〜9/23 が夏季休業 */
  const stateWithEventAndVacation: State = {
    version: 1,
    events: {
      '2026-09-21': {
        url: 'u',
        sha256: 's',
        label: 'OC',
        dates: ['2026-09-21'],
        derived: ['timetable_event_20260921'],
        processed_at: 'x',
      },
    },
    vacations: {
      summer: {
        url: 'u',
        sha256: 's',
        period: { start: '2026-09-01', end: '2026-09-23' },
        derived: [],
        processed_at: 'x',
      },
    },
  }

  it('event・長期休暇・祝日より優先して timetable_special を張り、managed.special に記録する', () => {
    const result = run({
      state: stateWithEventAndVacation,
      failedEventDates: ['2026-09-21', '2026-09-22', '2026-10-12'],
    })
    // 9/21: event かつ祝日かつ休暇期間 / 9/22: 祝日かつ休暇期間 / 10/12: 祝日 baseline のみ
    for (const date of ['2026-09-21', '2026-09-22', '2026-10-12']) {
      expect(result.nextOverrides[date], date).toBe('timetable_special')
      expect(result.managed.special[date], date).toBe('timetable_special')
    }
    expect(result.managed.event['2026-09-21']).toBeUndefined()
    expect(result.managed.vacation['2026-09-22']).toBeUndefined()
    expect(result.managed.holiday['2026-10-12']).toBeUndefined()
    // 対象外の日は従来どおり
    expect(result.nextOverrides['2026-09-23']).toBe('timetable_vacation_summer_holiday')
    expect(result.nextOverrides['2026-09-10']).toBe('timetable_vacation_summer_weekday')
  })

  it('取り込めなかった日でも、event のファイルは削除計画に載せない（override で隠すだけ）', () => {
    const prevManaged = managed({ event: { '2026-09-21': 'timetable_event_20260921' } })
    const liveOverrides = { ...liveRules.overrides, '2026-09-21': 'timetable_event_20260921' }
    const result = run({
      liveOverrides,
      prevManaged,
      state: stateWithEventAndVacation,
      failedEventDates: ['2026-09-21'],
    })
    expect(result.nextOverrides['2026-09-21']).toBe('timetable_special')
    expect(result.deletions).toEqual([])
  })

  it('手動キーのある日は手動が勝つ（special を張らず衝突を info で記録）', () => {
    const liveOverrides = { ...liveRules.overrides, '2026-10-12': 'timetable_weekday' }
    const result = run({ liveOverrides, failedEventDates: ['2026-10-12'] })
    expect(result.nextOverrides['2026-10-12']).toBe('timetable_weekday')
    expect(result.managed.special['2026-10-12']).toBeUndefined()
    expect(result.changes).toContainEqual(
      expect.objectContaining({ date: '2026-10-12', op: 'skip', id: 'timetable_special' }),
    )
    expect(result.warnings.some((w) => w.code === 'override_conflict_manual_wins')).toBe(true)
  })

  it('人が削除した日（suppressed）には張らない', () => {
    const result = run({
      prevSuppressed: { '2026-10-12': 'timetable_holiday' },
      failedEventDates: ['2026-10-12'],
    })
    expect(result.nextOverrides['2026-10-12']).toBeUndefined()
    expect(result.managed.special['2026-10-12']).toBeUndefined()
    expect(result.suppressed['2026-10-12']).toBe('timetable_holiday')
  })

  it('過去日には張らない', () => {
    // TODAY = 2026-08-01
    const result = run({ failedEventDates: ['2026-07-30', '2026-08-02'] })
    expect(result.nextOverrides['2026-07-30']).toBeUndefined()
    expect(result.nextOverrides['2026-08-02']).toBe('timetable_special')
  })

  // 人が消したのが特別ダイヤ（取り込めなかった日の一時的な表示）なら、抑止するのは特別ダイヤだけ。
  // 後で取り込めたイベントダイヤまで抑止すると、警告なしで既定ダイヤを出し続けてしまう
  it('人が消したのが timetable_special の日は、event は張る', () => {
    const result = run({
      state: stateWithEventAndVacation,
      prevSuppressed: { '2026-09-21': 'timetable_special' },
    })
    expect(result.nextOverrides['2026-09-21']).toBe('timetable_event_20260921')
    expect(result.managed.event['2026-09-21']).toBe('timetable_event_20260921')
    // 削除の記録は残す（特別ダイヤは引き続き抑止する）
    expect(result.suppressed['2026-09-21']).toBe('timetable_special')
  })

  it('人が special を消した日がまだ取り込めていなければ、前に取り込んだ event（差し替え前の時刻）も張らない', () => {
    // 再検証で見つかった退行の回帰（2026-10-03）。event の段まで落ちると、差し替え前の古い時刻が出る
    const result = run({
      state: stateWithEventAndVacation,
      prevSuppressed: { '2026-09-21': 'timetable_special' },
      failedEventDates: ['2026-09-21'],
    })
    // 下の段（3c の長期休暇）に落ちる。9/21 は夏季休業（9/1〜9/23）の中の祝日（敬老の日）なので休日ダイヤ
    expect(result.nextOverrides['2026-09-21']).toBe('timetable_vacation_summer_holiday')
    expect(result.managed.vacation['2026-09-21']).toBe('timetable_vacation_summer_holiday')
    expect(result.managed.event['2026-09-21']).toBeUndefined()
  })

  it('人が消したのが timetable_special の日は、取り込めなかった日でも special は張らない', () => {
    const result = run({
      prevSuppressed: { '2026-10-12': 'timetable_special' },
      failedEventDates: ['2026-10-12'],
    })
    // special は抑止され、下の段（祝日 baseline）が張られる
    expect(result.nextOverrides['2026-10-12']).toBe('timetable_holiday')
    expect(result.managed.special['2026-10-12']).toBeUndefined()
    expect(result.managed.holiday['2026-10-12']).toBe('timetable_holiday')
    expect(result.suppressed['2026-10-12']).toBe('timetable_special')
  })

  it('人が消したのが timetable_special の日に state.specials の期間が掛かっていても special は張らない', () => {
    const result = run({
      state: {
        version: 1,
        specials: {
          '2026-08-20': {
            url: 'u',
            line: '読めない掲示',
            period: { start: '2026-08-20', end: '2026-08-21' },
            reason: 'テスト',
            processed_at: 'x',
          },
        },
      },
      prevSuppressed: { '2026-08-20': 'timetable_special' },
    })
    expect(result.nextOverrides['2026-08-20']).toBeUndefined()
    expect(result.nextOverrides['2026-08-21']).toBe('timetable_special')
  })

  it('人が消したのが event の日は、従来どおり event も special も張らない', () => {
    const result = run({
      state: stateWithEventAndVacation,
      prevSuppressed: { '2026-09-21': 'timetable_event_20260921' },
      failedEventDates: ['2026-09-21'],
    })
    expect(result.nextOverrides['2026-09-21']).toBeUndefined()
    expect(result.managed.event['2026-09-21']).toBeUndefined()
    expect(result.managed.special['2026-09-21']).toBeUndefined()
    expect(result.managed.vacation['2026-09-21']).toBeUndefined()
    expect(result.suppressed['2026-09-21']).toBe('timetable_event_20260921')
  })
})

/**
 * FR-9【v1.26】: 掲示はあるのに取り込めなかった長期休暇（failedVacations）。
 * 長期休暇の段（イベントより下）で、掲示の期間を長期休暇ダイヤの代わりに timetable_special にする。
 * その季節では、前に取り込んだ期間・時刻は張らない。
 */
describe('取り込めなかった長期休暇の特別ダイヤ（failedVacations）', () => {
  /** 9/21（敬老の日・月）に取り込めた event があり、前に取り込んだ夏季休業が 9/1〜9/23 */
  const stateWithEventAndVacation: State = {
    version: 1,
    events: {
      '2026-09-21': { url: 'u', sha256: 's', label: 'OC', dates: ['2026-09-21'], derived: ['timetable_event_20260921'], processed_at: 'x' },
    },
    vacations: {
      summer: { url: 'u', sha256: 's', period: { start: '2026-09-01', end: '2026-09-23' }, derived: [], processed_at: 'x' },
    },
  }
  const vacationIds = (overrides: Record<string, string>) =>
    Object.values(overrides).filter((id) => id.startsWith('timetable_vacation_'))

  it('記録の無い季節（初めての掲示）が失敗したら、掲示の期間を特別ダイヤにする', () => {
    const result = run({ failedVacations: { summer: { start: '2026-08-17', end: '2026-08-23' } } })
    const dates = ['2026-08-17', '2026-08-18', '2026-08-19', '2026-08-20', '2026-08-21', '2026-08-22', '2026-08-23']
    for (const date of dates) {
      expect(result.nextOverrides[date], date).toBe('timetable_special')
      expect(result.managed.special[date], date).toBe('timetable_special')
    }
    expect(result.nextOverrides['2026-08-16']).toBeUndefined()
    expect(result.nextOverrides['2026-08-24']).toBeUndefined()
    expect(result.managed.vacation).toEqual({})
    expect(result.failedVacationDates).toEqual({ summer: dates })
    expect(result.warnings.filter((w) => w.code.startsWith('vacation_period_'))).toEqual([])
  })

  it('記録のある季節が失敗したら、前に取り込んだ長期休暇ダイヤはどの日にも張らない', () => {
    // 掲示の期間が 9/5〜9/20 に変わって読めなかった。古い期間（9/1〜9/23）にだけ含まれる日にも古い時刻を出さない
    const result = run({
      state: stateWithEventAndVacation,
      failedVacations: { summer: { start: '2026-09-05', end: '2026-09-20' } },
    })
    expect(vacationIds(result.nextOverrides)).toEqual([])
    expect(result.managed.vacation).toEqual({})
    expect(result.nextOverrides['2026-09-05']).toBe('timetable_special')
    expect(result.nextOverrides['2026-09-20']).toBe('timetable_special')
    // 新しい期間の外: 平日は何も張らず（曜日の既定）、祝日は祝日 baseline
    expect(result.nextOverrides['2026-09-02']).toBeUndefined()
    expect(result.nextOverrides['2026-09-22']).toBe('timetable_holiday')
  })

  it('人が特別ダイヤを消した日にも、前に取り込んだ長期休暇ダイヤは張らない', () => {
    // put() は「消したのが special なら special 以外は通す」ので、記録の期間を張ると古い時刻が出る
    const result = run({
      state: stateWithEventAndVacation,
      prevSuppressed: { '2026-09-10': 'timetable_special' },
      failedVacations: { summer: { start: '2026-09-01', end: '2026-09-23' } },
    })
    expect(result.nextOverrides['2026-09-10']).toBeUndefined()
    expect(result.nextOverrides['2026-09-11']).toBe('timetable_special')
    expect(vacationIds(result.nextOverrides)).toEqual([])
  })

  it('期間の中の取り込めたイベントはイベントのまま。祝日より上', () => {
    const result = run({
      state: stateWithEventAndVacation,
      failedVacations: { summer: { start: '2026-09-01', end: '2026-09-23' } },
    })
    expect(result.nextOverrides['2026-09-21']).toBe('timetable_event_20260921')
    expect(result.managed.event['2026-09-21']).toBe('timetable_event_20260921')
    // 9/22・9/23 は祝日。祝日 baseline より先に特別ダイヤが入る
    expect(result.nextOverrides['2026-09-22']).toBe('timetable_special')
    expect(result.managed.holiday['2026-09-22']).toBeUndefined()
    // 張ろうとした日にはイベントの日も含む（張れたかは nextOverrides で分かる）
    expect(result.failedVacationDates.summer).toContain('2026-09-21')
    expect(result.failedVacationDates.summer).toHaveLength(23)
  })

  it.each([
    ['終了日なし', { start: '2026-09-05' }],
    ['逆転', { start: '2026-09-20', end: '2026-09-05' }],
    ['93 日', { start: '2026-08-17', end: '2026-11-17' }],
  ])('掲示の期間が使えない（%s）ときは保護せず、記録の期間でこれまでどおり張る', (_label, period) => {
    const baseline = run({ state: stateWithEventAndVacation })
    const result = run({ state: stateWithEventAndVacation, failedVacations: { summer: period } })
    expect(result.nextOverrides).toEqual(baseline.nextOverrides)
    expect(result.managed).toEqual(baseline.managed)
    expect(result.warnings).toEqual(baseline.warnings)
    expect(result.failedVacationDates).toEqual({})
    // 記録の期間の長期休暇ダイヤが出ている
    expect(result.nextOverrides['2026-09-10']).toBe('timetable_vacation_summer_weekday')
  })

  it('手動キーのある日は手動が勝つ', () => {
    const liveOverrides = { ...liveRules.overrides, '2026-09-10': 'timetable_weekday' }
    const result = run({ liveOverrides, failedVacations: { summer: { start: '2026-09-09', end: '2026-09-11' } } })
    expect(result.nextOverrides['2026-09-09']).toBe('timetable_special')
    expect(result.nextOverrides['2026-09-10']).toBe('timetable_weekday')
    expect(result.managed.special['2026-09-10']).toBeUndefined()
  })

  it('過去日には張らない。期間がすべて過ぎた掲示は、張ろうとした日が空になる', () => {
    // TODAY = 2026-08-01
    const partial = run({ failedVacations: { summer: { start: '2026-07-30', end: '2026-08-02' } } })
    expect(partial.nextOverrides['2026-07-30']).toBeUndefined()
    expect(partial.failedVacationDates).toEqual({ summer: ['2026-08-01', '2026-08-02'] })

    const past = run({ failedVacations: { summer: { start: '2026-07-01', end: '2026-07-10' } } })
    expect(past.failedVacationDates).toEqual({ summer: [] })
    expect(past.managed.special).toEqual({})
  })

  it('翌日に取り込めたら、特別ダイヤは長期休暇ダイヤに置き換わる（改ざんの警告は出ない）', () => {
    const failedRun = run({ failedVacations: { summer: { start: '2026-08-17', end: '2026-08-19' } } })
    const result = run({
      liveOverrides: failedRun.nextOverrides,
      prevManaged: failedRun.managed,
      state: {
        version: 1,
        vacations: {
          summer: { url: 'u', sha256: 's', period: { start: '2026-08-17', end: '2026-08-19' }, derived: [], processed_at: 'x' },
        },
      },
    })
    expect(result.nextOverrides['2026-08-17']).toBe('timetable_vacation_summer_weekday')
    expect(result.managed.special).toEqual({})
    expect(result.warnings.filter((w) => w.code.startsWith('managed_override_'))).toEqual([])
    expect(result.suppressed).toEqual({})
  })
})

// ---------------------------------------------------------------------------
// FR-2 の 7・FR-9 の 3-0【v1.33】運休の注記
// ---------------------------------------------------------------------------

describe('運休の注記の全便運休（3-0）', () => {
  /** お盆の実例: 8/8〜16 の読めない掲示（特別ダイヤ）、8/17〜 の夏季休業、8/23 のイベント、8/11 の山の日 */
  const obonState: State = {
    version: 1,
    specials: {
      '2026-08-08': {
        url: 'u-obon',
        line: '● 2026年 8月 8日（土）～ 8月16日（日）',
        period: { start: '2026-08-08', end: '2026-08-16' },
        reason: '読めない掲示',
        processed_at: 'x',
      },
    },
    vacations: {
      summer: { url: 'u', sha256: 's', period: { start: '2026-08-17', end: '2026-09-23' }, derived: [], processed_at: 'x' },
    },
    events: {
      '2026-08-23': {
        url: 'u-oc',
        sha256: 's',
        label: 'OC',
        dates: ['2026-08-23'],
        derived: ['timetable_event_20260823'],
        processed_at: 'x',
      },
    },
  }

  it('特別ダイヤ・イベント・長期休暇・祝日より上で timetable_closed（カテゴリ closed）にする', () => {
    const result = run({
      state: obonState,
      closureDates: ['2026-08-11', '2026-08-13', '2026-08-14', '2026-08-15', '2026-08-20', '2026-08-23'],
    })
    for (const date of ['2026-08-11', '2026-08-13', '2026-08-14', '2026-08-15', '2026-08-20', '2026-08-23']) {
      expect(result.nextOverrides[date], date).toBe('timetable_closed')
      expect(result.managed.closed?.[date], date).toBe('timetable_closed')
    }
    // 運休の日以外は従来どおり
    expect(result.nextOverrides['2026-08-12']).toBe('timetable_special')
    expect(result.nextOverrides['2026-08-16']).toBe('timetable_special')
    expect(result.nextOverrides['2026-08-21']).toBe('timetable_vacation_summer_weekday')
    expect(result.managed.special['2026-08-13']).toBeUndefined()
    expect(result.warnings.filter((w) => w.level === 'warn')).toEqual([])
  })

  it('手動の指定が勝つ（同じ値なら何も出さず、違う値なら info）', () => {
    const result = run({
      holidays: [],
      liveOverrides: { '2026-08-13': 'timetable_closed', '2026-08-14': 'timetable_special' },
      closureDates: ['2026-08-13', '2026-08-14'],
    })
    expect(result.nextOverrides['2026-08-13']).toBe('timetable_closed')
    expect(result.nextOverrides['2026-08-14']).toBe('timetable_special')
    expect(result.managed.closed).toEqual({})
    expect(result.warnings.map((w) => `${w.level}:${w.code}`)).toEqual(['info:override_conflict_manual_wins'])
    expect(result.changes.filter((c) => c.op !== 'skip')).toEqual([])
  })

  it('人が消した日（suppressed）は張らず、Bot が張った運休を人が消すと以後張らない', () => {
    const first = run({ liveOverrides: {}, closureDates: ['2026-08-13', '2026-08-14'] })
    const { '2026-08-13': _removed, ...rest } = first.nextOverrides
    const second = run({ liveOverrides: rest, prevManaged: first.managed, closureDates: ['2026-08-13', '2026-08-14'] })
    expect(second.nextOverrides['2026-08-13']).toBeUndefined()
    expect(second.nextOverrides['2026-08-14']).toBe('timetable_closed')
    expect(second.suppressed).toEqual({ '2026-08-13': 'timetable_closed' })
    // 人の削除の警告だけ（注記が消えたとは言わない）
    expect(second.warnings.map((w) => w.code)).toEqual(['managed_override_deleted'])
    const third = run({
      liveOverrides: second.nextOverrides,
      prevManaged: second.managed,
      prevSuppressed: second.suppressed,
      closureDates: ['2026-08-13', '2026-08-14'],
    })
    expect(third.nextOverrides['2026-08-13']).toBeUndefined()
    expect(third.warnings).toEqual([])
  })

  it('今日より前の日は張らず、前回張った過去の運休は剪定する（過去日の後始末だけなので通知しない）', () => {
    const previous = run({ liveOverrides: {}, holidays: [], today: '2026-08-13', closureDates: ['2026-08-13', '2026-08-14'] })
    const result = run({
      liveOverrides: previous.nextOverrides,
      prevManaged: previous.managed,
      holidays: [],
      today: '2026-08-15',
      closureDates: ['2026-08-13', '2026-08-14'],
    })
    expect(result.nextOverrides).toEqual({})
    expect(result.managed.closed).toEqual({})
    expect(result.warnings).toEqual([])
    expect(isPastCleanupOnly(result.changes, [], '2026-08-15')).toBe(true)
  })

  it('前回張った今日以降の運休が外れたら warn（closure_note_removed）。その日は下の段に戻る', () => {
    const previous = run({ liveOverrides: {}, state: obonState, closureDates: ['2026-08-13', '2026-08-14', '2026-08-15'] })
    const result = run({
      liveOverrides: previous.nextOverrides,
      prevManaged: previous.managed,
      state: obonState,
      today: '2026-08-14',
      closureDates: [],
    })
    expect(result.nextOverrides['2026-08-14']).toBe('timetable_special')
    expect(result.nextOverrides['2026-08-15']).toBe('timetable_special')
    const removed = result.warnings.filter((w) => w.code === 'closure_note_removed')
    expect(removed).toHaveLength(1)
    expect(removed[0]!.level).toBe('warn')
    // 過去の 8/13 は数えない
    expect(removed[0]!.message).toContain('2026-08-14, 2026-08-15 を、運休の指定から外しました')
    expect(result.changes).toContainEqual(expect.objectContaining({ date: '2026-08-14', op: 'add', id: 'timetable_special' }))
  })

  it('古い state（managed_overrides に closed が無い）を読み、closed を足して返す', () => {
    const result = run({
      liveOverrides: { '2026-08-11': 'timetable_holiday' },
      prevManaged: { special: {}, event: {}, vacation: {}, holiday: { '2026-08-11': 'timetable_holiday' } },
      closureDates: ['2026-08-11'],
    })
    expect(result.nextOverrides['2026-08-11']).toBe('timetable_closed')
    expect(result.managed.closed).toEqual({ '2026-08-11': 'timetable_closed' })
    expect(result.managed.holiday['2026-08-11']).toBeUndefined()
    expect(Object.keys(result.managed)[0]).toBe('closed')
  })
})
