/**
 * scripts/validate-data.mjs の失敗分岐の検査。形の壊れた JSON・形の正しくない時刻表 ID・
 * 各フィールドの不正を「エラーの一覧」として、その分岐の文言で報告すること。
 *
 * 検証器は Bot の変更を main へ通す前の最後の関門なので、壊れた入力に対して
 * 例外で止まらず（終了コード 1 と一覧を出し）、原因が読める必要がある。
 * 検証器は自身の位置から public/data を決めるので、テストごとに一時ディレクトリへ
 * scripts/validate-data.mjs と public/data を複製し、1 か所だけ壊して実行する
 * （やり方は validate-data-news.test.ts と同じ）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { repoPath } from '../src/files.js'

let workDir = ''
let dataDir = ''

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'validate-data-shape-'))
  mkdirSync(path.join(workDir, 'scripts'))
  mkdirSync(path.join(workDir, 'public'))
  cpSync(repoPath('scripts', 'validate-data.mjs'), path.join(workDir, 'scripts', 'validate-data.mjs'))
  dataDir = path.join(workDir, 'public', 'data')
  cpSync(repoPath('public', 'data'), dataDir, { recursive: true })
})

afterEach(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true })
})

function run(): { code: number | null; output: string } {
  const r = spawnSync(process.execPath, [path.join(workDir, 'scripts', 'validate-data.mjs')], {
    cwd: workDir,
    encoding: 'utf-8',
  })
  return { code: r.status, output: `${r.stdout}${r.stderr}` }
}

function writeData(relativePath: string, value: unknown): void {
  writeFileSync(path.join(dataDir, relativePath), JSON.stringify(value, null, 2) + '\n')
}

function readData<T>(relativePath: string): T {
  return JSON.parse(readFileSync(path.join(dataDir, relativePath), 'utf-8')) as T
}

type CalendarRules = { default_rules: Record<string, string>; overrides: Record<string, string> }

/** 例外で止まった場合は Node のスタックトレースが出る。一覧として報告されたことを確かめる */
function expectReported(r: { code: number | null; output: string }, message: string): void {
  expect(r.output).toContain('データ検証に失敗しました')
  expect(r.output).toContain(message)
  expect(r.output).not.toContain('TypeError')
  expect(r.code).toBe(1)
}

describe('validate-data.mjs: 形の壊れた JSON', () => {
  it('現行のデータはそのまま通る', () => {
    const r = run()
    expect(r.output).toContain('静的データの検証に成功しました')
    expect(r.code).toBe(0)
  })

  it.each([
    ['null', null],
    ['配列', []],
    ['文字列', 'timetable_weekday'],
  ])('calendar_rules.json の最上位が %s', (_label, value) => {
    writeData('calendar_rules.json', value)
    expectReported(run(), 'calendar_rules.json: 最上位がオブジェクトではありません')
  })

  it.each([
    ['null', null],
    ['配列', []],
  ])('時刻表の最上位が %s', (_label, value) => {
    writeData('timetables/timetable_holiday.json', value)
    expectReported(run(), 'timetables/timetable_holiday.json: 最上位がオブジェクトではありません')
  })

  it('時刻表の routes の片方が null', () => {
    const data = readData<{ routes: Record<string, unknown> }>('timetables/timetable_holiday.json')
    data.routes.campus_to_station = null
    writeData('timetables/timetable_holiday.json', data)
    expectReported(run(), 'timetables/timetable_holiday.json: routes.campus_to_station が存在しません')
  })

  it('news.json の要素が null', () => {
    const news = readData<unknown[]>('news.json')
    news.push(null)
    writeData('news.json', news)
    expectReported(run(), `news.json: [${news.length - 1}] がオブジェクトではありません`)
  })
})

