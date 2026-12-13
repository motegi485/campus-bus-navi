/**
 * FR-1: 対象ページ取得。非200・ネットワーク失敗はジョブ失敗（この時点で変更は一切していないので安全）。
 * ネットワーク層の失敗と 5xx だけは、失敗にする前に 1 回だけ取り直す（v1.20。fetchWithRetry は
 * 画像・学年暦 PDF の取得でも使う）。
 */

import { CONFIG } from './config.js'
import { assertAllowedUrl } from './url.js'

export interface FetchResult {
  ok: boolean
  status: number
  buffer: Buffer
  contentType: string
  url: string
  /** 応答の ETag（無ければ空文字）。次回の条件付き GET に使う */
  etag: string
  /** 応答の Last-Modified（無ければ空文字）。次回の条件付き GET に使う */
  lastModified: string
}

export interface FetchOptions {
  /** 許可ホスト。初回 URL と各リダイレクト先の両方を検査する */
  allowedHostSuffixes: readonly string[]
  /** 本文の上限バイト数。超えた時点で受信を打ち切る */
  maxBytes: number
  timeoutMs?: number
  /** 追加リクエストヘッダ（条件付き GET の If-None-Match / If-Modified-Since 用） */
  headers?: Record<string, string>
}

/** 上限を超えた本文を受け取ったときのエラー（呼び出し側が理由をそのまま警告にする） */
export class ResponseTooLargeError extends Error {
  constructor(maxBytes: number, url: string) {
    super(`応答が上限（${Math.round(maxBytes / 1024 / 1024)}MB）を超えています: ${url}`)
    this.name = 'ResponseTooLargeError'
  }
}

/**
 * 上限つきで本文を読む。
 *
 * `arrayBuffer()` で全体をメモリに載せてから長さを見るのでは、上限を超える応答の
 * 転送量とピークメモリを抑えられない。Content-Length があれば受信前に弾き、
 * 無い場合（chunked）はストリームを読みながら累積が上限に達した時点で中断する。
 */
async function readBodyWithLimit(res: Response, maxBytes: number, url: string): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    // 本文は読まずに捨てる
    await res.body?.cancel().catch(() => { /* noop */ })
    throw new ResponseTooLargeError(maxBytes, url)
  }

  if (!res.body) return Buffer.alloc(0)

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => { /* noop */ })
      throw new ResponseTooLargeError(maxBytes, url)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/**
 * UA 付き・タイムアウト付き・ホスト検査付きの fetch。
 *
 * リダイレクトは fetch 任せ（`redirect: 'follow'`）にせず自前で追う。任せると
 * 許可ホストから任意ホストへの 302 でそのまま外へ出てしまい、初回 URL の検査が
 * 意味をなさなくなるため、各ホップで許可ホストを検査し直す。
 */
