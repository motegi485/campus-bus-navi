/// <reference types="@cloudflare/workers-types" />

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiDailyMutationBudget, ApiRateLimitShard } from '../src/apiRateLimitStore'

const NOW = Date.UTC(2026, 10, 1, 3, 0, 0)
const CLEANUP_DELAY_MS = 10 * 60_000
const KEY = 'a'.repeat(64)

/**
 * storage の障害と呼出し順だけを差し替える。SQL の実行・原子性の検査ではない。
 * 実際の SQLite と同時要求は rateLimitRuntime.test.ts が検査する。
 */
function fixture() {
  const exec = vi.fn((query: string, ..._args: unknown[]) => ({
    toArray: () => [] as Record<string, number>[],
    one: () => ({ n: query.startsWith('SELECT COUNT') ? 1 : 0 }),
  }))
  const getAlarm = vi.fn(async (): Promise<number | null> => null)
  const setAlarm = vi.fn(async (_at: number): Promise<void> => undefined)
  const storage = { sql: { exec }, getAlarm, setAlarm }
  const shard = new ApiRateLimitShard({ storage } as unknown as DurableObjectState, {})
  const writes = () => exec.mock.calls.filter(([query]) => query.startsWith('INSERT INTO counters'))
  return { shard, exec, getAlarm, setAlarm, writes }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})

afterEach(() => { vi.useRealTimers() })

describe('IP 由来キーの保存と掃除予約', () => {
  it('最初のハッシュ保存より前に掃除を予約する', async () => {
    const f = fixture()
    expect(await f.shard.hit(KEY, false, 600, 300)).toEqual({ allowed: true, retryAfter: 0 })
    expect(f.setAlarm).toHaveBeenCalledExactlyOnceWith(NOW + CLEANUP_DELAY_MS)
    const writeIndex = f.exec.mock.calls.findIndex(([query]) => query.startsWith('INSERT INTO counters'))
    expect(f.setAlarm.mock.invocationCallOrder[0]).toBeLessThan(f.exec.mock.invocationCallOrder[writeIndex])
  })

  it('退避前からある alarm は延長せず、同じ instance では予約を重ねない', async () => {
    const f = fixture()
    f.getAlarm.mockResolvedValue(NOW + 1_000)
    await f.shard.hit(KEY, false, 600, 300)
    await f.shard.hit(KEY, false, 600, 300)
    expect(f.getAlarm).toHaveBeenCalledOnce()
    expect(f.setAlarm).not.toHaveBeenCalled()
    expect(f.writes()).toHaveLength(2)
  })

  it.each(['getAlarm', 'setAlarm'] as const)('%s が失敗したら、ハッシュを保存せず汎用の例外を返す', async method => {
    const f = fixture()
    f[method].mockRejectedValueOnce(new Error(`storage failed ${KEY}`))
    await expect(f.shard.hit(KEY, false, 600, 300)).rejects.toThrow(/^rate-limit-counter-failed$/)
    expect(f.writes()).toHaveLength(0)
  })

  it('初回の予約に失敗しても、次の要求では再予約してから保存する', async () => {
    const f = fixture()
    f.setAlarm.mockRejectedValueOnce(new Error('unavailable'))
    await expect(f.shard.hit(KEY, false, 600, 300)).rejects.toThrow()
    expect(await f.shard.hit(KEY, false, 600, 300)).toEqual({ allowed: true, retryAfter: 0 })
    expect(f.getAlarm).toHaveBeenCalledTimes(2)
    expect(f.setAlarm).toHaveBeenCalledTimes(2)
    expect(f.writes()).toHaveLength(1)
  })

  it('予約の待機中に分を跨いだら、新しい窓で計数する', async () => {
    const f = fixture()
    f.getAlarm.mockImplementationOnce(async () => {
      vi.setSystemTime(NOW + 60_000)
      return null
    })
    await f.shard.hit(KEY, false, 600, 300)
    expect(f.writes()[0].slice(1)).toEqual([KEY, NOW + 60_000, 1, 0])
  })
})

