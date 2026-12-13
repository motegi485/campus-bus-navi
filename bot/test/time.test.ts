/**
 * 期間の日数と、日付の列挙（bot/src/time.ts）。
 *
 * eachDate は以前、長すぎる期間を黙って 1000 日で切り捨てていた。年を誤読した期間が
 * 途中まで有効な日付として扱われるので、上限を超えたら例外にしている。
 */
import { describe, it, expect } from 'vitest'
import { daysInclusive, eachDate } from '../src/time.js'

describe('daysInclusive', () => {
  it.each([
    ['同じ日', '2026-08-08', '2026-08-08', 1],
    ['翌日', '2026-08-08', '2026-08-09', 2],
    ['月をまたぐ', '2026-08-31', '2026-09-01', 2],
    ['年をまたぐ', '2026-12-22', '2027-01-04', 14],
    ['うるう日を含む', '2028-02-28', '2028-03-01', 3],
    ['逆転', '2026-08-16', '2026-08-08', -7],
  ])('%s', (_label, start, end, expected) => {
    expect(daysInclusive(start, end)).toBe(expected)
  })
})

describe('eachDate', () => {
  it('両端を含めて列挙する', () => {
    expect(eachDate('2026-12-30', '2027-01-02')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'])
  })

  it('逆転した期間は空', () => {
    expect(eachDate('2026-08-16', '2026-08-08')).toEqual([])
  })

  it('列挙した件数は daysInclusive と一致する', () => {
    expect(eachDate('2026-08-17', '2026-11-16')).toHaveLength(daysInclusive('2026-08-17', '2026-11-16'))
  })

  it('1000 日までは列挙し、1001 日は黙って切り捨てずに例外にする', () => {
    // 2026-01-01 から 1000 日目が 2028-09-26
    const dates = eachDate('2026-01-01', '2028-09-26')
    expect(dates).toHaveLength(1000)
    expect(dates.at(-1)).toBe('2028-09-26')
    expect(() => eachDate('2026-01-01', '2028-09-27')).toThrow('期間が長すぎます')
  })
})
