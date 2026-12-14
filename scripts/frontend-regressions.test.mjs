// 実行: node --test scripts/frontend-regressions.test.mjs
// 既存の TypeScript と React JSX を使い、通信・DOM・hook の時系列を局所的に制御する。
// 実ブラウザの描画・Service Worker・IndexedDB の検証は別途必要。
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const dayjs = require('dayjs')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/**
 * テスト用の最小の時刻表（本番の public/data は Bot が書き換えるので読まない）。
 * 使う便: 大学発 08:10・08:20（07:00 より後）と松永発 08:35。23:59 は無い（ダイヤに無い予約の検査に使う）。
 */
const fixtureTimetable = (id, campus, station) => ({
  id, name: id,
  routes: {
    campus_to_station: { origin: '大学発', destination: '松永行き', bus_stop_name: '大学 バス乗り場', bus_stop_coords: { lat: 0, lng: 0 }, schedule: campus.map(departure => ({ departure, note: '' })) },
    station_to_campus: { origin: '松永発', destination: '大学行き', bus_stop_name: '松永 バス乗り場', bus_stop_coords: { lat: 0, lng: 0 }, schedule: station.map(departure => ({ departure, note: '' })) },
  },
})
const timetable = fixtureTimetable('timetable_weekday', ['08:10', '08:20'], ['08:35'])

function createRunner() {
  const slots = []
  let cursor = 0, pending = [], dirty = false, currentFn, currentProps, result
  const changed = (a, b) => !a || !b || b.some((value, i) => !Object.is(value, a[i]))
  const hooks = {
    useState(initial) {
      const i = cursor++
      if (!slots[i]) slots[i] = { value: typeof initial === 'function' ? initial() : initial }
      return [slots[i].value, next => {
        const value = typeof next === 'function' ? next(slots[i].value) : next
        if (!Object.is(value, slots[i].value)) { slots[i].value = value; dirty = true }
      }]
    },
    useRef(initial) {
      const i = cursor++
      return (slots[i] ??= { current: initial })
    },
    useMemo(fn, deps) {
      const i = cursor++
      if (!slots[i] || changed(slots[i].deps, deps)) slots[i] = { value: fn(), deps }
      return slots[i].value
    },
    useCallback(fn, deps) { return hooks.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const i = cursor++
      if (!slots[i] || changed(slots[i].deps, deps)) pending.push({ i, fn, deps })
    },
  }
  hooks.useLayoutEffect = hooks.useEffect
  function renderOnce(fn = currentFn, props = currentProps) {
    currentFn = fn; currentProps = props; cursor = 0; pending = []; dirty = false
    result = fn(props)
    return result
  }
  function flush(fn = currentFn, props = currentProps) {
    for (let limit = 0; limit < 25; limit++) {
      renderOnce(fn, props)
      for (const { i, fn: effect, deps } of pending) {
        slots[i]?.cleanup?.()
        slots[i] = { deps, cleanup: effect() }
      }
      if (!dirty) return result
    }
    throw new Error('hook の再描画が収束しません')
  }
  return { hooks, renderOnce, flush, unmount: () => slots.forEach(slot => slot?.cleanup?.()) }
}

function loader(runner, overrides = {}, expose = {}) {
  const modules = new Map()
  function load(file) {
    const absolute = path.resolve(root, file)
    if (modules.has(absolute)) return modules.get(absolute)
    const module = { exports: {} }
    modules.set(absolute, module.exports)
    const source = readFileSync(absolute, 'utf8') + (expose[file] ?? '')
    const output = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
      fileName: absolute,
    }).outputText
    function localRequire(specifier) {
      if (specifier === 'react') return runner.hooks
      if (specifier in overrides) return overrides[specifier]
      if (!specifier.startsWith('.')) return require(specifier)
      const base = path.resolve(path.dirname(absolute), specifier)
      const target = ['.ts', '.tsx'].map(ext => base + ext).find(existsSync)
      if (!target) throw new Error(`テスト用 import を解決できません: ${specifier}`)
      return load(path.relative(root, target).replaceAll('\\', '/'))
    }
    new Function('require', 'module', 'exports', output)(localRequire, module, module.exports)
    return module.exports
  }
  return load
}

const savedGlobals = new WeakMap()
function globals(t, values) {
  let originals = savedGlobals.get(t)
  if (!originals) {
    originals = new Map()
    savedGlobals.set(t, originals)
    t.after(() => {
      for (const [key, previous] of originals) {
        if (previous) Object.defineProperty(globalThis, key, previous)
        else delete globalThis[key]
      }
    })
  }
  for (const [key, value] of Object.entries(values)) {
    if (!originals.has(key)) originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
}
const storage = () => ({ getItem: () => null, setItem: () => {} })
const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const response = (body, date) => ({ ok: true, json: async () => body, headers: { get: () => date ?? null } })
/** 手動更新（本文を読む前に複製する経路）用。clone() を持つ応答 */
const cloneable = (body, date) => ({ ...response(body, date), clone: () => cloneable(body, date) })
/** 全曜日が平日ダイヤのカレンダー */
const weekdayRules = () => ({ default_rules: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(day => [day, 'timetable_weekday'])), overrides: {} })
const marker = name => Object.defineProperty(() => null, 'name', { value: name })
const components = Object.fromEntries(['FullTimetableSheet', 'TimetableGrid', 'RouteToggle', 'DayBadge', 'Spinner', 'RouteSwitch', 'EndOfServiceCard', 'SpecialScheduleCard', 'StatusIcon', 'RetryButton', 'BellIcon'].map(name => [name, marker(name)]))
const componentMocks = {
  '@phosphor-icons/react': new Proxy({}, { get: (_, name) => name === '__esModule' ? false : marker(name) }),
  '../hooks/useOverlayA11y': { useOverlayA11y: () => ({ current: null }), setInert: () => {} },
  '../hooks/useBodyScrollLock': { useBodyScrollLock: () => {} },
  '../hooks/useSheetDragToClose': { useSheetDragToClose: () => {} },
  '../hooks/useIsDesktop': { useIsDesktop: () => true },
  '../hooks/usePressable': { usePressable: () => ({ pressed: false, pressHandlers: {} }) },
  '../hooks/useDepartureReminders': { LEAD_OPTIONS: [5, 10, 15, 20] },
  '../utils/haptics': { tapFeedback: () => {} },
  '../utils/fontScale': { fs: value => value },
  './StatusParts': components,
  ...Object.fromEntries(Object.entries(components).map(([name, component]) => [`./${name}`, { [name]: component }])),
  // 種別のラベルは DayBadge が持つ。読み上げに入ったかを見分けられる値を返す
  './DayBadge': { DayBadge: components.DayBadge, diagramTypeLabel: type => `label:${type}` },
}
function walk(node, accept) {
  if (Array.isArray(node)) return node.flatMap(child => walk(child, accept))
  if (!node || typeof node !== 'object') return []
  return [...(accept(node) ? [node] : []), ...walk(node.props?.children, accept)]
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join('')
  if (node == null || typeof node === 'boolean') return ''
  return typeof node === 'object' ? text(node.props?.children) : String(node)
}
const findButton = (tree, label) => walk(tree, node => node.type === 'button' && text(node).includes(label))[0]
function sheetProps() {
  return {
    open: true, dataAvailable: true, onClose() {}, route: 'campus_to_station', onChangeRoute() {},
    schedule: timetable.routes.campus_to_station.schedule, now: dayjs('2026-10-15T07:00'),
    diagramType: 'weekday', nowMinutes: 420, remaining: 30, marked: new Set(['08:10']),
    reminderReady: true, reminderLoadState: 'ok', onReloadReminders() {}, lead: 10,
    onChangeLead() {}, onSave: async () => true, saving: false, reminderError: null,
  }
}