describe('掃除の例外後の再予約', () => {
  it.each(['DELETE FROM counters', 'SELECT COUNT'] as const)('%s の失敗でも、次の要求で alarm を確かめ直す', async failingQuery => {
    const f = fixture()
    await f.shard.hit(KEY, false, 600, 300)
    const normalExec = f.exec.getMockImplementation()!
    f.exec.mockImplementation((query, ...args) => {
      if (query.startsWith(failingQuery)) throw new Error('storage unavailable')
      return normalExec(query, ...args)
    })
    await expect(f.shard.alarm()).rejects.toThrow('storage unavailable')
    f.exec.mockImplementation(normalExec)
    await f.shard.hit(KEY, false, 600, 300)
    expect(f.getAlarm).toHaveBeenCalledTimes(2)
    expect(f.setAlarm).toHaveBeenCalledTimes(2)
  })

  it('alarm 内で再予約が失敗しても、次の要求で再予約する', async () => {
    const f = fixture()
    await f.shard.hit(KEY, false, 600, 300)
    f.setAlarm.mockRejectedValueOnce(new Error('unavailable'))
    await expect(f.shard.alarm()).rejects.toThrow('unavailable')
    await f.shard.hit(KEY, false, 600, 300)
    expect(f.getAlarm).toHaveBeenCalledTimes(2)
    expect(f.setAlarm).toHaveBeenCalledTimes(3)
  })

  it('行が残らなければ再予約せず、次の要求で予約し直す', async () => {
    const f = fixture()
    await f.shard.hit(KEY, false, 600, 300)
    f.exec.mockReturnValue({ toArray: () => [], one: () => ({ n: 0 }) })
    await f.shard.alarm()
    expect(f.setAlarm).toHaveBeenCalledOnce()
    await f.shard.hit(KEY, false, 600, 300)
    expect(f.getAlarm).toHaveBeenCalledTimes(2)
    expect(f.setAlarm).toHaveBeenCalledTimes(2)
  })
})

/**
 * ApiDailyMutationBudget が実行する 4 つの文だけを、日ごとの件数の Map で受ける。
 * SQL の解釈の検査ではない（実際の SQLite での同時要求は rateLimitRuntime.test.ts）。
 */
function dailyFixture() {
  const rows = new Map<string, number>()
  const exec = vi.fn((query: string, ...args: unknown[]) => {
    const day = args[0] as string
    if (query.startsWith('SELECT count FROM daily WHERE day = ?')) {
      return { toArray: () => (rows.has(day) ? [{ count: rows.get(day)! }] : []) }
    }
    if (query.startsWith('DELETE FROM daily WHERE day < ?')) {
      for (const key of [...rows.keys()]) if (key < day) rows.delete(key)
    } else if (query.startsWith('INSERT INTO daily (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1')) {
      rows.set(day, (rows.get(day) ?? 0) + 1)
    } else if (!query.trimStart().startsWith('CREATE TABLE IF NOT EXISTS daily')) {
      throw new Error(`想定外の SQL: ${query}`)
    }
    return { toArray: () => [] }
  })
  const budget = new ApiDailyMutationBudget({ storage: { sql: { exec } } } as unknown as DurableObjectState, {})
  const deletes = () => exec.mock.calls.filter(([query]) => query.startsWith('DELETE FROM daily'))
  return { budget, rows, exec, deletes }
}

describe('ApiDailyMutationBudget（全利用者を合わせた変更系の 1 日の上限）', () => {
  it.each([0, -1, 1.5, '3', null])('不正な上限 %s では数えずに例外にする', limit => {
    const f = dailyFixture()
    expect(() => f.budget.consume(limit)).toThrow(/^rate-limit-input-unavailable$/)
    expect(f.rows.size).toBe(0)
  })

  it('上限まで許可し、上限ちょうどで警告を出し、超えたら次の 00:00 UTC まで拒否する', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const f = dailyFixture()
    expect(f.budget.consume(2)).toEqual({ allowed: true, retryAfter: 0 })
    expect(warn).not.toHaveBeenCalled()
    expect(f.budget.consume(2)).toEqual({ allowed: true, retryAfter: 0 })
    expect(warn).toHaveBeenCalledOnce()
    // NOW は 2026-11-01 03:00 UTC。次の 00:00 UTC まで 21 時間
    expect(f.budget.consume(2)).toEqual({ allowed: false, retryAfter: 21 * 3600 })
    expect(f.budget.usage()).toEqual({ day: '2026-11-01', used: 2 })
    warn.mockRestore()
  })

  it('日の最初の許可でだけ前日以前の行を消し、UTC の日付をまたぐと数え直す', () => {
    const f = dailyFixture()
    f.rows.set('2026-10-30', 5)
    f.budget.consume(10)
    f.budget.consume(10)
    expect(f.deletes()).toHaveLength(1)
    expect([...f.rows]).toEqual([['2026-11-01', 2]])

    vi.setSystemTime(Date.UTC(2026, 10, 2, 0, 0, 0))
    expect(f.budget.usage()).toEqual({ day: '2026-11-02', used: 0 })
    f.budget.consume(10)
    expect(f.deletes()).toHaveLength(2)
    expect([...f.rows]).toEqual([['2026-11-02', 1]])
  })
})
