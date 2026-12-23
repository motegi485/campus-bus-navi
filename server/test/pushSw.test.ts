/**
 * `public/push-sw.js` の便同定ロジックの回帰テスト。
 *
 * push-sw.js は「ビルドを通らない素の JS」としてそのまま配信されるため import できない。
 * ここではソースをテキストで読み、`self` / `indexedDB` / `caches` / `fetch` / `Date` を
 * 差し替えて評価し、内部関数を取り出して検証する。
 *
 * 【なぜ server/test に置くのか】
 * リポジトリ直下にはテストランナーが無い（package.json にテストスクリプトが無い）。
 * push の同定はサーバの送信判定（schedule.ts）と対になる関心事なので、
 * 通知まわりのテストが 1 か所にまとまるこちらへ置く。
 *
 * 守っている反例（2026-08-17 のレビュー由来）:
 *   - 松永発 08:10 を 10 分前で予約 → 08:00 の push で「大学発 08:20」を出さない
 *   - 同じ便を 20 分前で予約 → 07:50 の push で「松永発 08:00」を出さない
 */

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = new URL('../../', import.meta.url)
const PUSH_SW_PATH = fileURLToPath(new URL('public/push-sw.js', REPO_ROOT))

/** ID の語（vacation・closed・special）でダイヤの種別が決まるので、ID は実在の形にする */
const TIMETABLE_ID = 'timetable_vacation_summer_weekday'
/**
 * テストが使う便だけを持つ時刻表（本番の public/data は Bot が書き換えるので読まない）。
 * 松永発 08:00 は「20 分前予約の 07:50 の push で名指ししない」反例に、08:12 が無いことは
 * 「実在しない便を名指ししない」に使う。
 */
const TIMETABLE = {
  routes: {
    station_to_campus: {
      origin: '松永発',
      destination: '大学行き',
      bus_stop_name: '松永 バス乗り場',
      schedule: ['08:00', '08:10', '15:00', '16:00'].map(departure => ({ departure, note: '' })),
    },
    campus_to_station: {
      origin: '大学発',
      destination: '松永行き',
      bus_stop_name: '大学 バス乗り場',
      schedule: [{ departure: '08:20', note: '' }],
    },
  },
}

/** push-sw.js が読む予約の写し（src/utils/pushMirror.ts が書く形） */
interface Mirror {
  dateKey: string
  updatedAt: number
  reminders: { route: string; departure: string; leadMinutes: number }[]
}

interface Notification {
  title: string
  body: string
  tag: string
}

interface PushSwModule {
  selectReservations: (
    mirror: Mirror | null,
    todayKey: string,
    nowMinutes: number
  ) => { route: string; departure: string; minutes: number }[]
  buildNotifications: () => Promise<Notification[]>
}

/** ローカル getter は指定地域の実際の DST を使う。実行プロセスの TZ は変更しない。 */
function fixedDateClass(isoWithOffset: string, timeZone?: string): DateConstructor {
  const fixed = new Date(isoWithOffset).getTime()
  const formatter = timeZone ? new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }) : null
  class FixedDate extends Date {
    constructor(...args: unknown[]) {
      // 引数ありの呼び出し（new Date(ms) など）は本物の挙動をそのまま使う
      if (args.length === 0) super(fixed)
      else super(...(args as [number]))
    }
    static override now(): number {
      return fixed
    }
    private localDate(): Date {
      const parts = Object.fromEntries(formatter!.formatToParts(this).map(part => [part.type, part.value]))
      return new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second))
    }
    override getTimezoneOffset(): number {
      return formatter ? (this.getTime() - this.localDate().getTime()) / 60000 : super.getTimezoneOffset()
    }
    override getFullYear(): number { return formatter ? this.localDate().getUTCFullYear() : super.getFullYear() }
    override getMonth(): number { return formatter ? this.localDate().getUTCMonth() : super.getMonth() }
    override getDate(): number { return formatter ? this.localDate().getUTCDate() : super.getDate() }
    override getDay(): number { return formatter ? this.localDate().getUTCDay() : super.getDay() }
    override getHours(): number { return formatter ? this.localDate().getUTCHours() : super.getHours() }
    override getMinutes(): number { return formatter ? this.localDate().getUTCMinutes() : super.getMinutes() }
  }
  return FixedDate as unknown as DateConstructor
}

