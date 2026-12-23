/**
 * API に届く値の検証（server/src/subscription.ts）。
 *
 * 守っている反例（2026-08-17 のレビュー由来）:
 *   - 任意の HTTPS URL を購読先にできると、公開 API から第三者宛の POST を反復させられる
 *   - fragment 違いは別 ID・同一宛先になるため、同じ宛先への送信を増幅できる
 *   - dateKey が書式検査だけだと、未来日を無限に登録して D1 の日次書込枠を枯渇させられる
 */

import { describe, it, expect } from 'vitest'
import {
  isValidDateKey,
  isValidEndpoint,
  parseReminderRequest,
  parseSubscribeRequest,
  MAX_DEPARTURES_PER_ROUTE,
  deleteSubscriptionStatements,
} from '../src/subscription.js'
import { isAllowedPushHost, isIpLiteral } from '../src/pushProviders.js'
import { notifyAtEpochMs } from '../src/schedule.js'

const FCM = 'https://fcm.googleapis.com/fcm/send/abcdef123456'
const TODAY = '2026-08-17'

describe('isValidEndpoint', () => {
  it('既知の push サービスを受け入れる', () => {
    for (const url of [
      FCM,
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://web.push.apple.com/QAbc123',
      'https://par02p.notify.windows.com/w/?token=abc',
    ]) {
      expect(isValidEndpoint(url), url).toBe(true)
    }
  })

  it('許可していないホストを拒否する', () => {
    for (const url of [
      'https://example.com/push',
      'https://attacker.test/fcm/send/x',
      // 接尾辞の部分一致で通してはいけない
      'https://evil-fcm.googleapis.com.attacker.test/x',
      'https://notfcm.googleapis.com.example.org/x',
    ]) {
      expect(isValidEndpoint(url), url).toBe(false)
    }
  })

  // 修正前の攻撃: 接尾辞一致だったので、許可ドメイン配下の任意のサブドメインと旧 GCM を送信先にできた
  it('許可ホストのサブドメインと旧 GCM（android.googleapis.com）を拒否する', () => {
    for (const url of [
      'https://android.googleapis.com/gcm/send/xyz',
      'https://x.fcm.googleapis.com/fcm/send/x',
      'https://x.web.push.apple.com/QAbc',
      'https://push.services.mozilla.com/wpush/v2/abc',
      'https://other.push.services.mozilla.com/wpush/v2/abc',
      'https://x.updates.push.services.mozilla.com/wpush/v2/abc',
      'https://a.b.notify.windows.com/w/?token=abc',
      'https://notify.windows.com/w/?token=abc',
    ]) {
      expect(isValidEndpoint(url), url).toBe(false)
    }
  })

  it('https 以外を拒否する', () => {
    expect(isValidEndpoint('http://fcm.googleapis.com/fcm/send/x')).toBe(false)
    expect(isValidEndpoint('ftp://fcm.googleapis.com/x')).toBe(false)
  })

  it('資格情報つきの URL を拒否する', () => {
    expect(isValidEndpoint('https://user:pass@fcm.googleapis.com/fcm/send/x')).toBe(false)
    expect(isValidEndpoint('https://user@fcm.googleapis.com/fcm/send/x')).toBe(false)
  })

  it('fragment つきの URL を拒否する（同一宛先への増幅を防ぐ）', () => {
    expect(isValidEndpoint(`${FCM}#a`)).toBe(false)
    expect(isValidEndpoint(`${FCM}#b`)).toBe(false)
    expect(isValidEndpoint(`${FCM}#`)).toBe(false)
  })

  it('同じ Request URL になる別表記を拒否する（購読 ID の増幅を防ぐ）', () => {
    for (const endpoint of [
      ` ${FCM}`, `${FCM} `, FCM.replace('https:', 'HTTPS:'),
      FCM.replace('fcm.googleapis.com', 'FCM.GOOGLEAPIS.COM'),
      FCM.replace('fcm.googleapis.com', 'fcm.googleapis.com:443'),
    ]) {
      expect(new Request(endpoint).url).toBe(FCM)
      expect(isValidEndpoint(endpoint), endpoint).toBe(false)
    }
  })

  it('許可ホストでも非標準ポートには送信させない', () => {
    expect(isValidEndpoint(FCM.replace('fcm.googleapis.com', 'fcm.googleapis.com:8443'))).toBe(false)
  })

  it('IP リテラルを拒否する', () => {
    expect(isValidEndpoint('https://127.0.0.1/push')).toBe(false)
    expect(isValidEndpoint('https://[::1]/push')).toBe(false)
    expect(isIpLiteral('10.0.0.1')).toBe(true)
    expect(isIpLiteral('[fd00::1]')).toBe(true)
    expect(isIpLiteral('fcm.googleapis.com')).toBe(false)
  })

  it('空・非文字列・長すぎる URL を拒否する', () => {
    expect(isValidEndpoint('')).toBe(false)
    expect(isValidEndpoint(null)).toBe(false)
    expect(isValidEndpoint(123)).toBe(false)
    expect(isValidEndpoint(`${FCM}${'x'.repeat(2048)}`)).toBe(false)
  })

  it('ホスト判定は完全一致（WNS だけは 1 ラベル）で行う', () => {
    for (const host of ['fcm.googleapis.com', 'web.push.apple.com', 'updates.push.services.mozilla.com',
      'par02p.notify.windows.com', 'wns2-by3p.notify.windows.com', `${'a'.repeat(63)}.notify.windows.com`,
      'FCM.GOOGLEAPIS.COM']) {
      expect(isAllowedPushHost(host), host).toBe(true)
    }
    for (const host of ['xfcm.googleapis.com', 'x.fcm.googleapis.com', 'android.googleapis.com',
      'push.services.mozilla.com', 'a.b.notify.windows.com', 'notify.windows.com', '.notify.windows.com',
      'a_b.notify.windows.com', `${'a'.repeat(64)}.notify.windows.com`, 'par02p.notify.windows.com.attacker.test',
      'fcm.googleapis.com.', '']) {
      expect(isAllowedPushHost(host), host).toBe(false)
    }
  })
})

