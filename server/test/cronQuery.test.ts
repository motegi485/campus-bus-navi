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
 * 同じ Miniflare の別の D1 で、schema.sql と migrations/ が同じ形の表・索引を作ることと、
 * Pages Functions の購読・予約の SQL（UPSERT・選び直し・解除）、/api/status の集計、Cron の毎時の掃除の DELETE が
 * 実 SQLite で通ることも確かめる（同 F112）。
 *
 * SQL は Worker の run() が実際に prepare した文と bind の値を、モックの D1 で受け取ってから
 * 実 SQLite で実行する（文を写さない）。外部接続と秘密情報は使わない。
 *
 * miniflare は package.json に無く、wrangler の推移的な依存（巻き上げられた node_modules/miniflare）を
 * rateLimitRuntime.test.ts と同じく借りている。wrangler を上げたら、このテストが import・型の段階で通るかを確かめる。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import worker, { type Env } from '../src/index'
import { onRequestPost as subscribe, onRequestDelete as removeSubscription } from '../../functions/api/subscribe'
import { onRequestGet as getReminders, onRequestPost as saveReminders } from '../../functions/api/reminders'
import { onRequestGet as getStatus } from '../../functions/api/status'
import { subscriptionId } from '../src/subscription.js'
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
/** schema.sql と migration の一致を確かめるための、別の空の D1 */
let migrated: typeof db

/** SQL ファイルのコメントを外し、文ごとに分ける（D1 の exec は改行で区切るので使わない） */
const sqlStatements = (text: string) => text.replace(/--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean)
/** 作業コピーが CRLF でも同じに読む */
const readSql = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const SCHEMA = readSql('../src/schema.sql')
/** migrations/ の全ファイル（名前の順に流す） */
const MIGRATIONS = readdirSync(new URL('../migrations/', import.meta.url))
  .filter(name => name.endsWith('.sql'))
  .sort()
  .map(name => readSql(`../migrations/${name}`))

/**
 * 最初の migration（0001）より前に本番へ流した schema.sql（688fbd7）の文。
 * 固定の値で持つ。今の schema.sql から作ると、migration を書かずに schema.sql だけを変えたときに気づけない。
 */
const SCHEMA_BEFORE_MIGRATIONS = `
CREATE TABLE IF NOT EXISTS subscriptions (
  id          TEXT PRIMARY KEY,
  endpoint    TEXT NOT NULL,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reminders (
  id              TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  date_key        TEXT NOT NULL,
  route           TEXT NOT NULL,
  departure       TEXT NOT NULL,
  lead_minutes    INTEGER NOT NULL,
  sent_at         INTEGER,
  FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_reminders_pending ON reminders (date_key, sent_at);
CREATE INDEX IF NOT EXISTS idx_reminders_subscription ON reminders (subscription_id);
`

