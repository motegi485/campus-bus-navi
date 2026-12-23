/**
 * リード時間とルートの一覧、便数の上限が、別々に書かれた場所どうしで一致すること（2026-12-13 の監査 F142）。
 *
 * 一覧は 1 か所に寄せていない。UI（React を import する）と push-sw.js（ビルドを通らない素の JS）は
 * server から import できないので、pushSw.test.ts と同じくソースの文字列を読んで値を取り出す。
 * 取り出せなかったときは失敗にする（書き方が変わって検査が素通りになるのを防ぐ）。
 *
 *   リード時間: server/src/schedule.ts の VALID_LEAD_MINUTES（基準）
 *             src/hooks/useDepartureReminders.ts の ReminderLead 型と LEAD_OPTIONS
 *             public/push-sw.js の VALID_LEAD_MINUTES
 *   ルート:     server/src/subscription.ts の VALID_ROUTES（基準）
 *             src/types/timetable.d.ts の RouteKey 型、src/hooks/useSettings.ts の VALID_ROUTES
 *             public/push-sw.js の予約の検査と、表示済みの印（tag）の検査
 *   便数の上限: server/src/subscription.ts の MAX_DEPARTURES_PER_ROUTE（基準）
 *             src/hooks/useDepartureReminders.ts の MAX_DEPARTURES_PER_ROUTE
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { VALID_LEAD_MINUTES } from '../src/schedule.js'
import { MAX_DEPARTURES_PER_ROUTE, VALID_ROUTES } from '../src/subscription.js'

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

/** 正規表現の最初の一致の 1 番目の組。無ければ失敗させる */
function capture(source: string, pattern: RegExp, label: string): string {
  const match = pattern.exec(source)
  if (!match) throw new Error(`${label} を見つけられませんでした（書き方が変わったらこのテストを直す）`)
  return match[1]
}

/** "[5, 10]" や "5 | 10" から数を取り出す */
const numbers = (text: string) => text.split(/[\s,|]+/).filter(Boolean).map(Number)
/** "'a', 'b'" や "'a' | 'b'" から文字列リテラルを取り出す */
const literals = (text: string) => [...text.matchAll(/'([a-z_]+)'/g)].map(m => m[1])
const sorted = <T>(values: T[]) => [...values].sort()

describe('リード時間の一覧', () => {
  const expected = sorted(VALID_LEAD_MINUTES)
  const reminders = read('src/hooks/useDepartureReminders.ts')
  const sw = read('public/push-sw.js')

  it('基準の一覧が空でない', () => {
    expect(expected.length).toBeGreaterThan(0)
  })

  it.each([
    ['useDepartureReminders.ts の ReminderLead 型', () => capture(reminders, /export type ReminderLead = ([\d\s|]+)\n/, 'ReminderLead')],
    ['useDepartureReminders.ts の LEAD_OPTIONS', () => capture(reminders, /export const LEAD_OPTIONS: ReminderLead\[\] = \[([^\]]*)\]/, 'LEAD_OPTIONS')],
    ['push-sw.js の VALID_LEAD_MINUTES', () => capture(sw, /var VALID_LEAD_MINUTES = \[([^\]]*)\]/, 'VALID_LEAD_MINUTES')],
  ])('%s が schedule.ts の VALID_LEAD_MINUTES と同じ', (_label, extract) => {
    expect(sorted(numbers(extract()))).toEqual(expected)
  })
})

describe('便数の上限', () => {
  it('useDepartureReminders.ts の MAX_DEPARTURES_PER_ROUTE が subscription.ts と同じ', () => {
    const value = capture(read('src/hooks/useDepartureReminders.ts'), /export const MAX_DEPARTURES_PER_ROUTE = (\d+)\n/, 'MAX_DEPARTURES_PER_ROUTE')
    expect(Number(value)).toBe(MAX_DEPARTURES_PER_ROUTE)
  })
})

describe('ルートの一覧', () => {
  const expected = sorted(VALID_ROUTES)
  const sw = read('public/push-sw.js')

  it('基準の一覧が空でない', () => {
    expect(expected.length).toBeGreaterThan(0)
  })

  it.each([
    ['timetable.d.ts の RouteKey 型', () => literals(capture(read('src/types/timetable.d.ts'), /export type RouteKey = ([^\n]+)\n/, 'RouteKey'))],
    ['useSettings.ts の VALID_ROUTES', () => literals(capture(read('src/hooks/useSettings.ts'), /const VALID_ROUTES: \w+\[\] = \[([^\]]*)\]/, 'VALID_ROUTES'))],
    ['push-sw.js の予約の検査', () => literals(capture(sw, /if \(!r \|\| \(([^)]*)\)\) continue/, '予約の route の検査'))],
    ['push-sw.js の表示済みの印の検査', () => capture(sw, /departure-reminder-\(([a-z_|]+)\)/, '表示済みの印の正規表現').split('|')],
  ])('%s が subscription.ts の VALID_ROUTES と同じ', (_label, extract) => {
    expect(sorted(extract())).toEqual(expected)
  })
})
