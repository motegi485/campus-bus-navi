/**
 * wrangler.toml から、1 行で書かれた文字列の値を読む（テストと、運用ツール tools/send-test-push.ts 用）。
 *
 * TOML の解析器は使わない（依存を足さないため）。`key = "value"` が行頭から 1 行で
 * 書かれている前提で、形が変わって読めなくなったときは例外にして、テストを失敗させる。
 */
import { readFileSync } from 'node:fs'

/** 配信 Worker の設定（server/wrangler.toml） */
export const WORKER_TOML = new URL('../../wrangler.toml', import.meta.url)
/** Pages の設定（リポジトリ直下の wrangler.toml） */
export const PAGES_TOML = new URL('../../../wrangler.toml', import.meta.url)

export function readTomlString(file: URL, key: string): string {
  const text = readFileSync(file, 'utf8')
  const value = new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, 'm').exec(text)?.[1]
  if (value === undefined) throw new Error(`${file.pathname} から ${key} を読めません`)
  return value
}
