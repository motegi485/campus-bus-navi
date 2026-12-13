import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import iconv from 'iconv-lite'
import { fetchHolidays, parseHolidayCsv } from '../src/holidays.js'
import { CONFIG } from '../src/config.js'
import type { Holiday, HolidaysCache } from '../src/types.js'

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')

/**
 * fetchHolidays が読む既存キャッシュ（bot/holidays.json）は Bot が書き換えるので、テストでは合成した値に差し替える。
 * 同梱ファイルそのものの健全性は、下の「同梱の holidays.json」のテストがわざと実ファイルを読んで確かめる。
 */
const fake = vi.hoisted(() => ({ cache: null as import('../src/types.js').HolidaysCache | null }))
vi.mock('../src/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/files.js')>()),
  readHolidaysCache: () => fake.cache,
}))

/** 合成キャッシュの取得日と最終の収録日 */
const CACHE_FETCHED_DAY = '2026-08-01'
const CACHE_LAST_DAY = '2027-11-23'

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

/** 祝日の一覧を、内閣府 CSV と同じ形（Shift_JIS・CRLF・ゼロ埋めなし）にする */
function csvBuffer(holidays: Holiday[]): Buffer {
  const rows = holidays.map((h) => {
    const [y, m, d] = h.date.split('-')
    return `${Number(y)}/${Number(m)}/${Number(d)},${h.name}`
  })
  return iconv.encode(['国民の祝日・休日月日,国民の祝日・休日名称', ...rows].join('\r\n') + '\r\n', 'Shift_JIS')
}

/** 2026-01-01 から CACHE_LAST_DAY まで 7 日おきの合成キャッシュ（source_sha256 は csvBuffer の内容から作る） */
function syntheticCache(): HolidaysCache {
  const holidays: Holiday[] = []
  for (let date = '2026-01-01'; date < CACHE_LAST_DAY; date = addDays(date, 7)) holidays.push({ date, name: 'テスト祝日' })
  holidays.push({ date: CACHE_LAST_DAY, name: '最終日' })
  return {
    fetched_at: `${CACHE_FETCHED_DAY}T00:00:00+09:00`,
    source_sha256: createHash('sha256').update(csvBuffer(holidays)).digest('hex'),
    holidays,
  }
}

beforeEach(() => {
  fake.cache = syntheticCache()
})

describe('テスト8: 祝日CSV（FR-10）', () => {
  const buffer = readFileSync(path.join(FIXTURES, 'holidays_sample.csv'))

  it('Shift_JIS をデコードして YYYY-MM-DD に正規化する', () => {
    const holidays = parseHolidayCsv(buffer)
    expect(holidays).toHaveLength(18) // 2026年分
    expect(holidays[0]).toEqual({ date: '2026-01-01', name: '元日' })
    expect(holidays).toContainEqual({ date: '2026-08-11', name: '山の日' })
    expect(holidays).toContainEqual({ date: '2026-09-23', name: '秋分の日' })
    // 振替休日（名称「休日」）も落とさない
    expect(holidays).toContainEqual({ date: '2026-05-06', name: '休日' })
  })

  it('月日のゼロ埋めなし表記をゼロ埋めする', () => {
    const holidays = parseHolidayCsv(buffer)
    expect(holidays).toContainEqual({ date: '2026-01-12', name: '成人の日' })
    expect(holidays).toContainEqual({ date: '2026-05-03', name: '憲法記念日' })
  })

  it('最終行の改行が欠落していても解釈できる', () => {
    const text = iconv.decode(buffer, 'Shift_JIS').replace(/\r\n$/, '')
    const holidays = parseHolidayCsv(iconv.encode(text, 'Shift_JIS'))
    expect(holidays).toHaveLength(18)
  })

  it('LF のみの改行でも解釈できる', () => {
    const text = iconv.decode(buffer, 'Shift_JIS').replace(/\r\n/g, '\n')
    expect(parseHolidayCsv(iconv.encode(text, 'Shift_JIS'))).toHaveLength(18)
  })

  it('壊れた行があれば例外を投げる（黙って欠落させない）', () => {
    const text = iconv.decode(buffer, 'Shift_JIS').replace('2026/8/11,山の日', '2026年8月11日 山の日')
    expect(() => parseHolidayCsv(iconv.encode(text, 'Shift_JIS'))).toThrow(/解釈できません/)
  })

  it('データ行が無ければ例外を投げる', () => {
    const onlyHeader = iconv.encode('国民の祝日・休日月日,国民の祝日・休日名称\r\n', 'Shift_JIS')
    expect(() => parseHolidayCsv(onlyHeader)).toThrow(/データ行がありません/)
  })

  it('実在しない日付があれば例外を投げる（override の日付が壊れるため）', () => {
    const text = iconv.decode(buffer, 'Shift_JIS').replace('2026/8/11,山の日', '2026/2/30,山の日')
    expect(() => parseHolidayCsv(iconv.encode(text, 'Shift_JIS'))).toThrow(/実在しない日付/)
  })

  it('同じ日付が重複していれば例外を投げる', () => {
    const text = iconv.decode(buffer, 'Shift_JIS').replace('2026/8/11,山の日', '2026/8/11,山の日\r\n2026/8/11,山の日')
    expect(() => parseHolidayCsv(iconv.encode(text, 'Shift_JIS'))).toThrow(/同じ日付が複数/)
  })

  it('順序が入れ替わっていても昇順に整えて返す', () => {
    const lines = iconv.decode(buffer, 'Shift_JIS').trim().split(/\r?\n/)
    const shuffled = [lines[0], ...lines.slice(1).reverse()].join('\r\n')
    const holidays = parseHolidayCsv(iconv.encode(shuffled, 'Shift_JIS'))
    expect(holidays).toHaveLength(18)
    expect(holidays.map((h) => h.date)).toEqual([...holidays.map((h) => h.date)].sort())
  })
})