test('全時刻表の選択は方向・日付・便一覧変更直後の描画から破棄される', () => {
  for (const change of [{ route: 'station_to_campus', marked: new Set(['08:35']) }, { now: dayjs('2026-10-16T00:00') }, { schedule: [{ departure: '08:20', note: '' }] }]) {
    const runner = createRunner(), load = loader(runner, componentMocks)
    const { FullTimetableSheet } = load('src/components/FullTimetableSheet.tsx')
    const props = sheetProps()
    let tree = runner.flush(FullTimetableSheet, props)
    findButton(tree, '通知を変更').props.onClick()
    tree = runner.flush()
    assert.equal(walk(tree, n => n.type === components.TimetableGrid)[0].props.selectMode, true)
    tree = runner.renderOnce(FullTimetableSheet, { ...props, ...change })
    assert.equal(walk(tree, n => n.type === components.TimetableGrid)[0].props.selectMode, false)
    assert.equal(findButton(tree, '件の通知を設定'), undefined)
  }
})

test('変更後の時刻表に存在しない予約を不可視のまま再保存しない', () => {
  const runner = createRunner(), load = loader(runner, componentMocks)
  const { FullTimetableSheet } = load('src/components/FullTimetableSheet.tsx')
  let tree = runner.flush(FullTimetableSheet, { ...sheetProps(), marked: new Set(['08:10', '23:59']) })
  findButton(tree, '通知を変更').props.onClick()
  tree = runner.flush()
  assert.deepEqual([...walk(tree, n => n.type === components.TimetableGrid)[0].props.selected], ['08:10'])
})

test('保存中は方向・リード時間・便選択を変更できない', () => {
  const runner = createRunner(), load = loader(runner, componentMocks)
  const { FullTimetableSheet } = load('src/components/FullTimetableSheet.tsx')
  let changes = 0
  const props = { ...sheetProps(), onChangeRoute: () => changes++, onChangeLead: () => changes++ }
  let tree = runner.flush(FullTimetableSheet, props)
  findButton(tree, '通知を変更').props.onClick()
  tree = runner.flush(FullTimetableSheet, { ...props, saving: true })
  walk(tree, n => n.type === components.RouteToggle)[0].props.onChange('station_to_campus')
  findButton(tree, '5分前').props.onClick()
  walk(tree, n => n.type === components.TimetableGrid)[0].props.onToggle('08:20')
  tree = runner.flush()
  assert.equal(changes, 0)
  assert.deepEqual([...walk(tree, n => n.type === components.TimetableGrid)[0].props.selected], ['08:10'])
  assert.equal(walk(tree, n => n.type === 'fieldset' && n.props.disabled).length, 2)
})

test('不正な対象日のシートは閉じアニメーション中も旧便を見せない', () => {
  const runner = createRunner(), load = loader(runner, componentMocks)
  const { FullTimetableSheet } = load('src/components/FullTimetableSheet.tsx')
  runner.flush(FullTimetableSheet, sheetProps())
  const tree = runner.renderOnce(FullTimetableSheet, { ...sheetProps(), dataAvailable: false })
  const dialog = walk(tree, node => node.props.role === 'dialog')[0]
  assert.equal(dialog.props['aria-hidden'], true)
  assert.equal(dialog.props.style.visibility, 'hidden')
})

test('週間ダイヤ本文の取得中は運休と表示しない', () => {
  const runner = createRunner()
  const load = loader(runner, componentMocks, { 'src/components/WeeklyScreen.tsx': '\nexports.DayDetailView = DayDetailView' })
  const { DayDetailView } = load('src/components/WeeklyScreen.tsx')
  const tree = runner.flush(DayDetailView, {
    day: { date: dayjs('2026-10-15'), dateKey: '2026-10-15', diagramType: 'weekday', status: 'loading', timetable: null },
    route: 'campus_to_station', nowMinutes: 420, isOnline: true, reloading: false, onRetry() {}, onBack() {},
  })
  assert.equal(walk(tree, n => n.type === components.EndOfServiceCard).length, 0)
  assert.equal(walk(tree, n => n.type === components.Spinner).length, 1)
})

function reminderHarness(t) {
  const runner = createRunner(), calls = [], mirrors = []
  globals(t, { localStorage: storage(), fetch: (url, options) => {
    const pending = deferred(); calls.push({ url, options, ...pending }); return pending.promise
  } })
  const load = loader(runner, { '../utils/pushMirror': {
    writePushMirror: async (dateKey, reminders) => { mirrors.push({ dateKey, reminders }) },
    clearPushMirror: async () => { mirrors.push(null) },
  } })
  const { useDepartureReminders } = load('src/hooks/useDepartureReminders.ts')
  const props = { endpoint: 'https://push.example.test/subscription', dateKey: '2026-10-15', route: 'campus_to_station' }
  return { runner, calls, mirrors, hook: useDepartureReminders, props }
}

test('古いGETと方向変更直後の予約を新方向の状態へ適用しない', async t => {
  const { runner, calls, mirrors, hook, props } = reminderHarness(t)
  runner.flush(hook, props); await tick()
  runner.flush(hook, { ...props, route: 'station_to_campus' }); await tick()
  calls[1].resolve(response({ reminders: [{ route: 'station_to_campus', departure: '08:35', leadMinutes: 10 }] }))
  await tick(); let value = runner.flush()
  assert.deepEqual([...value.marked], ['08:35'])
  calls[0].resolve(response({ reminders: [{ route: 'campus_to_station', departure: '08:10', leadMinutes: 5 }] }))
  await tick(); value = runner.flush()
  assert.deepEqual([...value.marked], ['08:35'])
  assert.equal(mirrors.length, 1)
  value = runner.renderOnce(hook, { ...props, dateKey: '2026-10-16' })
  assert.equal(value.marked.size, 0)
  assert.equal(value.loadState, 'loading')
})

