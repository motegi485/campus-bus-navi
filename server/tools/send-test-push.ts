/**
 * 実機へテスト用の push を 1 通送り、鍵と購読の組み合わせを確かめる道具。
 *
 * サーバも D1 も要らず、購読 1 件だけを相手にする。
 *
 * ── 使い方 ──────────────────────────────────────────────────────────
 *
 * 1. 端末で https://campus-bus-navi.pages.dev を開く
 *    （iPhone は必ず「ホーム画面に追加」してから、そのアイコンで開くこと。
 *      Safari のタブでは push は動かない）
 *
 * 2. 設定画面で「発車リマインダー」をオンにして購読し、その端末の開発者ツールのコンソールで
 *    次を実行して購読情報（{"endpoint":... の 1 行）を得る（アプリに書き出し画面は無い）:
 *
 *      JSON.stringify((await (await navigator.serviceWorker.ready).pushManager.getSubscription()).toJSON())
 *
 * 3. 送る。鍵は .dev.vars から読む。購読情報はプロンプトへ貼り付けるか、ファイルのパスを渡す
 *    （相対パスは、npm run を呼び出した場所を基準にする）:
 *
 *      Set-Location server
 *      npm run send-test                  # 貼り付け
 *      npm run send-test -- <ファイルのパス>
 *
 * 購読情報の受け渡しにクリップボードは使わない。次に別のものをコピーした時点で
 * 消えてしまい、原因の分かりにくい失敗になるため。
 *
 * subscription.json は端末を特定しうる値なので、リポジトリに入れないこと。
 *
 * 送る前に、署名に使う公開鍵が server/wrangler.toml の VAPID_PUBLIC_KEY（本番の端末が購読に
 * 使った鍵）と同じかを比べ、違えば警告する（止めない。環境変数で別の鍵を試す使い方を残すため）。
 */

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import nodeProcess from 'node:process'
import { VapidSigner, type VapidKeys } from '../src/vapid.js'
import { sendPush } from '../src/send.js'
import { isValidEndpoint } from '../src/subscription.js'
import { WORKER_TOML, readTomlString } from '../test/support/wranglerToml.js'
import { DEV_VARS_PATH, readDevVars } from './devVars.js'

// Worker のグローバル型と併せて検査しても、CLI では Node の終了処理の型を使う。
const process: NodeJS.Process = nodeProcess

// 失敗は Error を投げ、末尾の main().catch が 1 行で知らせて終了コード 1 にする

/**
 * 購読情報の入手方法。
 *
 * 既定は「ターミナルへ直接貼り付け」。ファイルを経由すると、
 *   - 古い端末の購読ファイルが残っていて取り違える
 *   - クリップボードが途中で別のものに上書きされる
 * という取り違えが起きやすく、実際に何度も起きた。貼り付けなら
 * その瞬間の中身がそのまま使われる。
 *
 * ファイルを使いたいときは引数でパスを渡す。npm run は作業ディレクトリを server/ にするので、
 * 相対パスは npm が残す呼び出し元（INIT_CWD）を基準に解決する。
 */