// ---------------------------------------------------------------------------
// 部分応答の不採用（Codex レビュー S2-BOT-03）
// ---------------------------------------------------------------------------

describe('痩せた祝日CSVを採用しない（S2-BOT-03）', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  /** 指定した祝日だけを持つ Shift_JIS の CSV を HTTP 200 で返す */
  function stubCsv(holidays: Holiday[]) {
    const body = csvBuffer(holidays)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/csv' },
    })))
  }

  it('遠未来 1 行だけの応答は採用せず、既存キャッシュを維持して警告する', async () => {
    stubCsv([{ date: '2030-01-01', name: '元日' }])
    const result = await fetchHolidays('2026-08-01')
    expect(result.cacheToWrite).toBeNull()
    expect(result.warnings.map((w) => w.code)).toContain('holiday_csv_suspicious')
    // 既存キャッシュがそのまま使われること
    expect(result.holidays).toEqual(fake.cache!.holidays)
  })

  it('既存キャッシュ比で大きく減った応答も採用しない', async () => {
    // 既存の 7 割を下回る件数（合成キャッシュは 100 件ほど）
    const rows = fake.cache!.holidays.slice(0, Math.floor(fake.cache!.holidays.length * CONFIG.holidayMinRatioVsCache) - 1)
    stubCsv(rows)
    const result = await fetchHolidays('2026-08-01')
    expect(result.cacheToWrite).toBeNull()
    expect(result.warnings.map((w) => w.code)).toContain('holiday_csv_suspicious')
  })

  it('既存キャッシュと同じ内容の応答は、sha256 の一致でキャッシュを書き換えずに使う', async () => {
    stubCsv(fake.cache!.holidays)
    const result = await fetchHolidays('2026-08-01')
    expect(result.warnings.map((w) => w.code)).not.toContain('holiday_csv_suspicious')
    expect(result.cacheToWrite).toBeNull()
    expect(result.holidays).toEqual(fake.cache!.holidays)
    expect(result.source).toEqual({ fetched_at: fake.cache!.fetched_at, sha256: fake.cache!.source_sha256 })
  })

  it('十分な件数の新しい内容は採用し、キャッシュを書き換える', async () => {
    const added = [...fake.cache!.holidays, { date: '2027-12-01', name: '追加' }]
    stubCsv(added)
    const result = await fetchHolidays('2026-08-01')
    expect(result.warnings.map((w) => w.code)).not.toContain('holiday_csv_suspicious')
    expect(result.holidays).toEqual(added)
    expect(result.cacheToWrite?.holidays).toEqual(added)
    expect(result.cacheToWrite?.source_sha256).toBe(createHash('sha256').update(csvBuffer(added)).digest('hex'))
  })

  it('同梱の holidays.json 初期キャッシュが CSV と同じ内容を持つ', () => {
    const cache = JSON.parse(readFileSync(path.resolve(FIXTURES, '..', 'holidays.json'), 'utf-8'))
    expect(cache.holidays.length).toBeGreaterThan(1000)
    expect(cache.holidays).toContainEqual({ date: '2026-08-11', name: '山の日' })
    expect(cache.source_sha256).toMatch(/^[0-9a-f]{64}$/)
  })
})

