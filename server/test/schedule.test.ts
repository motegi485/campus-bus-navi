import { describe, it, expect } from 'vitest'
import type { CalendarRules, Timetable } from '../../src/types/timetable'
import {
  departuresExistOn,
  notifyAtEpochMs,
  parseHHmmToMinutes,
  resolveTimetableId,
  selectDue,
  splitIntoBatches,
  toJst,
  type ReminderRow,
} from '../src/schedule.js'

function timetable(id: string, campus: string[], station: string[] = []): Timetable {
  const route = (origin: string, destination: string, times: string[]) => ({
    origin,
    destination,
    bus_stop_name: `${origin} バス乗り場`,
    bus_stop_coords: { lat: 34.4, lng: 133.2 },
    schedule: times.map(departure => ({ departure, note: '' })),
  })
  return {
    id,
    name: id,
    routes: {
      campus_to_station: route('大学', '松永駅', campus),
      station_to_campus: route('松永駅', '大学', station),
    },
  }
}

/** 2026-10-16（金）17:00 JST = 2026-10-16T08:00:00Z */
const FRI_1700 = Date.UTC(2026, 9, 16, 8, 0, 0)
const TODAY = '2026-10-16'

function reminder(overrides: Partial<ReminderRow> = {}): ReminderRow {
  return {
    id: 'rem-1',
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
    dateKey: TODAY,
    route: 'campus_to_station',
    departure: '17:10',
    leadMinutes: 10,
    ...overrides,
  }
}

/** JST の任意時刻を作る（UTC 時刻を指定する） */
function at(utcHour: number, utcMinute: number) {
  return toJst(Date.UTC(2026, 9, 16, utcHour, utcMinute, 0))
}

describe('toJst', () => {
  it('UTC から JST の日付・曜日・分に落とす', () => {
    expect(toJst(FRI_1700)).toEqual({ dateKey: TODAY, weekday: 5, minutes: 17 * 60 })
  })

  it('UTC 15:00 は翌日 0:00 JST（日付が繰り上がる）', () => {
    const moment = toJst(Date.UTC(2026, 9, 16, 15, 0, 0))
    expect(moment.dateKey).toBe('2026-10-17')
    expect(moment.weekday).toBe(6)
    expect(moment.minutes).toBe(0)
  })

  it('UTC 14:59 はまだ同じ日の 23:59 JST', () => {
    const moment = toJst(Date.UTC(2026, 9, 16, 14, 59, 0))
    expect(moment.dateKey).toBe(TODAY)
    expect(moment.minutes).toBe(23 * 60 + 59)
  })

  it('月末・年末をまたいでも日付が壊れない', () => {
    expect(toJst(Date.UTC(2026, 11, 31, 15, 0, 0)).dateKey).toBe('2027-01-01')
  })
})

describe('parseHHmmToMinutes', () => {
  it('2 桁固定・範囲内のみ受ける（フロントの実装と同じ規則）', () => {
    expect(parseHHmmToMinutes('08:30')).toBe(510)
    expect(parseHHmmToMinutes('8:30')).toBeNull()
    expect(parseHHmmToMinutes('24:00')).toBeNull()
    expect(parseHHmmToMinutes('12:60')).toBeNull()
    expect(parseHHmmToMinutes(null)).toBeNull()
  })
})

describe('resolveTimetableId', () => {
  const rules = {
    default_rules: { '0': 'timetable_holiday', '5': 'timetable_weekday' },
    overrides: { '2026-10-16': 'timetable_event_open_campus' },
  }

  it('overrides を曜日ルールより優先する', () => {
    expect(resolveTimetableId(rules, '2026-10-16', 5)).toBe('timetable_event_open_campus')
  })

  it('overrides が無ければ曜日ルール', () => {
    expect(resolveTimetableId(rules, '2026-10-09', 5)).toBe('timetable_weekday')
  })

  it('どちらも無ければ、授業日ダイヤを推測せずに投げる', () => {
    expect(() => resolveTimetableId(rules, '2026-10-14', 3)).toThrow('2026-10-14 の時刻表を決められません')
    expect(() => resolveTimetableId({ overrides: {} } as unknown as CalendarRules, '2026-10-14', 3)).toThrow()
  })

  it.each(['../news', '../x', 'timetable-weekday', 'timetable_A', 'timetable_', 1])(
    'ID の形が不正（%s）なら投げる',
    id => {
      const broken = { ...rules, overrides: { '2026-10-16': id } } as unknown as CalendarRules
      expect(() => resolveTimetableId(broken, '2026-10-16', 5)).toThrow('2026-10-16 の時刻表を決められません')
    }
  )
})