describe('isValidDateKey', () => {
  it('実在する日付だけを受け入れる', () => {
    expect(isValidDateKey('2026-08-17')).toBe(true)
    expect(isValidDateKey('2028-02-29')).toBe(true) // 閏年
  })

  it('実在しない日付を拒否する', () => {
    expect(isValidDateKey('2026-02-30')).toBe(false)
    expect(isValidDateKey('2026-13-01')).toBe(false)
    expect(isValidDateKey('2026-00-10')).toBe(false)
    expect(isValidDateKey('2027-02-29')).toBe(false)
  })

  it('書式が違うものを拒否する', () => {
    expect(isValidDateKey('2026-8-17')).toBe(false)
    expect(isValidDateKey('20260817')).toBe(false)
    expect(isValidDateKey(20260817)).toBe(false)
  })
})

describe('parseSubscribeRequest', () => {
  it('正しい形を受け入れる', () => {
    const result = parseSubscribeRequest({ endpoint: FCM, p256dh: 'k', auth: 'a' })
    expect(result.ok).toBe(true)
  })

  it('endpoint が許可外なら拒否する', () => {
    const result = parseSubscribeRequest({ endpoint: 'https://example.com/x', p256dh: 'k', auth: 'a' })
    // 端末の画面にそのまま出る文なので、内部の用語（endpoint）を出さない
    expect(result).toEqual({ ok: false, error: 'お使いのブラウザの通知サービスには対応していません' })
  })

  it.each(['p256dh', 'auth'] as const)('%s は 1〜256 文字の文字列だけを受け入れる', key => {
    const valid = { endpoint: FCM, p256dh: 'k', auth: 'a' }
    expect(parseSubscribeRequest({ ...valid, [key]: 'x'.repeat(256) }).ok).toBe(true)
    for (const value of ['x'.repeat(257), '', 1]) {
      expect(parseSubscribeRequest({ ...valid, [key]: value })).toEqual({ ok: false, error: `${key} が不正です` })
    }
  })
})

