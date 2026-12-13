/**
 * files.ts の読み書きの側（§3.5 / NFR-2。2026-12-13 の監査 F084）。
 *
 * node:fs をメモリ上の Map に差し替えるので、実際のリポジトリのファイルには読み書きしない。
 * 整形そのもの（実ファイルを再整形して一致すること）は files.test.ts が確かめる。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const memory = vi.hoisted(() => ({ files: new Map<string, string>() }))

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    existsSync: (p: unknown) => memory.files.has(String(p)),
    readFileSync: (p: unknown) => {
      const text = memory.files.get(String(p))
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${String(p)}`), { code: 'ENOENT' })
      return text
    },
    writeFileSync: (p: unknown, data: unknown) => { memory.files.set(String(p), String(data)) },
    rmSync: (p: unknown) => { memory.files.delete(String(p)) },
    mkdirSync: () => undefined,
  }
})

import {
  deleteTimetableFile,
  readCalendarRules,
  readState,
  repoPath,
  timetableRelPath,
  writeTextFile,
  writeTimetableFile,
} from '../src/files.js'
import { CONFIG } from '../src/config.js'
import type { Timetable } from '../src/types.js'

const put = (rel: string, text: string) => memory.files.set(repoPath(rel), text)
const get = (rel: string) => memory.files.get(repoPath(rel))

const route = (origin: string, departures: string[]) => ({
  origin,
  destination: '大学行き',
  bus_stop_name: `${origin} バス乗り場`,
  bus_stop_coords: { lat: 1, lng: 2 },
  schedule: departures.map((departure) => ({ departure, note: '' })),
})

beforeEach(() => {
  memory.files.clear()
})

describe('writeTimetableFile（§3.5）', () => {
  const FILE = 'timetable_weekday.json'

  it('既存ファイルは routes.*.schedule だけを置き換え、ほかのフィールドとキーの順を保つ', () => {
    const existing = {
      id: 'timetable_weekday',
      name: '平日ダイヤ',
      _memo: '人が書いた欄',
      routes: { station_to_campus: route('松永発', ['08:00']) },
    }
    put(timetableRelPath(FILE), JSON.stringify(existing))
    const next = {
      id: 'timetable_weekday',
      name: '平日ダイヤ',
      routes: { station_to_campus: route('別の乗り場', ['08:10', '08:20']), campus_to_station: route('大学発', ['09:00']) },
    } as unknown as Timetable

    writeTimetableFile(FILE, next)

    const written = JSON.parse(get(timetableRelPath(FILE))!)
    expect(Object.keys(written)).toEqual(['id', 'name', '_memo', 'routes'])
    expect(written._memo).toBe('人が書いた欄')
    // 既存のルートは schedule だけが変わる（乗り場などは前のまま）
    expect(written.routes.station_to_campus).toEqual({ ...route('松永発', []), schedule: next.routes.station_to_campus.schedule })
    // 既存に無いルートは、渡した内容をそのまま足す
    expect(written.routes.campus_to_station).toEqual(route('大学発', ['09:00']))
  })

  it('新しいファイルは渡した内容をそのまま書き、書けないファイル名は書く前に拒む', () => {
    const fresh = { id: 'timetable_event_20990101', name: 'x', routes: { station_to_campus: route('松永発', ['10:00']) } }
    writeTimetableFile('timetable_event_20990101.json', fresh as unknown as Timetable)
    expect(JSON.parse(get(timetableRelPath('timetable_event_20990101.json'))!)).toEqual(fresh)

    expect(() => writeTimetableFile('timetable_closed.json', fresh as unknown as Timetable)).toThrow(/書込を許可されていない/)
    expect(get(timetableRelPath('timetable_closed.json'))).toBeUndefined()
  })
})

describe('読み書きの細部（NFR-2）', () => {
  it('writeTextFile は CRLF を LF にして書く', () => {
    writeTextFile('bot/.out/x.md', 'a\r\nb\r\n')
    expect(get('bot/.out/x.md')).toBe('a\nb\n')
  })

  it('読むときは先頭の BOM を除く。state が無ければ { version: 1 } を返す', () => {
    expect(readState()).toEqual({ version: 1 })
    put(CONFIG.statePath, '﻿{ "version": 1, "regular": null }')
    expect(readState()).toEqual({ version: 1, regular: null })
  })

  it('calendar_rules.json に overrides が無ければ {} を補い、ファイルが無ければ例外にする', () => {
    expect(() => readCalendarRules()).toThrow(/calendar_rules.json が見つかりません/)
    put(CONFIG.calendarRulesPath, JSON.stringify({ default_rules: { 0: 'timetable_holiday' } }))
    expect(readCalendarRules()).toEqual({ default_rules: { 0: 'timetable_holiday' }, overrides: {} })
  })

  it('deleteTimetableFile は無いファイルでも例外にせず、消せないファイル名は拒む', () => {
    const FILE = 'timetable_event_20990101.json'
    expect(() => deleteTimetableFile(FILE)).not.toThrow()
    put(timetableRelPath(FILE), '{}')
    deleteTimetableFile(FILE)
    expect(get(timetableRelPath(FILE))).toBeUndefined()

    put(timetableRelPath('timetable_weekday.json'), '{}')
    expect(() => deleteTimetableFile('timetable_weekday.json')).toThrow(/削除を許可されていない/)
    expect(get(timetableRelPath('timetable_weekday.json'))).toBe('{}')
  })
})