describe('selectDue', () => {
  const weekday = timetable('timetable_weekday', ['08:30', '16:40', '17:10', '18:40'])

  const run = (reminders: ReminderRow[], now = toJst(FRI_1700), tt: Timetable | null = weekday) =>
    selectDue({ reminders, timetable: tt, timetableId: tt?.id ?? 'timetable_weekday', now })

  it('リード分前ちょうど（窓の下端）で送る', () => {
    expect(run([reminder({ departure: '17:10', leadMinutes: 10 })]).due).toHaveLength(1)
  })

  it('リード分より前は送らない', () => {
    expect(run([reminder({ departure: '17:10', leadMinutes: 10 })], at(7, 59)).due).toHaveLength(0)
  })

  it('Cron が遅れても窓の中なら送る（等号一致にしない理由）', () => {
    expect(run([reminder({ departure: '17:10', leadMinutes: 10 })], at(8, 5)).due).toHaveLength(1)
  })

  it('発車時刻ちょうど以降は送らない', () => {
    expect(run([reminder({ departure: '17:10', leadMinutes: 10 })], at(8, 10)).due).toHaveLength(0)
  })

  it('リード時間が違えば窓も変わる', () => {
    // 20 分前指定なら 16:50 から窓に入る
    expect(run([reminder({ departure: '17:10', leadMinutes: 20 })], at(7, 50)).due).toHaveLength(1)
    expect(run([reminder({ departure: '17:10', leadMinutes: 5 })], at(7, 50)).due).toHaveLength(0)
  })

  it('前日以前の指定は送らない（当日限り）', () => {
    expect(run([reminder({ dateKey: '2026-10-15' })]).due).toHaveLength(0)
  })

  it('翌日の指定も送らない', () => {
    expect(run([reminder({ dateKey: '2026-10-17' })]).due).toHaveLength(0)
  })

  it('当日のダイヤに存在しない便は送らない（ダイヤ差し替えで消えた便）', () => {
    expect(run([reminder({ departure: '21:00' })], at(11, 50)).due).toHaveLength(0)
  })

  it('不正な departure は送らない', () => {
    expect(run([reminder({ departure: '19:99' })]).due).toHaveLength(0)
  })

  it('運休日には送らない', () => {
    const closed = timetable('timetable_closed', [])
    expect(run([reminder()], toJst(FRI_1700), closed).reason).toBe('no-departures')
  })

  it('特別ダイヤには送らない', () => {
    const special = timetable('timetable_special', ['17:10'])
    expect(run([reminder()], toJst(FRI_1700), special).due).toHaveLength(0)
  })

  it('時刻表が取れていない日は送らない', () => {
    expect(run([reminder()], toJst(FRI_1700), null)).toEqual({ due: [], reason: 'no-timetable' })
  })

  it('ルートごとに別の時刻表を見る', () => {
    const asymmetric = timetable('timetable_weekday', ['18:40'], ['17:10'])
    const campus = reminder({ id: 'a', route: 'campus_to_station', departure: '17:10' })
    const station = reminder({ id: 'b', route: 'station_to_campus', departure: '17:10' })
    // 大学発には 17:10 が無いので、届くのは松永発だけ
    expect(run([campus, station], toJst(FRI_1700), asymmetric).due.map(d => d.id)).toEqual(['b'])
  })

  it('同じ端末が同じ日に複数の便を指定できる', () => {
    const a = reminder({ id: 'a', departure: '17:10', leadMinutes: 10 })
    const b = reminder({ id: 'b', departure: '18:40', leadMinutes: 100 })
    // 17:00 時点で、17:10 は 10 分前、18:40 は 100 分前。どちらも窓の中
    expect(run([a, b]).due.map(d => d.id)).toEqual(['a', 'b'])
  })
})

/**
 * 予約の受理時に使う「便の実在」判定（functions/api/reminders.ts）。
 * selectDue と同じ規則で、送られない便（時刻表に無い・運休日・特別ダイヤ）の行を D1 に作らせない。
 */
describe('departuresExistOn', () => {
  const weekday = timetable('timetable_weekday', ['08:30', '17:10'], ['08:10', '12:00'])
  const exists = (departures: string[], tt: Timetable = weekday, timetableId = tt.id, route: ReminderRow['route'] = 'station_to_campus') =>
    departuresExistOn({ timetable: tt, timetableId, route, departures })

  it('実在する便だけなら true', () => {
    expect(exists(['08:10'])).toBe(true)
    expect(exists(['08:10', '12:00'])).toBe(true)
  })

  it('分が 1 つずれた便（時刻表に無い便）が 1 つでも混ざれば false', () => {
    expect(exists(['08:11'])).toBe(false)
    expect(exists(['08:10', '03:33'])).toBe(false)
  })

  it('別ルートにしか無い便は false', () => {
    expect(exists(['08:30'])).toBe(false)
    expect(exists(['08:30'], weekday, weekday.id, 'campus_to_station')).toBe(true)
  })

  it('運休日・特別ダイヤの ID なら、schedule に便があっても false', () => {
    expect(exists(['08:10'], weekday, 'timetable_closed')).toBe(false)
    expect(exists(['08:10'], weekday, 'timetable_special')).toBe(false)
  })

  it('不正な書式は false', () => {
    expect(exists(['8:10'])).toBe(false)
    expect(exists(['24:00'])).toBe(false)
  })

  it('routes が欠けた時刻表でも例外にせず false', () => {
    expect(exists(['08:10'], { id: 'timetable_weekday', name: '' } as unknown as Timetable, 'timetable_weekday')).toBe(false)
  })
})

