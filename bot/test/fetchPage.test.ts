/**
 * fetchWithTimeout のサイズ上限とリダイレクト検査（F-009 / F-017）。
 * グローバル fetch をスタブするだけで、実ネットワークへは一切出ない。
 */

import { describe, it, expect, afterEach, vi } from 'vitest'
import { fetchPage, fetchWithTimeout, ResponseTooLargeError } from '../src/fetchPage.js'
import { CONFIG } from '../src/config.js'

const HOST = 'https://www.fukuyama-u.ac.jp'
const OPTIONS = { allowedHostSuffixes: CONFIG.allowedImageHostSuffixes, maxBytes: 1024 }

/** 指定バイト数を chunkSize ずつ流すストリーム応答 */
function streamResponse(totalBytes: number, headers: Record<string, string> = {}): Response {
  const chunk = new Uint8Array(256)
  let sent = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close()
        return
      }
      const size = Math.min(chunk.byteLength, totalBytes - sent)
      sent += size
      controller.enqueue(chunk.subarray(0, size))
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'image/jpeg', ...headers } })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('取得サイズの上限（F-017）', () => {
  it('Content-Length が上限を超えていたら受信を打ち切る', async () => {
    let delivered = 0
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        delivered += 256
        controller.enqueue(new Uint8Array(256))
      },
      cancel() { cancelled = true },
    })
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(body, { status: 200, headers: { 'content-length': '99999', 'content-type': 'image/jpeg' } }),
    ))

    await expect(fetchWithTimeout(`${HOST}/big.jpg`, OPTIONS)).rejects.toBeInstanceOf(ResponseTooLargeError)
    // 宣言サイズだけで判断して即座に打ち切るので、上限（1024）を超える量は受け取らない
    expect(cancelled).toBe(true)
    expect(delivered).toBeLessThanOrEqual(OPTIONS.maxBytes)
  })

  it('Content-Length が無くても累積が上限に達した時点で打ち切る', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse(10_000)))
    await expect(fetchWithTimeout(`${HOST}/chunked.jpg`, OPTIONS)).rejects.toBeInstanceOf(ResponseTooLargeError)
  })

  it('上限内なら本文を返す', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse(512)))
    const res = await fetchWithTimeout(`${HOST}/small.jpg`, OPTIONS)
    expect(res.ok).toBe(true)
    expect(res.buffer.byteLength).toBe(512)
  })
})

