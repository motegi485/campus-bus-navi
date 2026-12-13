/**
 * server/.dev.vars の読み書き。
 *
 * .dev.vars は wrangler がローカル開発で読む秘密情報のファイルで、.gitignore 済み。
 * 鍵をターミナルへ出して人が控える運用は取り違え・紛失が起きるため、生成時に
 * ここへ書き、必要なツールがここから読む。
 *
 * 文字列の処理（parseDevVars・mergeDevVars・missingVapidKeys）はファイルに触れない純粋な関数に
 * 分けてある。テスト（test/devVars.test.ts）はこれらだけを使い、実物の .dev.vars は読まない。
 */

import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/** tools/ から見た server/.dev.vars の絶対パス。実行時のカレントディレクトリに依存させない */
export const DEV_VARS_PATH = join(dirname(dirname(fileURLToPath(import.meta.url))), '.dev.vars')

/** テスト送信と keygen が使う 3 つの値 */
export const VAPID_KEY_NAMES = ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'] as const

const HEADER = [
  '# 発車リマインダーのローカル用シークレット。',
  '# .gitignore 済み。コミットしないこと。',
  '# 本番の秘密鍵は `npx wrangler secret put VAPID_PRIVATE_KEY` で Cloudflare に置く。',
]

/** 行頭（空白は許す）の `KEY=` の KEY。コメント行と `=` の無い行は null */
function keyOf(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return null
  const eq = trimmed.indexOf('=')
  if (eq <= 0) return null
  return trimmed.slice(0, eq).trim()
}

/**
 * dotenv 形式（KEY=VALUE の行）を読む。同じキーが複数あれば後の行を使う。
 *
 * 値を囲む引用符は、同じ種類で両端が対になっているときだけ剥がす（片側だけ・種類違いは値の一部）。
 * 行末のコメント（`KEY=v # memo`）と `export ` 接頭辞は扱わない。ここに書く値は base64url と
 * URL で、`#` や空白を含まないため。
 */
export function parseDevVars(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const key = keyOf(line)
    if (key === null) continue
    const raw = line.slice(line.indexOf('=') + 1).trim()
    const quoted = /^(['"])(.*)\1$/.exec(raw)
    result[key] = quoted ? quoted[2] : raw
  }
  return result
}

/**
 * 既存の .dev.vars の内容に values を書き込んだ結果を返す。
 *
 * values のキーの行だけを `KEY=値` に置き換え（同じキーが複数あれば、そのすべて）、無いキーは
 * 末尾に足す。ほかのキーの行・コメント・空行・BOM・改行の種類（CRLF / LF）はそのまま残す。
 * 既存が空なら、見出しのコメントと values だけのファイルにする。
 */
export function mergeDevVars(existing: string, values: Record<string, string>): string {
  const bom = existing.startsWith('﻿') ? '﻿' : ''
  const body = existing.slice(bom.length)
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  const lines = body === '' ? [...HEADER] : body.split(/\r?\n/)
  // 末尾の改行で生じる空の要素は、最後に改行を付け直すので外す
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()

  const written = new Set<string>()
  const merged = lines.map(line => {
    const key = keyOf(line)
    if (key === null || !Object.hasOwn(values, key)) return line
    written.add(key)
    // 値は連結で入れる（String.replace の置換文字列に渡すと `$` が解釈される）
    return `${key}=${values[key]}`
  })
  for (const [key, value] of Object.entries(values)) {
    if (!written.has(key)) merged.push(`${key}=${value}`)
  }
  return bom + merged.join(eol) + eol
}

/** VAPID_KEY_NAMES のうち、値が無い（空を含む）もの */
export function missingVapidKeys(values: Record<string, string>): string[] {
  return VAPID_KEY_NAMES.filter(name => !values[name])
}

/** .dev.vars の中身。ファイルが無ければ空文字。読めないほかの失敗（権限など）は投げる */
async function readDevVarsText(): Promise<string> {
  try {
    return await readFile(DEV_VARS_PATH, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw e
  }
}

export async function readDevVars(): Promise<Record<string, string>> {
  return parseDevVars(await readDevVarsText())
}

/**
 * values のキーだけを書き換えて保存する（ほかの行は残す。mergeDevVars）。
 * 既存のファイルを読めないときは、丸ごと上書きしないよう投げる。
 * mode 0o600 は新しく作るときだけ効く（Windows では効かないが害も無い）。
 */
export async function writeDevVars(values: Record<string, string>): Promise<void> {
  const merged = mergeDevVars(await readDevVarsText(), values)
  await writeFile(DEV_VARS_PATH, merged, { encoding: 'utf8', mode: 0o600 })
}
