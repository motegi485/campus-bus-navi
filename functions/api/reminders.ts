/**
 * 当日の便ごとのリマインド指定（Cloudflare Pages Functions）。
 *
 * ホーム画面の「本日の全時刻表」の通知選択モードが呼ぶ。
 * 端末が /api/subscribe で登録済みでなければ受け付けない（通知の根幹の許可は
 * 設定画面のトグルが持つ、という二層構造をサーバ側でも守る）。
 *
 * POST は「その日・そのルートの指定を、送られた内容で置き換える」。
 * 差分ではなく総入れ替えにしているのは、選択モードが「いま選ばれている便の集合」を
 * そのまま送る作りで、そのほうが画面と DB がずれないため。
 *
 * ただし**行の実装は「選択から外れた便だけ消し、残る便の行は保つ」**。
 * 以前は DELETE → INSERT で全行を作り直していたが、それだと送信窓
 * （`[発車 − リード分, 発車)`）の中で再保存したとき、送信済みの便の行も
 * `sent_at = NULL` で作り直され、次の分の Cron が同じ便へもう一度送っていた
 * （通知を受け取ってから別の便を足す、という典型的な操作で起きる）。
 * 同じ便の行 ID は決定的（reminderId）なので、UPSERT で lead_minutes / notify_at だけ
 * 更新し、`sent_at` は触らない。**選択に残っている便は、リード時間を変えても同じ日には再送しない**
 * （1 便 1 通）。この約束は「選択に残っている間」のもの。選択から外した便の行は記録ごと消えるので、
 * 付け直すと新しい予約として扱い、窓の中ならもう一度送る（端末は同じ便の表示済みの通知を、
 * 鳴らさずに更新する。public/push-sw.js）。
 */

import {
  isValidDateKey,
  isValidEndpoint,
  parseReminderRequest,
  reminderId,
  subscriptionId,
} from '../../server/src/subscription.js'
import { departuresExistOn, notifyAtEpochMs, toJst } from '../../server/src/schedule.js'
import { loadTimetableFor } from '../../server/src/timetableSource.js'
import { privateJson as json, readMutationJson } from '../../server/src/apiRequest.js'

// env.ASSETS（同じデプロイの静的ファイル）は PagesFunction の EventContext が型として持つので、ここには書かない
interface Env {
  DB: D1Database
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const payload = await readMutationJson(request)
  if (!payload.ok) return payload.response

  // 受理するのは JST の当日ぶんだけ。判定はサーバ側の時計で行い、クライアントを信じない。
  // 日付と曜日（ダイヤの解決に使う）は同じ瞬間から取り、0 時をまたぐ競合を避ける
  const nowJst = toJst(Date.now())
  const today = nowJst.dateKey
  const parsed = parseReminderRequest(payload.value, today)
  // 日付が変わった直後の取りこぼしをクライアントが判別できるよう、サーバの当日を返す
  if (!parsed.ok) return json({ error: parsed.error, today }, 400)
  const { endpoint, dateKey, route, departures, leadMinutes } = parsed.value

  // 当日の時刻表に実在する便だけを受け付ける（D1 に触れる前に判定する）。
  // 実在しない便（運休日・特別ダイヤを含む）は selectDue で送られず、sent_at が NULL のまま
  // 送信窓のあいだ毎分 Cron の SQL に引かれて LIMIT の枠を占めるため。
  // 時刻の前後は見ない（過去便を含む再保存は従来どおり受理する）。空配列（全解除）は検査しない
  if (departures.length > 0) {
    let source: Awaited<ReturnType<typeof loadTimetableFor>>
    try {
      source = await loadTimetableFor(env.ASSETS, request.url, nowJst)
    } catch (e) {
      // 検査できないときは受理しない（フェイルクローズ）。理由はログにだけ残す
      console.error('時刻表を確認できませんでした', e)
      const response = json(
        { error: '時刻表を確認できないため保存できませんでした。しばらくしてからやり直してください' },
        503
      )
      response.headers.set('Retry-After', '60')
      return response
    }
    if (!departuresExistOn({ ...source, route, departures })) {
      return json(
        {
          error: '本日の時刻表に無い便が含まれています。ホーム右上の更新ボタンで時刻データを取り直してから、もう一度お試しください',
          today,
        },
        400
      )
    }
  }

