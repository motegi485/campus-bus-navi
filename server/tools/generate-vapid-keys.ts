/**
 * VAPID 鍵ペアを生成し、server/.dev.vars へ保存する。
 *
 *   Set-Location <リポジトリのルート>\server
 *   npm run keygen
 *
 * 秘密鍵はターミナルに出さない。人が控えて持ち歩くと取り違え・紛失が起きるので、
 * .dev.vars（.gitignore 済み）へ直接書き、テスト送信ツールはそこから読む。
 * 画面に出すのは公開鍵だけ ── wrangler.toml の VAPID_PUBLIC_KEY に書くために要る。
 *
 * .dev.vars に 3 つの値（VAPID_PUBLIC_KEY・VAPID_PRIVATE_KEY・VAPID_SUBJECT）が揃っていれば、
 * 作り直さない（鍵を作り直すと既存の購読がすべて無効になるため）。一部だけあるときも、
 * 欠けた値を示して止まる（残っている公開鍵が本番と同じかもしれないので、自動では作り直さない）。
 * 作り直したいときは `npm run keygen -- --force`。書き出しは 3 つの値の行だけを置き換え、
 * .dev.vars のほかの行とコメントは残す。
 */

import nodeProcess from 'node:process'
import { base64UrlToBytes, bytesToBase64Url } from '../src/vapid.js'
import { DEV_VARS_PATH, VAPID_KEY_NAMES, missingVapidKeys, readDevVars, writeDevVars } from './devVars.js'

// Worker のグローバル型と併せて検査しても、CLI では Node の終了処理の型を使う（send-test-push.ts と同じ）
const process: NodeJS.Process = nodeProcess

/** VAPID の subject。連絡先を兼ねる識別子で、mailto: か https: の URL であればよい */
const SUBJECT = 'https://campus-bus-navi.pages.dev/'

const DOCS = 'project_knowledge/modules/backend-push.md の「鍵の入れ替え・不一致からの復旧」「単体での送信確認」'

async function main(): Promise<void> {
  const force = process.argv.includes('--force')

  if (!force) {
    const existing = await readDevVars()
    const missing = missingVapidKeys(existing)
    if (missing.length === 0) {
      console.log('既に鍵が保存されています。作り直しません。\n')
      console.log('━━━ 公開鍵（wrangler.toml の VAPID_PUBLIC_KEY に書く値） ━━━')
      console.log(existing.VAPID_PUBLIC_KEY)
      console.log('')
      console.log(`保存先: ${DEV_VARS_PATH}`)
      console.log('作り直す場合は  npm run keygen -- --force')
      console.log('※ 作り直すと、それまでに作った購読はすべて無効になります。')
      return
    }
    if (missing.length < VAPID_KEY_NAMES.length) {
      console.error(`.dev.vars の鍵が揃っていません。欠けている値: ${missing.join(', ')}`)
      console.error(`保存先: ${DEV_VARS_PATH}`)
      console.error('作り直すと公開鍵が変わり、既存の購読はすべて無効になります。')
      console.error('作り直すなら  npm run keygen -- --force（3 つの値の行だけを置き換え、ほかの行は残します）')
      process.exitCode = 1
      return
    }
  }

  // generateKey / exportKey の戻りはユニオン型。P-256 の鍵ペアと JWK なのは自明なので絞る
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair

  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey
  if (!jwk.x || !jwk.y || !jwk.d) throw new Error('鍵の書き出しに失敗しました')

  // 公開鍵は非圧縮点（0x04 || X || Y）の 65 バイト。web-push 系の実装が期待する形式
  const publicPoint = new Uint8Array(65)
  publicPoint[0] = 0x04
  publicPoint.set(base64UrlToBytes(jwk.x), 1)
  publicPoint.set(base64UrlToBytes(jwk.y), 33)
  const publicKey = bytesToBase64Url(publicPoint)

  await writeDevVars({
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: jwk.d,
    VAPID_SUBJECT: SUBJECT,
  })

  console.log('VAPID 鍵ペアを生成し、保存しました。\n')
  console.log('━━━ 公開鍵（wrangler.toml の VAPID_PUBLIC_KEY に書く値） ━━━')
  console.log(publicKey)
  console.log('')
  console.log(`秘密鍵の保存先: ${DEV_VARS_PATH}`)
  console.log('（.gitignore 済み。控える必要はありません。テスト送信ツールが自動で読みます）\n')
  console.log('次の手順（要点。詳しくは下の文書）:')
  console.log('  1. 上の公開鍵を、リポジトリ直下と server/ の両方の wrangler.toml の VAPID_PUBLIC_KEY に書く')
  console.log('  2. server/ で  npx wrangler secret put VAPID_PRIVATE_KEY（値は .dev.vars の VAPID_PRIVATE_KEY）')
  console.log('  3. Pages と配信 Worker の両方を deploy する')
  console.log(`  詳しくは ${DOCS}`)
}

main().catch((e: unknown) => {
  console.error(`✗ ${e instanceof Error ? e.message : String(e)}`)
  process.exitCode = 1
})