describe('リダイレクトの追従と検査（F-009）', () => {
  it('許可ホスト内のリダイレクトは追従する', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      if (calls.length === 1) {
        return new Response(null, { status: 302, headers: { location: `${HOST}/final.jpg` } })
      }
      return streamResponse(128)
    }))

    const res = await fetchWithTimeout(`${HOST}/start.jpg`, OPTIONS)
    expect(res.ok).toBe(true)
    expect(calls).toEqual([`${HOST}/start.jpg`, `${HOST}/final.jpg`])
  })

  it('許可外ホストへのリダイレクトは追従せず例外にする', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example.com/a.jpg' } }),
    ))
    await expect(fetchWithTimeout(`${HOST}/start.jpg`, OPTIONS)).rejects.toThrow(/許可されていないホスト/)
  })

  it('初回 URL が許可外なら fetch を呼ばない', async () => {
    const spy = vi.fn()
    vi.stubGlobal('fetch', spy)
    await expect(fetchWithTimeout('https://evil.example.com/a.jpg', OPTIONS)).rejects.toThrow(
      /許可されていないホスト/,
    )
    expect(spy).not.toHaveBeenCalled()
  })

  it('リダイレクトが続きすぎたら打ち切る', async () => {
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      n += 1
      return new Response(null, { status: 302, headers: { location: `${HOST}/hop${n}.jpg` } })
    }))
    await expect(fetchWithTimeout(`${HOST}/start.jpg`, OPTIONS)).rejects.toThrow(/リダイレクトが/)
  })

  it('相対の Location は今の URL を基準に絶対 URL にしてから辿る', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      if (calls.length === 1) return new Response(null, { status: 302, headers: { location: '../final.jpg' } })
      return streamResponse(128)
    }))

    const res = await fetchWithTimeout(`${HOST}/a/b/start.jpg`, OPTIONS)
    expect(res.ok).toBe(true)
    expect(calls).toEqual([`${HOST}/a/b/start.jpg`, `${HOST}/a/final.jpg`])
  })

  it('相対の Location でも、絶対 URL にした行き先のホストを検査し直す（// で始まる別ホストへは出ない）', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: '//evil.example.com/a.jpg' } }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(fetchWithTimeout(`${HOST}/start.jpg`, OPTIONS)).rejects.toThrow(/許可されていないホスト/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('Location の無い 3xx は辿らずに ok: false（その状態コード）を返す', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302 }))
    vi.stubGlobal('fetch', fetchMock)
    const res = await fetchWithTimeout(`${HOST}/start.jpg`, OPTIONS)
    expect(res).toMatchObject({ ok: false, status: 302, url: `${HOST}/start.jpg` })
    expect(res.buffer.byteLength).toBe(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('掲載ページ取得の 1 回だけの再試行（v1.20）', () => {
  const PAGE = `${HOST}/campuslife/student-affairs/attending-school/`
  const html = () => new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } })

  it('ネットワーク層の失敗は 1 回だけ取り直し、成功すれば本文を返す', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(html())
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(fetchPage(PAGE, { retryDelayMs: 0 })).resolves.toBe('<html>ok</html>')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('タイムアウトによる中断も一時的な失敗として扱う', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    const fetchMock = vi.fn().mockRejectedValueOnce(abort).mockResolvedValueOnce(html())
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(fetchPage(PAGE, { retryDelayMs: 0 })).resolves.toBe('<html>ok</html>')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('5xx は 1 回だけ取り直す', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(html())
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(fetchPage(PAGE, { retryDelayMs: 0 })).resolves.toBe('<html>ok</html>')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('再試行も失敗したら従来どおり例外にする（3 回目は取りに行かない）', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(fetchPage(PAGE, { retryDelayMs: 0 })).rejects.toThrow(/ネットワークエラー.*再試行後/)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('4xx は待っても変わらないので再試行しない', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('gone', { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(fetchPage(PAGE, { retryDelayMs: 0 })).rejects.toThrow(/HTTP 404/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('許可外ホストは再試行せず、fetch も呼ばない', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(fetchPage('https://evil.example.com/', { retryDelayMs: 0 })).rejects.toThrow(/許可されていないホスト/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('サイズ超過は再試行しない', async () => {
    const big = () => new Response('x', { status: 200, headers: { 'content-length': String(CONFIG.maxPageBytes + 1) } })
    const fetchMock = vi.fn().mockImplementation(async () => big())
    vi.stubGlobal('fetch', fetchMock)
    await expect(fetchPage(PAGE, { retryDelayMs: 0 })).rejects.toThrow(/上限/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  // 2026-12-13 の監査の F069: 許可外ホスト・リダイレクト超過なども「ネットワークエラー」と書いていた
  it('許可外ホストへのリダイレクトは再試行せず、文言に「ネットワークエラー」を含めない', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'https://evil.example.com/' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const error = await fetchPage(PAGE, { retryDelayMs: 0 }).catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/ページ取得に失敗しました: .*許可されていないホスト/)
    expect((error as Error).message).not.toContain('ネットワークエラー')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('5xx が続いたら、再試行後の HTTP エラーとして失敗する', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('busy', { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(fetchPage(PAGE, { retryDelayMs: 0 })).rejects.toThrow(/HTTP 503.*再試行後/)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('304 と解釈できないリダイレクト先（2026-12-13 の監査の F074）', () => {
  const PAGE = `${HOST}/campuslife/student-affairs/attending-school/`

  it('304 はリダイレクトとして扱わず、応答の ETag / Last-Modified を返す（Location が付いていても追わない）', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 304,
        headers: { etag: '"v2"', 'last-modified': 'Sun, 13 Dec 2026 00:00:00 GMT', location: `${HOST}/other.jpg` },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const res = await fetchWithTimeout(`${HOST}/a.jpg`, OPTIONS)
    expect(res.status).toBe(304)
    expect(res.etag).toBe('"v2"')
    expect(res.lastModified).toBe('Sun, 13 Dec 2026 00:00:00 GMT')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('解釈できない Location は待たずに失敗する（一時障害として取り直さない）', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(null, { status: 302, headers: { location: 'https://[bad' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(fetchWithTimeout(`${HOST}/a.jpg`, OPTIONS)).rejects.toThrow(/リダイレクト先を解釈できません/)
    await expect(fetchWithTimeout(`${HOST}/a.jpg`, OPTIONS)).rejects.not.toBeInstanceOf(TypeError)
    fetchMock.mockClear()
    await expect(fetchPage(PAGE, { retryDelayMs: 0 })).rejects.toThrow(/リダイレクト先を解釈できません/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
