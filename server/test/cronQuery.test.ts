/// <reference types="@cloudflare/workers-types" />
/**
 * Cron の送信対象の SELECT（server/src/index.ts）を、実際の SQLite（Miniflare の D1）で実行する。
 *
 * 守っていること（2026-12-13 の監査 F133）:
 *   - 索引の走査を絞る下限 `notify_at > 実時刻 − 最大リード分` を足しても、**送る行は変わらない**
 *     （SQL が返す行 = selectDue が送ると判断する行。全リード × 窓の前・中・端・後）
 *   - 窓を過ぎた未送信の行・送信済みの行・前日の行は引かない
 *   - 下限が索引 idx_reminders_pending の範囲として使われる
 *
 * SQL は Worker の run() が実際に prepare した文と bind の値を、モックの D1 で受け取ってから
 * 実 SQLite で実行する（文を写さない）。外部接続と秘密情報は使わない。
 *
 * miniflare は package.json に無く、wrangler の推移的な依存（巻き上げられた node_modules/miniflare）を
 * rateLimitRuntime.test.ts と同じく借りている。wrangler を上げたら、このテストが import・型の段階で通るかを確かめる。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import worker, { type Env } from '../src/index'
import { VALID_LEAD_MINUTES, notifyAtEpochMs, selectDue, toJst, type ReminderRow } from '../src/schedule.js'
import { WORKER_TOML, readTomlString } from './support/wranglerToml.js'
import type { Timetable } from '../../src/types/timetable'

const TODAY = '2026-10-16'
const YESTERDAY = '2026-10-15'
const ROUTE = 'campus_to_station'
const SUBSCRIPTION = 'sub-1'
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/cron-query'

/** 16:00〜18:00 の毎分の便（窓の前・中・端・後をすべてのリードで作るため） */
const DEPARTURES = Array.from({ length: 121 }, (_, i) => {
  const minutes = 16 * 60 + i
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
})

const timetable: Timetable = {
  id: 'timetable_weekday',
  name: 'timetable_weekday',
  routes: {
    [ROUTE]: {
      origin: 'o', destination: 'd', bus_stop_name: 'b', bus_stop_coords: { lat: 0, lng: 0 },
      schedule: DEPARTURES.map(departure => ({ departure, note: '' })),
    },
  },
} as unknown as Timetable

interface Row { id: string; dateKey: string; departure: string; lead: number; sentAt: number | null }

const rows: Row[] = [
  ...VALID_LEAD_MINUTES.flatMap(lead =>
    DEPARTURES.map(departure => ({ id: `${lead}-${departure}`, dateKey: TODAY, departure, lead, sentAt: null }))
  ),
  // 窓の中でも、送信済みの行と前日の行は引かない
  { id: 'sent-17:05', dateKey: TODAY, departure: '17:05', lead: 10, sentAt: 1 },
  { id: 'yesterday-17:05', dateKey: YESTERDAY, departure: '17:05', lead: 10, sentAt: null },
]

const noOutbound = () => { throw new Error('テスト中の外部通信は禁止') }

let runtime: Miniflare | undefined
let db: Awaited<ReturnType<Miniflare['getD1Database']>>