// ---------------------------------------------------------------------------
// 鮮度・将来カバレッジの停止条件（Codex レビュー F-020）
// ---------------------------------------------------------------------------

describe('祝日キャッシュの鮮度と将来カバレッジ（F-020）', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  /** CSV 取得を必ず失敗させ、同梱キャッシュへのフォールバック経路を通す */
  function stubFetchFailure() {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
  }

  it('取得失敗時はキャッシュにフォールバックしつつ必ず警告を出す', async () => {
    stubFetchFailure()
    const result = await fetchHolidays('2026-08-01')
    expect(result.holidays.length).toBeGreaterThan(0)
    expect(result.cacheToWrite).toBeNull()
    expect(result.warnings.map((w) => w.code)).toContain('holiday_csv_cache_fallback')
  })

  // 2026-12-13 の監査の F057: fetched_at は内容が最後に変わった日（同じ内容なら書き換えない）なので、
  // 経過日数では「内容が変わらない」と「取得できない」を区別できない。失敗は毎回の warn で知らせ、
  // 実害は将来カバレッジの警告が見張る。経過日数だけを理由に恒久障害とは書かない
  it('取得失敗が続いても毎回 cache_fallback の warn を出し、キャッシュの経過日数だけでは警告を足さない', async () => {
    stubFetchFailure()
    // キャッシュの取得日から 300 日後。収録の最終日は、そこから holidayCoverageMinDays 先より後にある
    const today = addDays(CACHE_FETCHED_DAY, 300)
    expect(addDays(today, CONFIG.holidayCoverageMinDays) <= CACHE_LAST_DAY).toBe(true)
    const result = await fetchHolidays(today)
    const codes = result.warnings.map((w) => w.code)
    expect(codes).toContain('holiday_csv_network_error')
    expect(codes).toContain('holiday_csv_cache_fallback')
    expect(codes).not.toContain('holiday_cache_stale')
    expect(codes).not.toContain('holiday_coverage_short')
    expect(result.warnings.every((w) => w.level === 'warn')).toBe(true)
  })

  // F069: 例外をすべて「ネットワークエラー」と書かない（code は互換のため同じ）
  it('取得の例外の文言は、ネットワーク層の失敗のときだけ「ネットワークエラー」と書く', async () => {
    stubFetchFailure()
    const plain = await fetchHolidays('2026-08-01')
    const plainMessage = plain.warnings.find((w) => w.code === 'holiday_csv_network_error')?.message
    expect(plainMessage).toContain('network down')
    expect(plainMessage).not.toContain('ネットワークエラー')

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    const network = await fetchHolidays('2026-08-01')
    expect(network.warnings.find((w) => w.code === 'holiday_csv_network_error')?.message).toContain(
      'ネットワークエラー: fetch failed',
    )
  })

  it('収録の最終日が holidayCoverageMinDays 先に届かなくなったら coverage 警告を出す', async () => {
    stubFetchFailure()
    const result = await fetchHolidays(addDays(CACHE_LAST_DAY, -CONFIG.holidayCoverageMinDays + 1))
    expect(result.warnings.map((w) => w.code)).toContain('holiday_coverage_short')
  })

  it('収録の最終日がちょうど holidayCoverageMinDays 先なら coverage 警告は出さない', async () => {
    stubFetchFailure()
    const result = await fetchHolidays(addDays(CACHE_LAST_DAY, -CONFIG.holidayCoverageMinDays))
    expect(result.warnings.map((w) => w.code)).not.toContain('holiday_coverage_short')
    // 前提: 上限・閾値がこの検証の意味を保つ範囲にあること
    expect(CONFIG.holidayCoverageMinDays).toBeGreaterThan(0)
  })
})