export async function fetchWithTimeout(url: string, options: FetchOptions): Promise<FetchResult> {
  const timeoutMs = options.timeoutMs ?? CONFIG.fetchTimeoutMs
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let current = assertAllowedUrl(url, options.allowedHostSuffixes).toString()

    for (let hop = 0; hop <= CONFIG.maxRedirects; hop++) {
      const res = await fetch(current, {
        headers: { 'user-agent': CONFIG.userAgent, ...(options.headers ?? {}) },
        redirect: 'manual',
        signal: controller.signal,
      })

      // 304 はリダイレクトではない（条件付き GET の「変わっていない」応答）。下の 304 の分岐で
      // 応答の ETag / Last-Modified を返すため、ここには入れない
      if (res.status !== 304 && res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        await res.body?.cancel().catch(() => { /* noop */ })
        if (!location) {
          return {
            ok: false, status: res.status, buffer: Buffer.alloc(0), contentType: '',
            url: current, etag: '', lastModified: '',
          }
        }
        // 相対 Location も絶対化したうえで、行き先を必ず検査する。
        // 解釈できない Location は new URL が TypeError を投げ、fetch 自体の失敗（一時障害）と
        // 区別できなくなるので、普通の Error にする（待っても変わらないので再試行しない）
        let next: string
        try {
          next = new URL(location, current).toString()
        } catch {
          throw new Error(`リダイレクト先を解釈できません: ${location}`)
        }
        current = assertAllowedUrl(next, options.allowedHostSuffixes).toString()
        continue
      }

      let buffer: Buffer
      if (res.status === 304) {
        // 304 は本文を持たない（条件付き GET の「変わっていない」応答）
        await res.body?.cancel().catch(() => { /* noop */ })
        buffer = Buffer.alloc(0)
      } else {
        buffer = await readBodyWithLimit(res, options.maxBytes, current)
      }
      return {
        ok: res.ok,
        status: res.status,
        buffer,
        contentType: res.headers.get('content-type') ?? '',
        url: res.url || current,
        etag: res.headers.get('etag') ?? '',
        lastModified: res.headers.get('last-modified') ?? '',
      }
    }

    throw new Error(`リダイレクトが ${CONFIG.maxRedirects} 回を超えました: ${url}`)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 一時的な失敗として 1 回だけ取り直してよいか。
 *
 * fetch 自体の失敗（`TypeError: fetch failed`）とタイムアウトによる中断だけを対象にする。
 * 許可外ホスト・リダイレクト超過・解釈できないリダイレクト先・サイズ超過は、待っても結果が
 * 変わらないので再試行しない（どれも fetchWithTimeout が普通の Error か ResponseTooLargeError で投げる）。
 */
export function isTransientFetchError(e: unknown): boolean {
  if (e instanceof ResponseTooLargeError) return false
  const name = (e as { name?: unknown } | null)?.name
  return e instanceof TypeError || name === 'AbortError' || name === 'TimeoutError'
}

/**
 * fetchWithTimeout に「一時的な失敗は 1 回だけ取り直す」を足したもの（掲載ページ・教務課ページ・画像・学年暦 PDF で共通）。
 *
 * 【v1.20】掲載ページで始めた規則を、画像と学年暦 PDF にも使う（2026-12-13 の監査の F063）。
 * ネットワーク層の失敗（isTransientFetchError）と HTTP 5xx だけ、retryDelayMs 待って 1 回だけ取り直す。
 * 2 回目も失敗したら、例外はそのまま投げ、5xx はその応答をそのまま返す（判断は呼び出し側）。
 * 4xx・304・許可外ホストなどは 1 回目の結果をそのまま返す・投げる。
 */
export async function fetchWithRetry(
  url: string,
  options: FetchOptions,
  retryDelayMs: number = CONFIG.pageFetchRetryDelayMs,
): Promise<FetchResult> {
  let reason: string
  try {
    const res = await fetchWithTimeout(url, options)
    if (res.status < 500) return res
    reason = `HTTP ${res.status}`
  } catch (e) {
    if (!isTransientFetchError(e)) throw e
    reason = `ネットワークエラー（${(e as Error).message}）`
  }
  console.warn(`[fetch] ${reason}。${Math.round(retryDelayMs / 1000)} 秒待って 1 回だけ再試行します: ${url}`)
  await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
  return fetchWithTimeout(url, options)
}

export interface FetchPageOptions {
  /** 再試行までの待ち時間。省略時は CONFIG.pageFetchRetryDelayMs（テストで 0 にする） */
  retryDelayMs?: number
}

/**
 * 掲載ページ（HTML）を取得する。
 *
 * 【v1.20 追加・2026-11-02】ネットワーク層の失敗と HTTP 5xx は、待ってから 1 回だけ取り直す（fetchWithRetry）。
 * 2026-11-01 の定時実行（run 41258906625）は大学ページへの `fetch failed` 1 回で実行全体が
 * 失敗し、その日の取り込みが丸ごと止まった。再試行も失敗した場合は従来どおり例外にする
 * （この時点ではまだ何も書いていないので、失敗させても安全）。4xx は再試行しない。
 */
export async function fetchPage(url: string = CONFIG.pageUrl, options: FetchPageOptions = {}): Promise<string> {
  let res: FetchResult
  try {
    res = await fetchWithRetry(
      url,
      { allowedHostSuffixes: CONFIG.allowedPageHostSuffixes, maxBytes: CONFIG.maxPageBytes },
      options.retryDelayMs,
    )
  } catch (e) {
    // 一時的な失敗は fetchWithRetry が必ず 1 回取り直すので、ここへ届くのは再試行後だけ。
    // それ以外（許可外ホスト・リダイレクト超過・サイズ超過など）は例外の文が理由を説明している
    const message = (e as Error).message
    throw new Error(
      isTransientFetchError(e)
        ? `ページ取得に失敗しました（ネットワークエラー）: ${url} / ${message}（再試行後）`
        : `ページ取得に失敗しました: ${url} / ${message}`,
    )
  }
  if (!res.ok) {
    // 5xx は fetchWithRetry が取り直した後の応答
    throw new Error(`ページ取得に失敗しました（HTTP ${res.status}）: ${url}${res.status >= 500 ? '（再試行後）' : ''}`)
  }
  // 大学のページは UTF-8（Content-Type の charset は見ない）。違えば抽出が 0 件になり、トリップワイヤーで止まる
  return res.buffer.toString('utf-8')
}