test('保存を二重送信せず、旧POST後に新方向を読み直してミラーへ反映する', async t => {
  const { runner, calls, mirrors, hook, props } = reminderHarness(t)
  runner.flush(hook, props); await tick()
  calls[0].resolve(response({ reminders: [{ route: 'campus_to_station', departure: '08:10', leadMinutes: 10 }] }))
  await tick(); let value = runner.flush()
  const save = value.save(['08:20'])
  assert.equal(await value.save(['08:10']), false)
  assert.equal(calls.filter(call => call.options?.method === 'POST').length, 1)
  runner.flush(hook, { ...props, route: 'station_to_campus' }); await tick()
  assert.equal(calls.length, 2, '旧POSTの確定前にGETしてはいけない')
  calls[1].resolve(response({ ok: true }))
  assert.equal(await save, false, '旧方向の保存完了を新画面の成功にしない')
  await tick()
  assert.equal(mirrors.length, 1, '旧POSTはミラーを書き換えない')
  calls[2].resolve(response({ reminders: [{ route: 'station_to_campus', departure: '08:35', leadMinutes: 15 }] }))
  await tick(); value = runner.flush()
  assert.deepEqual([...value.marked], ['08:35'])
  assert.equal(value.lead, 15)
  assert.equal(value.saving, false)
  assert.equal(mirrors.length, 2)
})

test('日付・端末の変更やunmount後に旧POSTをミラーへ書き戻さない', async t => {
  for (const change of [{ dateKey: '2026-10-16' }, { endpoint: null }, null]) {
    const { runner, calls, mirrors, hook, props } = reminderHarness(t)
    runner.flush(hook, props); await tick()
    calls[0].resolve(response({ reminders: [] })); await tick()
    const value = runner.flush(), saved = value.save(['08:20'])
    if (change) runner.flush(hook, { ...props, ...change })
    else runner.unmount()
    calls[1].resolve(response({ ok: true })); await saved; await tick()
    assert.equal(mirrors.filter(Boolean).length, 1)
    if (change?.endpoint === null) assert.equal(mirrors.at(-1), null)
  }
})

test('同方向の保存中に再読込しても古いGETは保存結果を消さない', async t => {
  const { runner, calls, mirrors, hook, props } = reminderHarness(t)
  runner.flush(hook, props); await tick()
  calls[0].resolve(response({ reminders: [] })); await tick()
  const value = runner.flush(), saved = value.save(['08:20'])
  value.reload(); runner.flush(); await tick()
  assert.equal(calls.length, 2)
  calls[1].resolve(response({ ok: true })); await saved; await tick()
  calls[2].resolve(response({ reminders: [{ route: props.route, departure: '08:20', leadMinutes: 10 }] }))
  await tick()
  assert.deepEqual([...runner.flush().marked], ['08:20'])
  assert.equal(mirrors.length, 2)
})

test('GET失敗中は総入替保存せず、POST失敗時も既存の印とミラーを維持する', async t => {
  const { runner, calls, mirrors, hook, props } = reminderHarness(t)
  runner.flush(hook, props); await tick()
  calls[0].reject(new Error('offline')); await tick()
  let value = runner.flush()
  assert.equal(value.loadState, 'error')
  assert.equal(await value.save(['08:20']), false)
  assert.equal(calls.length, 1)
  value.reload(); runner.flush(); await tick()
  calls[1].resolve(response({ reminders: [{ route: props.route, departure: '08:10', leadMinutes: 10 }] }))
  await tick(); value = runner.flush()
  const saved = value.save(['08:20'])
  calls[2].resolve({ ok: false, json: async () => ({ error: '保存できません' }) })
  assert.equal(await saved, false)
  value = runner.flush()
  assert.deepEqual([...value.marked], ['08:10'])
  assert.equal(value.error, '保存できません')
  assert.equal(value.saving, false)
  assert.equal(mirrors.length, 1)
})

test('便の集合もリード時間もサーバの値と同じ保存は POST しない。リードだけ変えた保存は POST する', async t => {
  const posts = calls => calls.filter(call => call.options?.method === 'POST').length
  {
    const { runner, calls, mirrors, hook, props } = reminderHarness(t)
    runner.flush(hook, props); await tick()
    calls[0].resolve(response({ reminders: [{ route: 'campus_to_station', departure: '08:10', leadMinutes: 10 }] }))
    await tick(); let value = runner.flush()
    assert.equal(await value.save(['08:10']), true)
    assert.equal(posts(calls), 0)
    assert.equal(mirrors.length, 1, '送らなかった保存はミラーを書かない')
    value.changeLead(15); value = runner.flush()
    const saved = value.save(['08:10'])
    assert.equal(posts(calls), 1)
    calls.at(-1).resolve(response({ ok: true }))
    assert.equal(await saved, true)
  }
  {
    const { runner, calls, hook, props } = reminderHarness(t)
    runner.flush(hook, props); await tick()
    calls[0].resolve(response({ reminders: [] }))
    await tick(); const value = runner.flush()
    assert.equal(await value.save([]), true)
    assert.equal(posts(calls), 0)
  }
})

test('お知らせの古い応答が後着しても最新の再取得を上書きしない', async t => {
  const runner = createRunner(), calls = []
  globals(t, { localStorage: storage(), fetch: () => { const pending = deferred(); calls.push(pending); return pending.promise } })
  const { useNews } = loader(runner)('src/hooks/useNews.ts')
  let value = runner.flush(useNews)
  const reloaded = value.reload()
  calls[1].resolve(response([{ id: 2 }]))
  await reloaded; await tick(); value = runner.flush()
  calls[0].resolve(response([{ id: 1 }]))
  await tick(); value = runner.flush()
  assert.equal(value.news[0].id, 2)
  assert.equal(value.loading, false)
})

test('鮮度はカレンダーと本文の古い妥当Dateを使う', t => {
  globals(t, { navigator: { onLine: true } })
  const runner = createRunner()
  const { resolveFetchedAt } = loader(runner, {}, { 'src/hooks/useTimetable.ts': '\nexports.resolveFetchedAt = resolveFetchedAt' })('src/hooks/useTimetable.ts')
  const now = Date.now(), old = now - 2 * 24 * 60 * 60 * 1000
  assert.equal(resolveFetchedAt(old, now), old)
  assert.equal(resolveFetchedAt(now, old), old)
  assert.equal(resolveFetchedAt(null, old), old)
  assert.equal(resolveFetchedAt(Number.NaN, now + 10 * 60 * 1000, old), old)
  globalThis.navigator.onLine = false
  assert.equal(resolveFetchedAt(null, null), null)
})

test('時刻表フックは新しい本文だけで古いカレンダーの鮮度を上書きしない', async t => {
  const oldDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toUTCString()
  const rules = { default_rules: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(day => [day, 'timetable_weekday'])), overrides: {} }
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    fetch: async url => url.includes('calendar_rules')
      ? response(rules, oldDate) : response(structuredClone(timetable), new Date().toUTCString()),
  })
  const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
  const hook = () => useTimetable(dayjs('2026-10-15T07:00'))
  runner.flush(hook); await tick()
  const value = runner.flush()
  assert.equal(value.loading, false)
  assert.equal(value.error, null)
  assert.equal(value.fetchedAt, Date.parse(oldDate))
})