/** open → onsuccess → get → onsuccess を最小限だけ再現する。null なら「読めない」を表す */
function fakeIndexedDb(mirror: Mirror | null) {
  return {
    open() {
      const request: Record<string, unknown> = {
        result: {
          close: () => undefined,
          objectStoreNames: { contains: () => mirror !== null },
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const get: Record<string, unknown> = { result: mirror }
                void Promise.resolve().then(() => (get.onsuccess as () => void)?.())
                return get
              },
            }),
          }),
        },
      }
      void Promise.resolve().then(() => (request.onsuccess as () => void)?.())
      return request
    },
  }
}

const SOURCE = readFileSync(PUSH_SW_PATH, 'utf-8')

/**
 * push-sw.js を評価して内部関数を取り出す。
 * 引数で渡した名前はローカル束縛になり、ソース中の同名グローバル参照を上書きする。
 */
function loadPushSw(options: {
  mirror: Mirror | null
  now: string
  timetableId?: string | null
  timeZone?: string
  calendarRules?: { default_rules: Record<string, string>; overrides?: Record<string, string> }
  /** 時刻表 JSON を取得できない状況（ネットワークもキャッシュも空）を作る */
  timetableMissing?: boolean
  /** 時刻表 JSON の取得の失敗の仕方（timetableMissing より細かく作る）。hang は中断されるまで応答しない */
  timetableFetch?: 'network-error' | 'http-500' | 'hang'
  /** timetable-data キャッシュに時刻表 JSON がある */
  timetableCached?: boolean
  /** caches.open に渡ったキャッシュ名を記録する */
  openedCaches?: string[]
  /** AbortSignal.timeout に渡ったミリ秒を記録する */
  timeouts?: number[]
}): PushSwModule {
  const timetableId = options.timetableId === undefined ? TIMETABLE_ID : options.timetableId

  const fetchStub = (path: string, init?: { signal?: AbortSignal }) => {
    if (path.startsWith('/data/calendar_rules.json')) {
      const rules = options.calendarRules ?? (timetableId === null ? { default_rules: {} } : { overrides: {}, default_rules: {
        '0': timetableId, '1': timetableId, '2': timetableId, '3': timetableId,
        '4': timetableId, '5': timetableId, '6': timetableId,
      } })
      return Promise.resolve({ ok: true, json: () => Promise.resolve(rules) })
    }
    if (options.timetableMissing || options.timetableFetch === 'network-error') return Promise.reject(new Error('offline'))
    if (options.timetableFetch === 'http-500') {
      return Promise.resolve({ ok: false, status: 500, json: () => Promise.reject(new Error('本文を読んではいけない')) })
    }
    if (options.timetableFetch === 'hang') {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('timeout')))
      })
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(TIMETABLE) })
  }

  // 上限の時間を実際には待たず、すぐ中断する
  const abortSignalStub = {
    timeout: (ms: number) => {
      options.timeouts?.push(ms)
      return AbortSignal.timeout(0)
    },
  }

  const cachesStub = {
    open: (name: string) => {
      options.openedCaches?.push(name)
      return Promise.resolve({
        match: (path: string) =>
          Promise.resolve(
            options.timetableCached && path === `/data/timetables/${timetableId}.json`
              ? { json: () => Promise.resolve(TIMETABLE) }
              : undefined,
          ),
      })
    },
  }
  const selfStub = { addEventListener: () => undefined, registration: {}, clients: {} }

  const factory = new Function(
    'self',
    'indexedDB',
    'caches',
    'fetch',
    'Date',
    'AbortSignal',
    `${SOURCE}\n;return { selectReservations: selectReservations, buildNotifications: buildNotifications };`
  )
  return factory(
    selfStub,
    fakeIndexedDb(options.mirror),
    cachesStub,
    fetchStub,
    fixedDateClass(options.now, options.timeZone),
    abortSignalStub
  ) as PushSwModule
}

function mirror(reminders: Mirror['reminders'], dateKey = '2026-08-17'): Mirror {
  return { dateKey, updatedAt: 0, reminders }
}

const FALLBACK_TITLE = 'まもなく発車です'

