/**
 * scripts/validate-data.mjs が、形の壊れた JSON と形の正しくない時刻表 ID を
 * 「エラーの一覧」として報告することの検査。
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

  it('通知配信の側の検査（server/src/timetableSource.ts）と同じ形である', () => {
    // 検証器を通った ID が、予約の受理時に拒否されないこと。2 か所の正規表現を文字列で比べる
    const validator = readFileSync(repoPath('scripts', 'validate-data.mjs'), 'utf-8')
    const reader = readFileSync(repoPath('server', 'src', 'timetableSource.ts'), 'utf-8')
    // 行末は \r?$ で受ける（作業コピーの改行が CRLF でも一致させる）
    const validatorRe = /^const TIMETABLE_ID_RE = (\/.+\/)\r?$/m.exec(validator)?.[1]
    const readerRe = /^const TIMETABLE_ID = (\/.+\/)\r?$/m.exec(reader)?.[1]
    expect(validatorRe).toBeDefined()
    expect(validatorRe).toBe(readerRe)
  })
})
