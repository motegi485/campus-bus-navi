/**
 * API の失敗を、画面に出す文へ直す。
 *
 * 利用者向けの文の正本はサーバの `error`。端末で置き換えるのは、サーバの文が無いとき
 * （JSON でない応答、通信断や購読の失敗の例外）で、操作ごとの 1 文にする。
 * 英語の例外文や「HTTP 502」を画面に出さないため。例外は公開鍵の取得（/api/vapid-key）で、
 * 失敗の応答は開発者向けの文を返すことがあるので、サーバの文を使わずに置き換える
 * （usePushSubscription の enable）。
 */

/** message をそのまま画面に出してよい例外 */
export class UserMessageError extends Error {}

/** 失敗の応答を例外にする。サーバの文があればそれを画面に出し、無ければ呼び出し側の文に任せる */
export async function apiError(response: Response): Promise<Error> {
  const detail = await response.json().catch(() => null)
  const error = (detail as { error?: unknown } | null)?.error
  return typeof error === 'string' ? new UserMessageError(error) : new Error(`HTTP ${response.status}`)
}

/** 画面に出す文。利用者向けと分かっている例外の文だけを使い、それ以外は fallback にする */
export function userMessage(e: unknown, fallback: string): string {
  return e instanceof UserMessageError ? e.message : fallback
}
