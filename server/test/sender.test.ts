/// <reference types="@cloudflare/workers-types" />
/**
 * 送信 DO（server/src/sender.ts）の後片付け。
 *
 * 守っていること（2026-12-13 の監査 F136）:
 *   - 失効（404 / 410）した端末は、購読の主キー（id = endpoint の SHA-256）で、購読とその端末の
 *     リマインドを消す。修正前は索引の無い endpoint の列で検索し、表全体を走査していた
 *   - 削除の文は、通知オフの 2 経路と同じ deleteSubscriptionStatements を使う
 *   - 記録に失敗したら 500 と recorded: false を返す
 *   - push サービスの 5xx では購読を残す。targets が空・JSON でない要求は 400（同 F138）
 *   - 401 / 403（rejected）の扱いは F111 で見直すので、ここでは固定しない
 *
 * push の送信先は fetch を差し替えた偽物で、外へは出ない。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ReminderSender } from '../src/sender.js'
import type { Env } from '../src/index.js'
import { subscriptionId } from '../src/subscription.js'
import { base64UrlToBytes, bytesToBase64Url } from '../src/vapid.js'

const SENT = 'https://fcm.googleapis.com/fcm/send/alive'
const EXPIRED = 'https://web.push.apple.com/QGone'

let keys: { VAPID_PUBLIC_KEY: string; VAPID_PRIVATE_KEY: string; VAPID_SUBJECT: string }

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey
  const point = new Uint8Array(65)
  point[0] = 0x04
  point.set(base64UrlToBytes(jwk.x!), 1)
  point.set(base64UrlToBytes(jwk.y!), 33)
  keys = { VAPID_PUBLIC_KEY: bytesToBase64Url(point), VAPID_PRIVATE_KEY: jwk.d!, VAPID_SUBJECT: 'mailto:test@example.test' }
})

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

/** prepare した文と bind の値を記録する D1 の代役 */
function database(batch: () => Promise<unknown> = async () => []) {
  const statements: { sql: string; args: unknown[] }[] = []
  const DB = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => {
        const statement = { sql, args }
        statements.push(statement)
        return statement
      },
    }),
    batch: vi.fn(batch),
  }
  return { DB, statements }
}

function sender(DB: unknown) {
  return new ReminderSender({} as DurableObjectState, { DB, ...keys } as unknown as Env)
}

function request(targets: { id: string; endpoint: string }[]) {
  return new Request('https://sender/send', { method: 'POST', body: JSON.stringify({ targets }) })
}

function stubPushServices() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(null, { status: url === EXPIRED ? 410 : 201 })))
}

describe('ReminderSender の後片付け', () => {
  it('送れた行に sent_at を付け、失効した端末は購読の主キーで購読とリマインドを消す', async () => {
    stubPushServices()
    const { DB, statements } = database()
    const response = await sender(DB).fetch(request([
      { id: 'rem-sent', endpoint: SENT },
      { id: 'rem-expired', endpoint: EXPIRED },
    ]))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ sent: 1, expired: 1, failed: 0, rejected: 0, recorded: true })
    expect(DB.batch).toHaveBeenCalledOnce()
    // batch に渡した文が、記録した文そのもの
    expect((DB.batch.mock.calls[0] as unknown[])[0]).toEqual(statements)

    const expiredId = await subscriptionId(EXPIRED)
    expect(statements.map(s => s.sql)).toEqual([
      'UPDATE reminders SET sent_at = ? WHERE id IN (?)',
      'DELETE FROM reminders WHERE subscription_id = ?',
      'DELETE FROM subscriptions WHERE id = ?',
    ])
    expect(statements[0].args).toEqual([expect.any(Number), 'rem-sent'])
    expect(statements[1].args).toEqual([expiredId])
    expect(statements[2].args).toEqual([expiredId])
    // endpoint の列では検索しない（索引が無く、表全体を走査する）
    expect(statements.some(s => s.sql.includes('endpoint'))).toBe(false)
  })

  it('記録に失敗したら 500 と recorded: false を返す（次の分の再送を呼び出し側が失敗として扱える）', async () => {
    stubPushServices()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { DB } = database(async () => { throw new Error('D1 unavailable') })
    const response = await sender(DB).fetch(request([{ id: 'rem-expired', endpoint: EXPIRED }]))
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ expired: 1, recorded: false })
  })

  it('push サービスの 500 は失敗として数え、購読もリマインドも消さない（次の分に再送できる）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('busy', { status: 500 })))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { DB, statements } = database()
    const response = await sender(DB).fetch(request([{ id: 'rem-busy', endpoint: SENT }]))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ sent: 0, expired: 0, failed: 1, rejected: 0, recorded: true })
    expect(statements).toEqual([])
    expect(DB.batch).not.toHaveBeenCalled()
  })

  it.each([
    ['JSON でない本文', 'not json'],
    ['targets が空', JSON.stringify({ targets: [] })],
    ['targets が無い', JSON.stringify({})],
  ])('%s は 400 で、送らず記録もしない', async (_label, body) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { DB } = database()
    const response = await sender(DB).fetch(new Request('https://sender/send', { method: 'POST', body }))
    expect(response.status).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
    expect(DB.batch).not.toHaveBeenCalled()
  })
})