// 当日表示の安全規則を担う純関数（2026-12-13 の監査 F043）
test('次発: 現在の分と同じ発車は通過済み、不正な時刻は飛ばし、最終便のあとは null と 0', t => {
  t.mock.method(console, 'warn', () => {})
  const { findNextBus, countRemainingBuses } = loader(createRunner())('src/utils/findNextBus.ts')
  const schedule = ['07:50', '08:10', '08:10', '8:15', '08:30'].map(departure => ({ departure, note: '' }))
  const at = hhmm => dayjs(`2026-10-15T${hhmm}`)
  assert.deepEqual(findNextBus(schedule, at('08:00')), { entry: schedule[1], minutesUntil: 10, index: 1, headwayMinutes: 20 })
  // 08:10 ちょうどは通過済み。前便は同じ時刻の 2 本ではなく 08:10（間隔 0 にしない）、不正な 8:15 は飛ばす
  assert.deepEqual(findNextBus(schedule, at('08:10')), { entry: schedule[4], minutesUntil: 20, index: 4, headwayMinutes: 20 })
  assert.equal(findNextBus(schedule, at('07:00')).headwayMinutes, null)
  assert.equal(countRemainingBuses(schedule, at('08:00')), 3)
  assert.equal(findNextBus(schedule, at('08:30')), null)
  assert.equal(countRemainingBuses(schedule, at('08:30')), 0)
})

test('データ状態: 判定の順（読み込み中 → データなし → 日付跨ぎ → オフライン → 取得失敗 → 本文の古さ）と、時刻を隠す状態', () => {
  const { deriveDataStatus, hidesTimes, showsBand, STALE_DATA_THRESHOLD_MS } = loader(createRunner())('src/utils/deriveDataStatus.ts')
  const nowMs = Date.UTC(2026, 9, 15, 0, 0, 0)
  const base = { loading: false, refetching: false, error: null, stale: false, hasTimetable: true, isOnline: true, fetchedAt: nowMs, nowMs }
  const cases = [
    [{ loading: true, error: 'x', stale: true, isOnline: false }, 'ok'],
    [{ error: 'x', hasTimetable: false, stale: true }, 'no-data'],
    [{ stale: true, refetching: true, isOnline: false }, 'refetching-stale'],
    [{ stale: true, error: 'x', isOnline: false }, 'stale'],
    [{ isOnline: false, error: 'x' }, 'offline'],
    [{ error: 'x' }, 'fetch-failed'],
    [{ fetchedAt: nowMs - STALE_DATA_THRESHOLD_MS }, 'stale-data'],
    [{ fetchedAt: nowMs - STALE_DATA_THRESHOLD_MS + 1 }, 'ok'],
    // 端末時計の巻き戻し（差が負）は判定しない
    [{ fetchedAt: nowMs + 60_000 }, 'ok'],
    [{ fetchedAt: null }, 'ok'],
  ]
  for (const [input, expected] of cases) assert.equal(deriveDataStatus({ ...base, ...input }), expected, JSON.stringify(input))
  assert.deepEqual(['no-data', 'refetching-stale', 'stale', 'offline', 'fetch-failed', 'stale-data', 'ok'].filter(hidesTimes), ['no-data', 'refetching-stale', 'stale'])
  assert.deepEqual(['no-data', 'refetching-stale', 'stale', 'offline', 'fetch-failed', 'stale-data', 'ok'].filter(showsBand), ['offline', 'fetch-failed', 'stale-data'])
})

test('時刻表の正規化: 不正な便を除いて昇順にし、全件が不正なら運休日・特別ダイヤ以外は投げる', t => {
  t.mock.method(console, 'warn', () => {})
  const { normalizeTimetable } = loader(createRunner())('src/utils/normalizeTimetable.ts')
  const sorted = normalizeTimetable(fixtureTimetable('timetable_weekday', ['08:20', 'x', '08:10'], ['08:35']))
  assert.deepEqual(sorted.routes.campus_to_station.schedule.map(e => e.departure), ['08:10', '08:20'])
  for (const id of ['timetable_closed', 'timetable_special']) {
    assert.equal(normalizeTimetable(fixtureTimetable(id, [], [])).id, id)
  }
  assert.throws(() => normalizeTimetable(fixtureTimetable('timetable_weekday', ['x'], ['08:35'])), /時刻表データが壊れています/)
  assert.throws(() => normalizeTimetable(fixtureTimetable('timetable_holiday', [], ['08:35'])), /時刻表データが壊れています/)
})

test('カレンダーの解決: 特定日の上書きが曜日の規則に勝ち、上書きが無くても曜日の規則へ落ちる', () => {
  const { resolveCalendar } = loader(createRunner())('src/utils/resolveCalendar.ts')
  // 2026-10-15 は木曜（4）
  const rules = { default_rules: { 4: 'timetable_weekday' }, overrides: { '2026-10-15': 'timetable_event_20261015' } }
  assert.equal(resolveCalendar(rules, dayjs('2026-10-15T07:00')), 'timetable_event_20261015')
  assert.equal(resolveCalendar({ default_rules: rules.default_rules }, dayjs('2026-10-15T07:00')), 'timetable_weekday')
  // 曜日の規則も無い日は平日ダイヤ
  assert.equal(resolveCalendar({ default_rules: {}, overrides: {} }, dayjs('2026-10-16T07:00')), 'timetable_weekday')
})

test('時刻表フックの日付跨ぎ: 取得が終わる前でも、前日に取った翌日分を今日分にして stale にしない。翌日分と合わない日は stale', async t => {
  // 10/15（木）は平日、10/16（金）は上書きで休日ダイヤ。前日のうちに翌日分（休日）も取っておく
  const rules = { default_rules: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(day => [day, 'timetable_weekday'])), overrides: { '2026-10-16': 'timetable_holiday' } }
  const files = {
    timetable_weekday: fixtureTimetable('timetable_weekday', ['08:10', '08:20'], ['08:35']),
    timetable_holiday: fixtureTimetable('timetable_holiday', ['09:00'], ['09:30']),
  }
  // 返らない取得のタイムアウト（fetchData の 15 秒のタイマー）がプロセスの終了を待たせないよう、タイマーを偽物にする
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let hang = false
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    fetch: async url => {
      // 日付が変わったあとの取得は返さない（オフラインや遅い回線のまま）
      if (hang) return new Promise(() => {})
      if (url.includes('calendar_rules')) return response(rules)
      const id = url.match(/timetables\/(\w+)\.json/)[1]
      return response(structuredClone(files[id]))
    },
  })
  /** 10/15 23:59 に今日分と翌日分を取り終えた状態から、日付を next にして描画し直す */
  async function crossTo(next) {
    hang = false
    const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
    let now = dayjs('2026-10-15T23:59')
    const hook = () => useTimetable(now)
    runner.flush(hook); await tick()
    const before = runner.flush()
    assert.equal(before.timetable.id, 'timetable_weekday')
    assert.equal(before.tomorrowTimetable.id, 'timetable_holiday')
    hang = true
    now = dayjs(next)
    runner.flush(); await tick()
    return runner.flush()
  }

  const nextDay = await crossTo('2026-10-16T00:00')
  assert.equal(nextDay.stale, false)
  assert.equal(nextDay.timetable.id, 'timetable_holiday')

  // 翌日分の対象日（10/16）と合わない日（10/17）へ進んだら、前日に取った時刻は出さない
  const skipped = await crossTo('2026-10-17T00:00')
  assert.equal(skipped.stale, true)
})

