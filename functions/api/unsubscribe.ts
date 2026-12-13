/**
 * 購読の解除（Cloudflare Pages Functions）。
 *
 * 端末が自分の endpoint を渡して自分の行を消すだけ。認証は持たないが、
 * endpoint は push サービスが発行する推測困難な値で、本人以外は知り得ない。
 * 消えて困る情報も入っていない（通知が止まるだけ）。
 *
 * 【現行 UI はこの入口を使わない】設定画面のトグルは `DELETE /api/subscribe` を呼ぶ。
 * ここは過去のクライアントが残っている場合に備えて公開したままにしてあるが、
 * **削除の契約は /api/subscribe と同一**にしてある。以前はこちらだけ subscriptions を
 * 消して reminders を残しており、外部キーが強制されない構成では孤児が残りえた。
 * 入口によって「預かった情報をすべて削除」の意味が変わってはいけない。
 *
 * 撤去の条件: この入口を呼ぶ版のクライアント（キャッシュに残った古い JS・SW を含む）が
 * もう使われていないと判断できること。期間はまだ決めていない。消すときは、解除の 2 経路を
 * 日次上限から外す _middleware.ts の isUnsubscribeRoute と、そのテストも合わせて直す。
 */

import { deleteSubscriptionStatements, isValidEndpoint, subscriptionId } from '../../server/src/subscription.js'
import { privateJson as json, readMutationJson } from '../../server/src/apiRequest.js'

interface Env {
  DB: D1Database
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const payload = await readMutationJson(request)
  if (!payload.ok) return payload.response
  const endpoint = payload.value.endpoint
  if (!isValidEndpoint(endpoint)) return json({ error: 'endpoint が不正です' }, 400)

  try {
    // 外部キーの強制（ON DELETE CASCADE）には頼らず、reminders を明示的に削除する
    // （/api/subscribe の DELETE と同じ手順。deleteSubscriptionStatements）
    await env.DB.batch(deleteSubscriptionStatements(env.DB, await subscriptionId(endpoint)))
    // 存在しなかった場合も成功として返す。解除は何度呼ばれても同じ結果になるべきで、
    // 「その endpoint が登録されていたか」を外部へ漏らす必要もない
    return json({ ok: true })
  } catch (e) {
    console.error('購読の削除に失敗しました', e)
    return json({ error: '購読を解除できませんでした' }, 500)
  }
}
