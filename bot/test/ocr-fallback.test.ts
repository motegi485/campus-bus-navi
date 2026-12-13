import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  generateContent: vi.fn(),
}))

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent: mocks.generateContent }

    constructor(_options: unknown) {}
  },
  Type: {
    ARRAY: 'ARRAY',
    OBJECT: 'OBJECT',
    INTEGER: 'INTEGER',
    STRING: 'STRING',
    BOOLEAN: 'BOOLEAN',
  },
  ThinkingLevel: { LOW: 'LOW', MEDIUM: 'MEDIUM', HIGH: 'HIGH' },
  MediaResolution: { MEDIA_RESOLUTION_HIGH: 'MEDIA_RESOLUTION_HIGH' },
}))

import { OcrClient } from '../src/ocr.js'
import { CONFIG } from '../src/config.js'

const RESPONSE = {
  text: JSON.stringify({
    day_types: [
      {
        label: '授業日',
        matsunaga: [{ hour: 8, minutes: [0] }],
        university: [{ hour: 8, minutes: [10] }],
      },
    ],
  }),
}

const mutableConfig = CONFIG as unknown as {
  geminiMinIntervalMs: number
  geminiMaxRetriesTransient: number
  geminiTransientBackoffMs: readonly number[]
  modelFallback: string | undefined
}
const originalMinIntervalMs = CONFIG.geminiMinIntervalMs
const originalMaxRetriesTransient = CONFIG.geminiMaxRetriesTransient
const originalTransientBackoffMs = CONFIG.geminiTransientBackoffMs
const originalModelFallback = CONFIG.modelFallback

/** 切替機構を検証するためだけに一時設定するフォールバックモデル名（実在モデルではない） */
const TEST_FALLBACK = 'gemini-fallback-test'
/** 【2026-11-28 ユーザー決定】Bot の Gemini モデルは gemini-4-hydrogen に統一（それまでは gemini-3.7-flash） */
const PRIMARY = 'gemini-4-hydrogen'

function calledModels(): string[] {
  return mocks.generateContent.mock.calls.map(([request]) => (request as { model: string }).model)
}

function setUpFastConfig(): void {
  mocks.generateContent.mockReset()
  // フォールバック判定だけを即時に検証し、本番の RPM 対策の待機は持ち込まない。
  mutableConfig.geminiMinIntervalMs = 0
  mutableConfig.geminiMaxRetriesTransient = 0
  mutableConfig.geminiTransientBackoffMs = [0, 0, 0]
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
}

function restoreConfig(): void {
  mutableConfig.geminiMinIntervalMs = originalMinIntervalMs
  mutableConfig.geminiMaxRetriesTransient = originalMaxRetriesTransient
  mutableConfig.geminiTransientBackoffMs = originalTransientBackoffMs
  mutableConfig.modelFallback = originalModelFallback
  vi.restoreAllMocks()
}

/**
 * 【2026-10-03 ユーザー決定・2026-11-28 にモデルを gemini-4-hydrogen へ統一】既定は単独モデルでフォールバックなし。
 * ただし modelFallback を設定すれば以前の切替分岐がそのまま働く（config.ts のコメント）。
 * この describe は「fallback を設定した構成でも切替機構が壊れていない」ことを守る。
 */