beforeAll(async () => {
  runtime = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    workers: [{
      name: 'cron-query',
      modules: true,
      script: 'export default { fetch: () => new Response("unused", { status: 404 }) }',
      compatibilityDate: readTomlString(WORKER_TOML, 'compatibility_date'),
      d1Databases: ['DB', 'MIGRATED', 'API', 'STATUS'],
      outboundService: noOutbound,
    }],
  } as Parameters<typeof convertV4MiniflareOptions>[0]))
  await runtime.ready
  db = await runtime.getD1Database('DB')
  migrated = await runtime.getD1Database('MIGRATED')

  // schema.sql をそのまま流す（コメントを外し、文ごとに実行する）
  for (const statement of sqlStatements(SCHEMA)) {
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

/**
 * 列の形（名前・型・NOT NULL・主キー）。列の順と既定値は比べない
 * （ALTER TABLE ADD COLUMN は末尾に足し、NOT NULL の列には既定値が要るので 0001 は DEFAULT 0 を付ける）
 */
async function columns(target: typeof db, table: string) {
  const info = await target.prepare(`PRAGMA table_info(${table})`).all<{ name: string; type: string; notnull: number; pk: number; dflt_value: unknown }>()
  return Object.fromEntries(info.results.map(c => [c.name, { type: c.type, notnull: c.notnull, pk: c.pk }]))
}

/** 索引の名前と、その列の並び（明示した索引だけ。主キーの自動索引は名前が sqlite_autoindex_*） */
async function indexes(target: typeof db, table: string) {
  const list = await target.prepare(`PRAGMA index_list(${table})`).all<{ name: string }>()
  const out: Record<string, string[]> = {}
  for (const { name } of list.results) {
    const info = await target.prepare(`PRAGMA index_info(${name})`).all<{ seqno: number; name: string }>()
    out[name] = info.results.sort((a, b) => a.seqno - b.seqno).map(c => c.name)
  }
  return out
}

describe('schema.sql と migrations/ の一致（実 SQLite。2026-12-13 の監査 F112）', () => {
  it('migration 前の形に migrations/ を順に流すと、schema.sql を新しく流した DB と同じ列・索引になり、既存行の notify_at が埋まる', async () => {
    expect(MIGRATIONS.length).toBeGreaterThan(0)
    for (const statement of sqlStatements(SCHEMA_BEFORE_MIGRATIONS)) await migrated.prepare(statement).run()

    const existing = [
      { id: 'a', departure: '08:10', lead: 10 },
      { id: 'b', departure: '23:59', lead: 20 },
      // 0 時台で、通知の時刻が前日に入る行
      { id: 'c', departure: '00:03', lead: 5 },
    ]
    await migrated.prepare('INSERT INTO subscriptions (id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(SUBSCRIPTION, ENDPOINT, 'k', 'a', 0).run()
    await migrated.batch(existing.map(row => migrated.prepare(
      `INSERT INTO reminders (id, subscription_id, date_key, route, departure, lead_minutes, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`
    ).bind(row.id, SUBSCRIPTION, TODAY, ROUTE, row.departure, row.lead)))

    for (const migration of MIGRATIONS) {
      for (const statement of sqlStatements(migration)) await migrated.prepare(statement).run()
    }

    for (const table of ['subscriptions', 'reminders']) {
      expect(await columns(migrated, table), table).toEqual(await columns(db, table))
      expect(await indexes(migrated, table), table).toEqual(await indexes(db, table))
    }
    expect((await indexes(db, 'reminders')).idx_reminders_pending).toEqual(['date_key', 'sent_at', 'notify_at'])

    const filled = await migrated.prepare('SELECT id, notify_at FROM reminders ORDER BY id').all<{ id: string; notify_at: number }>()
    expect(filled.results).toEqual(existing.map(row => ({ id: row.id, notify_at: notifyAtEpochMs(TODAY, row.departure, row.lead) })))
  })

  // 日付の索引を使うと、1 台の予約を見るだけで、その日の全端末の行を読む。migration で索引を作り直した
  // 本番と同じ形では、`+date_key` と書かないとそうなる（上のテストが作った migrated を使う）
  it('予約の取得と選び直しの削除は、どちらの形の DB でも端末ごとの索引を使う', async () => {
    const seen: { sql: string; args: unknown[] }[] = []
    const DB = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => {
          seen.push({ sql, args })
          return { first: async () => ({ known: 1 }), all: async () => ({ results: [] }) }
        },
      }),
      batch: async () => [],
    }
    const url = 'https://app.example.test/api/reminders'
    const context = (request: Request) => ({ request, env: { DB, ASSETS: {
      fetch: async (input: string) => Response.json(input.includes('calendar_rules')
        ? { default_rules: Object.fromEntries(['0', '1', '2', '3', '4', '5', '6'].map(d => [d, 'timetable_weekday'])), overrides: {} }
        : timetable),
    } } }) as never
    const save = (departures: string[]) => saveReminders(context(new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: ENDPOINT, dateKey: TODAY, route: ROUTE, departures, leadMinutes: 10 }),
    })))
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(`${TODAY}T07:00:00+09:00`))
    try {
      expect((await getReminders(context(new Request(`${url}?endpoint=${encodeURIComponent(ENDPOINT)}&dateKey=${TODAY}`)))).status).toBe(200)
      expect((await save(['17:05'])).status).toBe(200)
      expect((await save([])).status).toBe(200)
    } finally {
      vi.restoreAllMocks()
    }
    // 前日以前の掃除（date_key < ?）は、どちらの索引でも読む行が少ないので見ない
    const queries = seen.filter(({ sql }) => /FROM reminders WHERE subscription_id = \?/.test(sql) && !/date_key < \?/.test(sql))
    expect(queries).toHaveLength(3)
    for (const [name, target] of [['schema.sql', db], ['migrations', migrated]] as const) {
      for (const { sql, args } of queries) {
        const plan = await target.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...args).all<{ detail: string }>()
        expect(plan.results.map(r => r.detail).join('\n'), `${name}: ${sql}`).toContain('idx_reminders_subscription')
      }
    }
  })
})

