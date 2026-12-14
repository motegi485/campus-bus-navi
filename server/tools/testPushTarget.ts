/**
 * テスト送信ツール（send-test-push.ts）の、購読情報の解釈と送信先の表示。
 *
 * send-test-push.ts はトップレベルで main() を実行するので、import するとそのまま動く。
 * テストできるよう、ファイルにも鍵にも触れない部分だけをここに置く（server/test/testPushTarget.test.ts）。
 */

/** 購読情報の JSON から endpoint を取り出す。読めなければ案内を出して投げる */
export function parseEndpoint(rawText: string, source: string): string {
  try {
    // BOM（PowerShell の Out-File が付ける）と前後の空白、両端で対になった引用符を落としてから解釈する
    const text = rawText.replace(/^﻿/, '').trim().replace(/^(['"])([\s\S]*)\1$/, '$2')
    if (!text.startsWith('{')) {
      // 何を渡されたのかを見せる。「コマンド文字列を貼ってしまった」等がすぐ分かる
      throw new Error(`JSON ではありません。受け取った先頭: ${JSON.stringify(text.slice(0, 40))}`)
    }
    const parsed = JSON.parse(text) as { endpoint?: unknown }
    if (typeof parsed.endpoint !== 'string' || parsed.endpoint === '') throw new Error('endpoint フィールドがありません')
    return parsed.endpoint
  } catch (e) {
    console.error(`\n購読情報を読めませんでした（${source}）: ${e instanceof Error ? e.message : String(e)}`)
    console.error('')
    console.error('通知をオンにした端末の開発者ツールのコンソールで、次の結果（{"endpoint":"https://... で始まる 1 行）を貼り付けてください。')
    console.error('  JSON.stringify((await (await navigator.serviceWorker.ready).pushManager.getSubscription()).toJSON())')
    throw new Error('購読情報を読めませんでした')
  }
}

/**
 * push サービスのホストから、どの種類の端末へ送るのかを言い当てる。
 * PC の購読と iPhone の購読を取り違えたまま「届いた」と判断する事故を防ぐ。
 * ホストは server/src/pushProviders.ts の許可リストと同じ形で、完全一致（WNS だけ 1 ラベル）で見る。
 */
export function describeTarget(host: string): string {
  if (host === 'web.push.apple.com') return 'Safari（iPhone / iPad / Mac）'
  if (host === 'fcm.googleapis.com') return 'Chrome 系（PC / Android）'
  if (host === 'updates.push.services.mozilla.com') return 'Firefox'
  if (/^[a-z0-9-]{1,63}\.notify\.windows\.com$/.test(host)) return 'Edge（Windows / WNS）'
  return '不明な push サービス'
}