describe('parseReminderRequest', () => {
  const base = {
    endpoint: FCM,
    dateKey: TODAY,
    route: 'station_to_campus',
    departures: ['08:10'],
    leadMinutes: 10,
  }

  it('当日ぶんを受け入れる', () => {
    const result = parseReminderRequest(base, TODAY)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.departures).toEqual(['08:10'])
  })

  it('当日以外を拒否する（未来日での書込枠の枯渇を防ぐ）', () => {
    for (const dateKey of ['2026-08-18', '2026-12-31', '2026-08-16', '2030-01-01']) {
      const result = parseReminderRequest({ ...base, dateKey }, TODAY)
      expect(result.ok, dateKey).toBe(false)
    }
  })

  it('実在しない日付を拒否する', () => {
    const result = parseReminderRequest({ ...base, dateKey: '2026-02-30' }, TODAY)
    expect(result).toEqual({ ok: false, error: 'dateKey は実在する "YYYY-MM-DD" でなければなりません' })
  })

  // 修正前の文言は「1 日に指定できる便は 12 件まで」で、実際の上限（1 ルート＝1 回の保存につき 12 便）と合わなかった
  it('1 つの方向（1 回の保存）で指定できる便数の上限を守り、上限を文言で示す', () => {
    const departures = (count: number) =>
      Array.from({ length: count }, (_, i) => `${String(6 + i).padStart(2, '0')}:00`)
    expect(MAX_DEPARTURES_PER_ROUTE).toBe(12)
    expect(parseReminderRequest({ ...base, departures: departures(MAX_DEPARTURES_PER_ROUTE) }, TODAY).ok).toBe(true)
    const result = parseReminderRequest({ ...base, departures: departures(MAX_DEPARTURES_PER_ROUTE + 1) }, TODAY)
    expect(result).toEqual({
      ok: false,
      error: '1 つの方向で通知を設定できる便は 12 件までです。いくつか外してから保存してください',
    })
  })

  it('不正な route / leadMinutes / departures を拒否する', () => {
    expect(parseReminderRequest({ ...base, route: 'somewhere' }, TODAY).ok).toBe(false)
    expect(parseReminderRequest({ ...base, leadMinutes: 7 }, TODAY).ok).toBe(false)
    expect(parseReminderRequest({ ...base, departures: ['8:10'] }, TODAY).ok).toBe(false)
    expect(parseReminderRequest({ ...base, departures: 'x' }, TODAY).ok).toBe(false)
  })

  it('leadMinutes は数値に変換してから許可値と比べ、数値で返す', () => {
    const result = parseReminderRequest({ ...base, leadMinutes: '15' }, TODAY)
    expect(result.ok && result.value.leadMinutes).toBe(15)
    expect(parseReminderRequest({ ...base, leadMinutes: '15分' }, TODAY)).toEqual({ ok: false, error: 'leadMinutes が不正です' })
  })

  it('重複した便は畳む', () => {
    const result = parseReminderRequest({ ...base, departures: ['08:10', '08:10'] }, TODAY)
    expect(result.ok && result.value.departures).toEqual(['08:10'])
  })
})

describe('deleteSubscriptionStatements', () => {
  it('購読の主キーで、その端末のリマインドと購読を消す 2 文を作る', () => {
    const made: { sql: string; args: unknown[] }[] = []
    const db = { prepare: (sql: string) => ({ bind: (...args: unknown[]) => { const s = { sql, args }; made.push(s); return s } }) }
    expect(deleteSubscriptionStatements(db, 'sub-id')).toEqual([
      { sql: 'DELETE FROM reminders WHERE subscription_id = ?', args: ['sub-id'] },
      { sql: 'DELETE FROM subscriptions WHERE id = ?', args: ['sub-id'] },
    ])
    expect(made).toHaveLength(2)
  })
})

describe('notifyAtEpochMs', () => {
  it('JST の発車時刻からリード分を引いた epoch ミリ秒を返す', () => {
    // 2026-08-17 08:10 JST の 10 分前 = 08:00 JST = 2026-08-16T23:00:00Z
    expect(notifyAtEpochMs('2026-08-17', '08:10', 10)).toBe(Date.parse('2026-08-16T23:00:00Z'))
    // 05:00 JST の 20 分前 = 04:40 JST（前日へは跨がない）
    expect(notifyAtEpochMs('2026-08-17', '05:00', 20)).toBe(Date.parse('2026-08-16T19:40:00Z'))
  })

  it('不正な入力では null', () => {
    expect(notifyAtEpochMs('2026-08-17', '8:10', 10)).toBeNull()
    expect(notifyAtEpochMs('20260817', '08:10', 10)).toBeNull()
  })
})