describe('Pages Functions の購読・予約の SQL（実 SQLite。2026-12-13 の監査 F112）', () => {
  const API_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/api-flow'
  const ORIGIN = 'https://app.example.test'
  /** 同じデプロイの静的ファイル（カレンダーと時刻表）だけを返す ASSETS */
  const ASSETS = {
    fetch: async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname
      if (path === '/data/calendar_rules.json') {
        return Response.json({ default_rules: Object.fromEntries(['0', '1', '2', '3', '4', '5', '6'].map(d => [d, 'timetable_weekday'])), overrides: {} })
      }
      if (path === '/data/timetables/timetable_weekday.json') return Response.json(timetable)
      return new Response('not found', { status: 404 })
    },
  }
  const call = (handler: (context: never) => Response | Promise<Response>, method: string, body?: unknown, query = '') =>
    handler({
      request: new Request(`${ORIGIN}/api/x${query}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env: { DB: api, ASSETS },
    } as never)
  let api: typeof db

  beforeAll(async () => {
    api = await runtime!.getD1Database('API')
    for (const statement of sqlStatements(SCHEMA)) await api.prepare(statement).run()
  })

  it('購読 → 予約 → 取得 → 選び直し（ON CONFLICT で sent_at を保つ）→ 解除で、行が正しく増減する', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(`${TODAY}T07:00:00+09:00`))
    try {
      const subId = await subscriptionId(API_ENDPOINT)
      const rows = async () =>
        (await api.prepare('SELECT departure, lead_minutes, notify_at, sent_at FROM reminders WHERE subscription_id = ? ORDER BY departure')
          .bind(subId).all<{ departure: string; lead_minutes: number; notify_at: number; sent_at: number | null }>()).results

      expect((await call(subscribe, 'POST', { endpoint: API_ENDPOINT, p256dh: 'k', auth: 'a' })).status).toBe(200)
      const save = (departures: string[], leadMinutes: number) =>
        call(saveReminders, 'POST', { endpoint: API_ENDPOINT, dateKey: TODAY, route: ROUTE, departures, leadMinutes })
      expect((await save(['17:05', '17:10'], 10)).status).toBe(200)

      // 取得の SQL に ORDER BY は無いので、並べてから過不足なく比べる（重複や余分な行も落とす）
      const listed = await (await call(getReminders, 'GET', undefined, `?endpoint=${encodeURIComponent(API_ENDPOINT)}&dateKey=${TODAY}`))
        .json() as { reminders: { departure: string }[] }
      listed.reminders.sort((a, b) => a.departure.localeCompare(b.departure))
      expect(listed).toEqual({ reminders: [
        { route: ROUTE, departure: '17:05', leadMinutes: 10 },
        { route: ROUTE, departure: '17:10', leadMinutes: 10 },
      ] })

      // 送信済みの便を、リードだけ変えて選び直す。外した便は消え、残した便は 1 行のまま lead と notify_at が変わる
      await api.prepare('UPDATE reminders SET sent_at = 123 WHERE subscription_id = ? AND departure = ?').bind(subId, '17:10').run()
      expect((await save(['17:10'], 20)).status).toBe(200)
      expect(await rows()).toEqual([
        { departure: '17:10', lead_minutes: 20, notify_at: notifyAtEpochMs(TODAY, '17:10', 20), sent_at: 123 },
      ])

      expect((await call(removeSubscription, 'DELETE', { endpoint: API_ENDPOINT })).status).toBe(200)
      expect(await rows()).toEqual([])
      expect(await api.prepare('SELECT id FROM subscriptions WHERE id = ?').bind(subId).first()).toBeNull()
    } finally {
      vi.restoreAllMocks()
    }
  })
})

/**
 * /api/status の集計と、Cron の毎時の掃除の DELETE。ここでは Worker と Pages Functions に実物の D1 を直接渡す
 * （送信の窓の中の行を置かないので、Cron は SELECT のあとダイヤを取りに行かずに終わる）。
 */
describe('/api/status の集計と Cron の掃除の DELETE（実 SQLite。2026-12-13 の監査 F112）', () => {
  const STATUS_TOKEN = 'status-token-for-cron-query-test-0123456789'
  /** 17:00:00 ちょうど。発車 17:00 の行は、窓の上端にも overdue の境界にもちょうど当たる */
  const NOW = Date.parse(`${TODAY}T17:00:00+09:00`)
  /** 当日の行（どれも 17:00:00 の送信の窓の外） */
  const TODAY_ROWS = [
    // 窓を過ぎて未送信（16:59 発車）→ overdue
    { id: 'overdue-16:59', departure: '16:59', lead: 10, sentAt: null },
    // 発車時刻ちょうど → まだ overdue ではない（`<` の境界）
    { id: 'edge-17:00', departure: '17:00', lead: 5, sentAt: null },
    // 窓より前
    { id: 'future-17:30', departure: '17:30', lead: 10, sentAt: null },
    // 送信済み
    { id: 'sent-16:50', departure: '16:50', lead: 10, sentAt: 1 },
  ]
  const OLD_ROWS = [
    { id: 'old-unsent', dateKey: YESTERDAY, departure: '10:00', lead: 10, sentAt: null },
    { id: 'old-sent', dateKey: '2026-10-14', departure: '23:59', lead: 5, sentAt: 1 },
  ]
  let status: typeof db

  beforeAll(async () => {
    status = await runtime!.getD1Database('STATUS')
    for (const statement of sqlStatements(SCHEMA)) await status.prepare(statement).run()
    await status.batch(['sub-a', 'sub-b'].map(id =>
      status.prepare('INSERT INTO subscriptions (id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(id, `${ENDPOINT}/${id}`, 'k', 'a', 0)))
    const all = [...TODAY_ROWS.map(row => ({ ...row, dateKey: TODAY })), ...OLD_ROWS]
    await status.batch(all.map(row => status.prepare(
      `INSERT INTO reminders (id, subscription_id, date_key, route, departure, lead_minutes, notify_at, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(row.id, 'sub-a', row.dateKey, ROUTE, row.departure, row.lead,
      notifyAtEpochMs(row.dateKey, row.departure, row.lead), row.sentAt)))
  })

  async function readStatus(nowMs: number): Promise<Record<string, unknown>> {
    vi.spyOn(Date, 'now').mockReturnValue(nowMs)
    try {
      const response = await getStatus({
        request: new Request('https://app.example.test/api/status', { headers: { Authorization: `Bearer ${STATUS_TOKEN}` } }),
        env: { DB: status, STATUS_TOKEN },
      } as never)
      expect(response.status).toBe(200)
      return await response.json() as Record<string, unknown>
    } finally {
      vi.restoreAllMocks()
    }
  }

  /** Cron の 1 回分。ダイヤの取得（外部への fetch）が起きたら失敗にする */
  async function runCron(scheduledTime: number) {
    vi.spyOn(Date, 'now').mockReturnValue(NOW)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(noOutbound)
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const env = { DB: status, SENDER: {}, SITE_ORIGIN: 'https://app.example.test' } as unknown as Env
      await worker.scheduled({ scheduledTime } as ScheduledController, env, {} as ExecutionContext)
      expect(fetchSpy).not.toHaveBeenCalled()
      return logs.mock.calls.map(args => String(args[0]))
    } finally {
      vi.restoreAllMocks()
    }
  }

  const ids = async () =>
    (await status.prepare('SELECT id FROM reminders ORDER BY id').all<{ id: string }>()).results.map(r => r.id)

  it('当日・送信済み・前日以前・発車を過ぎた未送信の件数を数え、overdue は発車時刻ちょうどを含まない', async () => {
    expect(await readStatus(NOW)).toMatchObject({
      today: TODAY,
      devices: 2,
      remindersToday: 4,
      sentToday: 1,
      pendingToday: 3,
      staleReminders: 2,
      overdueReminders: 1,
      mutationBudget: null,
    })
    // 1 ms 後には、発車 17:00 の行も overdue に入る
    expect((await readStatus(NOW + 1)).overdueReminders).toBe(2)
  })

  it('掃除は毎時 00 分の回（予定時刻）だけで走り、前日以前の行だけを消す。そのあと stale は 0 になる', async () => {
    const before = await ids()
    expect(before).toHaveLength(TODAY_ROWS.length + OLD_ROWS.length)

    // 予定時刻が 16:59 の回（実時刻は 17:00）は消さない
    expect(await runCron(NOW - 60_000)).not.toContainEqual(expect.stringContaining('削除しました'))
    expect(await ids()).toEqual(before)

    expect(await runCron(NOW)).toContain(`過去のリマインドを ${OLD_ROWS.length} 件削除しました`)
    expect(await ids()).toEqual(TODAY_ROWS.map(row => row.id).sort())

    expect(await readStatus(NOW)).toMatchObject({ staleReminders: 0, remindersToday: 4, overdueReminders: 1, warning: expect.any(String) })
  })
})
