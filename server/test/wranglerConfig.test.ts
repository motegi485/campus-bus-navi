/**
 * Pages（リポジトリ直下）と配信 Worker（server/）の wrangler.toml に、同じ値を 2 回書いている項目の検査。
 *
 * 2 つは別々にデプロイするが、同じ server/src のコードを動かし、同じ鍵で購読と送信を行う。
 * 片方だけを書き換えると、実行時の互換性の日付がずれたり、端末が購読に使う公開鍵と
 * 送信の署名に使う鍵が食い違ったりする。
 *
 * ここで確かめられるのは、リポジトリの中の 2 ファイルが揃っていることだけ。
 * デプロイ済みの Pages と Worker が揃っているかは、本番で確かめる。
 */
import { describe, expect, it } from 'vitest'
import { PAGES_TOML, WORKER_TOML, readTomlString } from './support/wranglerToml.js'

describe('2 つの wrangler.toml の値が揃っている', () => {
  it.each(['compatibility_date', 'VAPID_PUBLIC_KEY'])('%s', (key) => {
    expect(readTomlString(PAGES_TOML, key)).toBe(readTomlString(WORKER_TOML, key))
  })
})