describe('validate-data.mjs: 必須の待機ファイル', () => {
  it.each(['timetable_special', 'timetable_closed'])(
    'どこからも参照されていなくても %s.json が無ければ失敗する',
    (id) => {
      // 参照があると「参照先が無い」の検査で落ちるので、overrides を空にしてから消す
      const rules = readData<CalendarRules>('calendar_rules.json')
      rules.overrides = {}
      writeData('calendar_rules.json', rules)
      rmSync(path.join(dataDir, 'timetables', `${id}.json`))
      const r = run()
      expectReported(r, `timetables/${id}.json: 必須の待機ファイルが存在しません`)
      expect(r.output).not.toContain('参照されている時刻表 ID')
    },
  )
})

describe('validate-data.mjs: 時刻表 ID の形', () => {
  it.each([
    ['親ディレクトリへの参照', '../news'],
    ['区切り文字', 'timetables/timetable_weekday'],
    ['クエリ文字', 'timetable_weekday?x=1'],
    ['大文字', 'Timetable_weekday'],
    ['timetable_ で始まらない', 'weekday'],
    ['65 文字を超える続き', `timetable_${'a'.repeat(65)}`],
    ['空文字', ''],
  ])('overrides の値が %s', (_label, id) => {
    const rules = readData<CalendarRules>('calendar_rules.json')
    rules.overrides['2099-01-01'] = id
    writeData('calendar_rules.json', rules)
    expectReported(run(), `参照されている時刻表 ID "${id}" の形が正しくありません`)
  })

  it('default_rules の値の形が正しくない', () => {
    const rules = readData<CalendarRules>('calendar_rules.json')
    rules.default_rules['1'] = 'timetable-weekday'
    writeData('calendar_rules.json', rules)
    expectReported(run(), '参照されている時刻表 ID "timetable-weekday" の形が正しくありません')
  })

  it('時刻表のファイル名の形が正しくない', () => {
    const data = readData<{ id: string }>('timetables/timetable_holiday.json')
    data.id = 'timetable-extra'
    writeData('timetables/timetable-extra.json', data)
    expectReported(run(), 'timetables/timetable-extra.json: ファイル名（時刻表 ID）の形が正しくありません')
  })

  it('参照先の時刻表ファイルが無い ID は、その旨を報告する', () => {
    const rules = readData<CalendarRules>('calendar_rules.json')
    rules.overrides['2099-01-01'] = 'timetable_nonexistent'
    writeData('calendar_rules.json', rules)
    expectReported(
      run(),
      'calendar_rules.json: 参照されている時刻表 ID "timetable_nonexistent" に対応する public/data/timetables/timetable_nonexistent.json が存在しません',
    )
  })

  it('通知配信の側の検査（server/src/schedule.ts）と同じ形である', () => {
    // 検証器を通った ID が、予約の受理時と毎分の送信で拒否されないこと。2 か所の正規表現を文字列で比べる
    const validator = readFileSync(repoPath('scripts', 'validate-data.mjs'), 'utf-8')
    const reader = readFileSync(repoPath('server', 'src', 'schedule.ts'), 'utf-8')
    // 行末は \r?$ で受ける（作業コピーの改行が CRLF でも一致させる）
    const validatorRe = /^const TIMETABLE_ID_RE = (\/.+\/)\r?$/m.exec(validator)?.[1]
    const readerRe = /^export const TIMETABLE_ID_RE = (\/.+\/)\r?$/m.exec(reader)?.[1]
    expect(validatorRe).toBeDefined()
    expect(validatorRe).toBe(readerRe)
  })
})

// 検証器の失敗分岐（2026-12-13 の監査 F166）。1 か所だけ壊し、その分岐の文言で報告されることを確かめる。
// 壊す値は Bot が毎日書き換える値に依存させない（2099 年の overrides キー、timetable_holiday の先頭の便など）
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 壊すために任意の形へ書き換える
type Json = Record<string, any>
type Route = { origin: unknown; bus_stop_coords: { lat: unknown }; schedule: unknown }

function editData(relativePath: string, edit: (data: Json) => void): void {
  const data = readData<Json>(relativePath)
  edit(data)
  writeData(relativePath, data)
}