/**
 * 送信対象の抽出は SQL と TypeScript で分担している。
 *   SQL（server/src/index.ts）… 窓 `[notify_at, notify_at + lead)` と、索引の走査を絞る下限
 *                               `notify_at > now − 最大リード分` で絞り、`ORDER BY notify_at` で並べる
 *   selectDue               … 同じ窓、当日性、便の実在、運休日・特別ダイヤ（最終的な判断）
 * 片方だけを変えると、送るべき時刻がずれるか、上限に当たったときに飢餓が戻る。
 */
describe('notify_at と selectDue の窓の境界が一致する', () => {
  const weekday = timetable('timetable_weekday', ['17:10'])
  const target = reminder({ departure: '17:10', leadMinutes: 10 })
  const due = (now: ReturnType<typeof toJst>) =>
    selectDue({ reminders: [target], timetable: weekday, timetableId: weekday.id, now }).due

  /**
   * server/src/index.ts の WHERE 句の窓と同じ式（索引の走査を絞る下限 `notify_at > now − 最大リード分` は、
   * この窓から必ず成り立つ条件なので写していない）。SQL 側を変えたらここも直すこと。
   * 実際のクエリを実 SQLite で実行して selectDue と突き合わせるのは cronQuery.test.ts。
   */
  const matchesSql = (nowMs: number) => {
    const notifyAt = notifyAtEpochMs(TODAY, target.departure, target.leadMinutes)!
    return notifyAt <= nowMs && nowMs < notifyAt + target.leadMinutes * 60_000
  }

  /** 送信を始めてよい瞬間（17:00 JST）= 窓の下端 */
  const notifyAt = notifyAtEpochMs(TODAY, '17:10', 10)!
  /** 発車時刻そのもの（17:10 JST）= 窓の上端 */
  const departureMs = notifyAtEpochMs(TODAY, '17:10', 0)!

  it('notify_at ちょうどが窓の下端で、SQL と selectDue が一致する', () => {
    expect(toJst(notifyAt)).toEqual({ dateKey: TODAY, weekday: 5, minutes: 17 * 60 })
    expect(matchesSql(notifyAt)).toBe(true)
    expect(due(toJst(notifyAt))).toHaveLength(1)

    expect(matchesSql(notifyAt - 60_000)).toBe(false)
    expect(due(toJst(notifyAt - 60_000))).toHaveLength(0)
  })

  it('発車時刻ちょうどが窓の上端で、SQL と selectDue が一致する', () => {
    // 直前は窓の中（selectDue は分に丸めるので 17:09 として判定される）
    expect(matchesSql(departureMs - 1)).toBe(true)
    expect(due(toJst(departureMs - 1))).toHaveLength(1)

    // 発車時刻そのものは窓に含めない（「あと 0 分」の通知を出さない）
    expect(matchesSql(departureMs)).toBe(false)
    expect(due(toJst(departureMs))).toHaveLength(0)
  })

  it('窓を過ぎた未送信の行は SQL 側で落ちる（当日のダイヤを取りに行かせない）', () => {
    // 発車の 3 時間後。上限が無いと `notify_at <= now` は真のままで、
    // 運休・ダイヤ差し替え・配信停止で残った行がその日ずっと引かれ続けた
    const later = departureMs + 3 * 60 * 60 * 1000
    expect(notifyAt <= later).toBe(true)
    expect(matchesSql(later)).toBe(false)
    expect(due(toJst(later))).toHaveLength(0)
  })
})

describe('splitIntoBatches', () => {
  it('無料枠の 50 サブリクエストに収まる大きさで割る', () => {
    const batches = splitIntoBatches(Array.from({ length: 95 }, (_, i) => i))
    expect(batches.map(b => b.length)).toEqual([40, 40, 15])
  })

  it('空なら空', () => {
    expect(splitIntoBatches([])).toEqual([])
  })

  it('ちょうど割り切れるとき余分な空バッチを作らない', () => {
    expect(splitIntoBatches([1, 2, 3, 4], 2)).toEqual([
      [1, 2],
      [3, 4],
    ])
  })

  it('サイズ 0 以下は拒む（無限ループを作らない）', () => {
    expect(() => splitIntoBatches([1], 0)).toThrow()
  })
})
