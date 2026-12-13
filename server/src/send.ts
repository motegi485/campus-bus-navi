/**
 * push サービスへの送信 1 件分。
 *
 * ここでは**本文を送らない**（ペイロードなし push）。表示内容は受信側の SW が組み立てる。
 * SW は当日のカレンダーと時刻表をネットワークから取り直し、取れないときだけ
 * `timetable-data` キャッシュを使う（public/push-sw.js の loadJson）。本文を送らない理由は
 * vapid.ts の冒頭コメントを参照（Workers 無料枠の CPU 10ms/実行に収めるため）。
 *
 * 呼び出し 1 回 = 外部サブリクエスト 1 回。無料枠は 1 実行あたり 50 なので、
 * Cron は送信対象を件数にかかわらず BATCH_SIZE 件ずつ Durable Object へ渡し、
 * 各 DO が自分の 50 枠で送る（schedule.ts の splitIntoBatches）。
 */

import { DEFAULT_TTL_SECONDS, VapidSigner } from './vapid.js'

export type SendOutcome =
  /** 受け付けられた（配送されたことの保証ではない） */
  | { status: 'sent'; code: number }
  /** 購読が失効している。D1 から削除してよい */
  | { status: 'expired'; code: number }
  /** push サービスに絞られた。この回は諦め、購読は残す */
  | { status: 'rate-limited' }
  /**
   * VAPID の署名が拒否された（401 / 403）。鍵の不一致や subject の誤りが原因で、
   * **再試行しても同じ結果になる設定の誤り**。一時的な失敗と混ぜると、
   * 「毎分静かに失敗し続ける」状態が誰にも見えなくなる
   */
  | { status: 'rejected'; code: number; detail: string }
  /** それ以外の失敗。購読は残し、ログに残して調べる */
  | { status: 'failed'; code: number; detail: string }

/** エラー本文をログに残す際の上限。push サービスは長い HTML を返すことがある */
const MAX_DETAIL_LENGTH = 200

/**
 * push 1 件の送信（エラー本文の読み取りまで）の上限。応答しない push サービスで
 * 送信 DO の実行がいつまでも終わらないのを防ぐ。打ち切りはネットワーク層の失敗（code 0）になる
 */
const PUSH_TIMEOUT_MS = 10_000

/**
 * 失効・設定の誤り・一時的な失敗を区別する。
 *
 * 404 / 410 は「その購読はもう存在しない」の意味で、RFC 8030 が定める終端状態。
 * ここで確実に削除しないと、失効した購読へ毎分送り続けてサブリクエストを浪費する。
 *
 * **署名の失敗はここで捕まえない。** 鍵が読めない（未登録・形式違い）のは設定の誤りで
 * あって「1 件の送信失敗」ではない。捕まえて失敗として返すと、呼び出し側は実行を成功と
 * して終え、Cron の実行結果も成功のまま、通知だけが静かに止まる。投げて上位に判断させる。
 */
export async function sendPush(params: {
  endpoint: string
  signer: VapidSigner
  nowSeconds: number
  ttlSeconds?: number
}): Promise<SendOutcome> {
  const { endpoint, signer, nowSeconds, ttlSeconds = DEFAULT_TTL_SECONDS } = params

  // ⚠️ try の外で作ること。中に入れると鍵の設定不備が code: 0 の送信失敗に化ける
  const headers = await signer.headersFor(endpoint, nowSeconds, ttlSeconds)

  let response: Response
  try {
    // Workers は追従先が別ホストでも Authorization を転送するため、許可した宛先から出ない。
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    })
  } catch (e) {
    // ネットワーク層の失敗（DNS・TLS・PUSH_TIMEOUT_MS での打ち切り）。購読は消さない。
    // 打ち切った送信が実は受理されていた場合は、窓の中なら次の分にもう一度送り得る（少なくとも 1 回）
    return { status: 'failed', code: 0, detail: e instanceof Error ? e.message : String(e) }
  }

  if (response.status === 404 || response.status === 410) {
    return { status: 'expired', code: response.status }
  }
  if (response.status === 429) {
    return { status: 'rate-limited' }
  }
  if (response.ok) {
    return { status: 'sent', code: response.status }
  }

  let detail = ''
  try {
    detail = (await response.text()).slice(0, MAX_DETAIL_LENGTH)
  } catch {
    // 本文が読めなくてもステータスだけで十分に判断できる
  }
  // 401 / 403 は「この署名は受け付けない」の意味。鍵を直すまで永久に失敗し続けるので、
  // 待てば直るかもしれない失敗（5xx・ネットワーク）とは別扱いにする
  if (response.status === 401 || response.status === 403) {
    return { status: 'rejected', code: response.status, detail }
  }
  return { status: 'failed', code: response.status, detail }
}