test('時刻表フックの日付跨ぎ: 日付が変わった最初の描画（effect の前）から、翌日分があれば今日分として出し、無ければ stale', async t => {
  // 10/16 は上書きで休日ダイヤ。翌日分の取得を失敗させる場合（tomorrowTimetable が null）も試す
  const rules = { ...weekdayRules(), overrides: { '2026-10-16': 'timetable_holiday' } }
  const files = {
    timetable_weekday: fixtureTimetable('timetable_weekday', ['08:10', '08:20'], ['08:35']),
    timetable_holiday: fixtureTimetable('timetable_holiday', ['09:00'], ['09:30']),
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let failTomorrow = false
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    fetch: async url => {
      if (url.includes('calendar_rules')) return response(rules)
      const id = url.match(/timetables\/(\w+)\.json/)[1]
      if (failTomorrow && id === 'timetable_holiday') throw new Error('offline')
      return response(structuredClone(files[id]))
    },
  })
  /** 10/15 23:59 に取り終えたあと、日付を 10/16 00:00 にして effect を走らせずに 1 回だけ描画する */
  async function firstRenderAfterMidnight() {
    const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
    let now = dayjs('2026-10-15T23:59')
    const hook = () => useTimetable(now)
    runner.flush(hook); await tick()
    assert.equal(runner.flush().timetable.id, 'timetable_weekday')
    now = dayjs('2026-10-16T00:00')
    return runner.renderOnce()
  }

  const promoted = await firstRenderAfterMidnight()
  assert.equal(promoted.stale, false)
  assert.equal(promoted.timetable.id, 'timetable_holiday')
  assert.equal(promoted.tomorrowTimetable, null)

  failTomorrow = true
  const missing = await firstRenderAfterMidnight()
  assert.equal(missing.stale, true)
})

// データ JSON の取得の共通部分（src/utils/fetchData.ts。2026-12-13 の監査 F036・F164・F009）
test('取得: JSON として読めない応答は読める文のエラーにし、手動更新でも素の URL のキャッシュへ書き戻さない', async t => {
  const puts = []
  let broken = false
  // 欠けた /data/*.json に SPA のフォールバックで index.html が 200 で返った場合
  const html = () => ({ ok: true, json: async () => { throw new SyntaxError("Unexpected token '<'") }, headers: { get: () => null }, clone: html })
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    caches: { open: async () => ({ put: async key => { puts.push(key) }, delete: async () => true }) },
    fetch: async url => broken ? html() : cloneable(url.includes('calendar_rules') ? weekdayRules() : structuredClone(timetable)),
  })
  const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
  runner.flush(() => useTimetable(dayjs('2026-10-15T07:00'))); await tick()
  // 読めた応答は、これまでどおり素の URL へ書き戻す
  assert.equal(await runner.flush().refresh(), true); await tick()
  assert.deepEqual(puts.sort(), ['/data/calendar_rules.json', '/data/timetables/timetable_weekday.json'])
  puts.length = 0
  broken = true
  assert.equal(await runner.flush().refresh(), false); await tick()
  const value = runner.flush()
  assert.equal(value.error, '/data/calendar_rules.json を読み取れませんでした（JSON ではない応答）')
  assert.deepEqual(puts, [], '読めなかった応答はキャッシュへ書き込まない')
  assert.equal(value.timetable.id, 'timetable_weekday', '前回取得した時刻表は残す')
})

test('取得: 15 秒応答しない取得はタイムアウトのエラーにし、読み込み中のままにしない', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    // signal で中断されるまで応答しない
    fetch: (url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
    }),
  })
  const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
  runner.flush(() => useTimetable(dayjs('2026-10-15T07:00'))); await tick()
  t.mock.timers.tick(14_999); await tick()
  assert.equal(runner.flush().loading, true)
  t.mock.timers.tick(1); await tick(); await tick()
  const value = runner.flush()
  assert.equal(value.loading, false)
  assert.equal(value.error, '/data/calendar_rules.json の取得がタイムアウトしました')
})

test('取得: 応答は来ても本文の読み取りが 15 秒終わらなければ、JSON ではない応答ではなくタイムアウトのエラーにする', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    // ヘッダーまでは返るが、本文は signal で中断されるまで読み終わらない
    fetch: async (url, init) => ({
      ok: true, headers: { get: () => null },
      json: () => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
      }),
    }),
  })
  const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
  runner.flush(() => useTimetable(dayjs('2026-10-15T07:00'))); await tick()
  t.mock.timers.tick(14_999); await tick()
  assert.equal(runner.flush().loading, true)
  t.mock.timers.tick(1); await tick(); await tick()
  const value = runner.flush()
  assert.equal(value.loading, false)
  assert.equal(value.error, '/data/calendar_rules.json の取得がタイムアウトしました')
})

test('お知らせ: news.json が配列でなければ、画面を落とさず取得の失敗として扱う', async t => {
  globals(t, { localStorage: storage(), fetch: async () => response({}) })
  const runner = createRunner(), { useNews } = loader(runner)('src/hooks/useNews.ts')
  runner.flush(useNews); await tick()
  const value = runner.flush()
  assert.deepEqual(value.news, [])
  assert.equal(value.error, '/data/news.json の形式が正しくありません')
  assert.equal(value.loading, false)
})

/** 最初の取得だけは自動で返し、そのあとの取得は calls に積んで手で返す */
function manualTimetableFetch(t) {
  const calls = []
  const state = { auto: true, calls }
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    fetch: url => {
      if (state.auto) return Promise.resolve(response(url.includes('calendar_rules') ? weekdayRules() : structuredClone(timetable)))
      const pending = deferred(); calls.push({ url, ...pending }); return pending.promise
    },
  })
  return state
}

test('時刻表フック: 再取得のあいだも前回の失敗を消さず、取得に成功したときに消す', async t => {
  const fetches = manualTimetableFetch(t)
  const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
  runner.flush(() => useTimetable(dayjs('2026-10-15T07:00'))); await tick()
  fetches.auto = false
  const failed = runner.flush().refresh()
  fetches.calls[0].reject(new Error('offline'))
  assert.equal(await failed, false); await tick()
  assert.equal(runner.flush().error, 'offline')
  const retried = runner.flush().refresh()
  let value = runner.flush()
  assert.equal(value.refetching, true)
  assert.equal(value.error, 'offline', '再取得のあいだも失敗の帯を出したままにする')
  fetches.calls[1].resolve(cloneable(weekdayRules())); await tick()
  fetches.calls[2].resolve(cloneable(structuredClone(timetable)))
  assert.equal(await retried, true); await tick()
  value = runner.flush()
  assert.equal(value.error, null)
  assert.equal(value.refetching, false)
})

