/**
 * 画像・学年暦 PDF の取得の「一時的な失敗は 1 回だけ取り直す」（2026-12-13 の監査の F063）。
 * グローバル fetch をスタブするだけで、実ネットワークへは一切出ない。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchImage, revalidateImage } from '../src/fetchImage.js'
import { fetchPdf } from '../src/academicCalendar.js'
import { CONFIG } from '../src/config.js'

const RESIZED = 'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/07/0817--1024x724.jpg'
const ORIGINAL = 'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/07/0817-.jpg'
/** スタブは fetch に渡った URL で引くので、正規化で形が変わらない ASCII の URL にする */
const PDF_URL = 'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/03/academic-calendar-2026.pdf'

const JPEG_ORIGINAL = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const JPEG_RESIZED = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10])
const PDF = Buffer.from('%PDF-1.7\n')

const mutableConfig = CONFIG as unknown as { pageFetchRetryDelayMs: number }
const originalRetryDelayMs = CONFIG.pageFetchRetryDelayMs

beforeEach(() => {
  mutableConfig.pageFetchRetryDelayMs = 0
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  mutableConfig.pageFetchRetryDelayMs = originalRetryDelayMs
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function image(body: Buffer, contentType = 'image/jpeg'): Response {
  return new Response(body, { status: 200, headers: { 'content-type': contentType } })
}

/** URL ごとに、呼ばれた順に応答（関数なら例外も）を返すスタブ。呼ばれた URL を順に記録する */
function stubSequence(byUrl: Record<string, Array<() => Response>>): string[] {
  const calls: string[] = []
  const used: Record<string, number> = {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url)
      const list = byUrl[url]
      if (!list) throw new Error(`想定外の URL: ${url}`)
      const i = used[url] ?? 0
      used[url] = i + 1
      return list[Math.min(i, list.length - 1)]!()
    }),
  )
  return calls
}

const fetchFailed = (): Response => {
  throw new TypeError('fetch failed')
}

async function sha256(buffer: Buffer): Promise<string> {
  const { createHash } = await import('node:crypto')
  return createHash('sha256').update(buffer).digest('hex')
}

describe('画像の取得: 一時的な失敗は 1 回だけ取り直す（F063）', () => {
  it.each([
    ['fetch failed', fetchFailed],
    ['503', () => new Response('busy', { status: 503 })],
  ])('原寸の 1 回目が %s でも、取り直して原寸を取り込む', async (_label, first) => {
    const calls = stubSequence({ [ORIGINAL]: [first, () => image(JPEG_ORIGINAL)] })

    const result = await fetchImage(RESIZED)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.url).toBe(ORIGINAL)
    expect(result.sha256).toBe(await sha256(JPEG_ORIGINAL))
    expect(calls).toEqual([ORIGINAL, ORIGINAL])
  })

  it('4xx は取り直さずにリンク記載 URL へ進む', async () => {
    const calls = stubSequence({
      [ORIGINAL]: [() => new Response('nf', { status: 404 })],
      [RESIZED]: [() => image(JPEG_RESIZED)],
    })

    const result = await fetchImage(RESIZED)

    expect(result.ok).toBe(true)
    expect(calls).toEqual([ORIGINAL, RESIZED])
  })

  it('画像でない Content-Type は取り直さない', async () => {
    const calls = stubSequence({
      [ORIGINAL]: [() => image(Buffer.from('<html>'), 'text/html')],
      [RESIZED]: [() => image(Buffer.from('<html>'), 'text/html')],
    })

    const result = await fetchImage(RESIZED)

    expect(result.ok).toBe(false)
    expect(calls).toEqual([ORIGINAL, RESIZED])
  })

  it('新規の取得では、原寸が取り直しても 5xx ならリンク記載 URL にフォールバックする（従来どおり）', async () => {
    const calls = stubSequence({
      [ORIGINAL]: [() => new Response('busy', { status: 503 })],
      [RESIZED]: [() => image(JPEG_RESIZED)],
    })

    const result = await fetchImage(RESIZED)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.url).toBe(RESIZED)
    expect(calls).toEqual([ORIGINAL, ORIGINAL, RESIZED])
  })
})

describe('再検証: 一時的な失敗は 1 回だけ取り直す（F063）', () => {
  const known = async () => ({ sha256: await sha256(JPEG_ORIGINAL) })

  it('原寸が 404（確定した失敗）なら、取り直さずにリサイズ版と比べる', async () => {
    const calls = stubSequence({
      [ORIGINAL]: [() => new Response('nf', { status: 404 })],
      [RESIZED]: [() => image(JPEG_RESIZED)],
    })

    const result = await revalidateImage(RESIZED, await known())

    expect(result.status).toBe('changed')
    expect(calls).toEqual([ORIGINAL, RESIZED])
  })

  it('原寸の 1 回目だけが一時的な失敗なら、取り直した原寸で比べる（unchanged）', async () => {
    const calls = stubSequence({ [ORIGINAL]: [fetchFailed, () => image(JPEG_ORIGINAL)] })

    const result = await revalidateImage(RESIZED, await known())

    expect(result.status).toBe('unchanged')
    expect(calls).toEqual([ORIGINAL, ORIGINAL])
  })
})

describe('学年暦 PDF の取得: 一時的な失敗は 1 回だけ取り直す（F063）', () => {
  it.each([
    ['fetch failed', fetchFailed],
    ['503', () => new Response('busy', { status: 503 })],
  ])('1 回目が %s でも、取り直して取り込む', async (_label, first) => {
    const calls = stubSequence({ [PDF_URL]: [first, () => new Response(PDF, { status: 200 })] })

    const result = await fetchPdf(PDF_URL)

    expect(result.status).toBe('ok')
    expect(calls).toHaveLength(2)
  })

  it('2 回とも 5xx なら error（3 回目は取りに行かない）', async () => {
    const calls = stubSequence({ [PDF_URL]: [() => new Response('busy', { status: 502 })] })

    const result = await fetchPdf(PDF_URL)

    expect(result).toEqual({ status: 'error', reason: '学年暦の PDF を取得できませんでした（HTTP 502）' })
    expect(calls).toHaveLength(2)
  })

  it('4xx は取り直さない', async () => {
    const calls = stubSequence({ [PDF_URL]: [() => new Response('nf', { status: 404 })] })

    const result = await fetchPdf(PDF_URL)

    expect(result.status).toBe('error')
    expect(calls).toHaveLength(1)
  })

  it('304 は取り直さず、応答の検証子を返す', async () => {
    const calls = stubSequence({ [PDF_URL]: [() => new Response(null, { status: 304, headers: { etag: '"p2"' } })] })

    const result = await fetchPdf(PDF_URL, { etag: '"p1"' })

    expect(result).toEqual({ status: 'not_modified', etag: '"p2"', lastModified: '' })
    expect(calls).toHaveLength(1)
  })
})