describe.each(['America/New_York', 'Asia/Tokyo', 'UTC'])('端末 TZ=%s の JST 便同定', timeZone => {
  it.each([
    // NY のローカル加算が DST 開始を跨ぐと、旧実装は 15:59 JST を 16:59 と解釈した。
    ['2026-03-08T06:59:00Z', '2026-03-08', '16:00', '0'],
    // DST 終了を跨ぐ加算では逆に 1 時間早くなっていた。
    ['2026-11-01T05:59:00Z', '2026-11-01', '15:00', '0'],
    // UTC と JST で日付・曜日が異なる通常日も、JST の月曜ルールを使う。
    ['2026-08-16T23:00:00Z', '2026-08-17', '08:10', '1'],
  ])('%s でも JST の日付・曜日・残り時間を使う', async (now, dateKey, departure, weekday) => {
    const sw = loadPushSw({
      now, timeZone,
      mirror: mirror([{ route: 'station_to_campus', departure, leadMinutes: 10 }], dateKey),
      calendarRules: { default_rules: { [weekday]: TIMETABLE_ID } },
    })
    const list = await sw.buildNotifications()
    expect(list).toHaveLength(1)
    const remaining = now.endsWith('23:00:00Z') ? 10 : 1
    expect(list[0].title).toBe(`${departure} 発  あと ${remaining} 分`)
    expect(list[0].tag).toBe(`departure-reminder-station_to_campus-${departure}`)
  })
})

describe('selectReservations', () => {
  const one = mirror([{ route: 'station_to_campus', departure: '08:10', leadMinutes: 10 }])

  it('通知の窓に入る予約を返す', () => {
    const sw = loadPushSw({ mirror: null, now: '2026-08-17T08:00:00+09:00' })
    expect(sw.selectReservations(one, '2026-08-17', 8 * 60)).toEqual([
      { route: 'station_to_campus', departure: '08:10', minutes: 490 },
    ])
  })

  it('窓より前の時刻では返さない', () => {
    const sw = loadPushSw({ mirror: null, now: '2026-08-17T08:00:00+09:00' })
    // 08:10 − 10 分 − 早側の余裕 1 分 = 07:59 が下端
    expect(sw.selectReservations(one, '2026-08-17', 7 * 60 + 58)).toEqual([])
  })

  it('窓より後の時刻では返さない', () => {
    const sw = loadPushSw({ mirror: null, now: '2026-08-17T08:00:00+09:00' })
    // 08:10 + 遅側の余裕 3 分 = 08:13 が上端
    expect(sw.selectReservations(one, '2026-08-17', 8 * 60 + 14)).toEqual([])
  })

  it('窓の両端（07:59 と 08:13）ちょうどは含む', () => {
    const sw = loadPushSw({ mirror: null, now: '2026-08-17T08:00:00+09:00' })
    for (const nowMinutes of [7 * 60 + 59, 8 * 60 + 13]) {
      expect(sw.selectReservations(one, '2026-08-17', nowMinutes), String(nowMinutes)).toEqual([
        { route: 'station_to_campus', departure: '08:10', minutes: 490 },
      ])
    }
  })

  it('対象日が違う写しは採用しない', () => {
    const sw = loadPushSw({ mirror: null, now: '2026-08-17T08:00:00+09:00' })
    expect(sw.selectReservations(mirror(one.reminders, '2026-08-16'), '2026-08-17', 8 * 60)).toEqual([])
  })

  it('写しが無いときは空', () => {
    const sw = loadPushSw({ mirror: null, now: '2026-08-17T08:00:00+09:00' })
    expect(sw.selectReservations(null, '2026-08-17', 8 * 60)).toEqual([])
  })

  it('不正な route / departure / leadMinutes は落とす', () => {
    const sw = loadPushSw({ mirror: null, now: '2026-08-17T08:00:00+09:00' })
    const broken = mirror([
      { route: 'unknown_route', departure: '08:10', leadMinutes: 10 },
      { route: 'station_to_campus', departure: '8:10', leadMinutes: 10 },
      { route: 'station_to_campus', departure: '08:10', leadMinutes: 7 },
    ])
    expect(sw.selectReservations(broken, '2026-08-17', 8 * 60)).toEqual([])
  })

  it('複数が該当したら発車の早い順で返す', () => {
    const sw = loadPushSw({ mirror: null, now: '2026-08-17T08:00:00+09:00' })
    const many = mirror([
      { route: 'campus_to_station', departure: '08:20', leadMinutes: 20 },
      { route: 'station_to_campus', departure: '08:10', leadMinutes: 10 },
    ])
    expect(sw.selectReservations(many, '2026-08-17', 8 * 60).map(r => r.departure)).toEqual(['08:10', '08:20'])
  })
})

