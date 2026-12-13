/**
 * server/.dev.vars の文字列の処理（server/tools/devVars.ts）。
 *
 * 実物の .dev.vars（秘密情報）には触れない。readDevVars・writeDevVars は呼ばず、
 * ファイルに触れない純粋な関数だけを文字列で確かめる。
 *
 * 守っていること（2026-12-13 の監査 F197・F199）:
 *   - 修正前の keygen は .dev.vars 全体を固定の 3 行 + 3 つの値で書き直し、ほかの行とコメントを黙って消した
 *   - 修正前の解析は、片側だけの引用符や種類違いの引用符も剥がした
 *   - 修正前の keygen は公開鍵があるだけで「保存済み」とし、欠けた .dev.vars から抜け出せなかった
 */
import { describe, expect, it } from 'vitest'
import { VAPID_KEY_NAMES, mergeDevVars, missingVapidKeys, parseDevVars } from '../tools/devVars.js'

describe('parseDevVars', () => {
  it('空行・コメント・= の無い行を飛ばし、キーと値の前後の空白を落とす', () => {
    expect(parseDevVars('\n# memo\nNOEQ\n=novalue\n  A = 1  \nB=2\n')).toEqual({ A: '1', B: '2' })
  })

  it('BOM と CRLF を扱う', () => {
    expect(parseDevVars('﻿A=1\r\nB=2\r\n')).toEqual({ A: '1', B: '2' })
  })

  it('引用符は同じ種類で両端が対のときだけ剥がす', () => {
    expect(parseDevVars([
      'DOUBLE="x"', "SINGLE='y'", 'LEFT="z', "RIGHT=w'", 'MIXED="v\'', 'EMPTY=""', 'INNER=a"b"c',
    ].join('\n'))).toEqual({
      DOUBLE: 'x', SINGLE: 'y', LEFT: '"z', RIGHT: "w'", MIXED: '"v\'', EMPTY: '', INNER: 'a"b"c',
    })
  })

  it('値の中の = は値の一部、同じキーは後の行を使う', () => {
    expect(parseDevVars('URL=https://x.test/?a=b\nURL=https://y.test/\n')).toEqual({ URL: 'https://y.test/' })
  })
})

describe('mergeDevVars', () => {
  const values = { VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv', VAPID_SUBJECT: 'https://app.example.test/' }

  it('空からは見出しのコメントと 3 つの値を作る', () => {
    const text = mergeDevVars('', values)
    expect(text.startsWith('# ')).toBe(true)
    expect(text.endsWith('VAPID_SUBJECT=https://app.example.test/\n')).toBe(true)
    expect(parseDevVars(text)).toEqual(values)
  })

  it('既存のキーの行だけを置き換え、ほかの行・コメント・空行・並びを残す', () => {
    const existing = [
      '# 自分のメモ',
      'OTHER_SECRET=keep-me',
      '',
      'VAPID_PUBLIC_KEY = old-pub',
      '# VAPID_PRIVATE_KEY=commented-out',
      'VAPID_PUBLIC_KEY_OLD=old-backup',
      '',
    ].join('\n')
    expect(mergeDevVars(existing, values)).toBe([
      '# 自分のメモ',
      'OTHER_SECRET=keep-me',
      '',
      'VAPID_PUBLIC_KEY=pub',
      '# VAPID_PRIVATE_KEY=commented-out',
      'VAPID_PUBLIC_KEY_OLD=old-backup',
      'VAPID_PRIVATE_KEY=priv',
      'VAPID_SUBJECT=https://app.example.test/',
      '',
    ].join('\n'))
  })

  it('同じキーが複数あれば、そのすべてを置き換える（後の行が古い値のまま勝たない）', () => {
    const merged = mergeDevVars('VAPID_SUBJECT=a\nVAPID_SUBJECT=b\n', { VAPID_SUBJECT: 'c' })
    expect(merged).toBe('VAPID_SUBJECT=c\nVAPID_SUBJECT=c\n')
  })

  it('BOM と CRLF を保ち、末尾の改行が無いファイルにも改行を付ける', () => {
    expect(mergeDevVars('﻿A=1\r\nVAPID_SUBJECT=x', { VAPID_SUBJECT: 'y' })).toBe('﻿A=1\r\nVAPID_SUBJECT=y\r\n')
  })

  it('値の $ を置換の記号として解釈しない', () => {
    expect(mergeDevVars('K=old\n', { K: "a$&b$1c$'" })).toBe("K=a$&b$1c$'\n")
  })
})

describe('missingVapidKeys', () => {
  it('3 つの値のうち、無いもの・空のものを返す', () => {
    expect(VAPID_KEY_NAMES).toEqual(['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'])
    expect(missingVapidKeys({ VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 'k', VAPID_SUBJECT: 's' })).toEqual([])
    // 修正前の keygen が「保存済み」としていた形（公開鍵だけがある）
    expect(missingVapidKeys({ VAPID_PUBLIC_KEY: 'p', VAPID_SUBJECT: '' })).toEqual(['VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'])
    expect(missingVapidKeys({ OTHER: 'x' })).toEqual(VAPID_KEY_NAMES)
  })
})