beforeAll(async () => {
  runtime = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    workers: [{
      name: 'cron-query',
      modules: true,
      script: 'export default { fetch: () => new Response("unused", { status: 404 }) }',
      compatibilityDate: readTomlString(WORKER_TOML, 'compatibility_date'),
      d1Databases: ['DB'],
      outboundService: noOutbound,
    }],
  } as Parameters<typeof convertV4MiniflareOptions>[0]))
  await runtime.ready
  db = await runtime.getD1Database('DB')

  // schema.sql をそのまま流す（コメントを外し、文ごとに実行する）
  const schema = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8').replace(/--.*$/gm, '')
  for (const statement of schema.split(';').map(s => s.trim()).filter(Boolean)) {
    await db.prepare(statement).run()
  }
  await db.prepare('INSERT INTO subscriptions (id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(SUBSCRIPTION, ENDPOINT, 'k', 'a', 0).run()
  await db.batch(rows.map(row => db.prepare(
    `INSERT INTO reminders (id, subscription_id, date_key, route, departure, lead_minutes, notify_at, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(row.id, SUBSCRIPTION, row.dateKey, ROUTE, row.departure, row.lead,
    notifyAtEpochMs(row.dateKey, row.departure, row.lead), row.sentAt)))
}, 60_000)

afterAll(async () => { await runtime?.dispose() }, 30_000)

/** Worker の run() が prepare した送信対象の SELECT と bind の値を受け取る（D1 には触れない） */
async function captureCronQuery(nowMs: number): Promise<{ sql: string; args: unknown[] }> {
  const seen: { sql: string; args: unknown[] }[] = []
  const DB = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => {
        seen.push({ sql, args })
        return { all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 0 } }) }
      },
    }),
  }
  vi.spyOn(Date, 'now').mockReturnValue(nowMs)
  try {
    const env = { DB, SENDER: {}, SITE_ORIGIN: 'https://app.example.test' } as unknown as Env
    // 掃除の DELETE を出さないよう、予定時刻は 00 分以外にする
    await worker.scheduled({ scheduledTime: nowMs - 60_000 } as ScheduledController, env, {} as ExecutionContext)
  } finally {
    vi.restoreAllMocks()
  }
  const select = seen.find(entry => entry.sql.includes('FROM reminders r'))
  if (!select) throw new Error('送信対象の SELECT を受け取れませんでした')
  return select
}

/** selectDue が「いま送る」と判断する行（最終的な判断） */
function dueIds(nowMs: number): string[] {
  const reminders: ReminderRow[] = rows
    .filter(row => row.sentAt === null)
    .map(row => ({ id: row.id, endpoint: ENDPOINT, dateKey: row.dateKey, route: ROUTE, departure: row.departure, leadMinutes: row.lead }))
  return selectDue({ reminders, timetable, timetableId: 'timetable_weekday', now: toJst(nowMs) }).due.map(r => r.id).sort()
}

describe('Cron の送信対象の SELECT（実 SQLite）', () => {
  it.each([
    ['分の途中', '2026-10-16T17:00:30+09:00'],
    ['分の境界ちょうど（notify_at = 実時刻の行を含み、発車 = 実時刻の行を含まない）', '2026-10-16T17:00:00+09:00'],
  ])('%s: 引く行は selectDue が送る行と一致する', async (_label, iso) => {
    const nowMs = Date.parse(iso)
    const { sql, args } = await captureCronQuery(nowMs)
    const result = await db.prepare(sql).bind(...args).all<{ id: string }>()
    const selected = result.results.map(r => r.id).sort()

    const expected = dueIds(nowMs)
    // 全リードで窓の中の行がある（空どうしの一致で素通りさせない）
    for (const lead of VALID_LEAD_MINUTES) expect(expected.some(id => id.startsWith(`${lead}-`)), String(lead)).toBe(true)
    expect(expected).toContain('20-17:20')
    expect(expected).not.toContain('5-17:00')
    expect(selected).toEqual(expected)
    // 窓を過ぎた未送信の行（16:00〜16:59 の便など）は引かない
    expect(selected.length).toBeLessThan(rows.length / 4)
  })

  it('下限が索引 idx_reminders_pending の範囲として使われる', async () => {
    const { sql, args } = await captureCronQuery(Date.parse('2026-10-16T17:00:30+09:00'))
    const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...args).all<{ detail: string }>()
    const details = plan.results.map(r => r.detail).join('\n')
    // SQLite の表示の細部（例: `notify_at>? AND notify_at<?`）には依存せず、索引の名前と下限だけを見る
    expect(details).toMatch(/idx_reminders_pending \([^)]*notify_at>\?/)
  })
})