  try {
    const subId = await subscriptionId(endpoint)

    const known = await env.DB.prepare('SELECT 1 FROM subscriptions WHERE id = ?').bind(subId).first()
    // ここに来るのは、端末には購読が残っていて設定が「オン」に見えている人だけ（push サービスが失効を返し、
    // サーバの行だけ消えた場合など）。「オンにして」では何もできないので、購読を作り直す操作を案内する
    if (!known) {
      return json(
        {
          error: 'この端末の通知の登録が見つかりません。メニューの「設定」で「発車リマインダー」を一度オフにして、もう一度オンにしてください',
        },
        409
      )
    }

    // 同じ日・同じルートのうち、今回の選択から外れた便だけを消す。
    // 選択に残る便の行は消さない（送信済みの記録 sent_at を失わないため。ファイル先頭のコメント参照）。
    // 空配列は「その日の指定をすべて解除」なので従来どおり全部消す。
    // `+date_key` は日付の索引を選ばせない書き方（SQLite の単項の +）。選ばれると、その日の全端末の行を読む。
    // どちらの索引を選ぶかは索引を作った順で変わりうるので、端末ごとの索引に固定する（下の GET も同じ）
    const removeUnselected =
      departures.length === 0
        ? env.DB.prepare('DELETE FROM reminders WHERE subscription_id = ? AND +date_key = ? AND route = ?').bind(
            subId,
            dateKey,
            route
          )
        : env.DB.prepare(
            `DELETE FROM reminders WHERE subscription_id = ? AND +date_key = ? AND route = ?
               AND departure NOT IN (${departures.map(() => '?').join(', ')})`
          ).bind(subId, dateKey, route, ...departures)

    const statements: D1PreparedStatement[] = [
      removeUnselected,
      // 前日以前の指定を掃除する。当日限りなので残しておく意味がない
      env.DB.prepare('DELETE FROM reminders WHERE subscription_id = ? AND date_key < ?').bind(subId, dateKey),
    ]

    for (const departure of departures) {
      const id = await reminderId({ subscriptionId: subId, dateKey, route, departure })
      // notify_at（= 発車 − リード分）を保存しておくと、Cron が「いま送るべき行」を
      // SQL 側で絞り込んで並べられる。詳細は server/src/schedule.ts の notifyAtEpochMs
      const notifyAt = notifyAtEpochMs(dateKey, departure, leadMinutes)
      if (notifyAt === null) return json({ error: 'departures には "HH:mm" 形式の時刻のみ指定できます' }, 400)
      // 既に同じ便の行があれば（id は決定的）リード時間と送信開始時刻だけを更新し、
      // sent_at は保つ。D1 は SQLite なので UPSERT 構文が使える
      statements.push(
        env.DB.prepare(
          `INSERT INTO reminders (id, subscription_id, date_key, route, departure, lead_minutes, notify_at, sent_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT(id) DO UPDATE SET lead_minutes = excluded.lead_minutes, notify_at = excluded.notify_at`
        ).bind(id, subId, dateKey, route, departure, leadMinutes, notifyAt)
      )
    }

    await env.DB.batch(statements)
    return json({ ok: true, count: departures.length })
  } catch (e) {
    console.error('リマインドの保存に失敗しました', e)
    return json({ error: 'リマインドを保存できませんでした' }, 500)
  }
}

/**
 * その端末の当日ぶんの指定を返す。
 *
 * 端末を再起動しても、時刻表に「どの便を指定済みか」を復元できるようにするためのもの。
 * endpoint は推測困難な値なので、これを知っている＝本人とみなす。
 */
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const url = new URL(request.url)
  const endpoint = url.searchParams.get('endpoint')
  const dateKey = url.searchParams.get('dateKey')

  // endpoint はクエリ文字列に載せない方針もあるが、GET で本文は送れず、
  // 同一オリジンかつログに残るのは Cloudflare 側のみなので許容する
  if (!endpoint || !dateKey) return json({ error: 'endpoint と dateKey が必要です' }, 400)
  if (!isValidEndpoint(endpoint)) return json({ error: 'endpoint が不正です' }, 400)
  // 読み取りなので当日縛りは掛けないが、書式・実在日は POST と同じ規則で検査する
  if (!isValidDateKey(dateKey)) {
    return json({ error: 'dateKey は実在する "YYYY-MM-DD" でなければなりません' }, 400)
  }

  try {
    const subId = await subscriptionId(endpoint)
    const result = await env.DB.prepare(
      'SELECT route, departure, lead_minutes FROM reminders WHERE subscription_id = ? AND +date_key = ?'
    )
      .bind(subId, dateKey)
      .all()

    return json({
      reminders: (result.results ?? []).map(r => {
        const row = r as Record<string, unknown>
        return { route: row.route, departure: row.departure, leadMinutes: Number(row.lead_minutes) }
      }),
    })
  } catch (e) {
    console.error('リマインドの取得に失敗しました', e)
    return json({ error: 'リマインドを取得できませんでした' }, 500)
  }
}