async function readSubscriptionText(): Promise<{ text: string; source: string }> {
  const explicit = process.argv[2]
  if (explicit) {
    const path = resolve(process.env.INIT_CWD ?? process.cwd(), explicit)
    try {
      return { text: await readFile(path, 'utf8'), source: path }
    } catch (e) {
      throw new Error(`購読情報のファイルを読めませんでした（${path}）: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  console.log('購読情報（{"endpoint":... で始まる JSON）を貼り付けて Enter を押してください。')
  console.log('中止する場合は Ctrl+C。\n')

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const line = await rl.question('> ')
    return { text: line, source: '貼り付け' }
  } finally {
    rl.close()
  }
}

/** 購読情報の JSON から endpoint を取り出す。読めなければ案内を出して投げる */
function parseEndpoint(rawText: string, source: string): string {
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
function describeTarget(host: string): string {
  if (host === 'web.push.apple.com') return 'Safari（iPhone / iPad / Mac）'
  if (host === 'fcm.googleapis.com') return 'Chrome 系（PC / Android）'
  if (host === 'updates.push.services.mozilla.com') return 'Firefox'
  if (/^[a-z0-9-]{1,63}\.notify\.windows\.com$/.test(host)) return 'Edge（Windows / WNS）'
  return '不明な push サービス'
}

async function main(): Promise<void> {
  // 鍵は server/.dev.vars（npm run keygen が作る）から読む。
  // 環境変数が設定されていればそちらを優先する（CI や本番鍵での確認用）。
  const stored = await readDevVars()
  const requireKey = (name: string): string => {
    const value = process.env[name] || stored[name]
    if (!value) {
      throw new Error(
        `${name} が見つかりません（保存先: ${DEV_VARS_PATH}）。` +
          '  npm run keygen  で欠けている値を確かめてください（作り直すときは  npm run keygen -- --force）。'
      )
    }
    return value
  }
  const keys: VapidKeys = {
    publicKey: requireKey('VAPID_PUBLIC_KEY'),
    privateKey: requireKey('VAPID_PRIVATE_KEY'),
    subject: requireKey('VAPID_SUBJECT'),
  }

  // 本番の端末は wrangler.toml の公開鍵で購読している。違う鍵で署名すると、送信は 401 / 403 で拒否される。
  // 公開鍵は公開してよい値なので、見分けるために先頭を添える
  try {
    const deployed = readTomlString(WORKER_TOML, 'VAPID_PUBLIC_KEY')
    if (deployed !== keys.publicKey) {
      console.warn(
        `⚠ 署名に使う公開鍵（${keys.publicKey.slice(0, 8)}…）が server/wrangler.toml の VAPID_PUBLIC_KEY` +
          `（${deployed.slice(0, 8)}…）と違います。本番の端末の購読へは 401 / 403 で拒否されます。`
      )
    }
  } catch (e) {
    console.warn(`⚠ server/wrangler.toml の VAPID_PUBLIC_KEY と比べられませんでした: ${e instanceof Error ? e.message : String(e)}`)
  }

  const { text, source } = await readSubscriptionText()
  const endpoint = parseEndpoint(text, source)

  // サーバ（/api/subscribe）が受け付けない宛先へは、テストでも署名つきで送らない
  if (!isValidEndpoint(endpoint)) {
    throw new Error(
      'サーバが受け付けない endpoint です（許可した push サービスの https の正規の URL ではありません。server/src/pushProviders.ts）'
    )
  }

  // エンドポイントは端末を特定しうるので、ホストだけを出す
  const host = new URL(endpoint).hostname
  console.log(`\n送信先: ${describeTarget(host)}  [${host}]`)
  console.log('（ペイロードなし push）')

  const result = await sendPush({
    endpoint,
    signer: new VapidSigner(keys),
    nowSeconds: Math.floor(Date.now() / 1000),
  })

  switch (result.status) {
    case 'sent':
      console.log(`✓ push サービスが受理しました（HTTP ${result.code}）`)
      console.log('  端末に通知が出れば成功。出ない場合は SW の push ハンドラを確認する。')
      break
    case 'expired':
      console.error(`✗ 購読が失効しています（HTTP ${result.code}）。購読を作り直してください。`)
      process.exitCode = 1
      break
    case 'rate-limited':
      console.error('✗ push サービスに絞られました（HTTP 429）。少し待って再試行してください。')
      process.exitCode = 1
      break
    case 'rejected':
      console.error(`✗ push サービスが署名を拒否しました（HTTP ${result.code}）: ${result.detail}`)
      console.error(
        '  送信に使った鍵（.dev.vars か環境変数）が、端末が購読に使った公開鍵（/api/vapid-key が配る値 =' +
          ' wrangler.toml の VAPID_PUBLIC_KEY）と違うか、VAPID_SUBJECT が不正です。'
      )
      console.error('  project_knowledge/modules/backend-push.md の「鍵の入れ替え・不一致からの復旧」を参照してください。')
      process.exitCode = 1
      break
    case 'failed':
      if (result.code === 0) console.error(`✗ push サービスに接続できませんでした: ${result.detail}`)
      else console.error(`✗ 送信に失敗しました（HTTP ${result.code}）: ${result.detail}`)
      process.exitCode = 1
      break
    default: {
      // SendOutcome に種類が増えたら、ここで型検査が落ちる（表示の漏れで終了コード 0 にしない）
      const unexpected: never = result
      throw new Error(`想定していない送信結果です: ${JSON.stringify(unexpected)}`)
    }
  }
}

main().catch((e: unknown) => {
  // ファイルが読めない・鍵の形式が違うなどを、生のスタックではなく 1 行で出す
  console.error(`✗ ${e instanceof Error ? e.message : String(e)}`)
  process.exitCode = 1
})