describe('OCR モデルフォールバック（modelFallback を設定した構成）', () => {
  beforeEach(() => {
    setUpFastConfig()
    mutableConfig.modelFallback = TEST_FALLBACK
  })

  afterEach(restoreConfig)

  it('primary は CONFIG.modelPrimary（gemini-4-hydrogen）である', () => {
    expect(CONFIG.modelPrimary).toBe(PRIMARY)
  })

  it('primary がモデル不存在なら fallback へ一度だけ切り替える', async () => {
    mocks.generateContent.mockRejectedValueOnce(new Error('404 NOT_FOUND'))
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(true)
    expect(outcome.fallbackUsed).toBe(true)
    expect(outcome.modelUsed).toBe(TEST_FALLBACK)
    expect(calledModels()).toEqual([PRIMARY, TEST_FALLBACK, TEST_FALLBACK])
  })

  it('primary の RPD 枯渇なら待機せず fallback へ切り替える', async () => {
    mocks.generateContent.mockRejectedValueOnce(new Error('429 RESOURCE_EXHAUSTED RequestsPerDayPerProject'))
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(true)
    expect(outcome.fallbackUsed).toBe(true)
    expect(outcome.modelUsed).toBe(TEST_FALLBACK)
    expect(calledModels()).toEqual([PRIMARY, TEST_FALLBACK, TEST_FALLBACK])
  })

  it('primary がリクエストタイムアウトなら再試行せず fallback へ切り替え、その実行では使い続ける', async () => {
    mocks.generateContent.mockRejectedValueOnce(new Error('AbortError This operation was aborted'))
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(true)
    expect(outcome.fallbackUsed).toBe(true)
    expect(outcome.modelUsed).toBe(TEST_FALLBACK)
    expect(calledModels()).toEqual([PRIMARY, TEST_FALLBACK, TEST_FALLBACK])
    expect(client.calls).toBe(3)
  })

  it('primary の 503 は既定回数を再試行してから fallback へ切り替える', async () => {
    mutableConfig.geminiMaxRetriesTransient = 3
    for (let attempt = 0; attempt < 4; attempt += 1) {
      mocks.generateContent.mockRejectedValueOnce(new Error('503 UNAVAILABLE'))
    }
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(true)
    expect(outcome.fallbackUsed).toBe(true)
    expect(outcome.modelUsed).toBe(TEST_FALLBACK)
    expect(calledModels()).toEqual([PRIMARY, PRIMARY, PRIMARY, PRIMARY, TEST_FALLBACK, TEST_FALLBACK])
  })

  it('fallback へ切り替えた後のタイムアウトは一時障害として再試行し、回復すれば成功する', async () => {
    // fallback 設定済み構成では、切替後のタイムアウトは従来どおり一時障害（v1.13）。即失敗にはしない
    mutableConfig.geminiMaxRetriesTransient = 1
    mocks.generateContent.mockRejectedValueOnce(new Error('AbortError This operation was aborted'))
    mocks.generateContent.mockRejectedValueOnce(new Error('AbortError This operation was aborted'))
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(true)
    expect(outcome.fallbackUsed).toBe(true)
    expect(outcome.modelUsed).toBe(TEST_FALLBACK)
    // primary タイムアウト → 切替 → fallback タイムアウト → 再試行で成功 → 2 回目の読み
    expect(calledModels()).toEqual([PRIMARY, TEST_FALLBACK, TEST_FALLBACK, TEST_FALLBACK])
    expect(client.deadlineExceeded).toBe(false)
  })

  it('fallback へ切り替えた後もタイムアウトが続けば、再試行枠を使い切ってから失敗する', async () => {
    mutableConfig.geminiMaxRetriesTransient = 1
    mocks.generateContent.mockRejectedValue(new Error('AbortError This operation was aborted'))

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(false)
    expect(outcome.reason).toContain('Gemini の呼び出しに失敗しました')
    expect(outcome.reason).toContain('AbortError')
    expect(outcome.fallbackUsed).toBe(true)
    // primary 1 回 + fallback（初回 + 再試行 1 回）。fallback から先へは切り替えない
    expect(calledModels()).toEqual([PRIMARY, TEST_FALLBACK, TEST_FALLBACK])
    expect(client.deadlineExceeded).toBe(false)
  })
})

/**
 * 既定構成（modelFallback 未設定）。gemini-3.8-flash の 503 連発で再試行が実行上限を
 * 食い潰した 2026-10-03 の事象を受け、単独モデル（2026-11-28 から gemini-4-hydrogen）で動き、
 * 別モデルへ黙って切り替えないこと、要求タイムアウトで 180 秒 × 再試行を重ねず即失敗にすることを守る（FR-6【v1.16】）。
 */