const HOLIDAY = 'timetables/timetable_holiday.json'
const holidayRoute = (edit: (route: Route) => void) => () =>
  editData(HOLIDAY, (d) => edit(d.routes.station_to_campus as Route))
const holidaySchedule = (schedule: unknown[]) => holidayRoute((r) => { r.schedule = schedule })

/** news.json の末尾に足す正しい形のお知らせ（index はその位置） */
const NEWS_ITEM = { id: 999_999, tag: 'info', tagLabel: 'お知らせ', date: '2099-01-01', title: 't', preview: 'p', body: '<p>b</p>', unread: false }
const appendNews = (...items: Json[]) => () => editData('news.json', (news) => { (news as unknown as Json[]).push(...items) })

describe('validate-data.mjs: 失敗分岐の文言', () => {
  /** 足したお知らせの位置（複製元の news.json の件数） */
  const N = (JSON.parse(readFileSync(repoPath('public', 'data', 'news.json'), 'utf-8')) as unknown[]).length

  it.each<[string, () => void, string]>([
    ['calendar_rules.json が JSON でない', () => writeFileSync(path.join(dataDir, 'calendar_rules.json'), '{'), 'calendar_rules.json: JSON の parse に失敗しました'],
    ['default_rules が無い', () => editData('calendar_rules.json', (r) => { delete r.default_rules }), 'calendar_rules.json: default_rules が存在しません'],
    ['default_rules に "3" が無い', () => editData('calendar_rules.json', (r) => { delete r.default_rules['3'] }), 'calendar_rules.json: default_rules に "3" が存在しません'],
    ['overrides が無い', () => editData('calendar_rules.json', (r) => { delete r.overrides }), 'calendar_rules.json: overrides が存在しません（空でも {} を置くこと）'],
    ['overrides が配列', () => editData('calendar_rules.json', (r) => { r.overrides = [] }), 'calendar_rules.json: overrides はオブジェクトである必要があります'],
    ['overrides のキーが YYYY-MM-DD でない', () => editData('calendar_rules.json', (r) => { r.overrides['2099-1-1'] = 'timetable_holiday' }), 'calendar_rules.json: overrides のキー "2099-1-1" は YYYY-MM-DD 形式ではありません'],
    ['overrides のキーが実在しない日付', () => editData('calendar_rules.json', (r) => { r.overrides['2099-02-30'] = 'timetable_holiday' }), 'calendar_rules.json: overrides のキー "2099-02-30" は実在しない日付です'],
    ['overrides の値が数値', () => editData('calendar_rules.json', (r) => { r.overrides['2099-01-01'] = 1 }), 'calendar_rules.json: overrides["2099-01-01"] の値が文字列ではありません'],
    ['時刻表が JSON でない', () => writeFileSync(path.join(dataDir, HOLIDAY), '{'), `${HOLIDAY}: JSON の parse に失敗しました`],
    ['時刻表の id がファイル名と違う', () => editData(HOLIDAY, (d) => { d.id = 'timetable_other' }), `${HOLIDAY}: id ("timetable_other") がファイル名 ("timetable_holiday") と一致しません`],
    ['時刻表の name が空文字', () => editData(HOLIDAY, (d) => { d.name = '' }), `${HOLIDAY}: name が文字列ではありません`],
    ['時刻表の routes が無い', () => editData(HOLIDAY, (d) => { delete d.routes }), `${HOLIDAY}: routes が存在しません`],
    ['origin が数値', holidayRoute((r) => { r.origin = 1 }), `${HOLIDAY}: routes.station_to_campus.origin が文字列ではありません`],
    ['bus_stop_coords.lat が文字列', holidayRoute((r) => { r.bus_stop_coords.lat = '34.4' }), `${HOLIDAY}: routes.station_to_campus.bus_stop_coords の lat / lng が数値ではありません`],
    ['schedule が配列でない', holidaySchedule({} as unknown as unknown[]), `${HOLIDAY}: routes.station_to_campus.schedule が配列ではありません`],
    ['通常の表の schedule が空', holidaySchedule([]), `${HOLIDAY}: routes.station_to_campus.schedule が空です（空配列は運休日・特別ダイヤ専用の表現です）`],
    ['departure が 24:00', holidaySchedule([{ departure: '24:00', note: '' }]), `${HOLIDAY}: routes.station_to_campus.schedule[0] の departure "24:00" が HH:mm 形式(00:00-23:59)ではありません`],
    ['departure がゼロ埋めでない', holidaySchedule([{ departure: '8:10', note: '' }]), `${HOLIDAY}: routes.station_to_campus.schedule[0] の departure "8:10" が HH:mm 形式(00:00-23:59)ではありません`],
    ['note が無い', holidaySchedule([{ departure: '08:00' }]), `${HOLIDAY}: routes.station_to_campus.schedule[0] の note が文字列ではありません`],
    ['時刻が降順', holidaySchedule([{ departure: '09:00', note: '' }, { departure: '08:00', note: '' }]), `${HOLIDAY}: routes.station_to_campus.schedule[1] (08:00) が直前の時刻より前後しています（昇順ではありません）`],
    ['news.json が JSON でない', () => writeFileSync(path.join(dataDir, 'news.json'), '['), 'news.json: JSON の parse に失敗しました'],
    ['news.json の最上位がオブジェクト', () => writeData('news.json', {}), 'news.json: 配列である必要があります'],
    ['お知らせの id が文字列', appendNews({ ...NEWS_ITEM, id: '1' }), `news.json: [${N}] の id が数値ではありません`],
    ['お知らせの id が重複', appendNews(NEWS_ITEM, NEWS_ITEM), `news.json: [${N + 1}] の id (999999) が重複しています`],
    ['お知らせの tag が不正', appendNews({ ...NEWS_ITEM, tag: 'bogus' }), `news.json: [${N}] の tag "bogus" が不正です（important|info|change|event のいずれかである必要があります）`],
    ['お知らせの title が無い', appendNews({ ...NEWS_ITEM, title: undefined }), `news.json: [${N}] に必須フィールド "title" がありません`],
    ['お知らせの preview が空文字', appendNews({ ...NEWS_ITEM, preview: '' }), `news.json: [${N}] の preview が文字列ではありません`],
    ['お知らせの unread が無い', appendNews({ ...NEWS_ITEM, unread: undefined }), `news.json: [${N}] に必須フィールド "unread" がありません`],
    ['お知らせの unread が文字列 "false"', appendNews({ ...NEWS_ITEM, unread: 'false' }), `news.json: [${N}] の unread が真偽値ではありません（実際の値: "false"）`],
    ['calendar_rules.json が無い', () => rmSync(path.join(dataDir, 'calendar_rules.json')), 'calendar_rules.json: ファイルが存在しません'],
    ['news.json が無い', () => rmSync(path.join(dataDir, 'news.json')), 'news.json: ファイルが存在しません'],
  ])('%s', (_label, breakData, message) => {
    breakData()
    expectReported(run(), message)
  })

  it.each(['timetable_special', 'timetable_closed'])('時刻を表示しない %s の schedule に便があれば失敗する', (id) => {
    editData(`timetables/${id}.json`, (d) => { (d.routes.station_to_campus as Route).schedule = [{ departure: '08:00', note: '' }] })
    expectReported(
      run(),
      `timetables/${id}.json: 時刻を表示しないダイヤ（id に "special" / "closed" を含む）の routes.station_to_campus.schedule は空配列である必要があります`,
    )
  })

  it('同じ時刻が続くのは警告だけで、検証は通る', () => {
    holidaySchedule([{ departure: '08:00', note: '' }, { departure: '08:00', note: '' }])()
    const r = run()
    expect(r.output).toContain(`[警告] ${HOLIDAY}: routes.station_to_campus.schedule[1] (08:00) が直前と同時刻です`)
    expect(r.output).toContain('静的データの検証に成功しました')
    expect(r.code).toBe(0)
  })
})