test('週間カレンダーの再取得失敗はloading行を残さず、再試行できる', async t => {
  const runner = createRunner(), calls = []
  globals(t, { fetch: () => { const pending = deferred(); calls.push(pending); return pending.promise } })
  const { useWeekTimetables } = loader(runner)('src/hooks/useWeekTimetables.ts')
  const hook = () => useWeekTimetables(dayjs('2026-10-15'), true, 1, true)
  runner.flush(hook)
  const rules = { default_rules: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(day => [day, 'timetable_weekday'])), overrides: {} }
  calls[0].resolve(response(rules)); await tick()
  let value = runner.flush()
  assert.equal(value.days[0].status, 'loading')
  const retry = value.reload(); runner.flush()
  calls[2].reject(new Error('offline')); await retry; await tick()
  value = runner.flush()
  assert.equal(value.days.length, 0)
  assert.equal(value.loading, false)
  assert.equal(value.error, 'offline')
  calls[1].resolve(response(timetable)); await tick()
  assert.equal(runner.flush().days.length, 0, '旧本文の成功は失敗した新世代を上書きしない')
  const again = value.reload(); runner.flush()
  calls[3].resolve(response(rules)); await again; await tick(); runner.flush()
  calls[4].resolve(response(timetable)); await tick()
  assert.equal(runner.flush().days[0].status, 'ok')
})

function appHarness(t) {
  const runner = createRunner(), state = {
    now: dayjs('2026-10-15T07:00'), stale: false, refresh: async () => true,
    weekReloads: 0, newsReloads: 0, rejectRelated: false, pendingRelated: null,
    timetable, loading: false, error: null, needRefresh: false, toasts: [],
  }
  globals(t, { window: { matchMedia: () => ({ matches: false }), setTimeout, clearTimeout } })
  const componentNames = ['StatusCard', 'StatusBand', 'RouteToggle', 'NextBusCard', 'UpcomingList', 'FullTimetableSheet', 'BellIcon', 'EndOfServiceCard', 'SpecialScheduleCard', 'BottomTabBar', 'Sidebar', 'MapTab', 'MenuTab', 'NewsScreen', 'WeeklyScreen', 'SettingsScreen', 'HelpScreen', 'UpdateBanner']
  const mocks = {
    '@phosphor-icons/react': componentMocks['@phosphor-icons/react'],
    'virtual:pwa-register/react': { useRegisterSW: () => ({ needRefresh: [state.needRefresh], updateServiceWorker() {} }) },
    './hooks/useSettings': { useSettings: () => ({ settings: { defaultRoute: 'campus_to_station', fontSize: 'medium', theme: 'light' } }) },
    './hooks/useJSTClock': { useJSTClock: () => state.now },
    './hooks/useTimetable': { useTimetable: () => ({ timetable: state.timetable, tomorrowTimetable: null, loading: state.loading, refetching: false, error: state.error, stale: state.stale, fetchedAt: Date.now(), refresh: () => state.refresh() }) },
    './hooks/useOnlineStatus': { useOnlineStatus: () => true },
    './hooks/usePushSubscription': { usePushSubscription: () => ({ status: 'idle', endpoint: null }) },
    './hooks/useDepartureReminders': { useDepartureReminders: () => ({ marked: new Set(), loadState: 'idle' }) },
    './hooks/useNews': { useNews: () => ({ news: [], readIds: new Set(), reload: async () => { state.newsReloads++; if (state.rejectRelated) throw new Error('news offline'); await state.pendingRelated } }) },
    './hooks/useWeekTimetables': { useWeekTimetables: () => ({ days: [], reload: async () => { state.weekReloads++; if (state.rejectRelated) throw new Error('week offline'); await state.pendingRelated } }) },
    './hooks/useNativeBounce': { useNativeBounce() {} },
    './hooks/useOverlayA11y': { setInert() {} },
    './hooks/usePressable': { usePressable: () => ({ pressHandlers: {} }) },
    './components/StatusParts': components,
    './components/Toast': { Toast: marker('Toast'), useToast: () => ({ toast: {}, showToast: message => { state.toasts.push(message) } }) },
    './components/DayBadge': { DayBadge: components.DayBadge, diagramTypeLabel: type => `label:${type}` },
    './components/MobilePwaGuide': { MobilePwaGuide: marker('MobilePwaGuide'), shouldShowMobilePwaGuide: () => false },
    ...Object.fromEntries(componentNames.map(name => [`./components/${name}`, { [name]: components[name] ?? marker(name) }])),
  }
  const { default: App } = loader(runner, mocks)('src/App.tsx')
  return { runner, App, state }
}

test('開いた全時刻表は日付変更・stale直後の描画から閉じる', t => {
  for (const change of [{ now: dayjs('2026-10-16T00:00') }, { stale: true }]) {
    const { runner, App, state } = appHarness(t)
    let tree = runner.renderOnce(App)
    findButton(tree, '全時刻表').props.onClick()
    tree = runner.renderOnce()
    assert.equal(walk(tree, n => n.type === components.FullTimetableSheet)[0].props.open, true)
    Object.assign(state, change)
    tree = runner.renderOnce()
    assert.equal(walk(tree, n => n.type === components.FullTimetableSheet)[0].props.open, false)
  }
})

test('ホーム更新成功で週間・お知らせも更新し、個別失敗を未処理rejectionにしない', async t => {
  const { runner, App, state } = appHarness(t)
  state.rejectRelated = true
  const tree = runner.renderOnce(App)
  walk(tree, n => n.type === 'button' && n.props['aria-label'] === '時刻データを更新')[0].props.onClick()
  await tick()
  assert.equal(state.weekReloads, 1)
  assert.equal(state.newsReloads, 1)
})

test('ホーム時刻表更新失敗では関連データの更新成功と取り違えない', async t => {
  const { runner, App, state } = appHarness(t)
  state.refresh = async () => false
  const tree = runner.renderOnce(App)
  walk(tree, n => n.type === 'button' && n.props['aria-label'] === '時刻データを更新')[0].props.onClick()
  await tick()
  assert.equal(state.weekReloads, 0)
  assert.equal(state.newsReloads, 0)
})

test('二次取得が応答しなくても主時刻表の更新後はボタンを再び操作できる', async t => {
  const { runner, App, state } = appHarness(t)
  const spinTimers = []
  globals(t, { window: { ...globalThis.window, setTimeout: callback => { spinTimers.push(callback); return 1 }, clearTimeout() {} } })
  state.pendingRelated = deferred().promise
  let tree = runner.renderOnce(App)
  const refreshButton = current => walk(current, n => n.type === 'button' && n.props['aria-label'] === '時刻データを更新')[0]
  refreshButton(tree).props.onClick()
  await tick()
  assert.equal(state.weekReloads, 1)
  assert.equal(state.newsReloads, 1)
  assert.equal(spinTimers.length, 1, '二次取得を待たずに主更新の終了処理へ進む')
  spinTimers[0]()
  tree = runner.renderOnce()
  assert.equal(refreshButton(tree).props.disabled, false)
})

