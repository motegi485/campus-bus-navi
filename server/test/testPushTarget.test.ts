/**
 * テスト送信ツールの購読情報の解釈と送信先の表示（server/tools/testPushTarget.ts）。
 *
 * send-test-push.ts 本体は鍵（.dev.vars）を読んで送信するので、ここでは呼ばない。
 *
 * 守っていること（2026-12-13 の監査 F199）:
 *   - BOM・前後の空白・両端で対になった引用符は落とし、片側だけの引用符は残す（JSON として読めず止まる）。
 *     BOM（U+FEFF）は String.prototype.trim() でも落ちるので、BOM の場合のテストを守っているのは trim のほう
 *   - JSON でない入力・endpoint の無い入力は、案内を出してから投げる
 *   - 送信先はホストの完全一致（WNS だけ 1 ラベルの一致）で言い当てる。部分一致にすると、似た名前の別ホストが既知の種類になる
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describeTarget, parseEndpoint } from '../tools/testPushTarget.js'

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc'
const JSON_TEXT = JSON.stringify({ endpoint: ENDPOINT, keys: { p256dh: 'k', auth: 'a' } })

describe('parseEndpoint', () => {
  /** console.error に渡された値（案内の文） */
  let errors: { mock: { calls: unknown[][] } }
  beforeEach(() => { errors = vi.spyOn(console, 'error').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })

  it.each([
    ['そのまま', JSON_TEXT],
    ['BOM と前後の空白', `﻿  ${JSON_TEXT}\r\n`],
    ['両端の一重引用符', `'${JSON_TEXT}'`],
    ['両端の二重引用符と空白', `  "${JSON_TEXT}"  `],
  ])('%s: endpoint を取り出し、案内は出さない', (_label, text) => {
    expect(parseEndpoint(text, '貼り付け')).toBe(ENDPOINT)
    expect(errors).not.toHaveBeenCalled()
  })

  it.each([
    ['片側だけの引用符', `'${JSON_TEXT}`],
    ['種類の違う引用符', `'${JSON_TEXT}"`],
    ['JSON でない（コマンドを貼った）', 'JSON.stringify(sub.toJSON())'],
    ['壊れた JSON', '{"endpoint":'],
    ['endpoint が無い', '{"keys":{}}'],
    ['endpoint が空', '{"endpoint":""}'],
    ['endpoint が文字列でない', '{"endpoint":1}'],
  ])('%s: 案内を出してから投げる', (_label, text) => {
    expect(() => parseEndpoint(text, 'sub.json')).toThrow('購読情報を読めませんでした')
    const printed = errors.mock.calls.map(args => String(args[0])).join('\n')
    expect(printed).toContain('購読情報を読めませんでした（sub.json）')
    expect(printed).toContain('pushManager.getSubscription()')
  })

  it('JSON でないときは、受け取った先頭を見せる', () => {
    expect(() => parseEndpoint('npm run send-test', '貼り付け')).toThrow()
    expect(String(errors.mock.calls[0][0])).toContain('受け取った先頭: "npm run send-test"')
  })
})

describe('describeTarget', () => {
  it.each([
    ['web.push.apple.com', 'Safari（iPhone / iPad / Mac）'],
    ['fcm.googleapis.com', 'Chrome 系（PC / Android）'],
    ['updates.push.services.mozilla.com', 'Firefox'],
    ['wns2-par02p.notify.windows.com', 'Edge（Windows / WNS）'],
  ])('%s → %s', (host, expected) => {
    expect(describeTarget(host)).toBe(expected)
  })

  it.each([
    // 部分一致や接尾辞だけでは既知の種類にしない
    'evil-web.push.apple.com',
    'fcm.googleapis.com.example.test',
    'notify.windows.com',
    'a.b.notify.windows.com',
    'example.test',
  ])('%s は「不明な push サービス」', host => {
    expect(describeTarget(host)).toBe('不明な push サービス')
  })
})