describe('buildNotifications（レビューの反例）', () => {
  it('松永発 08:10 の 10 分前予約で、08:00 の push が大学発 08:20 を出さない', async () => {
    const sw = loadPushSw({
      mirror: mirror([{ route: 'station_to_campus', departure: '08:10', leadMinutes: 10 }]),
      now: '2026-08-17T08:00:00+09:00',
    })
    const list = await sw.buildNotifications()
    expect(list).toHaveLength(1)
    expect(list[0].title).toBe('08:10 発  あと 10 分')
    expect(list[0].body).toContain('松永発')
    expect(list[0].body).toContain('大学行き')
    expect(list[0].tag).toBe('departure-reminder-station_to_campus-08:10')
  })

  it('松永発 08:10 の 20 分前予約で、07:50 の push が松永発 08:00 を出さない', async () => {
    const sw = loadPushSw({
      mirror: mirror([{ route: 'station_to_campus', departure: '08:10', leadMinutes: 20 }]),
      now: '2026-08-17T07:50:00+09:00',
    })
    const list = await sw.buildNotifications()
    expect(list).toHaveLength(1)
    expect(list[0].title).toBe('08:10 発  あと 20 分')
  })

  it('写しが無ければ便を断定しない', async () => {
    const sw = loadPushSw({ mirror: null, now: '2026-08-17T08:00:00+09:00' })
    const list = await sw.buildNotifications()
    expect(list).toHaveLength(1)
    expect(list[0].title).toBe(FALLBACK_TITLE)
  })

  it('当日のダイヤにその便が実在しなければ断定しない', async () => {
    const sw = loadPushSw({
      // 08:12 発はどちらのルートにも存在しない
      mirror: mirror([{ route: 'station_to_campus', departure: '08:12', leadMinutes: 10 }]),
      now: '2026-08-17T08:02:00+09:00',
    })
    const list = await sw.buildNotifications()
    expect(list[0].title).toBe(FALLBACK_TITLE)
  })

  it('運休日・特別ダイヤでは断定しない', async () => {
    for (const id of ['timetable_closed', 'timetable_special']) {
      const sw = loadPushSw({
        mirror: mirror([{ route: 'station_to_campus', departure: '08:10', leadMinutes: 10 }]),
        now: '2026-08-17T08:00:00+09:00',
        timetableId: id,
      })
      const list = await sw.buildNotifications()
      expect(list[0].title).toBe(FALLBACK_TITLE)
    }
  })

  it('時刻表を取得できなければ断定しない', async () => {
    const sw = loadPushSw({
      mirror: mirror([{ route: 'station_to_campus', departure: '08:10', leadMinutes: 10 }]),
      now: '2026-08-17T08:00:00+09:00',
      timetableMissing: true,
    })
    const list = await sw.buildNotifications()
    expect(list[0].title).toBe(FALLBACK_TITLE)
  })

  it.each(['network-error', 'http-500', 'hang'] as const)(
    '時刻表の取得が失敗（%s）しても、timetable-data キャッシュにあればそれで便を名指しする',
    async timetableFetch => {
      const openedCaches: string[] = []
      const timeouts: number[] = []
      const sw = loadPushSw({
        mirror: mirror([{ route: 'station_to_campus', departure: '08:10', leadMinutes: 10 }]),
        now: '2026-08-17T08:00:00+09:00',
        timetableFetch,
        timetableCached: true,
        openedCaches,
        timeouts,
      })
      const list = await sw.buildNotifications()
      expect(list.map(n => n.title)).toEqual(['08:10 発  あと 10 分'])
      expect(openedCaches).toEqual(['timetable-data'])
      // カレンダーと時刻表の 2 件とも、3 秒の上限を付けて取る
      expect(timeouts).toEqual([3000, 3000])
    },
  )

  it('両ルートが同時に該当したら、それぞれ別のタグで出す', async () => {
    const sw = loadPushSw({
      mirror: mirror([
        { route: 'station_to_campus', departure: '08:10', leadMinutes: 10 },
        { route: 'campus_to_station', departure: '08:20', leadMinutes: 20 },
      ]),
      now: '2026-08-17T08:00:00+09:00',
    })
    const list = await sw.buildNotifications()
    expect(list.map(n => n.tag)).toEqual([
      'departure-reminder-station_to_campus-08:10',
      'departure-reminder-campus_to_station-08:20',
    ])
  })

  it.each([
    ['08:09', '08:10 発  あと 1 分'],
    ['08:10', '08:10 発  まもなく発車です'],
    ['08:11', '08:10 発  発車時刻を過ぎています'],
  ])('08:10 の便を %s に受けたら「%s」と出す', async (time, title) => {
    const sw = loadPushSw({
      mirror: mirror([{ route: 'station_to_campus', departure: '08:10', leadMinutes: 10 }]),
      now: `2026-08-17T${time}:00+09:00`,
    })
    const list = await sw.buildNotifications()
    expect(list.map(n => n.title)).toEqual([title])
  })
})