test('更新の成功は「取得しました」と言い、「最新」とは言わない。設定のバージョン行は待機中の更新を見る', async t => {
  const { runner, App, state } = appHarness(t)
  state.needRefresh = true
  const tree = runner.renderOnce(App)
  // 起動から 5 秒以内はバナーではなく自動適用になるが、設定には待機中の更新として渡す
  assert.equal(walk(tree, n => n.type.name === 'SettingsScreen')[0].props.updateAvailable, true)
  walk(tree, n => n.type === 'button' && n.props['aria-label'] === '時刻データを更新')[0].props.onClick()
  await tick()
  assert.equal(state.toasts.at(-1), '✓ 時刻データを取得しました')
})

test('ホームの日付ピルの読み上げに、ダイヤ種別（DayBadge のラベル）が入る', t => {
  const { runner, App } = appHarness(t)
  const pill = walk(runner.renderOnce(App), n => n.type === 'button' && String(n.props['aria-label']).includes('週間ダイヤを開く'))[0]
  assert.equal(pill.props['aria-label'], '10月15日（木）label:weekday・週間ダイヤを開く')
})

test('マップタブ: 座標が届くまではバスタブと同じ読み込み中・取得失敗の表示を出し、stale のときは地図を出す', t => {
  const named = (tree, name) => walk(tree, n => n.type?.name === name)
  for (const [change, expected] of [
    [{ loading: true, timetable: null }, 'Spinner'],
    [{ error: 'offline', timetable: null }, 'StatusCard'],
    [{ stale: true }, 'MapTab'],
  ]) {
    const { runner, App, state } = appHarness(t)
    Object.assign(state, change)
    named(runner.renderOnce(App), 'BottomTabBar')[0].props.onChange('map')
    const tree = runner.renderOnce()
    for (const name of ['Spinner', 'StatusCard', 'MapTab']) {
      assert.equal(named(tree, name).length, name === expected ? 1 : 0, `${JSON.stringify(change)} で ${name}`)
    }
  }
})

test('アプリの初期化: 1 段が失敗しても残りの段を行い、最後に必ず再読み込みする', async t => {
  const { runner, App } = appHarness(t)
  const done = []
  let reloaded = 0
  const errors = t.mock.method(console, 'error', () => {})
  globals(t, {
    window: { ...globalThis.window, confirm: () => true, location: { reload: () => { reloaded++ } }, caches: {} },
    navigator: { serviceWorker: { getRegistrations: async () => { throw new Error('denied') } } },
    localStorage: { clear: () => { done.push('localStorage') } },
    caches: { keys: async () => ['timetable-data'], delete: async key => { done.push(`caches:${key}`); return true } },
  })
  walk(runner.renderOnce(App), n => n.type?.name === 'BottomTabBar')[0].props.onChange('menu')
  await walk(runner.renderOnce(), n => n.type?.name === 'MenuTab')[0].props.onInitApp()
  assert.deepEqual(done, ['localStorage', 'caches:timetable-data'], 'SW の登録解除に失敗しても、後ろの 2 段を行う')
  assert.equal(reloaded, 1)
  assert.equal(errors.mock.callCount(), 1)
})

test('お知らせ詳細をEscapeで閉じても元の行へフォーカスを戻す', async t => {
  const runner = createRunner()
  let escape, restored = 0
  const row = { focus: () => restored++ }
  globals(t, { document: { activeElement: row, contains: node => node === row } })
  const mocks = {
    ...componentMocks,
    '../hooks/useOverlayA11y': { useOverlayA11y: (_open, options) => { escape = options.onEscape; return { current: null } }, setInert() {} },
  }
  const { NewsScreen } = loader(runner, mocks)('src/components/NewsScreen.tsx')
  let tree = runner.flush(NewsScreen, { open: true, onClose() {}, news: [{ id: 1, title: 'お知らせ' }], loading: false, error: null, readIds: new Set(), markAsRead() {}, reload: async () => {} })
  walk(tree, node => node.type.name === 'NewsListItem')[0].props.onOpen()
  runner.flush(); escape(); runner.flush()
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(restored, 1)
})

test('お知らせが 0 件のときは空の表示を出し、読み込み中・取得失敗・お知らせがあるときは出さない', () => {
  const runner = createRunner()
  const { NewsScreen } = loader(runner, componentMocks)('src/components/NewsScreen.tsx')
  const base = { open: true, onClose() {}, news: [], loading: false, error: null, readIds: new Set(), markAsRead() {}, reload: async () => {} }
  const showsEmpty = props => text(runner.flush(NewsScreen, { ...base, ...props })).includes('お知らせはありません')
  assert.equal(showsEmpty({}), true)
  assert.equal(showsEmpty({ loading: true }), false)
  assert.equal(showsEmpty({ error: '/data/news.json の取得に失敗しました (500)' }), false)
  assert.equal(showsEmpty({ news: [{ id: 1, title: 'お知らせ', tag: 'info', tagLabel: 'お知らせ', unread: false }] }), false)
})

test('週間ダイヤの各行の読み上げに、ダイヤ種別（DayBadge のラベル）が入る', () => {
  const runner = createRunner()
  const load = loader(runner, componentMocks, { 'src/components/WeeklyScreen.tsx': '\nexports.WeekRow = WeekRow' })
  const { WeekRow } = load('src/components/WeeklyScreen.tsx')
  const tree = runner.flush(WeekRow, {
    day: { date: dayjs('2026-10-15'), dateKey: '2026-10-15', timetableId: 'timetable_weekday', diagramType: 'weekday', status: 'ok', timetable },
    route: 'campus_to_station', isToday: true, onSelect() {},
  })
  assert.equal(walk(tree, n => n.type === 'button')[0].props['aria-label'], '10月15日（木） 今日 label:weekday 2本')
})

test('エラー画面に、時刻表を取得できないときのカードと同じ 2 つのリンク（同じ URL・文言）を出す', () => {
  const links = tree => walk(tree, n => n.type === 'a').map(n => ({ href: n.props.href, text: text(n), target: n.props.target, rel: n.props.rel }))
  const runner = createRunner()
  // テストの react は hook だけを持つので、クラスの基底を足す
  runner.hooks.Component = class { constructor(props) { this.props = props } }
  const load = loader(runner, componentMocks)
  const { ErrorBoundary } = load('src/components/ErrorBoundary.tsx')
  const { StatusCard } = load('src/components/StatusCard.tsx')
  const card = runner.flush(StatusCard, { status: 'no-data', isOnline: true, fetchedAt: null, now: dayjs('2026-10-15T07:00'), refreshing: false, onRetry() {}, errorMessage: null })
  const expected = links(card)
  assert.equal(expected.length, 2)
  const boundary = new ErrorBoundary({ children: null })
  boundary.state = ErrorBoundary.getDerivedStateFromError()
  assert.deepEqual(links(boundary.render()), expected)
})

test('時計: 分の境界（00 秒 000）で更新し、発火のたびに次の境界へ合わせ直す', t => {
  // 2026-10-15 12:00:30.500 JST
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 9, 15, 3, 0, 30, 500) })
  globals(t, { document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} } })
  const runner = createRunner(), { useJSTClock } = loader(runner)('src/hooks/useJSTClock.ts')
  assert.equal(runner.flush(useJSTClock).format('HH:mm:ss.SSS'), '12:00:30.500')
  t.mock.timers.tick(29_499)
  assert.equal(runner.flush().format('HH:mm'), '12:00')
  t.mock.timers.tick(1)
  assert.equal(runner.flush().format('HH:mm:ss.SSS'), '12:01:00.000')
  t.mock.timers.tick(60_000)
  assert.equal(runner.flush().format('HH:mm:ss.SSS'), '12:02:00.000')
  runner.unmount()
})

