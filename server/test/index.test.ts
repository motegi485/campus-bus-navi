/// <reference types="@cloudflare/workers-types" />

import { afterEach, describe, expect, it, vi } from 'vitest'
import worker, { ApiDailyMutationBudget, ApiRateLimitShard, ApiRateLimiter, ReminderSender, type Env } from '../src/index'

function environment() {
  const statement = {
    bind: vi.fn(function () { return statement }),
    all: vi.fn(async () => ({ results: [] })),
    run: vi.fn(async () => ({ meta: { changes: 0 } })),
  }
  const DB = { prepare: vi.fn((_sql: string) => statement) }
  const SENDER = { idFromName: vi.fn(), get: vi.fn() }
  return {
    DB, SENDER, statement,
    value: { DB, SENDER, SITE_ORIGIN: 'https://app.example.test' } as unknown as Env,
  }
}

/** scheduledTime を省いたときは、Date.now() の値（多くはモック）を予定時刻とする（遅れの無い起動） */
function run(env: Env, scheduledTime = Date.now()) {
  return worker.scheduled({ scheduledTime } as ScheduledController, env, {} as ExecutionContext)
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('配信 Worker の既存入口を維持する', () => {
  it('公開 fetch を新設せず、Cron と DO・名前付き RPC を export する', () => {
    expect(Object.hasOwn(worker, 'fetch')).toBe(false)
    expect(worker.scheduled).toBeTypeOf('function')
    expect(ReminderSender).toBeTypeOf('function')
    expect(ApiRateLimiter).toBeTypeOf('function')
    // wrangler.toml の migration v2 が参照するクラス。export が消えると deploy できない
    expect(ApiRateLimitShard).toBeTypeOf('function')
    expect(ApiDailyMutationBudget).toBeTypeOf('function')
  })

  it('対象 0 件なら静的 fetch も送信 DO も呼ばない', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T17:01:00+09:00'))
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const env = environment()
    await run(env.value)
    expect(env.statement.all).toHaveBeenCalledOnce()
    expect(env.statement.run).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(env.SENDER.get).not.toHaveBeenCalled()
  })

  it('毎時 00 分の掃除は対象 0 件でも行い、配信先は呼ばない', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T17:00:00+09:00'))
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const env = environment()
    await run(env.value)
    expect(env.DB.prepare.mock.calls[0][0]).toContain('DELETE FROM reminders WHERE date_key < ?')
    expect(env.statement.run).toHaveBeenCalledOnce()
    expect(env.statement.all).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
    expect(env.SENDER.get).not.toHaveBeenCalled()
  })

  /**
   * 修正前は LIMIT（server/src/index.ts の MAX_REMINDERS_PER_RUN = 2000）に達しても何も記録せず、
   * notify_at の遅い行が押し出されていても気づけなかった。SQL は変えず、件数だけで警告する。
   */
  describe('送信候補が 1 実行の上限に達したときの警告', () => {
    const rows = (count: number) => Array.from({ length: count }, (_, i) => ({
      id: `r${i}`, date_key: '2026-10-15', route: 'station_to_campus', departure: '17:10',
      lead_minutes: 10, endpoint: 'https://fcm.googleapis.com/fcm/send/x',
    }))

    function closedDayFetch() {
      // 運休日にして selectDue を no-departures で抜けさせる（DO は呼ばれない）
      return vi.fn(async (url: string) => new Response(JSON.stringify(
        url.endsWith('/data/calendar_rules.json')
          ? { default_rules: Object.fromEntries(['0', '1', '2', '3', '4', '5', '6'].map(d => [d, 'timetable_closed'])), overrides: {} }
          : { id: 'timetable_closed', name: '', routes: {} }
      )))
    }

    it.each([
      [2000, 1],
      [1999, 0],
    ])('%i 件を引いたら console.warn を %i 回出す', async (count, warnings) => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T17:01:00+09:00'))
      vi.stubGlobal('fetch', closedDayFetch())
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const env = environment()
      env.statement.all.mockResolvedValue({ results: rows(count) } as never)
      await run(env.value)
      expect(warn).toHaveBeenCalledTimes(warnings)
      if (warnings > 0) expect(String(warn.mock.calls[0][0])).toContain('2000')
      // SQL の LIMIT は従来どおり 2000 を bind する（4 番目は索引の走査を絞る下限。下の F133 のテスト）
      const nowMs = Date.parse('2026-10-15T17:01:00+09:00')
      expect(env.statement.bind).toHaveBeenCalledWith('2026-10-15', nowMs, 2000, nowMs - 20 * 60_000)
      expect(env.SENDER.get).not.toHaveBeenCalled()
    })
  })

  it('D1 の対象抽出に失敗した Cron は成功扱いにしない', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T17:01:00+09:00'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const env = environment()
    env.statement.all.mockRejectedValue(new Error('D1 unavailable'))
    await expect(run(env.value)).rejects.toThrow('D1 unavailable')
    expect(env.SENDER.get).not.toHaveBeenCalled()
  })

  /**
   * 修正前は掃除を実時刻の分で判定していたので、00 分の回が 01 分にずれて起動すると、
   * その時間の掃除が飛んでいた。判定は予定時刻（scheduledTime）で行う。
   */
  describe('毎時の掃除は Cron の予定時刻で決める', () => {
    it('予定 17:00・実時刻 17:01 の回でも掃除する', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T17:01:00+09:00'))
      const env = environment()
      await run(env.value, Date.parse('2026-10-15T17:00:00+09:00'))
      expect(env.DB.prepare.mock.calls[0][0]).toContain('DELETE FROM reminders WHERE date_key < ?')
      // 消す対象は実時刻の当日より前
      expect(env.statement.bind.mock.calls[0]).toEqual(['2026-10-15'])
      expect(env.statement.run).toHaveBeenCalledOnce()
    })

    it('予定 16:59 の回は、実時刻が 17:00 を過ぎていても掃除しない', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T17:00:05+09:00'))
      const env = environment()
      await run(env.value, Date.parse('2026-10-15T16:59:00+09:00'))
      expect(env.statement.run).not.toHaveBeenCalled()
      expect(env.statement.all).toHaveBeenCalledOnce()
    })
  })

  /**
   * 修正前は下限が無く、索引がその日の 0 時からの未送信の行をすべて読んでいた。
   * 送る行が変わらないことは cronQuery.test.ts が実 SQLite で確かめる。
   */
  it('対象の SELECT に、実時刻から最大リード分（20 分）前の下限を掛ける', async () => {
    const nowMs = Date.parse('2026-10-15T17:01:30+09:00')
    vi.spyOn(Date, 'now').mockReturnValue(nowMs)
    const env = environment()
    await run(env.value)
    const sql = String(env.DB.prepare.mock.calls[0][0])
    expect(sql).toContain('r.notify_at > ?4')
    expect(sql).toContain('?2 < r.notify_at + r.lead_minutes * 60000')
    expect(env.statement.bind).toHaveBeenCalledWith('2026-10-15', nowMs, 2000, nowMs - 20 * 60_000)
  })

  /**
   * Cron から送信 DO への分配。1 つの DO は 40 件まで（サブリクエストの枠を DO ごとに分ける）。
   * 1 つのバッチが失敗しても残りは送り、そのうえで実行を失敗にする。
   */
  describe('送信 DO への分配', () => {
    const NOW = Date.parse('2026-10-15T17:01:00+09:00')
    const due = (count: number) => Array.from({ length: count }, (_, i) => ({
      id: `r${i}`, date_key: '2026-10-15', route: 'station_to_campus', departure: '17:10',
      lead_minutes: 10, endpoint: `https://fcm.googleapis.com/fcm/send/${i}`,
    }))

    function staticFiles() {
      return vi.fn(async (url: string) => new Response(JSON.stringify(
        url.endsWith('/data/calendar_rules.json')
          ? { default_rules: Object.fromEntries(['0', '1', '2', '3', '4', '5', '6'].map(d => [d, 'timetable_weekday'])), overrides: {} }
          : { id: 'timetable_weekday', name: '平日', routes: { station_to_campus: { schedule: [{ departure: '17:10', note: '' }] } } }
      )))
    }

    /** DO の名前ごとに、受け取った targets の id を記録し、status を返す */
    function senders(statusFor: (name: string) => number) {
      const received = new Map<string, string[]>()
      const SENDER = {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn((name: string) => ({
          fetch: vi.fn(async (_url: string, init: RequestInit) => {
            const body = JSON.parse(String(init.body)) as { targets: { id: string }[] }
            received.set(name, body.targets.map(t => t.id))
            return new Response('{}', { status: statusFor(name) })
          }),
        })),
      }
      return { SENDER, received }
    }

    it('41 件は別の名前の DO 2 つへ 40 件と 1 件に分けて送り、全部成功なら成功で終える', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(NOW)
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      vi.stubGlobal('fetch', staticFiles())
      const env = environment()
      env.statement.all.mockResolvedValue({ results: due(41) } as never)
      const { SENDER, received } = senders(() => 200)

      await run({ ...env.value, SENDER } as unknown as Env)

      expect([...received.values()].map(ids => ids.length)).toEqual([40, 1])
      expect(new Set(received.keys()).size).toBe(2)
      expect([...received.values()].flat()).toEqual(due(41).map(r => r.id))
    })

    it('1 つのバッチが失敗を返しても、残りのバッチは送り、そのあとで実行を失敗にする', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(NOW)
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.stubGlobal('fetch', staticFiles())
      const env = environment()
      env.statement.all.mockResolvedValue({ results: due(41) } as never)
      let first: string | undefined
      const { SENDER, received } = senders(name => {
        first ??= name
        return name === first ? 500 : 200
      })

      await expect(run({ ...env.value, SENDER } as unknown as Env)).rejects.toThrow('1/2 バッチの送信または記録に失敗しました')
      expect([...received.values()].map(ids => ids.length).sort((a, b) => a - b)).toEqual([1, 40])
    })
  })

  // 修正前は ID を検査せずに URL を組み立てていたので、別の実在する JSON を指す値だと
  // 「便が無い」と判断して送信 0 件の成功で終わり、通知が止まったことに気づけなかった
  it('カレンダーの時刻表 ID の形が不正なら、時刻表を取りに行かず Cron を失敗にする', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T17:01:00+09:00'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(
      url.endsWith('/data/calendar_rules.json') ? { default_rules: {}, overrides: { '2026-10-15': '../news' } } : { news: [] }
    )))
    vi.stubGlobal('fetch', fetch)
    const env = environment()
    env.statement.all.mockResolvedValue({ results: [{
      id: 'r1', date_key: '2026-10-15', route: 'station_to_campus', departure: '17:10',
      lead_minutes: 10, endpoint: 'https://fcm.googleapis.com/fcm/send/x',
    }] } as never)
    await expect(run(env.value)).rejects.toThrow('2026-10-15 の時刻表を決められません')
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://app.example.test/data/calendar_rules.json'])
    expect(env.SENDER.get).not.toHaveBeenCalled()
  })

  describe('静的 JSON の取得の打ち切り', () => {
    const due = [{
      id: 'r1', date_key: '2026-10-15', route: 'station_to_campus', departure: '17:10',
      lead_minutes: 10, endpoint: 'https://fcm.googleapis.com/fcm/send/x',
    }]

    // 修正前は signal が無く、応答しない取得で Cron の実行が終わらなかった
    it('10 秒で打ち切る signal を渡す', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T17:01:00+09:00'))
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      const fetch = vi.fn(async () => new Response('{}', { status: 500 }))
      vi.stubGlobal('fetch', fetch)
      const env = environment()
      env.statement.all.mockResolvedValue({ results: due } as never)
      await expect(run(env.value)).rejects.toThrow('HTTP 500')
      expect(timeout).toHaveBeenCalledWith(10_000)
      expect(((fetch.mock.calls[0] as unknown[])[1] as RequestInit).signal).toBe(timeout.mock.results[0].value)
    })

    // 接続の段階の打ち切り（fetch 自体が reject）。既存の catch の経路で、signal の有無には依存しない
    it('接続中の打ち切り（TimeoutError）は URL 付きの Cron の失敗にし、送信 DO を呼ばない', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T17:01:00+09:00'))
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.stubGlobal('fetch', vi.fn(async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      }))
      const env = environment()
      env.statement.all.mockResolvedValue({ results: due } as never)
      await expect(run(env.value)).rejects.toThrow('calendar_rules.json を取得できませんでした')
      expect(env.SENDER.get).not.toHaveBeenCalled()
    })

    // 修正前は本文の読み取り（response.json()）が try の外にあり、そこで打ち切られると
    // URL の付かない生の TimeoutError が出て、どのファイルで止まったかがログで分からなかった
    it('本文の読み取り中の打ち切り（TimeoutError）も URL 付きの Cron の失敗にし、送信 DO を呼ばない', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T17:01:00+09:00'))
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.stubGlobal('fetch', vi.fn(async () => {
        const response = new Response('{}', { status: 200 })
        vi.spyOn(response, 'json').mockRejectedValue(
          new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        )
        return response
      }))
      const env = environment()
      env.statement.all.mockResolvedValue({ results: due } as never)
      await expect(run(env.value)).rejects.toThrow('calendar_rules.json を取得できませんでした')
      expect(env.SENDER.get).not.toHaveBeenCalled()
    })
  })
})