describe('OCR モデル（既定構成: フォールバックなし）', () => {
  beforeEach(setUpFastConfig)

  afterEach(restoreConfig)

  it('既定では primary が gemini-4-hydrogen で、modelFallback は未設定', () => {
    expect(CONFIG.modelPrimary).toBe(PRIMARY)
    expect(CONFIG.modelFallback).toBeUndefined()
  })

  it('【2026-11-28】呼び出し間隔は Hydrogen の無料枠（1 分 5 回）に収まる 12 秒以上', () => {
    // beforeEach が 0 に上書きするので、上書き前に保存した設定値を見る
    expect(originalMinIntervalMs).toBeGreaterThanOrEqual(12_000)
  })

  it('既定では gemini-4-hydrogen だけを使って読み取る', async () => {
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(true)
    expect(outcome.fallbackUsed).toBe(false)
    expect(outcome.modelUsed).toBe(PRIMARY)
    expect(calledModels()).toEqual([PRIMARY, PRIMARY])
  })

  it('モデル不存在（404）でも切り替えずに失敗する', async () => {
    mocks.generateContent.mockRejectedValueOnce(new Error('404 NOT_FOUND'))
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(false)
    expect(outcome.reason).toContain('Gemini の呼び出しに失敗しました')
    expect(outcome.reason).toContain('404')
    expect(outcome.fallbackUsed).toBe(false)
    expect(client.usedFallback).toBe(false)
    expect(outcome.modelUsed).toBe(PRIMARY)
    expect(calledModels()).toEqual([PRIMARY])
  })

  it('リクエストタイムアウトは再試行せず即失敗にする（generateContent は 1 回）', async () => {
    // 一時障害の再試行枠が残っていても、タイムアウトは再試行しない
    mutableConfig.geminiMaxRetriesTransient = 3
    mocks.generateContent.mockRejectedValueOnce(new Error('AbortError This operation was aborted'))
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(false)
    expect(outcome.reason).toContain('Gemini の呼び出しに失敗しました')
    expect(outcome.reason).toContain('AbortError')
    expect(outcome.attempts).toBe(0)
    expect(outcome.fallbackUsed).toBe(false)
    expect(outcome.modelUsed).toBe(PRIMARY)
    expect(mocks.generateContent).toHaveBeenCalledTimes(1)
    expect(client.calls).toBe(1)
    // 締切まで十分な残りがある状態のタイムアウトは、締切到達としては記録しない
    expect(client.deadlineExceeded).toBe(false)
  })

  it('締切に合わせて短くした要求がタイムアウトしたら、締切到達（deadlineExceeded）として失敗する', async () => {
    // Date だけを偽装して時刻を決定的に進める（setTimeout 等は実時間のまま）
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const base = Date.UTC(2026, 9, 3, 0, 0, 0)
      vi.setSystemTime(base)
      mutableConfig.geminiMinIntervalMs = 1000
      mutableConfig.geminiMaxRetriesTransient = 3
      // 要求中に時間が経ち、残り 500ms（<= 呼び出し間隔の下限 1000ms）になってからタイムアウトした想定
      mocks.generateContent.mockImplementationOnce(async () => {
        vi.setSystemTime(base + 4500)
        throw new Error('AbortError This operation was aborted')
      })
      mocks.generateContent.mockResolvedValue(RESPONSE)

      const client = new OcrClient('test-key', undefined, base + 5000)
      const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

      expect(outcome.ok).toBe(false)
      expect(outcome.reason).toMatch(/実行時間の上限/)
      expect(client.deadlineExceeded).toBe(true)
      expect(mocks.generateContent).toHaveBeenCalledTimes(1)
      expect(outcome.modelUsed).toBe(PRIMARY)
    } finally {
      vi.useRealTimers()
    }
  })

  it('TimeoutError も同じく再試行せず即失敗にする', async () => {
    mutableConfig.geminiMaxRetriesTransient = 3
    const timeout = new Error('The operation was aborted due to timeout')
    timeout.name = 'TimeoutError'
    mocks.generateContent.mockRejectedValueOnce(timeout)
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(false)
    expect(mocks.generateContent).toHaveBeenCalledTimes(1)
    expect(outcome.modelUsed).toBe(PRIMARY)
  })

  it('503 は既定回数を再試行してから、切り替えずに失敗する', async () => {
    // 503 の再試行回数・数え方は現状維持（計画 5）
    mutableConfig.geminiMaxRetriesTransient = 3
    mocks.generateContent.mockRejectedValue(new Error('503 UNAVAILABLE'))

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(false)
    expect(outcome.reason).toContain('Gemini の呼び出しに失敗しました')
    expect(outcome.reason).toContain('503')
    expect(outcome.fallbackUsed).toBe(false)
    expect(client.usedFallback).toBe(false)
    expect(outcome.modelUsed).toBe(PRIMARY)
    // 初回 + 再試行 3 回 = 4 回。すべて primary
    expect(calledModels()).toEqual([PRIMARY, PRIMARY, PRIMARY, PRIMARY])
    expect(client.calls).toBe(4)
  })

  it('RPD 枯渇でも切り替えずに失敗する（待っても当日は回復しないので待機もしない）', async () => {
    mocks.generateContent.mockRejectedValueOnce(new Error('429 RESOURCE_EXHAUSTED RequestsPerDayPerProject'))
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(false)
    expect(outcome.fallbackUsed).toBe(false)
    expect(outcome.modelUsed).toBe(PRIMARY)
    expect(calledModels()).toEqual([PRIMARY])
  })

  // 2026-12-13 の監査の F066: 待っても当日は回復しないので、残りの画像・学年暦は呼ばない
  it('RPD 枯渇を受けたら budgetExhausted になり、次の read は Gemini を呼ばずに失敗する', async () => {
    mocks.generateContent.mockRejectedValueOnce(new Error('429 RESOURCE_EXHAUSTED RequestsPerDayPerProject'))
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    expect(client.budgetExhausted).toBe(false)
    const first = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')
    expect(first.ok).toBe(false)
    expect(client.budgetExhausted).toBe(true)
    expect(client.budgetReason).toBe('Gemini の無料枠（1 日分）を使い切ったため')

    const second = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')
    expect(second.ok).toBe(false)
    expect(second.reason).toContain('無料枠（1 日分）を使い切りました')
    expect(mocks.generateContent).toHaveBeenCalledTimes(1)
    // ocr_usage に書くのは実際の回数（上限の値で埋めない）
    expect(client.calls).toBe(1)
    expect(client.callsToday).toBe(1)
  })

  it('RPM の 429（PerDay を含まない）は従来どおりバックオフして再試行し、上限に達した扱いにしない', async () => {
    const mutable = CONFIG as unknown as { geminiBackoffMs: readonly number[] }
    const originalBackoff = CONFIG.geminiBackoffMs
    mutable.geminiBackoffMs = [0, 0, 0]
    try {
      mocks.generateContent.mockRejectedValueOnce(new Error('429 RESOURCE_EXHAUSTED'))
      mocks.generateContent.mockResolvedValue(RESPONSE)

      const client = new OcrClient('test-key')
      const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

      expect(outcome.ok).toBe(true)
      expect(mocks.generateContent).toHaveBeenCalledTimes(3)
      expect(client.budgetExhausted).toBe(false)
      expect(client.budgetReason).toContain('呼び出し上限')
    } finally {
      mutable.geminiBackoffMs = originalBackoff
    }
  })

  // Date だけを偽装し、setTimeout は実時間のまま。バックオフを待てば 30 秒かかり、このテストの 2 秒の上限で落ちる
  it('RPM の 429 で、締切までの残りがバックオフより短ければ、待たずに締切到達として失敗する', async () => {
    // 前提: 最初のバックオフが、締切までの残り（20 秒）より長い
    expect(CONFIG.geminiBackoffMs[0]).toBeGreaterThan(20_000)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const base = Date.UTC(2026, 9, 3, 0, 0, 0)
      vi.setSystemTime(base)
      mocks.generateContent.mockRejectedValueOnce(new Error('429 RESOURCE_EXHAUSTED'))
      mocks.generateContent.mockResolvedValue(RESPONSE)

      const client = new OcrClient('test-key', undefined, base + 20_000)
      const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

      expect(outcome.ok).toBe(false)
      expect(outcome.reason).toMatch(/実行時間の上限/)
      expect(client.deadlineExceeded).toBe(true)
      expect(mocks.generateContent).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  }, 2_000)

  it('呼び出しの間隔（geminiMinIntervalMs）を空けてから次を呼ぶ', async () => {
    vi.useFakeTimers()
    try {
      mutableConfig.geminiMinIntervalMs = 13_000
      mocks.generateContent.mockResolvedValue(RESPONSE)

      const client = new OcrClient('test-key')
      const outcome = client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

      await vi.advanceTimersByTimeAsync(12_999)
      expect(mocks.generateContent).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.generateContent).toHaveBeenCalledTimes(2)
      expect((await outcome).ok).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('1 実行の上限に達したら、それ以上 Gemini を呼ばずに失敗する', async () => {
    const mutable = CONFIG as unknown as { geminiMaxCallsPerRun: number }
    const original = CONFIG.geminiMaxCallsPerRun
    mutable.geminiMaxCallsPerRun = 1
    try {
      mocks.generateContent.mockResolvedValue(RESPONSE)

      const client = new OcrClient('test-key')
      const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

      // 2 回読みの 2 回目で止まる
      expect(outcome.ok).toBe(false)
      expect(outcome.reason).toContain('1実行あたりの Gemini 呼び出し上限（1回）に達しました')
      expect(mocks.generateContent).toHaveBeenCalledTimes(1)
      expect(client.calls).toBe(1)
      expect(client.budgetExhausted).toBe(true)
    } finally {
      mutable.geminiMaxCallsPerRun = original
    }
  })

  it('応答にテキストが無ければ、再試行せずに形の崩れた応答として失敗する', async () => {
    mutableConfig.geminiMaxRetriesTransient = 3
    mocks.generateContent.mockResolvedValue({ text: '' })

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(false)
    expect(outcome.reason).toContain('Gemini の応答にテキストが含まれていません')
    expect(mocks.generateContent).toHaveBeenCalledTimes(1)
  })

  it('呼び出し回数の上限に達したときの理由は従来の文言', () => {
    const client = new OcrClient('test-key', undefined, undefined, CONFIG.geminiMaxCallsPerDay)
    expect(client.budgetExhausted).toBe(true)
    expect(client.budgetReason).toBe(
      `Gemini の呼び出し上限（${CONFIG.geminiMaxCallsPerRun}回/実行・${CONFIG.geminiMaxCallsPerDay}回/日）に達したため`,
    )
  })
})

describe('RPD 枯渇の扱い（modelFallback を設定した構成）', () => {
  beforeEach(() => {
    setUpFastConfig()
    mutableConfig.modelFallback = TEST_FALLBACK
  })

  afterEach(restoreConfig)

  it('primary の RPD 枯渇でもフォールバックで読めれば、上限に達した扱いにしない', async () => {
    mocks.generateContent.mockRejectedValueOnce(new Error('429 RESOURCE_EXHAUSTED RequestsPerDayPerProject'))
    mocks.generateContent.mockResolvedValue(RESPONSE)

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(true)
    expect(client.budgetExhausted).toBe(false)
  })

  it('切り替え先も RPD 枯渇なら、上限に達した扱いにする', async () => {
    mocks.generateContent.mockRejectedValue(new Error('429 RESOURCE_EXHAUSTED RequestsPerDayPerProject'))

    const client = new OcrClient('test-key')
    const outcome = await client.read(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')

    expect(outcome.ok).toBe(false)
    expect(calledModels()).toEqual([PRIMARY, TEST_FALLBACK])
    expect(client.budgetExhausted).toBe(true)
  })
})