test('案内文: 存在しない項目名を指さず、確かめていない「最新」を言わない', () => {
  const srcDir = path.join(root, 'src')
  const files = readdirSync(srcDir, { recursive: true }).filter(file => /\.(tsx?|css)$/.test(file))
  const containing = phrase => files.filter(file => readFileSync(path.join(srcDir, file), 'utf8').includes(phrase)).map(file => file.replaceAll('\\', '/'))
  // 「表示・通知オプション」はメニューの「設定」の副題で、項目名ではない
  assert.deepEqual(containing('表示・通知オプション'), ['components/MenuTab.tsx'])
  for (const phrase of ['最新の状態です', '最新の時刻データ', '更新データがあります']) assert.deepEqual(containing(phrase), [], phrase)
})

test('ヘルプの「オフラインで参照できる」日数が、Service Worker のデータキャッシュの保持期間と一致する', () => {
  const found = readFileSync(path.join(root, 'vite.config.ts'), 'utf8').match(/maxAgeSeconds: 60 \* 60 \* 24 \* (\d+)/)
  assert.ok(found, 'vite.config.ts から timetable-data の保持日数を取り出せる')
  assert.match(readFileSync(path.join(root, 'src/components/HelpScreen.tsx'), 'utf8'), new RegExp(`おおむね ${found[1]} 日のあいだ、オフラインでも参照できます`))
})

// Cloudflare Pages は、同じヘッダーを複数のルールが付けるとカンマで連結する（ルールの具体性では選ばない）。
// /* に Cache-Control を置くと /assets/* などの値と連結され、max-age が矛盾する（2026-11-02 に本番で確認）。
// HTML などは Pages の既定（public, max-age=0, must-revalidate）に任せる。
function parseHeadersFile(text) {
  const rules = []
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (!/^\s/.test(line)) rules.push({ path: line.trim(), headers: [] })
    else rules.at(-1).headers.push(line.trim())
  }
  return rules
}

test('_headers: Cache-Control を複数のルールが重ねて付けない', () => {
  const rules = parseHeadersFile(readFileSync(path.join(root, 'public/_headers'), 'utf8'))
  const cacheRules = rules.filter(r => r.headers.some(h => /^cache-control:/i.test(h)))
  const catchAll = rules.find(r => r.path === '/*')
  assert.ok(catchAll, '/* のルールがある')
  assert.equal(catchAll.headers.some(h => /^cache-control:/i.test(h)), false, '/* に Cache-Control を置かない')
  // Cache-Control を持つルールのパスが互いに重ならない（/data/*.json は /data/timetables/ 配下にも一致する）
  const toRe = p => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
  for (const a of cacheRules) {
    for (const b of cacheRules) {
      if (a === b) continue
      const sample = b.path.replace(/\*/g, 'x/y')
      assert.equal(toRe(a.path).test(sample), false, `${a.path} と ${b.path} が重なる`)
    }
  }
})

test('_headers: データ JSON は保存させず、アセットとアイコンは長期キャッシュする', () => {
  const rules = parseHeadersFile(readFileSync(path.join(root, 'public/_headers'), 'utf8'))
  const value = p => rules.find(r => r.path === p)?.headers.find(h => /^cache-control:/i.test(h))
  assert.match(value('/data/*.json') ?? '', /no-store/)
  assert.match(value('/assets/*') ?? '', /max-age=31536000, immutable/)
  assert.match(value('/icons/*') ?? '', /max-age=86400/)
})

// CSP Report-Only の script-src は、index.html のインライン script を SHA-256 で許可している。
// Git の中の index.html は LF（.gitattributes は eol=lf）。本番の配信も LF だった記録がある（MIGRATION.md、2026-11）。
// そのため、ハッシュは LF に揃えて計算する。
// index.html を直してハッシュを直し忘れると、本番の Report-Only がその script を違反として報告する。
test('_headers: CSP Report-Only の script-src のハッシュが、index.html のインライン script と過不足なく一致する', () => {
  const html = readFileSync(path.join(root, 'index.html'), 'utf8')
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map(m => `'sha256-${createHash('sha256').update(m[1].replace(/\r\n/g, '\n')).digest('base64')}'`)
  assert.ok(inline.length > 0, 'index.html にインライン script がある')
  const rules = parseHeadersFile(readFileSync(path.join(root, 'public/_headers'), 'utf8'))
  const csp = rules.find(r => r.path === '/*')?.headers.find(h => /^content-security-policy-report-only:/i.test(h)) ?? ''
  const scriptSrc = csp.split(';').map(part => part.trim()).find(part => part.startsWith('script-src ')) ?? ''
  const allowed = scriptSrc.split(/\s+/).filter(token => token.startsWith("'sha256-"))
  assert.deepEqual([...new Set(allowed)].sort(), [...new Set(inline)].sort())
})

// キャッシュ名と IndexedDB の名前・版は、ファイルをまたいで文字列だけで結ばれている。
// push-sw.js は import できず、vite.config.ts や push-sw.js を変えると SW の更新の案内が出るので、ソースを読んで比べる。
test('ファイルをまたぐ定数（データキャッシュ名、予約ミラーの IndexedDB の名前・ストア・キー・版）が一致する', () => {
  const source = file => readFileSync(path.join(root, file), 'utf8')
  /** 1 件だけ一致することを確かめて、その値を返す（取り出せなければ失敗させる） */
  const only = (file, re) => {
    const found = [...source(file).matchAll(re)].map(m => m[1])
    assert.equal(found.length, 1, `${file} から ${re} を 1 件だけ取り出せる（実際: ${JSON.stringify(found)}）`)
    return found[0]
  }
  const dataCache = only('src/hooks/useTimetable.ts', /^const DATA_CACHE = '([^']+)'/gm)
  assert.equal(only('vite.config.ts', /^\s*cacheName: '([^']+)'/gm), dataCache)
  assert.equal(only('public/push-sw.js', /^var DATA_CACHE = '([^']+)'/gm), dataCache)
  for (const name of ['IDB_NAME', 'IDB_STORE', 'IDB_KEY']) {
    assert.equal(
      only('public/push-sw.js', new RegExp(`^var ${name} = '([^']+)'`, 'gm')),
      only('src/utils/pushMirror.ts', new RegExp(`^const ${name} = '([^']+)'`, 'gm')),
      name,
    )
  }
  assert.equal(
    only('public/push-sw.js', /indexedDB\.open\(IDB_NAME, (\d+)\)/g),
    only('src/utils/pushMirror.ts', /^const IDB_VERSION = (\d+)$/gm),
  )
  assert.equal(only('src/utils/pushMirror.ts', /indexedDB\.open\(IDB_NAME, (\w+)\)/g), 'IDB_VERSION')
})
